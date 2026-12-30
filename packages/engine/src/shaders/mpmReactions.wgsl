// Przemiany, reakcje i szum cząstek MPM — wydzielone z mpmG2p, żeby główny transfer G2P
// nie trzymał rejestrów chemii i wiązał spatials jako read-only-storage (bez atomicLoad w pętlach
// po constraint_grid). Czyta te same wagi (base_x, base_y, wx, wy) z mpmStart zapisanego przez mpmG2p.

// Parowanie: wierzch tafli, gdy masa siatki komórkę nad cząstką < tego ułamka masy w jej miejscu.
const EVAPORATION_ABOVE: f32 = 0.5;

// Masa siatki próbkowana komórkę wyżej (wagi cząstki, wiersze przesunięte o 1). Wierzch tafli, gdy
// to mniej niż EVAPORATION_ABOVE masy w miejscu cząstki — parowanie i płonący olej. `porous` — bez sypkiego
// (ziarna): przez skorupę ziaren paruje się dalej (solanka pod solą, którą sama zostawiła).
fn grid_mass_above(base_x: i32, base_y: i32, wx: array<f32, 3>, wy: array<f32, 3>, gridRes: i32, porous: bool) -> f32 {
    var mass_above = 0.0;
    let row_top = min(base_y + 3, gridRes - 1);
    for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
            let grid_idx = min(base_y + j + 1, row_top) * gridRes + (base_x + i);
            let grain = select(fromGridFixed(atomicLoad(&mpm_grid[grid_idx].grain_mass)), 0.0, porous);
            mass_above += wx[i] * wy[j] * (fromGridFixed(atomicLoad(&mpm_grid[grid_idx].fluid_mass)) + grain);
        }
    }
    return mass_above;
}

// Gaz obojętny (dym co i para) nad wierzchem cieczy albo sypkiego: wagi cząstki, wiersze przesunięte
// o 2 — warstwa gazu tuż nad taflą (komórka wyżej to jeszcze w połowie ciecz). mpmSmotherDensity.
fn grid_inert_above(base_x: i32, base_y: i32, wx: array<f32, 3>, wy: array<f32, 3>, gridRes: i32) -> f32 {
    var inert = 0.0;
    let row_top = gridRes - 1;
    for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
            let grid_idx = min(base_y + j + 2, row_top) * gridRes + (base_x + i);
            inert += wx[i] * wy[j] * (fromGridFixed(atomicLoad(&mpm_grid[grid_idx].co)) + fromGridFixed(atomicLoad(&mpm_grid[grid_idx].steam)));
        }
    }
    return inert;
}

