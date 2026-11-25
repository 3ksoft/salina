const P2G_SHARED_NODES: u32 = 128u;
// Od tej temperatury (°C) cząstka wpisuje się do temp_max węzła — poniżej zapłonu oleju (250°).
const REACTION_HOT_TEMP: f32 = 200.0;
var<workgroup> p2g_fluid_mass: array<atomic<u32>, 128>;
var<workgroup> p2g_fluid_vel_x: array<atomic<u32>, 128>;
var<workgroup> p2g_fluid_vel_y: array<atomic<u32>, 128>;
var<workgroup> p2g_gas_mass: array<atomic<u32>, 128>;
var<workgroup> p2g_gas_vel_x: array<atomic<u32>, 128>;
var<workgroup> p2g_gas_vel_y: array<atomic<u32>, 128>;
var<workgroup> p2g_temp: array<atomic<u32>, 128>;
var<workgroup> p2g_heat_capacity: array<atomic<u32>, 128>;
var<workgroup> p2g_steam: array<atomic<u32>, 128>;
var<workgroup> p2g_oxygen: array<atomic<u32>, 128>;
var<workgroup> p2g_methane: array<atomic<u32>, 128>;
var<workgroup> p2g_co: array<atomic<u32>, 128>;
var<workgroup> p2g_water: array<atomic<u32>, 128>;
var<workgroup> p2g_grain_mass: array<atomic<u32>, 128>;
var<workgroup> p2g_grain_vel_x: array<atomic<u32>, 128>;
var<workgroup> p2g_grain_vel_y: array<atomic<u32>, 128>;
var<workgroup> p2g_grain_solid: array<atomic<u32>, 128>;
var<workgroup> p2g_saltgrain: array<atomic<u32>, 128>;
var<workgroup> p2g_water_n: array<atomic<u32>, 128>;
var<workgroup> p2g_acid: array<atomic<u32>, 128>;
var<workgroup> p2g_debris: array<atomic<u32>, 128>;
var<workgroup> p2g_stuck: array<atomic<u32>, 128>;
var<workgroup> p2g_min_x: atomic<u32>;
var<workgroup> p2g_max_x: atomic<u32>;
var<workgroup> p2g_min_y: atomic<u32>;
var<workgroup> p2g_max_y: atomic<u32>;

fn atomicAddF32Workgroup(addr: ptr<workgroup, atomic<u32>>, val: f32) {
    var old_val = atomicLoad(addr);
    loop {
        let next = bitcast<u32>(bitcast<f32>(old_val) + val);
        let result = atomicCompareExchangeWeak(addr, old_val, next);
        if (result.exchanged) { break; }
        old_val = result.old_value;
    }
}

