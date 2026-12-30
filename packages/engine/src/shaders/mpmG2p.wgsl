// Od tej temperatury (°C) gaz gaśnie przez promieniowanie (mpmFlameCooling).
const FLAME_COOL_FROM: f32 = 200.0;
// Najmniejszy ułamek pola komórki, jaki ciecz ma do dyspozycji w porach sypkiego (kotwica gęstości w G2P).
// Ciecz w kupce nie dostaje mniej, żeby pomiar gęstości nie rósł do nieskończoności w gęsto upakowanych węzłach.
const POROUS_MIN: f32 = 0.1;

// Zwraca (temperature, solidFraction) po doprowadzeniu próbki do temperatury target.
// Entalpia względem ciekłej fazy w punkcie zamarzania:
// H = cp * (T - Tf) - L * solidFraction.
fn apply_freezing_enthalpy(temp: f32, solid_fraction: f32, target_temp: f32, cp: f32, latent_heat: f32, freezing_point: f32) -> vec2<f32> {
    let safe_cp = max(cp, 1e-6);
    let safe_latent = max(latent_heat, 1e-6);
    let current_h = safe_cp * (temp - freezing_point) - safe_latent * clamp(solid_fraction, 0.0, 1.0);
    let heat_delta = safe_cp * (target_temp - temp);
    let next_h = current_h + heat_delta;
    if (next_h > 0.0) {
        return vec2<f32>(freezing_point + next_h / safe_cp, 0.0);
    }
    if (next_h < -safe_latent) {
        return vec2<f32>(freezing_point + (next_h + safe_latent) / safe_cp, 1.0);
    }
    return vec2<f32>(freezing_point, clamp(-next_h / safe_latent, 0.0, 1.0));
}

// Najbliższa krawędź brzegowa XPBD w zasięgu skin od punktu: odległość od jej powierzchni (skin —
// brak), normalna od krawędzi i prędkość krawędzi w tym miejscu.
struct MpmEdgeHit { d: f32, n: vec2<f32>, v: vec2<f32> }

fn nearest_mpm_edge(pos: vec2<f32>, skin: f32, dx: f32, dt: f32) -> MpmEdgeHit {
    var edge_d = skin;
    var edge_n = vec2<f32>(0.0);
    var edge_v = vec2<f32>(0.0);
    // Środek krawędzi długości do ~3 wu w zasięgu skin: przy cellSize=1.6 daje ~3×3 zamiast 5×5.
    let scanR = vec2<f32>(skin + 2.0);
    let cMin = getCellIDClamp(pos - scanR);
    let cMax = getCellIDClamp(pos + scanR);
    let minEdgeR = MPM_EDGE_MIN_RADIUS_CELLS * dx;
    for (var cy = cMin.y; cy <= cMax.y; cy++) {
        for (var cx = cMin.x; cx <= cMax.x; cx++) {
            let ncell = gridCellKey(vec2<u32>(cx, cy));
            let range = spatials_constraint_grid(ncell);
            if (range == 0u) { continue; }
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let raw_constraint = constraints[spatials_constraint_next(item)];
                if (get_constraint_tag(raw_constraint) != ConstraintTag_DistanceConstraint) { continue; }
                let edge = unpack_constraint_as_distance_constraint(raw_constraint);
                if (edge.isBoundary == 0u || edge.collidesWithMpm == 0u) { continue; }
                let idx_a = u32(edge.idxA);
                let idx_b = u32(edge.idxB);
                let pa = unpack_particle(particles[idx_a]);
                let pb = unpack_particle(particles[idx_b]);
                let reach = edge_d + max(max(pa.radius, pb.radius), minEdgeR);
                let eMin = min(pa.pos, pb.pos);
                let eMax = max(pa.pos, pb.pos);
                if (pos.x < eMin.x - reach || pos.x > eMax.x + reach ||
                    pos.y < eMin.y - reach || pos.y > eMax.y + reach) { continue; }
                let ab = pb.pos - pa.pos;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-8) { continue; }
                let edge_t = clamp(dot(pos - pa.pos, ab) / ab_len_sq, 0.0, 1.0);
                let delta = pos - mix(pa.pos, pb.pos, edge_t);
                let delta_len = length(delta);
                let edge_radius = max(mix(pa.radius, pb.radius, edge_t), minEdgeR);
                let d = delta_len - edge_radius;
                if (d >= edge_d || delta_len < 1e-6) { continue; }
                edge_d = d;
                edge_n = delta / delta_len;
                let vel_a = select((pa.pos - pa.prevPos) / max(dt, 1e-6), vec2<f32>(0.0), getInvMass(idx_a) == 0.0);
                let vel_b = select((pb.pos - pb.prevPos) / max(dt, 1e-6), vec2<f32>(0.0), getInvMass(idx_b) == 0.0);
                edge_v = mix(vel_a, vel_b, edge_t);
            }
        }
    }
    return MpmEdgeHit(edge_d, edge_n, edge_v);
}

