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
    let is_hot_enough = (*pt).temp >= 537.0 || max_neighbor_temp > 300.0;
    let has_oxygen = local_oxygen_density > 0.02;

    if (is_hot_enough && has_oxygen) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let burn_modifier = clamp(o2_fuel_ratio / 2.0, 0.15, 1.5);
        let consumed = (*pt).mass * 0.15 * burn_modifier * state.dt;

        let old_mass = (*pt).mass;
        (*pt).mass -= consumed;

        let heat_released = consumed * 16000.0;
        (*pt).temp += heat_released / ((*pt).mass * 2.5 + 0.1);
        (*pt).J = 1.5;

        if ((*pt).mass <= 0.005) {
            let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
            let p_complete_combustion = clamp(o2_fuel_ratio / 2.0, 0.1, 0.85);

            if (rand_val < p_complete_combustion) {
                (*pt).material = MpmType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp += 100.0;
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
                (*pt).material = MpmType_steam;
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
    let is_hot_enough = (*pt).temp >= 300.0 || max_neighbor_temp > 300.0;
    let has_fuel = local_methane_density > 0.02;

    if (is_hot_enough && has_fuel) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let consumption_modifier = clamp(2.0 / (o2_fuel_ratio + 1e-5), 0.2, 1.8);
        let consumed = (*pt).mass * 0.12 * consumption_modifier * state.dt;

        (*pt).mass -= consumed;

        if ((*pt).mass <= 0.005) {
            let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
            let p_steam = clamp(o2_fuel_ratio / 2.0, 0.15, 0.85);

            if (rand_val < p_steam) {
                (*pt).material = MpmType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp += 40.0;
        }
    }
}

fn react_evaporation(pt: ptr<function, MpmParticle>) {
    if ((*pt).temp >= 100.0) {
        (*pt).material = MpmType_steam;
        (*pt).solidFraction = 0.0;
        (*pt).temp -= 15.0;
        (*pt).J = 1.5;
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
        (*pt).J = 0.8;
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
    } else if (old_material == MpmType_steam) {
        react_condensation(pt, local_steam_density);
    }
}
