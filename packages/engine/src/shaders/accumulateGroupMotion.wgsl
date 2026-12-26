// Ruch brył pod polem „spin" (serwo obrotu w applyZonesXpbd): Σ m, Σ m·pozycja i Σ m·prędkość
// per grupa kolizji w fixed-point (GROUP_MOTION_SCALE). Tylko cząstki obiektów, do których jest
// przypięta włączona strefa spin — sumy ciężkich, wielkich brył by się przepełniły. Przed
// applyZonesXpbd, ze stanu z końca poprzedniego substepu; zeruje czyszczenie xpbd_acc.

@compute @workgroup_size(64)
fn accumulateGroupMotion(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let p = unpack_particle(particles[i]);
    if (p.mass <= 0.0 || invMassOfParticle(p) <= 0.0 || p.collisionGroupId == 0u || p.objectId == 0u) { return; }
    var spun = false;
    for (var k = 0u; k < SIMULATION_FORCES_LEN; k++) {
        if (get_game_object_tag(simulation_forces(k)) != GameObjectTag_Force) { continue; }
        let f = unpack_game_object_as_force(simulation_forces(k));
        if (f.enabled != 0u && f.affectXpbd != 0u && f.field == ForceField_spin && f.objectId == p.objectId) {
            spun = true;
            break;
        }
    }
    if (!spun) { return; }
    let g = min(p.collisionGroupId, 255u);
    let v = (p.pos - p.prevPos) / state.dt;
    // Jedna zaokrąglona waga w Σ m, Σ m·x i Σ m·v: średnie to wtedy średnie ważone tymi samymi wagami, więc
    // bryła w ruchu postępowym ma średnią prędkość równą swojej. Gdy masa i momenty zaokrąglały się osobno,
    // przy lekkich cząstkach (m·SCALE ≈ 72) suma mas wychodziła o ~0.2% za mała, średnia prędkość o tyle
    // za duża, a serwo spin pchało bryłę w stronę ruchu (ujemne tłumienie ~0.3/s, test 5.33).
    let s = round(p.mass * GROUP_MOTION_SCALE);
    atomicAdd(&xpbd_acc.groupMotionMass[g], u32(s));
    atomicAdd(&xpbd_acc.groupMotionPos[g].x, bitcast<u32>(i32(round(p.pos.x * s))));
    atomicAdd(&xpbd_acc.groupMotionPos[g].y, bitcast<u32>(i32(round(p.pos.y * s))));
    atomicAdd(&xpbd_acc.groupMotionVel[g].x, bitcast<u32>(i32(round(v.x * s))));
    atomicAdd(&xpbd_acc.groupMotionVel[g].y, bitcast<u32>(i32(round(v.y * s))));
}
