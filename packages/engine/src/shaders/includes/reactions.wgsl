fn reactions_hash(x: u32) -> u32 {
    var a = x;
    a = (a ^ 61u) ^ (a >> 16u);
    a = a + (a << 3u);
    a = a ^ (a >> 4u);
    a = a * 0x27d4eb2du;
    a = a ^ (a >> 15u);
    return a;
}

fn get_reaction_rand(pos: vec2<f32>, temp: f32) -> f32 {
    let seed = bitcast<u32>(pos.x * 1000.0) ^ bitcast<u32>(pos.y * 1000.0) ^ bitcast<u32>(temp);
    return f32(reactions_hash(seed) & 0xFFFFu) / 65535.0;
}

fn react_methane_combustion(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    max_neighbor_temp: f32
) {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 537.0 || max_neighbor_temp >= 450.0;
    let has_oxygen = local_oxygen_density > 0.0;

    if (is_hot_enough && has_oxygen) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let burn_modifier = clamp(o2_fuel_ratio / 2.0, 0.15, 1.5);
        // Konwersja zachowuje masę cząstki. Poprzedni model powoli odejmował masę przez wiele
        // sekund i tworzył produkt dopiero z resztki <0.005, więc płomień wizualnie stał w miejscu.
        let reaction_chance = clamp(1.6 * burn_modifier * state.dt, 0.0, 0.35);
        let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
        if (rand_val < reaction_chance) {
            let p_complete_combustion = clamp(o2_fuel_ratio / 2.0, 0.1, 0.85);
            let product_rand = get_reaction_rand((*pt).pos.yx, (*pt).temp + 17.0);
            if (product_rand < p_complete_combustion) {
                (*pt).material = GasType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp = max((*pt).temp + 650.0, 900.0);
        }
    }
}

fn react_oil_combustion(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    max_neighbor_temp: f32
) {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 250.0 || max_neighbor_temp > 250.0;
    let has_oxygen = local_oxygen_density > 0.01;

    if (is_hot_enough && has_oxygen) {
        let consumed = (*pt).mass * 0.06 * state.dt;
        (*pt).mass -= consumed;

        let heat_released = consumed * 20000.0;
        (*pt).temp += heat_released / ((*pt).mass * 2.0 + 0.1);
        (*pt).J = 1.2;

        if ((*pt).mass <= 0.005) {
            let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
            if (rand_val < 0.1) {
                (*pt).material = GasType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp += 80.0;
        }
    }
}

fn react_oxygen_consumption(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    max_neighbor_temp: f32
) {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 450.0 || max_neighbor_temp >= 450.0;
    let has_fuel = local_methane_density > 0.0;

    if (is_hot_enough && has_fuel) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let consumption_modifier = clamp(2.0 / (o2_fuel_ratio + 1e-5), 0.2, 1.8);
        // O2 zużywa się około dwa razy szybciej niż CH4 (stosunek stechiometryczny 2:1),
        // również przez konwersję całej cząstki bez kasowania masy układu.
        let reaction_chance = clamp(3.2 * consumption_modifier * state.dt, 0.0, 0.45);
        let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
        if (rand_val < reaction_chance) {
            let p_steam = clamp(o2_fuel_ratio / 2.0, 0.15, 0.85);
            let product_rand = get_reaction_rand((*pt).pos.yx, (*pt).temp + 31.0);
            if (product_rand < p_steam) {
                (*pt).material = GasType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp = max((*pt).temp + 300.0, 700.0);
        }
    }
}

fn react_evaporation(pt: ptr<function, MpmParticle>) {
    if ((*pt).temp >= 100.0) {
        (*pt).material = GasType_steam;
        (*pt).solidFraction = 0.0;
        (*pt).temp -= 15.0;
    }
}

fn react_condensation(
    pt: ptr<function, MpmParticle>,
    local_steam_density: f32
) {
    let Tc = clamp((*pt).temp, -50.0, 300.0);
    let P_sat = 0.61078 * exp((17.27 * Tc) / (Tc + 237.3));
    let P_v = local_steam_density * 100.0;

    if (P_v > P_sat) {
        (*pt).material = MpmType_water;
        (*pt).solidFraction = 0.0;
        (*pt).temp += 10.0;
        // Kropla zaczyna bez ciśnienia i bez afinicznego pola prędkości gazu (rozprężanie pary).
        // Dawne J = 0.8 to 20% ściśnięcia wody — przy gamma 7 ciśnienie ~3.8·bulk wybijało świeżą
        // kroplę i wodę wokół z prędkością 10–90 wu/s (test 2.22).
        (*pt).J = 1.0;
        (*pt).C0 = vec2<f32>(0.0);
        (*pt).C1 = vec2<f32>(0.0);
    }
}

fn handle_thermodynamics_and_reactions(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    local_steam_density: f32,
    max_neighbor_temp: f32,
    grid_idx: i32
) {
    let old_material = (*pt).material;

    if (old_material == MpmType_methane) {
        react_methane_combustion(pt, local_oxygen_density, local_methane_density, max_neighbor_temp);
    } else if (old_material == MpmType_oil) {
        react_oil_combustion(pt, local_oxygen_density, max_neighbor_temp);
    } else if (old_material == MpmType_oxygen) {
        react_oxygen_consumption(pt, local_oxygen_density, local_methane_density, max_neighbor_temp);
    } else if (old_material == MpmType_water) {
        react_evaporation(pt);
    } else if (old_material == GasType_steam) {
        react_condensation(pt, local_steam_density);
    }
}
