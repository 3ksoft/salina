@compute @workgroup_size(64)

fn applyZonesXpbd(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    var p = unpack_particle(particles[i]);
    if (p.mass <= 0.0) { return; }

    // 1. Forces
    for (var k = 0u; k < SIMULATION_FORCES_LEN; k++) {
        let f = unpack_game_object_as_force(simulation.forces[k]);
        if (f.enabled == 0u || f.affectXpbd == 0u) { continue; }
        if (f.objectId != 0u && p.objectId != f.objectId) { continue; }
        var dv = vec2<f32>(0.0);
        if (f.field == ForceField_drive) {
            if (!sdfInside(p.pos, f.pos, f.rotation, f.shape, f.size)) { continue; }
            // Prędkość z ostatniego substepu (Verlet), tak jak liczy ją integrate.
            dv = driveDeltaV((p.pos - p.prevPos) / state.dt, f, state.dt);
        } else {
            dv = applyForceField(p.pos, f);
        }
        let force_val = (p.mass * dv) / state.dt;
        atomicAdd(&xpbd_acc.forces[i].x, bitcast<u32>(i32(force_val.x * MPM_FP_SCALE)));
        atomicAdd(&xpbd_acc.forces[i].y, bitcast<u32>(i32(force_val.y * MPM_FP_SCALE)));
    }

    // 2. Heaters
    for (var k = 0u; k < SIMULATION_HEATERS_LEN; k++) {
        let heat = unpack_game_object_as_heater(simulation.heaters[k]);
        if (heat.enabled == 0u || heat.affectXpbd == 0u) { continue; }
        if (sdfInside(p.pos, heat.pos, heat.rotation, heat.shape, heat.size)) {
            let alpha = clamp(state.dt * heat.power * 0.1, 0.0, 1.0);
            p.temp = mix(p.temp, heat.targetTemp, alpha);
        }
    }

    particles[i] = pack_particle(p);
}