@compute @workgroup_size(64)
fn mpmP2g (@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let sorted_i = id.x;
    let local_i = sorted_i & 63u;
    let sorted_key = atomicLoad(&spatial_sort.keys[sorted_i]);

    if (local_i == 0u) {
        atomicStore(&p2g_min_x, 0xffffffffu);
        atomicStore(&p2g_max_x, 0u);
        atomicStore(&p2g_min_y, 0xffffffffu);
        atomicStore(&p2g_max_y, 0u);
    }
    for (var node = local_i; node < P2G_SHARED_NODES; node += 64u) {
        atomicStore(&p2g_fluid_mass[node], 0u);
        atomicStore(&p2g_fluid_vel_x[node], 0u);
        atomicStore(&p2g_fluid_vel_y[node], 0u);
        atomicStore(&p2g_gas_mass[node], 0u);
        atomicStore(&p2g_gas_vel_x[node], 0u);
        atomicStore(&p2g_gas_vel_y[node], 0u);
        atomicStore(&p2g_temp[node], 0u);
        atomicStore(&p2g_heat_capacity[node], 0u);
        atomicStore(&p2g_steam[node], 0u);
        atomicStore(&p2g_oxygen[node], 0u);
        atomicStore(&p2g_methane[node], 0u);
        atomicStore(&p2g_co[node], 0u);
        atomicStore(&p2g_water[node], 0u);
        atomicStore(&p2g_grain_mass[node], 0u);
        atomicStore(&p2g_grain_vel_x[node], 0u);
        atomicStore(&p2g_grain_vel_y[node], 0u);
        atomicStore(&p2g_grain_solid[node], 0u);
        atomicStore(&p2g_saltgrain[node], 0u);
        atomicStore(&p2g_water_n[node], 0u);
        atomicStore(&p2g_acid[node], 0u);
        atomicStore(&p2g_debris[node], 0u);
        atomicStore(&p2g_stuck[node], 0u);
    }
    workgroupBarrier();

    if (sorted_i < state.mpmParticleCount && sorted_key != 0xffffffffu) {
        let base_x_u = sorted_key % state.mpmGridRes;
        let base_y_u = sorted_key / state.mpmGridRes;
        atomicMin(&p2g_min_x, base_x_u);
        atomicMax(&p2g_max_x, base_x_u);
        atomicMin(&p2g_min_y, base_y_u);
        atomicMax(&p2g_max_y, base_y_u);
    }
    workgroupBarrier();

    let tile_min_x = atomicLoad(&p2g_min_x);
    let tile_min_y = atomicLoad(&p2g_min_y);
    let tile_width = atomicLoad(&p2g_max_x) - tile_min_x + 3u;
    let tile_height = atomicLoad(&p2g_max_y) - tile_min_y + 3u;
    let reduce_in_workgroup = tile_min_x != 0xffffffffu && tile_width * tile_height <= P2G_SHARED_NODES;
    if (local_i == 0u && state.collectSpatialStats != 0u) {
        atomicAdd(&spatial_sort.p2gTotalWorkgroups, 1u);
        if (reduce_in_workgroup) {
            atomicAdd(&spatial_sort.p2gSharedWorkgroups, 1u);
        } else {
            atomicAdd(&spatial_sort.p2gFallbackWorkgroups, 1u);
        }
    }

    if (sorted_key != 0xffffffffu) {
    let p = atomicLoad(&spatial_sort.values[sorted_i]);
    var pt = unpack_mpm_particle(mpm_particles[p]);
    let mat = simulation.materials[min(pt.material, SIMULATION_MATERIALS_LEN - 1u)];
    let gridRes = i32(state.mpmGridRes);
    let invDx = state.mpm_invDx;
    let dx = state.mpm_dx;
    let domain_offset = state.domainOffset;

    let margin = 2.0 * dx;
    let min_x = domain_offset.x + margin;
    let max_x = domain_offset.x + f32(gridRes) * dx - margin;
    let min_y = domain_offset.y + margin;
    let max_y = domain_offset.y + f32(gridRes) * dx - margin;
    pt.pos.x = clamp(pt.pos.x, min_x, max_x);
    pt.pos.y = clamp(pt.pos.y, min_y, max_y);

    let base_x = clamp(i32(floor((pt.pos.x - domain_offset.x) * invDx - 0.5)), 0i, gridRes - 3);
    let base_y = clamp(i32(floor((pt.pos.y - domain_offset.y) * invDx - 0.5)), 0i, gridRes - 3);
    let fx = (pt.pos.x - domain_offset.x) * invDx - f32(base_x);
    let fy = (pt.pos.y - domain_offset.y) * invDx - f32(base_y);
    let wx = array<f32, 3>(0.5 * (1.5 - fx) * (1.5 - fx), 0.75 - (fx - 1.0) * (fx - 1.0), 0.5 * (fx - 0.5) * (fx - 0.5));
    let wy = array<f32, 3>(0.5 * (1.5 - fy) * (1.5 - fy), 0.75 - (fy - 1.0) * (fy - 1.0), 0.5 * (fy - 0.5) * (fy - 0.5));

    let J_clamp = clamp(pt.J, simulation.params.jMin, simulation.params.jMax);
    let compression = pow(J_clamp, -mat.gamma);
    var pressure = mat.bulkModulus * (compression - 1.0);
    if (mat.phase == MaterialPhase_gas) {
        // Przybliżenie gazu idealnego względem temperatury referencyjnej 20°C:
        // P ∝ T/V. Clamp chroni solver przed skrajnymi temperaturami reakcji, ale nadal
        // pozwala gazowi 700–1000°C wytworzyć kilkukrotnie większe nadciśnienie.
        let absolute_temp = max(pt.temp + 273.15, 1.0);
        let temperature_ratio = clamp(absolute_temp / 293.15, 0.25, 6.0);
        pressure = mat.bulkModulus * (temperature_ratio * compression - 1.0);
    }
    if (pressure < 0.0) {
        pressure *= mat.negativePressureScale;
    }
    
    pressure = clamp(pressure, -mat.bulkModulus, mat.bulkModulus * mat.pressureMultMax);
    // Bazowa ekspansja nadal zapewnia wypełnianie przestrzeni przy temperaturze pokojowej;
    // składnik temperaturowy powyżej dodaje nadciśnienie spalania bez tworzenia nowej masy.
    if (mat.phase == MaterialPhase_gas) {
        pressure += mat.bulkModulus * mat.gasExpansion;
    }
    // mass = density * restVolume; J skaluje aktualną objętość. Bez dzielenia przez
    // density cięższe materiały dostawały sztucznie większą objętość i stress.
    let volume = (pt.mass / max(mat.density, 1e-6)) * pt.J;
    let is_grain = mat.phase == MaterialPhase_solid;
    // Objętość szkieletu ziaren tej cząstki jako ułamek pola komórki (bez porów) — grain_solid w węźle.
    let grain_skeleton = select(0.0, (pt.mass / max(mat.density, 1e-6)) * (1.0 - mat.porosity) / (dx * dx), is_grain);
    let volDt = state.dt * 4.0 * invDx * invDx * volume;
    let stress00 = volDt * pressure;
    let stress11 = volDt * pressure;
    var shear00 = 0.0;
    var shear01 = 0.0;
    var shear10 = 0.0;
    var shear11 = 0.0;

    // Fixed-corotated deviatoric stress dla materiałów sypkich. Usuwamy z F
    // część objętościową (obsługiwaną osobno przez J/pressure), więc tensor
    // wnosi wyłącznie shear. Fluid/gas nie wchodzą w tę gałąźć.
    let shear_fraction = select(pt.solidFraction, 1.0, mat.phase == MaterialPhase_solid);
    let effective_shear = mat.shearModulus * shear_fraction;
    var effective_yield = mat.yieldStrength * shear_fraction;
    // Sypkie (Drucker–Prager): płyną, gdy ścinanie przekroczy tarcie × docisk — stąd kąt
    // zsypu niezależny od wielkości kupki. Stała granica (yieldStrength) sama dawała pastę:
    // mała → rozpływa się jak płyn, duża → stoi bryłą. yieldStrength zostaje jako kohezja,
    // mat.friction = tan φ (ta sama liczba co tarcie o ściany). Musi = mpmG2p.
    if (mat.phase == MaterialPhase_solid) {
        effective_yield += MPM_DP_NORM * mat.friction * max(pressure, 0.0);
    }
    if (effective_shear > 0.0) {
        let detF = pt.F0.x * pt.F1.y - pt.F0.y * pt.F1.x;
        let inv_sqrt_j = inverseSqrt(max(abs(detF), 1e-6));
        let f00 = pt.F0.x * inv_sqrt_j;
        let f01 = pt.F0.y * inv_sqrt_j;
        let f10 = pt.F1.x * inv_sqrt_j;
        let f11 = pt.F1.y * inv_sqrt_j;

        // Polar decomposition 2D: najbliższa rotacja R.
        let rx = f00 + f11;
        let ry = f10 - f01;
        let inv_r = inverseSqrt(max(rx * rx + ry * ry, 1e-8));
        let rc = rx * inv_r;
        let rs = ry * inv_r;
        let p00 = 2.0 * effective_shear * (f00 - rc);
        let p01 = 2.0 * effective_shear * (f01 + rs);
        let p10 = 2.0 * effective_shear * (f10 - rs);
        let p11 = 2.0 * effective_shear * (f11 - rc);

        var s00 = p00 * f00 + p01 * f01;
        var s01 = p00 * f10 + p01 * f11;
        var s10 = p10 * f00 + p11 * f01;
        var s11 = p10 * f10 + p11 * f11;
        let shear_norm = sqrt(s00*s00 + s01*s01 + s10*s10 + s11*s11);
        let yield_scale = select(1.0, effective_yield / max(shear_norm, 1e-6), shear_norm > effective_yield && effective_yield > 0.0);
        s00 *= yield_scale; s01 *= yield_scale; s10 *= yield_scale; s11 *= yield_scale;
        shear00 = -volDt * s00;
        shear01 = -volDt * s01;
        shear10 = -volDt * s10;
        shear11 = -volDt * s11;
    }

    // Lepkość Newtonowska płynów: τ = μ·(∇v + ∇vᵀ). Macierz APIC C (pt.C0/C1) ≈ ∇v (MLS-MPM),
    // więc lepkość jest niemal darmowa — wstrzykujemy ją do stressu jak shear. Niezależny lever
    // od `blend`: μ tłumi TYLKO deformację ścinającą (gęste płynięcie oleju/lawy), nie globalnie.
    // Clamp coefficientu do masy → explicit viscosity nie może odwrócić członu afinicznego
    // (stabilne bez limitu CFL na μ; przy nasyceniu = tłumienie krytyczne).
    if (mat.phase == MaterialPhase_fluid && mat.viscosity > 0.0) {
        let visc = min(volDt * 2.0 * mat.viscosity, pt.mass * 0.9);
        let d01 = 0.5 * (pt.C0.y + pt.C1.x);
        shear00 += -visc * pt.C0.x;
        shear11 += -visc * pt.C1.y;
        shear01 += -visc * d01;
        shear10 += -visc * d01;
    }

    for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
            let grid_idx = (base_y + j) * gridRes + (base_x + i);
            let weight = wx[i] * wy[j];
            let dpos_x = (f32(i) - fx) * dx;
            let dpos_y = (f32(j) - fy) * dx;
            let m = weight * pt.mass;
            let vx = weight * (pt.mass * pt.vel.x + (pt.mass*pt.C0.x + stress00 + shear00) * dpos_x + (pt.mass*pt.C0.y + shear01) * dpos_y);
            let vy = weight * (pt.mass * pt.vel.y + (pt.mass*pt.C1.x + shear10) * dpos_x + (pt.mass*pt.C1.y + stress11 + shear11) * dpos_y);
            let t_weighted = m * mat.specificHeat * pt.temp;

            let local_node =
                (u32(base_y + j) - tile_min_y) * tile_width +
                (u32(base_x + i) - tile_min_x);
            if (reduce_in_workgroup) {
                if (mat.phase == MaterialPhase_gas) {
                    atomicAddF32Workgroup(&p2g_gas_mass[local_node], m);
                    atomicAddF32Workgroup(&p2g_gas_vel_x[local_node], vx);
                    atomicAddF32Workgroup(&p2g_gas_vel_y[local_node], vy);
                } else {
                    let fm = bitcast<u32>(i32(round(m * MPM_GRID_FP_SCALE)));
                    let fvx = bitcast<u32>(i32(round(vx * MPM_GRID_FP_SCALE)));
                    let fvy = bitcast<u32>(i32(round(vy * MPM_GRID_FP_SCALE)));
                    if (is_grain) {
                        atomicAdd(&p2g_grain_mass[local_node], fm);
                        atomicAdd(&p2g_grain_vel_x[local_node], fvx);
                        atomicAdd(&p2g_grain_vel_y[local_node], fvy);
                        atomicAdd(&p2g_grain_solid[local_node], bitcast<u32>(i32(round(weight * grain_skeleton * MPM_GRID_FP_SCALE))));
                    } else {
                        atomicAdd(&p2g_fluid_mass[local_node], fm);
                        atomicAdd(&p2g_fluid_vel_x[local_node], fvx);
                        atomicAdd(&p2g_fluid_vel_y[local_node], fvy);
                    }
                }
                atomicAddF32Workgroup(&p2g_temp[local_node], t_weighted);
                atomicAddF32Workgroup(&p2g_heat_capacity[local_node], m * mat.specificHeat);
                if (pt.material == MpmType_steam) {
                    atomicAddF32Workgroup(&p2g_steam[local_node], m);
                } else if (pt.material == MpmType_oxygen) {
                    atomicAddF32Workgroup(&p2g_oxygen[local_node], m);
                } else if (pt.material == MpmType_methane) {
                    atomicAddF32Workgroup(&p2g_methane[local_node], m);
                } else if (pt.material == MpmType_co) {
                    atomicAddF32Workgroup(&p2g_co[local_node], m);
                } else if (pt.material == MpmType_water) {
                    atomicAddF32Workgroup(&p2g_water[local_node], m);
                    atomicAddF32Workgroup(&p2g_water_n[local_node], weight);
                } else if (pt.material == MpmType_saltgrain) {
                    atomicAddF32Workgroup(&p2g_saltgrain[local_node], weight);
                } else if (pt.material == MpmType_acid) {
                    atomicAddF32Workgroup(&p2g_acid[local_node], weight);
                }
                if (is_grain) { atomicAddF32Workgroup(&p2g_debris[local_node], weight); }
                if (pt.stuck != 0u) { atomicAddF32Workgroup(&p2g_stuck[local_node], weight); }
            } else {
                if (mat.phase == MaterialPhase_gas) {
                    atomicAddF32(&mpm_grid[grid_idx].gas_mass, m);
                    atomicAddF32(&mpm_grid[grid_idx].gas_velX, vx);
                    atomicAddF32(&mpm_grid[grid_idx].gas_velY, vy);
                } else {
                    if (is_grain) {
                        atomicAddGridFixed(&mpm_grid[grid_idx].grain_mass, m);
                        atomicAddGridFixed(&mpm_grid[grid_idx].grain_velX, vx);
                        atomicAddGridFixed(&mpm_grid[grid_idx].grain_velY, vy);
                        atomicAddGridFixed(&mpm_grid[grid_idx].grain_solid, weight * grain_skeleton);
                    } else {
                        atomicAddGridFixed(&mpm_grid[grid_idx].fluid_mass, m);
                        atomicAddGridFixed(&mpm_grid[grid_idx].fluid_velX, vx);
                        atomicAddGridFixed(&mpm_grid[grid_idx].fluid_velY, vy);
                    }
                }
                atomicAddF32(&mpm_grid[grid_idx].temp, t_weighted);
                atomicAddF32(&mpm_grid[grid_idx].heat_capacity, m * mat.specificHeat);
                if (pt.material == MpmType_steam) {
                    atomicAddF32(&mpm_grid[grid_idx].steam, m);
                } else if (pt.material == MpmType_oxygen) {
                    atomicAddF32(&mpm_grid[grid_idx].oxygen, m);
                } else if (pt.material == MpmType_methane) {
                    atomicAddF32(&mpm_grid[grid_idx].methane, m);
                } else if (pt.material == MpmType_co) {
                    // Dym (z parą) dusi ogień — G2P, mpmSmotherDensity.
                    atomicAddF32(&mpm_grid[grid_idx].co, m);
                } else if (pt.material == MpmType_water) {
                    // Mokre paliwo nie płonie — G2P, mpmQuenchWater.
                    atomicAddF32(&mpm_grid[grid_idx].water, m);
                    atomicAddF32(&mpm_grid[grid_idx].water_n, weight);
                } else if (pt.material == MpmType_saltgrain) {
                    // Woda przy soli rozpuszcza ją — G2P, mpmDissolveRate (pary sąsiadów: wagi, nie masy).
                    atomicAddF32(&mpm_grid[grid_idx].saltgrain, weight);
                } else if (pt.material == MpmType_acid) {
                    // Kwas żre gruz — G2P, mpmAcidRate (pary sąsiadów kwas–ziarno).
                    atomicAddF32(&mpm_grid[grid_idx].acid, weight);
                }
                if (is_grain) { atomicAddF32(&mpm_grid[grid_idx].debris, weight); }
                // Związane — lepkie przy nich wiąże się w G2P (mpmStickNeighbors).
                if (pt.stuck != 0u) { atomicAddF32(&mpm_grid[grid_idx].stuck, weight); }
            }
        }
    }
    // Najgorętsza cząstka przy węźle (MpmGridNode.temp_max) — od niej reakcje zapalają sąsiadów.
    // Tylko gorące i tylko do najbliższego węzła: jeden atomic na rzadką cząstkę, zasięg zapłonu
    // ~1.5 komórki (G2P bierze maksimum z 3×3).
    if (simulation.params.enableReactions != 0u && pt.temp > REACTION_HOT_TEMP) {
        atomicMax(&mpm_grid[(base_y + 1) * gridRes + (base_x + 1)].temp_max, bitcast<u32>(pt.temp));
    }
    mpm_particles[p] = pack_mpm_particle(pt);
    }

    workgroupBarrier();
    if (reduce_in_workgroup) {
        let tile_nodes = tile_width * tile_height;
        for (var local_node = local_i; local_node < tile_nodes; local_node += 64u) {
            let node_x = i32(tile_min_x + local_node % tile_width);
            let node_y = i32(tile_min_y + local_node / tile_width);
            let grid_idx = node_y * i32(state.mpmGridRes) + node_x;
            atomicAdd(&mpm_grid[grid_idx].fluid_mass, atomicLoad(&p2g_fluid_mass[local_node]));
            atomicAdd(&mpm_grid[grid_idx].fluid_velX, atomicLoad(&p2g_fluid_vel_x[local_node]));
            atomicAdd(&mpm_grid[grid_idx].fluid_velY, atomicLoad(&p2g_fluid_vel_y[local_node]));
            atomicAdd(&mpm_grid[grid_idx].grain_mass, atomicLoad(&p2g_grain_mass[local_node]));
            atomicAdd(&mpm_grid[grid_idx].grain_velX, atomicLoad(&p2g_grain_vel_x[local_node]));
            atomicAdd(&mpm_grid[grid_idx].grain_velY, atomicLoad(&p2g_grain_vel_y[local_node]));
            atomicAdd(&mpm_grid[grid_idx].grain_solid, atomicLoad(&p2g_grain_solid[local_node]));
            atomicAddF32(&mpm_grid[grid_idx].gas_mass, bitcast<f32>(atomicLoad(&p2g_gas_mass[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].gas_velX, bitcast<f32>(atomicLoad(&p2g_gas_vel_x[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].gas_velY, bitcast<f32>(atomicLoad(&p2g_gas_vel_y[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].temp, bitcast<f32>(atomicLoad(&p2g_temp[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].heat_capacity, bitcast<f32>(atomicLoad(&p2g_heat_capacity[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].steam, bitcast<f32>(atomicLoad(&p2g_steam[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].oxygen, bitcast<f32>(atomicLoad(&p2g_oxygen[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].methane, bitcast<f32>(atomicLoad(&p2g_methane[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].co, bitcast<f32>(atomicLoad(&p2g_co[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].water, bitcast<f32>(atomicLoad(&p2g_water[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].saltgrain, bitcast<f32>(atomicLoad(&p2g_saltgrain[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].water_n, bitcast<f32>(atomicLoad(&p2g_water_n[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].acid, bitcast<f32>(atomicLoad(&p2g_acid[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].debris, bitcast<f32>(atomicLoad(&p2g_debris[local_node])));
            atomicAddF32(&mpm_grid[grid_idx].stuck, bitcast<f32>(atomicLoad(&p2g_stuck[local_node])));
        }
    }
}