@compute @workgroup_size(64)
fn mpmReactions(@builtin(global_invocation_id) id: vec3<u32>) {
    let sorted_i = id.x;
    if (sorted_i >= arrayLength(&mpm_particles)) { return; }
    if (spatial_sort_keys(sorted_i) == 0xffffffffu) { return; }
    let p = spatial_sort_values(sorted_i);
    var pt = unpack_mpm_particle(mpm_particles[p]);
    if (pt.mass <= 0.0) { return; }

    let mat = simulation_materials(min(pt.material, SIMULATION_MATERIALS_LEN - 1u));
    let is_gas = mat.phase == MaterialPhase_gas;
    let is_grain = mat.phase == MaterialPhase_solid;
    let is_fluid = mat.phase == MaterialPhase_fluid;

    let isolated_life = simulation_params_mpmIsolatedLifetime();
    let was_brine = pt.material == MpmType_brine;
    let evaporates = pt.material == MpmType_water || was_brine;
    let evaporation_rate = select(simulation_params_mpmEvaporationRate(), simulation_params_mpmBrineEvaporationRate(), was_brine);
    let dissolve = simulation_params_mpmDissolveRate();
    let solute = pt.material == MpmType_saltgrain || pt.material == MpmType_water;
    let acid_rate = simulation_params_mpmAcidRate();
    let is_acid = pt.material == MpmType_acid;
    let seepage = simulation_params_mpmSeepageRate();
    let smoke_fade = simulation_params_mpmSmokeFade();
    let reactions_on = simulation_params_enableReactions() != 0u;
    let fuel = pt.material;
    let flammable = fuel == MpmType_methane || fuel == MpmType_oil || fuel == MpmType_splinter
        || fuel == MpmType_scrap || fuel == MpmType_gunpowder || fuel == MpmType_crumbs;
    let is_reactive = reactions_on && (flammable || fuel == MpmType_oxygen
        || fuel == MpmType_water || fuel == MpmType_brine || fuel == GasType_steam);

    let do_isolated = isolated_life > 0.0 && !is_gas;
    let do_evap = evaporation_rate > 0.0 && evaporates && pt.solidFraction < 0.5;
    let do_dissolve = dissolve > 0.0 && solute && pt.solidFraction < 0.5;
    let do_acid = acid_rate > 0.0 && (is_acid || is_grain) && pt.solidFraction < 0.5;
    let do_seepage = seepage > 0.0 && pt.material == MpmType_water && pt.pos.y < simulation_params_mpmSeepageTop();
    let do_smoke = smoke_fade > 0.0 && pt.material == MpmType_co;
    let do_gas_jitter = is_gas;
    let do_fluid_jitter = is_fluid && simulation_params_mpmFluidJitter() > 0.0;

    if (!do_isolated && !do_evap && !do_dissolve && !do_acid && !do_seepage && !do_smoke && !is_reactive && !do_gas_jitter && !do_fluid_jitter) {
        return;
    }

    let state = unpack_words_to_simulation_state(state_raw);
    let gridRes = i32(state.mpmGridRes);
    let invDx = state.mpm_invDx;
    let dx = state.mpm_dx;
    let domain_offset = state.domainOffset;

    // Odtwarzamy (base_x, base_y, wx, wy) z pozycji początku podkroku (zapisanej przez mpmG2p).
    let start_pos = vec2<f32>(spatial_sort_mpmStart(2u * p), spatial_sort_mpmStart(2u * p + 1u));
    let base_x = clamp(i32(floor((start_pos.x - domain_offset.x) * invDx - 0.5)), 0i, gridRes - 3);
    let base_y = clamp(i32(floor((start_pos.y - domain_offset.y) * invDx - 0.5)), 0i, gridRes - 3);
    let fx = (start_pos.x - domain_offset.x) * invDx - f32(base_x);
    let fy = (start_pos.y - domain_offset.y) * invDx - f32(base_y);
    let wx = array<f32, 3>(0.5 * (1.5 - fx) * (1.5 - fx), 0.75 - (fx - 1.0) * (fx - 1.0), 0.5 * (fx - 0.5) * (fx - 0.5));
    let wy = array<f32, 3>(0.5 * (1.5 - fy) * (1.5 - fy), 0.75 - (fy - 1.0) * (fy - 1.0), 0.5 * (fy - 0.5) * (fy - 0.5));

    let need_heavy = do_isolated || do_evap || do_dissolve || do_acid || (is_reactive && flammable);
    var local_fluid_mass = 0.0;
    var local_grain_mass = 0.0;
    var local_heavy_mass = 0.0;
    if (need_heavy) {
        for (var i = 0; i < 3; i++) {
            for (var j = 0; j < 3; j++) {
                let w = wx[i] * wy[j];
                let grid_idx = (base_y + j) * gridRes + (base_x + i);
                let mf = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].fluid_mass));
                let mg = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].grain_mass));
                local_fluid_mass += w * mf;
                local_grain_mass += w * mg;
                local_heavy_mass += w * (mf + mg);
            }
        }
    }

    // Samotna cząstka płynu albo sypkiego (pojedyncza kropla, ziarno) po mpmIsolatedLifetime s znika.
    if (do_isolated) {
        let self_w = (wx[0] * wx[0] + wx[1] * wx[1] + wx[2] * wx[2]) * (wy[0] * wy[0] + wy[1] * wy[1] + wy[2] * wy[2]);
        let others = max(local_heavy_mass - pt.mass * self_w, 0.0) / (dx * dx * max(mat.density, 1e-6));
        pt.idle = select(0.0, pt.idle + state.dt, others < simulation_params_mpmIsolatedPacking());
        if (pt.idle > isolated_life) {
            pt.mass = 0.0;
            pt.vel = vec2<f32>(0.0);
            pt.J = 1.0;
            mpm_particles[p] = pack_mpm_particle(pt);
            return;
        }
    }

    // Parowanie z wierzchu tafli (mpmEvaporationRate).
    let grain_sp = simulation_params_mpmGrainSpacing();
    let brine_grain = vec2<f32>(simulation_materials_density(MpmType_saltgrain) * grain_sp * grain_sp, 1.4 * grain_sp);
    if (do_evap && local_heavy_mass > 1e-8) {
        if (grid_mass_above(base_x, base_y, wx, wy, gridRes, was_brine) < EVAPORATION_ABOVE * local_heavy_mass) {
            let seed = bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 3u) ^ (bitcast<u32>(pt.vel.x) * 7u) ^ (bitcast<u32>(pt.vel.y) * 13u) ^ (p * 2654435761u);
            let r = f32(hash(seed) >> 8u) / 16777216.0;
            let packing = clamp(local_fluid_mass / (dx * dx * max(mat.density, 1e-6)), 0.0, 1.0);
            let thin = 1.0 + simulation_params_mpmEvaporationThin() * (1.0 - packing);
            if (r < evaporation_rate * thin * state.dt) {
                if (vaporize(&pt, brine_grain)) {
                    pt.temp = max(pt.temp, simulation_params_mpmEvaporationTemp());
                }
            }
        }
    }

    // Rozpuszczanie soli (mpmDissolveRate, na parę sąsiadów).
    if (do_dissolve) {
        let grain = pt.material == MpmType_saltgrain;
        if (select(local_grain_mass > 0.0, local_fluid_mass > 0.0, grain)) {
            var partner_n = 0.0;
            if (grain) {
                for (var i = 0; i < 3; i++) {
                    for (var j = 0; j < 3; j++) {
                        partner_n += wx[i] * wy[j] * fromGridFixed(atomicLoad(&mpm_grid[(base_y + j) * gridRes + (base_x + i)].water_n));
                    }
                }
                partner_n *= simulation_params_mpmBrineGrains();
            } else {
                for (var i = 0; i < 3; i++) {
                    for (var j = 0; j < 3; j++) {
                        partner_n += wx[i] * wy[j] * fromGridFixed(atomicLoad(&mpm_grid[(base_y + j) * gridRes + (base_x + i)].saltgrain));
                    }
                }
            }
            let rate = dissolve * partner_n;
            let r = f32(hash(bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 7u) ^ (p * 3266489917u) ^ (state.tick * 0x85EBCA6Bu)) >> 8u) / 16777216.0;
            if (r < rate * state.dt) {
                if (grain) {
                    pt.mass = 0.0;
                    pt.vel = vec2<f32>(0.0);
                    pt.J = 1.0;
                    mpm_particles[p] = pack_mpm_particle(pt);
                    return;
                }
                pt.material = MpmType_brine;
                pt.solidFraction = 0.0;
            }
        }
    }

    // Kwas żre gruz (mpmAcidRate, na parę sąsiadów).
    if (do_acid) {
        if (select(local_fluid_mass > 0.0, local_grain_mass > 0.0, is_acid)) {
            var partner_n = 0.0;
            if (is_acid) {
                for (var i = 0; i < 3; i++) {
                    for (var j = 0; j < 3; j++) {
                        partner_n += wx[i] * wy[j] * fromGridFixed(atomicLoad(&mpm_grid[(base_y + j) * gridRes + (base_x + i)].debris));
                    }
                }
                partner_n /= max(simulation_params_mpmAcidGrains(), 1e-3);
            } else {
                for (var i = 0; i < 3; i++) {
                    for (var j = 0; j < 3; j++) {
                        partner_n += wx[i] * wy[j] * fromGridFixed(atomicLoad(&mpm_grid[(base_y + j) * gridRes + (base_x + i)].acid));
                    }
                }
            }
            let rate = acid_rate * partner_n;
            let r = f32(hash(bitcast<u32>(pt.pos.y) ^ (bitcast<u32>(pt.pos.x) * 11u) ^ (p * 2654435761u) ^ (state.tick * 0xC2B2AE35u)) >> 8u) / 16777216.0;
            if (r < rate * state.dt) {
                if (!is_acid) {
                    pt.mass = 0.0;
                    pt.vel = vec2<f32>(0.0);
                    pt.J = 1.0;
                    mpm_particles[p] = pack_mpm_particle(pt);
                    return;
                }
                pt.material = MpmType_brine;
            }
        }
    }

    // Wsiąkanie (mpmSeepageRate).
    if (do_seepage) {
        let seed = bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 5u) ^ (bitcast<u32>(pt.vel.x) * 11u) ^ (bitcast<u32>(pt.vel.y) * 17u) ^ (p * 2246822519u);
        let r = f32(hash(seed) >> 8u) / 16777216.0;
        if (r < seepage * (simulation_params_mpmSeepageTop() - pt.pos.y) * state.dt) {
            pt.mass = 0.0;
            pt.vel = vec2<f32>(0.0);
            pt.J = 1.0;
            mpm_particles[p] = pack_mpm_particle(pt);
            return;
        }
    }

    // Pole powietrza (mpmAirField): węzeł najbliższy cząstce.
    let air_field = simulation_params_mpmAirField() != 0u;
    let center_grid_idx = (base_y + 1) * gridRes + (base_x + 1);

    // Dym (co) rozwiewa się (mpmSmokeFade).
    if (do_smoke) {
        let seed = bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 7u) ^ (bitcast<u32>(pt.vel.x) * 13u) ^ (bitcast<u32>(pt.vel.y) * 19u) ^ (p * 3266489917u);
        let r = f32(hash(seed) >> 8u) / 16777216.0;
        if (r < smoke_fade * state.dt) {
            if (air_field) {
                atomicAdd(&mpm_grid[center_grid_idx].air_smoke, u32(round(pt.mass * MPM_GRID_FP_SCALE)));
            }
            pt.mass = 0.0;
            pt.vel = vec2<f32>(0.0);
            pt.J = 1.0;
            mpm_particles[p] = pack_mpm_particle(pt);
            return;
        }
    }

    if (is_reactive) {
        var max_neighbor_temp = 20.0;
        var local_steam_mass = 0.0;
        var local_oxygen_mass = 0.0;
        var local_methane_mass = 0.0;
        var local_co_mass = 0.0;
        var local_water_mass = 0.0;

        if (flammable || fuel == MpmType_oxygen) {
            for (var i = 0; i < 3; i++) {
                for (var j = 0; j < 3; j++) {
                    let w = wx[i] * wy[j];
                    let grid_idx = (base_y + j) * gridRes + (base_x + i);
                    let m_total = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].fluid_mass))
                        + fromGridFixed(atomicLoad(&mpm_grid[grid_idx].grain_mass))
                        + fromGridFixed(atomicLoad(&mpm_grid[grid_idx].gas_mass));
                    let cell_temp = select(20.0, bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].temp_next)), m_total > 1e-6);
                    max_neighbor_temp = max(max_neighbor_temp, max(cell_temp, bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].temp_max))));
                    local_oxygen_mass += w * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].oxygen));
                    local_methane_mass += w * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].methane));
                    if (is_gas) {
                        local_steam_mass += w * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].steam));
                        local_co_mass += w * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].co));
                    }
                    if (flammable && local_fluid_mass > 0.0) {
                        local_water_mass += w * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].water));
                    }
                }
            }
        } else if (fuel == GasType_steam) {
            for (var i = 0; i < 3; i++) {
                for (var j = 0; j < 3; j++) {
                    local_steam_mass += wx[i] * wy[j] * fromGridFixed(atomicLoad(&mpm_grid[(base_y + j) * gridRes + (base_x + i)].steam));
                }
            }
        }

        let inv_cell_area = invDx * invDx;
        let quench = simulation_params_mpmQuenchWater();
        let wet = flammable && quench > 0.0 && local_water_mass * inv_cell_area >= quench;
        if (wet) { pt.temp = min(pt.temp, 100.0); }
        var air = 0.0;
        if (!wet && simulation_params_mpmAmbientAir() > 0.0 && flammable && max(pt.temp, max_neighbor_temp) > 250.0) {
            if (is_gas) {
                let heavy_occupancy = clamp(local_heavy_mass / max(dx * dx, 1e-6), 0.0, 1.0);
                air = 1.0 - smoothstep(0.1, 0.5, heavy_occupancy);
            } else if (grid_mass_above(base_x, base_y, wx, wy, gridRes, false) < EVAPORATION_ABOVE * local_heavy_mass) {
                air = 1.0;
            }
            let smother = simulation_params_mpmSmotherDensity();
            if (smother > 0.0 && air > 0.0) {
                let inert_mass = select(grid_inert_above(base_x, base_y, wx, wy, gridRes), local_co_mass + local_steam_mass, is_gas);
                air *= 1.0 - smoothstep(0.5 * smother, smother, inert_mass * inv_cell_area);
            }
            air *= simulation_params_mpmAmbientAir();
        }
        var breath = 1.0;
        if (air_field) {
            let stale = bitcast<f32>(atomicLoad(&mpm_grid[center_grid_idx].air_stale)) - 1.0;
            if (stale >= 0.0) { breath = clamp(1.0 - stale / max(simulation_params_mpmAirChoke(), 1e-3), 0.0, 1.0); }
            air *= breath;
        }
        let burnt = handle_thermodynamics_and_reactions(
            &pt,
            select(local_oxygen_mass * inv_cell_area, 0.0, wet),
            local_methane_mass * inv_cell_area,
            local_steam_mass * inv_cell_area,
            max_neighbor_temp,
            air,
            simulation_params_mpmBurnRate(),
            simulation_params_mpmOilBurnRate() * breath,
            simulation_params_mpmSplinterBurnRate() * breath,
            simulation_params_mpmMethaneSteamMax(),
            simulation_params_mpmBoilHeat() / max(mat.specificHeat, 1e-3),
            brine_grain,
            simulation_params_mpmFluidRadius(),
            center_grid_idx
        );
        if (burnt > 0.0 && air_field) {
            atomicAdd(&mpm_grid[center_grid_idx].air_burn, u32(round(burnt * MPM_GRID_FP_SCALE)));
        }
        if (burnt > 0.0) {
            let slot = spatials_burns_cursor_add(1u);
            if (slot < MPM_BURNS_EVENTS_LEN) {
                spatials_set_burns_events(slot, MpmBurn(pt.pos.x, pt.pos.y, burnt, fuel));
            }
        }
    }

    // Solanka odparowała w ziarno (z tafli albo wrzeniem).
    if (was_brine && pt.material == MpmType_saltgrain) {
        let k = simulation_params_mpmBrineGrains();
        if (k < 1.0) {
            let r = f32(hash(bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 11u) ^ (p * 2246822519u) ^ (state.tick * 0x27D4EB2Du)) >> 8u) / 16777216.0;
            if (r >= k) {
                pt.mass = 0.0;
                pt.vel = vec2<f32>(0.0);
                pt.J = 1.0;
                mpm_particles[p] = pack_mpm_particle(pt);
                return;
            }
        } else if (k > 1.0) {
            let slot = spatials_burns_cursor_add(1u);
            if (slot < MPM_BURNS_EVENTS_LEN) {
                spatials_set_burns_events(slot, MpmBurn(pt.pos.x, pt.pos.y, pt.mass, MpmType_brine));
            }
        }
    }

    if (do_gas_jitter) {
        let seed = bitcast<u32>(pt.pos.x) ^ bitcast<u32>(pt.pos.y) ^ p;
        let jitter_dir = rand_vec2(seed);
        let t_abs = max(pt.temp + 273.15, 1.0);
        let thermal = clamp(sqrt(t_abs / 293.15), 0.3, 2.5);
        let jitter_strength = simulation_params_mpmGasJitter() * thermal;
        pt.vel += jitter_dir * (jitter_strength * sqrt(state.dt));
    }

    if (do_fluid_jitter) {
        let seed = hash(bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 0x9e3779b9u) ^ p);
        let jitter = simulation_params_mpmFluidJitter() * (1.0 - pt.solidFraction);
        let kick = rand_vec2(seed) * vec2<f32>(1.0, simulation_params_mpmFluidJitterVertical());
        pt.vel += kick * (jitter * sqrt(state.dt));
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