@compute @workgroup_size(64)
fn mpmG2p(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let sorted_i = id.x; if (sorted_i >= arrayLength(&mpm_particles)) { return; }
    if (spatial_sort_keys(sorted_i) == 0xffffffffu) { return; }
    let p = spatial_sort_values(sorted_i);
    var pt = unpack_mpm_particle(mpm_particles[p]); if (pt.mass <= 0.0) { return; }
    let mat = simulation_materials(min(pt.material, SIMULATION_MATERIALS_LEN - 1u));
    let gridRes = i32(state.mpmGridRes);
    let invDx = state.mpm_invDx;
    let dx = state.mpm_dx;
    let domain_offset = state.domainOffset;

    let mpmRadius = pt.radius * sqrt(max(pt.J, 0.0));
    // Ściany świata dla MPM: odsunięta płaszczyzna (mpm_wall_bounds), spójnie z grid solve.
    let wall = mpm_wall_bounds(state.worldBounds, dx);
    let b_min_x = wall.x + mpmRadius;
    let b_max_x = wall.z - mpmRadius;
    let b_min_y = wall.y + mpmRadius;
    let b_max_y = wall.w - mpmRadius;

    // Na wejściu tylko do pół promienia: clamp na końcu kroku stawia cząstkę na losowym ułamku
    // promienia (mpm_landing), a ten tutaj zebrałby je z powrotem na jednej linii.
    let half_r = 0.5 * mpmRadius;
    pt.pos.x = clamp(pt.pos.x, wall.x + half_r, wall.z - half_r);
    pt.pos.y = clamp(pt.pos.y, wall.y + half_r, wall.w - half_r);
    // Początek toru dla CCD (solveMpmXpbdCollisions), zanim cokolwiek niżej ruszy cząstkę.
    spatial_sort_set_mpmStart(2u * p, pt.pos.x);
    spatial_sort_set_mpmStart(2u * p + 1u, pt.pos.y);

    let base_x = clamp(i32(floor((pt.pos.x - domain_offset.x) * invDx - 0.5)), 0i, gridRes - 3);
    let base_y = clamp(i32(floor((pt.pos.y - domain_offset.y) * invDx - 0.5)), 0i, gridRes - 3);
    let fx = (pt.pos.x - domain_offset.x) * invDx - f32(base_x);
    let fy = (pt.pos.y - domain_offset.y) * invDx - f32(base_y);
    let wx = array<f32, 3>(0.5 * (1.5 - fx) * (1.5 - fx), 0.75 - (fx - 1.0) * (fx - 1.0), 0.5 * (fx - 0.5) * (fx - 0.5));
    let wy = array<f32, 3>(0.5 * (1.5 - fy) * (1.5 - fy), 0.75 - (fy - 1.0) * (fy - 1.0), 0.5 * (fy - 0.5) * (fy - 0.5));
    let dwx = array<f32, 3>(fx - 1.5, -2.0 * (fx - 1.0), fx - 0.5);
    let dwy = array<f32, 3>(fy - 1.5, -2.0 * (fy - 1.0), fy - 0.5);

    let is_gas = mat.phase == MaterialPhase_gas;
    let is_grain = mat.phase == MaterialPhase_solid;
    let is_fluid = mat.phase == MaterialPhase_fluid;
    let check_stuck = mat.sticky != 0u && pt.stuck == 0u;

    var new_vx = 0.0; var new_vy = 0.0;
    var new_temp = 0.0;
    var local_stuck_n = 0.0;
    // Zebrane z jądra 3×3: ciecz i sypkie osobno oraz ich suma (local_heavy_*), objętość szkieletu ziaren.
    var local_fluid_mass = 0.0;
    var local_grain_mass = 0.0;
    var local_grain_solid = 0.0;
    var local_heavy_mass = 0.0;
    var local_heavy_gradient = vec2<f32>(0.0);
    var local_fluid_gradient = vec2<f32>(0.0);
    var c00 = 0.0; var c01 = 0.0; var c10 = 0.0; var c11 = 0.0;

    for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
            let weight = wx[i] * wy[j];
            let grid_idx = (base_y + j) * gridRes + (base_x + i);
            let dweight = vec2<f32>(dwx[i] * wy[j], wx[i] * dwy[j]) * invDx;

            let m_fluid = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].fluid_mass));
            let m_grain = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].grain_mass));
            let m_gas = fromGridFixed(atomicLoad(&mpm_grid[grid_idx].gas_mass));
            let m_heavy = m_fluid + m_grain;
            let m_total = m_heavy + m_gas;
            local_fluid_mass += weight * m_fluid;
            local_grain_mass += weight * m_grain;
            if (is_fluid && m_grain > 0.0) {
                local_grain_solid += weight * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].grain_solid));
            }
            local_heavy_mass += weight * m_heavy;
            if (is_gas) { local_heavy_gradient += dweight * m_heavy; }
            if (is_fluid) { local_fluid_gradient += dweight * m_fluid; }

            // Cząstka zbiera prędkość i C tylko ze swojej fazy.
            var m_phase = m_fluid;
            var phase_momentum = vec2<f32>(0.0);
            if (is_gas) {
                m_phase = m_gas;
                phase_momentum = vec2<f32>(bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].gas_velX)), bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].gas_velY)));
            } else if (is_grain) {
                m_phase = m_grain;
                phase_momentum = vec2<f32>(bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].grain_velX)), bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].grain_velY)));
            } else {
                phase_momentum = vec2<f32>(bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].fluid_velX)), bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].fluid_velY)));
            }
            let gv = select(vec2<f32>(0.0), phase_momentum / max(m_phase, 1e-6), m_phase > 1e-6);
            let gvx = gv.x;
            let gvy = gv.y;

            if (m_phase > 1e-6) {
                new_vx += weight * gvx; new_vy += weight * gvy;
                let w_inv_dx = weight * 4.0 * invDx;
                c00 += w_inv_dx * gvx * (f32(i) - fx);
                c01 += w_inv_dx * gvx * (f32(j) - fy);
                c10 += w_inv_dx * gvy * (f32(i) - fx);
                c11 += w_inv_dx * gvy * (f32(j) - fy);
            }
            if (m_total > 1e-6) {
                new_temp += weight * bitcast<f32>(atomicLoad(&mpm_grid[grid_idx].temp_next));
            }
            if (check_stuck) {
                local_stuck_n += weight * fromGridFixed(atomicLoad(&mpm_grid[grid_idx].stuck));
            }
        }
    }

    var blend = mat.blend;
    let old_vel = pt.vel;
    pt.vel = vec2<f32>(new_vx, new_vy);
    // Rzadkie sypkie — ziarna bez kontaktu z innymi — lecą balistycznie zamiast brać prędkość
    // z siatki. Siatka rozmazuje masę cząstki na ~1.5 komórki, więc pojedyncze ziarna „czuły się"
    // z daleka: wisiały na poduszce nad ziemią i jedno na drugim z odstępem rzędu jądra, jakby
    // miały ciśnienie. Upakowanie (masa z jądra 3×3 / pole komórki · gęstość) samotnego ziarna to
    // ~0.03, pełnej kupki ~1. Balistyczne ziarno nie ma też afinicznego C (ani zmian F i J z pola
    // siatki); na krawędzi łapie je CCD w solveMpmXpbdCollisions z tarciem materiału. Test 5.30.
    if (mat.phase == MaterialPhase_solid && mat.friction > 0.0) {
        let packing = local_heavy_mass / (dx * dx * max(mat.density, 1e-6));
        let keep = smoothstep(SPARSE_GRAIN_LO, SPARSE_GRAIN_HI, packing);
        pt.vel = mix(old_vel, pt.vel, keep);
        c00 *= keep; c01 *= keep; c10 *= keep; c11 *= keep;
    }
    // Rzadki płyn — samotne krople — tak samo (mpmSparseFluid): siatka rozmazuje kroplę na ~1.5
    // komórki i ciśnienie z gęstości trzymało ją na poduszce nad taflą i nad ziemią.
    let sparse_fluid = simulation_params_mpmSparseFluid();
    var fluid_ballistic = 0.0;
    if (mat.phase == MaterialPhase_fluid && sparse_fluid > 0.0) {
        let packing = local_heavy_mass / (dx * dx * max(mat.density, 1e-6));
        let keep = smoothstep(sparse_fluid * 0.4, sparse_fluid, packing);
        fluid_ballistic = 1.0 - keep;
        pt.vel = mix(old_vel, pt.vel, keep);
        c00 *= keep; c01 *= keep; c10 *= keep; c11 *= keep;
    }

    // Gaz i faza ciężka mają osobne kanały prędkości na gridzie, ale mogą zajmować
    // te same nody. Traktujemy lokalną masę heavy jako miękką barierę: usuwamy
    // gazowi wyłącznie składową prędkości skierowaną w stronę rosnącej koncentracji
    // heavy. Nie wypychamy gazu, który już znalazł się wewnątrz, ani nie dodajemy
    // odbicia. Smoothstep zapobiega migotaniu kontaktu na ogonie kernela 3x3.
    if (is_gas) {
        let heavy_gradient_length = length(local_heavy_gradient);
        let heavy_occupancy = clamp(local_heavy_mass / max(dx * dx, 1e-6), 0.0, 1.0);
        let blocking = smoothstep(0.1, 0.5, heavy_occupancy);
        if (heavy_gradient_length > 1e-8 && blocking > 0.0) {
            let into_heavy = local_heavy_gradient / heavy_gradient_length;
            let inward_speed = dot(pt.vel, into_heavy);
            if (inward_speed > 0.0) {
                pt.vel -= into_heavy * (inward_speed * blocking);
            }
        }
    }

    var thermal_target = mix(pt.temp, new_temp, clamp(state.dt * mat.conductivity * 10.0, 0.0, 1.0));
    // Stygnięcie do otoczenia (prawo Newtona). Bez niego ciepło tylko krąży między cząstkami
    // i bryłami — para zamknięta w jaskini trzymała 150 °C bez końca i nigdy się nie skraplała.
    // Tempo / (ρ·c): lekka para traci ciepło szybciej niż woda. Przed przemianą fazy, żeby woda
    // stygnąca poniżej zera zamarzała z ciepłem utajonym.
    let ambient_rate = simulation_params_mpmAmbientCooling() / max(mat.density * mat.specificHeat, 1e-3);
    if (ambient_rate > 0.0) {
        thermal_target = mix(thermal_target, simulation_params_mpmAmbientTemp(), 1.0 - exp(-ambient_rate * state.dt));
    }
    // Płomień gaśnie (mpmFlameCooling): gaz gorętszy niż FLAME_COOL_FROM traci ciepło jak przez
    // promieniowanie, ∝ (T⁴ − T_od⁴) w kelwinach/1000. Gazowi J wraca do 1, więc gorący rozpycha się,
    // póki jest gorący — produkty spalania (~1600°) stygły sekundami i rozlatywały się na pół świata.
    // Poniżej progu nic (para z maszyny ~160° stygnie jak dotąd).
    if (is_gas && simulation_params_mpmFlameCooling() > 0.0 && thermal_target > FLAME_COOL_FROM) {
        let t = (thermal_target + 273.15) / 1000.0;
        let t0 = (FLAME_COOL_FROM + 273.15) / 1000.0;
        let loss = simulation_params_mpmFlameCooling() * (t * t * t * t - t0 * t0 * t0 * t0) * state.dt;
        thermal_target = max(thermal_target - loss, FLAME_COOL_FROM);
    }
    if (pt.material == MpmType_water && mat.latentHeat > 0.0) {
        let phase_state = apply_freezing_enthalpy(pt.temp, pt.solidFraction, thermal_target, mat.specificHeat, mat.latentHeat, 0.0);
        pt.temp = phase_state.x;
        pt.solidFraction = phase_state.y;
    } else {
        pt.temp = thermal_target;
        pt.solidFraction = 0.0;
    }

    pt.C0 = vec2<f32>(c00 * blend, c01 * blend);
    pt.C1 = vec2<f32>(c10 * blend, c11 * blend);

    // Particle shifting dla cieczy: dyfuzja w dół gradientu gęstości zmienia wyłącznie
    // pozycję próbek, nie ich prędkość. Clamp ogranicza przesunięcie do części komórki na sekundę.
    if (mat.phase == MaterialPhase_fluid && pt.solidFraction < 0.999 && simulation_params_mpmFluidDiffusion() > 0.0) {
        let gradient_length = length(local_fluid_gradient);
        if (gradient_length > 1e-8 && local_fluid_mass > 1e-8) {
            let relative_gradient = clamp(gradient_length * dx / local_fluid_mass, 0.0, 1.0);
            let shift = simulation_params_mpmFluidDiffusion() * (1.0 - pt.solidFraction) * dx * state.dt * relative_gradient;
            pt.pos -= (local_fluid_gradient / gradient_length) * shift;
        }
    }

    let shear_fraction = select(pt.solidFraction, 1.0, mat.phase == MaterialPhase_solid);
    if (mat.phase == MaterialPhase_solid || shear_fraction > 1e-4) {
        // F <- (I + dt*C)F.
        let a00 = 1.0 + clamp(state.dt * c00, -0.25, 0.25);
        let a01 = clamp(state.dt * c01, -0.25, 0.25);
        let a10 = clamp(state.dt * c10, -0.25, 0.25);
        let a11 = 1.0 + clamp(state.dt * c11, -0.25, 0.25);
        let nf00 = a00 * pt.F0.x + a01 * pt.F1.x;
        let nf01 = a00 * pt.F0.y + a01 * pt.F1.y;
        let nf10 = a10 * pt.F0.x + a11 * pt.F1.x;
        let nf11 = a10 * pt.F0.y + a11 * pt.F1.y;

        // Projekcja plastyczna części deviatoric; zachowuje det(F), bo kompresję
        // prowadzi osobny skalar J. Po przekroczeniu yield nadmiar shear staje się flow.
        let detF = nf00 * nf11 - nf01 * nf10;
        let inv_sqrt_j = inverseSqrt(max(abs(detF), 1e-6));
        let f00 = nf00 * inv_sqrt_j;
        let f01 = nf01 * inv_sqrt_j;
        let f10 = nf10 * inv_sqrt_j;
        let f11 = nf11 * inv_sqrt_j;
        let rx = f00 + f11;
        let ry = f10 - f01;
        let inv_r = inverseSqrt(max(rx * rx + ry * ry, 1e-8));
        let rc = rx * inv_r;
        let rs = ry * inv_r;
        let e00 = f00 - rc;
        let e01 = f01 + rs;
        let e10 = f10 - rs;
        let e11 = f11 - rc;
        let strain_norm = sqrt(e00*e00 + e01*e01 + e10*e10 + e11*e11);
        let effective_shear = mat.shearModulus * shear_fraction;
        var effective_yield = mat.yieldStrength * shear_fraction;
        // Ta sama granica Druckera–Pragera co w mpmP2g (docisk z tego samego J).
        if (mat.phase == MaterialPhase_solid) {
            let pressure = mpm_tait_pressure(mat.bulkModulus, mat.gamma, mat.negativePressureScale,
                mat.pressureMultMax, pt.J, simulation_params_jMin(), simulation_params_jMax());
            effective_yield += MPM_DP_NORM * mat.friction * max(pressure, 0.0);
        }
        let yield_strain = effective_yield / max(2.0 * effective_shear, 1e-6);
        let projected_scale = select(1.0, yield_strain / max(strain_norm, 1e-6), strain_norm > yield_strain && yield_strain > 0.0);
        let flow = clamp(mat.plasticFlow, 0.0, 1.0);
        let scale = mix(1.0, projected_scale, flow);
        // F jest izochoryczne; determinant/objętość przechowuje osobno pt.J.
        pt.F0 = vec2<f32>(rc + e00 * scale, -rs + e01 * scale);
        pt.F1 = vec2<f32>(rs + e10 * scale, rc + e11 * scale);
    } else if (mat.phase == MaterialPhase_fluid) {
        // Po stopieniu wygaszamy pamięć naprężeń lodu, aby ponownie płynna woda nie
        // zamarzała później z odziedziczoną deformacją.
        let reset = clamp(state.dt * 5.0, 0.0, 1.0);
        pt.F0 = mix(pt.F0, vec2<f32>(1.0, 0.0), reset);
        pt.F1 = mix(pt.F1, vec2<f32>(0.0, 1.0), reset);
    }
    // Tarcie Coulomba o ściany świata. Grid solve robi przy nich tylko poślizg (zeruje
    // składową normalną), a tarcie dostają wyłącznie krawędzie XPBD (solveMpmXpbdCollisions).
    // W toyu podłogą jest ściana świata, więc sypkie leżały „na lodzie": podstawa kupki
    // uciekała na boki i żaden kąt zsypu nie mógł się utrzymać. Nacisk z lokalnego ciśnienia
    // (warstwa przy ścianie niesie ciężar słupa nad sobą): τ = μ·p działa na warstwę grubości
    // dx → Δv_t = μ·p·dt/(ρ·dx). μ = mat.friction, więc woda (0) i gazy ślizgają się jak dotąd.
    if (mat.friction > 0.0 && !is_gas) {
        // Pas warstwy kontaktowej: grid zatrzymuje MPM 2 komórki od płaszczyzny ściany
        // (skórka w mpmGridSolve), plus pół komórki i promień ziarna. Szerszy pas hamowałby
        // kilka warstw naraz, czyli tarcie mocniejsze niż μ.
        let skin = 2.5 * dx + mpmRadius;
        let p_wall = max(mpm_tait_pressure(mat.bulkModulus, mat.gamma, mat.negativePressureScale,
            mat.pressureMultMax, pt.J, simulation_params_jMin(), simulation_params_jMax()), 0.0);
        let dv = mat.friction * p_wall * state.dt / max(mat.density * dx, 1e-6);
        // Podłoga/sufit hamują ruch w x, ściany boczne w y.
        if (pt.pos.y - wall.y < skin || wall.w - pt.pos.y < skin) {
            pt.vel.x = sign(pt.vel.x) * max(abs(pt.vel.x) - dv, 0.0);
        }
        if (pt.pos.x - wall.x < skin || wall.z - pt.pos.x < skin) {
            pt.vel.y = sign(pt.vel.y) * max(abs(pt.vel.y) - dv, 0.0);
        }
        // To samo przy krawędziach XPBD (teren, bryły). Grid solve też robi przy nich tylko
        // poślizg, a kontakt cząstki z krawędzią (solveMpmXpbdCollisions, tam jest tarcie)
        // prawie nie zachodzi — siatka trzyma MPM ~komórkę od krawędzi. Żwir wysypany na teren
        // rozlewał się w placek jak woda. Najbliższa krawędź w pasie kontaktowym (skórka gridu
        // przy krawędzi to 1 komórka) hamuje prędkość styczną WZGLĘDEM niej. Test 5.28.
        let edge_skin = 1.5 * dx + mpmRadius;
        let near_edge = nearest_mpm_edge(pt.pos, edge_skin, dx, state.dt);
        let edge_d = near_edge.d;
        let edge_n = near_edge.n;
        let edge_v = near_edge.v;
        if (edge_d < edge_skin) {
            var rel = pt.vel - edge_v;
            let vn = dot(rel, edge_n);
            var dvt = dv;
            // Ziarno tuż przy krawędzi nie wjeżdża w nią. Balistyczne (rzadkie) nie ma poduszki
            // siatki: przecinało linię krawędzi, a CCD wypychało je impulsem od pełnego promienia
            // kontaktu, którego siatka już nie kasowała — wylatywało w górę. Samotne ziarno nie ma
            // też ciśnienia kupki, więc tarcie Coulomba bierze z impulsu normalnego.
            if (vn < 0.0 && edge_d < mpmRadius + 0.1 * dx) {
                pt.vel -= edge_n * vn;
                rel = pt.vel - edge_v;
                dvt = max(dvt, mat.friction * -vn);
            }
            let tangent = rel - dot(rel, edge_n) * edge_n;
            let tangent_speed = length(tangent);
            if (tangent_speed > 1e-6) {
                pt.vel -= tangent * (min(tangent_speed, dvt) / tangent_speed);
            }
        }
        // I przy koliderach (Physics.setColliders). Grid solve robi przy nich tylko poślizg (ten sam
        // odstęp pół komórki co przy ścianach świata, więc ten sam pas), a kontakt cząstki z koliderem
        // (solveMpmXpbdCollisions, tam jest tarcie) prawie nie zachodzi. Sypkie na koliderze leżały na
        // lodzie: kupka rozlewała się w placek, a w redecathlonie cała piaskownica (dół z koliderów
        // wypełniony żwirem) odjeżdżała po lądowaniu zawodnika o ~40 cm. μ jak w kontakcie cząstki:
        // materiał × kolider; prędkość styczna względem kolidera (przypięty jedzie z bryłą). Najbliższy
        // kolider w pasie — w narożniku dna i ściany dołu hamuje ten, do którego ziarno jest bliżej.
        // Testy 5.28b, 5.28c.
        var col_d = skin;
        var col_n = vec2<f32>(0.0, 1.0);
        var col_v = vec2<f32>(0.0);
        var col_mu = 0.0;
        let col_count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
        for (var k = 0u; k < col_count; k++) {
            let c = colliderPlaced(simulation_colliders(k));
            if (c.enabled == 0u || colliderPassesMpm(c, pt.material) || c.friction <= 0.0) { continue; }
            var d = 0.0;
            var n = vec2<f32>(0.0, 1.0);
            if (c.oneWay != 0u) {
                // Półka: tylko ziarna nad nią, w jej zakresie.
                let shelf = colliderShelf(c, pt.pos, 0.0);
                if (shelf.y == 0.0 || shelf.x < 0.0) { continue; }
                d = shelf.x;
                n = rotate(vec2<f32>(0.0, 1.0), c.rotation);
            } else {
                let s = colliderSdf(c, pt.pos);
                d = max(s.x, 0.0);
                n = s.yz;
            }
            if (d < col_d) {
                col_d = d;
                col_n = n;
                col_v = colliderVelocity(c, pt.pos, state.dt);
                col_mu = mat.friction * c.friction;
            }
        }
        if (col_mu > 0.0) {
            let rel = pt.vel - col_v;
            let tangent = rel - dot(rel, col_n) * col_n;
            let tangent_speed = length(tangent);
            let dvc = col_mu * p_wall * state.dt / max(mat.density * dx, 1e-6);
            if (tangent_speed > 1e-6) {
                pt.vel -= tangent * (min(tangent_speed, dvc) / tangent_speed);
            }
        }
    }
    // Limit prędkości materiału (MpmMaterial.maxSpeed, 0 = bez) — przed adwekcją i przed kontaktem
    // z krawędzią poniżej, który liczy dozwolony ruch z już przyciętej prędkości.
    if (mat.maxSpeed > 0.0) {
        let speed = length(pt.vel);
        if (speed > mat.maxSpeed) { pt.vel *= mat.maxSpeed / speed; }
    }
    // Balistyczna kropla nie ma poduszki siatki — jak rzadkie ziarno: przy krawędzi traci prędkość
    // w jej głąb, zanim w nią wjedzie (najwyżej do skraju promienia kontaktu w tym kroku). Inaczej
    // przecinała linię kontaktu, a CCD w solveMpmXpbdCollisions wypychało ją impulsem od pełnego
    // promienia — kropla podskakiwała.
    if (fluid_ballistic > 0.0) {
        let e = nearest_mpm_edge(pt.pos, mpmRadius + 1.5 * dx, dx, state.dt);
        if (e.d < mpmRadius + 1.5 * dx) {
            let vn = dot(pt.vel - e.v, e.n);
            let allowed = max(e.d - mpmRadius - 0.05 * dx, 0.0) / max(state.dt, 1e-6);
            if (vn < -allowed) { pt.vel -= e.n * (vn + allowed); }
        }
    }
    // Lepkie (pianka): przy związanych sąsiadach wiąże się samo — narasta od ściany. Związana stoi:
    // bez prędkości i pola afinicznego (F i J też stoją), więc adwekcja jej nie rusza.
    let stick_speed = simulation_params_mpmStickSpeed();
    let slow = stick_speed <= 0.0 || dot(pt.vel, pt.vel) < stick_speed * stick_speed;
    if (mat.sticky != 0u && pt.stuck == 0u && slow && local_stuck_n > simulation_params_mpmStickNeighbors()) { pt.stuck = 1u; }
    if (pt.stuck != 0u) {
        pt.vel = vec2<f32>(0.0);
        c00 = 0.0; c01 = 0.0; c10 = 0.0; c11 = 0.0;
    }
    pt.pos += pt.vel * state.dt;

    // World bounds są tylko awaryjnym, bez-tarciowym clampem domeny. Materiałowy
    // kontakt i tarcie zapewniają wyłącznie boundary XPBD. Cząstka za ścianą staje na losowym
    // ułamku promienia od niej (mpm_landing) — clamp na stałą zbierał w rogu świata wszystko
    // w jeden punkt.
    {
        let land = mpmRadius * (1.0 - mpm_landing(p, pt.pos));
        if (pt.pos.x < b_min_x || pt.pos.x > b_max_x) {
            pt.pos.x = clamp(pt.pos.x, b_min_x - land, b_max_x + land);
            pt.vel.x = 0.0;
        }
        if (pt.pos.y < b_min_y || pt.pos.y > b_max_y) {
            pt.pos.y = clamp(pt.pos.y, b_min_y - land, b_max_y + land);
            pt.vel.y = 0.0;
        }
    }

    let div = c00 + c11;
    pt.J = clamp(pt.J * (1.0 + state.dt * div), simulation_params_jMin(), simulation_params_jMax());
    // Dla płynu J jest stanem kompresji używanym przez EOS. Nie wolno relaksować go
    // bezpośrednio do 1, bo kasuje to ciśnienie zanim zdąży odzyskać objętość dynamicznie.
    // Relaksacja pozostaje dla gazów oraz trwałej kompakcji materiałów granularnych.
    let relaxation = clamp(state.dt * simulation_params_jRelaxationRate(), 0.0, 1.0);
    if (mat.phase == MaterialPhase_solid) {
        let local_heavy_density = local_grain_mass / (dx * dx);
        if (local_heavy_density > mat.density) {
            let compacted_target = clamp(mat.density / max(local_heavy_density, 1e-6), simulation_params_jMin(), 1.0);
            pt.J = mix(pt.J, compacted_target, relaxation);
        } else {
            // Nieprzepakowane ziarno wraca do J = 1 tym samym tempem. Bez tego ziarno raz ściśnięte
            // (wsypane w ziarna, zgniecione w szczelinie) trzymało J ~0.1–0.2 także po rozsypaniu
            // się — ciśnienie EOS przy następnym kontakcie (J^−γ przycięte do bulk·pressureMultMax)
            // wystrzeliwało je, a przy dłuższym podkroku kupka wybuchała łańcuchowo.
            pt.J = mix(pt.J, 1.0, relaxation);
        }
    } else if (mat.phase == MaterialPhase_gas) {
        pt.J = mix(pt.J, 1.0, relaxation);
    } else if (mat.phase == MaterialPhase_fluid) {
        // Filtr komplementarny J: szybka dynamika z dywergencji (uderzenia/fale — wyżej),
        // wolna korekta bezwzględna do gęstości zmierzonej na gridzie. Samo całkowanie div
        // dryfuje przy jednostronnych BC (zapadka: dociskanie do granicy niewidzialne,
        // odbicie widzialne → J przy granicy pompowane w górę → niedobór ciśnienia →
        // kolumna przyścienna osiadała = "ciąg w dół" wzdłuż ścian, utrata objętości przy dnie).
        //
        // Pomiar przy granicy jest systematycznie ZANIŻONY (komórki w ścianie dostają masę
        // tylko od strony płynu) — kompensujemy rampą pokrycia half-space z odległości od
        // najbliższej granicy (boundary XPBD lub worldBounds): 0.5 na powierzchni → 1.0
        // przy 1.5·dx. Korekta W DÓŁ działa zawsze (zaniżony pomiar czyni ją tym pewniejszą
        // i to ona gasi zapadkę). Korekta W GÓRĘ tylko przy pełnym zaufaniu pomiaru (z dala
        // od granic) — obustronność bez tego zamieniała bias pomiaru w pompowanie J przy
        // ścianach (zjazd -1.2 u/s zamiast -0.11). Jednostronność w bulk nie prostuje szumu
        // w pompę energii, bo tam działa też gałąź w górę. Przy powierzchni swobodnej pomiar
        // zaniżony → target>1 → EOS z negativePressureScale≈0 daje ~0 = poprawny brzeg p=0.
        let wb_dist = min(
            min(pt.pos.x - wall.x, wall.z - pt.pos.x),
            min(pt.pos.y - wall.y, wall.w - pt.pos.y),
        );
        // Upakowanie cieczy względem miejsca w porach: komórka minus szkielet ziaren (min POROUS_MIN).
        let pore_space = max(1.0 - local_grain_solid, POROUS_MIN);
        let packing = local_fluid_mass / (dx * dx * pore_space * max(mat.density, 1e-6));
        if (packing > 1e-4) {
            let measured_target = clamp(1.0 / packing, simulation_params_jMin(), simulation_params_jMax());
            // The grid-density estimate jitters by a few percent even at rest. Feeding
            // every sign change back into EOS rectifies that noise into a wall vortex.
            // A symmetric dead band still catches the large J/density split responsible
            // for bottom compaction, without continuously pumping equilibrium samples.
            let density_anchor_slop = 0.04;
            let anchor_error = abs(measured_target - pt.J);
            let anchor_gain = smoothstep(density_anchor_slop, 0.3, anchor_error);
            let anchor_relaxation = relaxation * anchor_gain;
            if (measured_target < pt.J - density_anchor_slop) {
                pt.J = mix(pt.J, measured_target, anchor_relaxation);
            } else if (measured_target > pt.J + density_anchor_slop) {
                // Odległość od brzegu potrzebna tylko dla gałęzi rozprężającej (smoothstep 1·dx..2·dx).
                var boundary_dist = wb_dist;
                if (boundary_dist > 1.0 * dx) {
                    let bLimit = 2.0 * dx;
                    let minEdgeR = MPM_EDGE_MIN_RADIUS_CELLS * dx;
                    let bScanR = vec2<f32>(bLimit + 2.0);
                    let bcMin = getCellIDClamp(pt.pos - bScanR);
                    let bcMax = getCellIDClamp(pt.pos + bScanR);
                    for (var cy = bcMin.y; cy <= bcMax.y; cy++) {
                        for (var cx = bcMin.x; cx <= bcMax.x; cx++) {
                            let ncell = gridCellKey(vec2<u32>(cx, cy));
                            let range = spatials_constraint_grid(ncell);
                            if (range == 0u) { continue; }
                            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
                            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
                            for (var item = start; item < start + count; item++) {
                                let ci = spatials_constraint_next(item);
                                let raw_constraint = constraints[ci];
                                if (get_constraint_tag(raw_constraint) != ConstraintTag_DistanceConstraint) { continue; }
                                let edge = unpack_constraint_as_distance_constraint(raw_constraint);
                                if (edge.isBoundary == 0u || edge.collidesWithMpm == 0u) { continue; }
                                let pa = unpack_particle(particles[u32(edge.idxA)]);
                                let pb = unpack_particle(particles[u32(edge.idxB)]);
                                let reach = min(boundary_dist, bLimit) + max(max(pa.radius, pb.radius), minEdgeR);
                                let eMin = min(pa.pos, pb.pos);
                                let eMax = max(pa.pos, pb.pos);
                                if (pt.pos.x < eMin.x - reach || pt.pos.x > eMax.x + reach ||
                                    pt.pos.y < eMin.y - reach || pt.pos.y > eMax.y + reach) { continue; }
                                let ab = pb.pos - pa.pos;
                                let ab_len_sq = dot(ab, ab);
                                if (ab_len_sq <= 1e-8) { continue; }
                                let edge_t = clamp(dot(pt.pos - pa.pos, ab) / ab_len_sq, 0.0, 1.0);
                                let edge_radius = max(mix(pa.radius, pb.radius, edge_t), minEdgeR);
                                let surface_dist = abs(length(pt.pos - mix(pa.pos, pb.pos, edge_t)) - edge_radius);
                                boundary_dist = min(boundary_dist, surface_dist);
                            }
                        }
                    }
                    // Kolidery: odległość od brzegu kształtu (półka — tylko od góry, w jej zakresie).
                    let collider_count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
                    for (var k = 0u; k < collider_count; k++) {
                        let c = colliderPlaced(simulation_colliders(k));
                        // Kratka (passMpm / passMask) przepuszcza swoje materiały.
                        if (c.enabled == 0u || colliderPassesMpm(c, pt.material)) { continue; }
                        if (c.oneWay != 0u) {
                            let shelf = colliderShelf(c, pt.pos, 0.0);
                            if (shelf.y != 0.0 && shelf.x >= 0.0) { boundary_dist = min(boundary_dist, shelf.x); }
                        } else {
                            boundary_dist = min(boundary_dist, abs(colliderSdf(c, pt.pos).x));
                        }
                    }
                }
                let confidence = smoothstep(1.0 * dx, 2.0 * dx, max(boundary_dist, 0.0));
                pt.J = mix(pt.J, measured_target, anchor_relaxation * confidence);
            }
        }
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
