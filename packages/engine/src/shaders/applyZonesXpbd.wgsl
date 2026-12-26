@compute @workgroup_size(64)

fn applyZonesXpbd(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    var p = unpack_particle(particles[i]);
    if (p.mass <= 0.0) { return; }

    // 1. Forces
    for (var k = 0u; k < SIMULATION_FORCES_LEN; k++) {
        if (get_game_object_tag(simulation_forces(k)) != GameObjectTag_Force) { continue; }
        let f = unpack_game_object_as_force(simulation_forces(k));
        if (f.enabled == 0u || f.affectXpbd == 0u) { continue; }
        if (f.objectId != 0u && p.objectId != f.objectId) { continue; }
        var dv = vec2<f32>(0.0);
        if (f.field == ForceField_drive) {
            if (!sdfInside(p.pos, f.pos, f.rotation, f.shape, f.size)) { continue; }
            // Prędkość z ostatniego substepu (Verlet), tak jak liczy ją integrate.
            dv = driveDeltaV((p.pos - p.prevPos) / state.dt, f, state.dt);
        } else if (f.field == ForceField_spin) {
            // Serwo obrotu wokół środka masy obiektu (accumulateGroupMotion): prędkość styczna
            // względem środka dąży do ω·r, jak drive. Przyrosty prostopadłe do promienia od środka
            // masy sumują się do zera — kręci bryłą bez pchania jej.
            if (f.objectId == 0u || !sdfInside(p.pos, f.pos, f.rotation, f.shape, f.size)) { continue; }
            let g = min(p.collisionGroupId, 255u);
            let m = f32(atomicLoad(&xpbd_acc.groupMotionMass[g]));
            if (m <= 0.0) { continue; }
            let c = vec2<f32>(
                f32(bitcast<i32>(atomicLoad(&xpbd_acc.groupMotionPos[g].x))),
                f32(bitcast<i32>(atomicLoad(&xpbd_acc.groupMotionPos[g].y))),
            ) / m;
            let vc = vec2<f32>(
                f32(bitcast<i32>(atomicLoad(&xpbd_acc.groupMotionVel[g].x))),
                f32(bitcast<i32>(atomicLoad(&xpbd_acc.groupMotionVel[g].y))),
            ) / m;
            let r = p.pos - c;
            let rl = length(r);
            if (rl < 1e-4) { continue; }
            let t = vec2<f32>(-r.y, r.x) / rl;
            let vt = dot((p.pos - p.prevPos) / state.dt - vc, t);
            var dvt = (f.force.x * rl - vt) * (1.0 - exp(-max(f.driveGain, 0.0) * state.dt));
            if (f.driveMaxAccel > 0.0) {
                let lim = f.driveMaxAccel * state.dt;
                dvt = clamp(dvt, -lim, lim);
            }
            dv = t * dvt;
        } else {
            dv = applyForceField(p.pos, f);
        }
        let force_val = (p.mass * dv) / state.dt;
        atomicAdd(&xpbd_acc.forces[i].x, bitcast<u32>(i32(force_val.x * MPM_FP_SCALE)));
        atomicAdd(&xpbd_acc.forces[i].y, bitcast<u32>(i32(force_val.y * MPM_FP_SCALE)));
    }

    // 2. Heaters
    for (var k = 0u; k < SIMULATION_HEATERS_LEN; k++) {
        if (get_game_object_tag(simulation_heaters(k)) != GameObjectTag_Heater) { continue; }
        let heat = unpack_game_object_as_heater(simulation_heaters(k));
        if (heat.enabled == 0u || heat.affectXpbd == 0u) { continue; }
        if (sdfInside(p.pos, heat.pos, heat.rotation, heat.shape, heat.size)) {
            let alpha = clamp(state.dt * heat.power * 0.1, 0.0, 1.0);
            p.temp = mix(p.temp, heat.targetTemp, alpha);
        }
    }

    particles_set_temp(i, p.temp);
}