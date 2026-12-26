// Lokalna kopia emitera audio (jak solveMeshCollisions) — helper NIE może
// żyć we wspólnym include, bo większość pipeline'ów nie ma bindingu audioSignals.
fn emit_audio_impact(pos: vec2<f32>, energy: f32, material: u32, group_id: u32) {
    if (audioSignals.enabled == 0u || energy <= 0.0) { return; }
    let slot = atomicAdd(&audioSignals.cursor, 1u);
    if (slot >= AUDIO_SIGNALS_IMPACTS_LEN) { return; }
    var impact: AudioImpact;
    impact.pos = pos;
    impact.energy = max(energy, 0.0); // RAW m*v^2 — normalizacja (1-exp(-E/E0)) na CPU
    impact.material = material;
    impact.groupId = group_id;
    audioSignals.impacts[slot] = pack_audio_impact(impact);
}

@compute @workgroup_size(64)
fn integrate(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let i = id.x; if (i >= XPBD_ACCUMULATORS_FORCES_LEN) { return; }
    var pi = unpack_particle(particles[i]);
    let thermalDelta = clamp(
        f32(bitcast<i32>(xpbd_acc_thermal_exchange(i, 0u))) / XPBD_THERMAL_FP_SCALE,
        -1000.0,
        1000.0,
    );
    pi.temp += thermalDelta;
    let w = invMassOfParticle(pi);
    if (w <= 0.0) {
        // Statyczne (np. teren): zmienia się tylko temperatura.
        particles_set_temp(i, pi.temp);
        particles_snap[i] = particles[i];
        xpbd_acc_set_forces_x(i, 0u);
        xpbd_acc_set_forces_y(i, 0u);
        return;
    }
    // Fixed-point atomics: applyZonesXpbd zapisuje bitcast<u32>(i32(force*SCALE)). Odczyt MUSI być
    // bitcast<i32> (nie f32(u32) — to konwersja wartości bez znaku, psuła ujemne siły np. grawitację).
    var fx = f32(bitcast<i32>(xpbd_acc_forces_x_exchange(i, 0u))) / XPBD_FORCE_FP_SCALE;
    var fy = f32(bitcast<i32>(xpbd_acc_forces_y_exchange(i, 0u))) / XPBD_FORCE_FP_SCALE;

    var ax = fx * w;
    var ay = fy * w;
    // Cap acceleration instead of force to maintain mass-independent gravity
    // let max_a = 500.0;
    // ax = clamp(ax, -max_a, max_a);
    // ay = clamp(ay, -max_a, max_a);

    let temp = pi.pos;
    // Velocity damping helps prevent energy explosions in XPBD
    let vel = (pi.pos - pi.prevPos) * simulation_params_globalDamping();
    pi.pos += vel + vec2<f32>(ax, ay) * simulation_params_dt() * simulation_params_dt();
    pi.prevPos = temp;

    // Faza 2: prosta granica świata:
    // clamp pozycji + inelastyczne zerowanie prędkości normalnej + tarcie Coulomba
    // (mu = sqrt(p.friction · rock.friction), support = |vn| + g·dt) przez korektę prevPos.
    let margin = pi.radius;
    let lo = vec2<f32>(state.worldBounds.x + margin, state.worldBounds.y + margin);
    let hi = vec2<f32>(state.worldBounds.z - margin, state.worldBounds.w - margin);
    let clamped = clamp(pi.pos, lo, hi);
    if (clamped.x != pi.pos.x || clamped.y != pi.pos.y) {
        // Audio: uderzenie w granicę świata (podłoga/ściany). Prędkość normalna PRZED
        // clampem; próg i skala energii jak w solveMeshCollisions.
        let vin = pi.pos - pi.prevPos;
        var wallSpeed = 0.0;
        if (clamped.x != pi.pos.x) { wallSpeed = max(wallSpeed, abs(vin.x)); }
        if (clamped.y != pi.pos.y) { wallSpeed = max(wallSpeed, abs(vin.y)); }
        let wallImpact = wallSpeed / max(simulation_params_dt(), 1e-5);
        if (wallImpact > 4.0) { // próg anty-plumkowy: jitter osadzonego stosu ~1.5–3 wu/s, realne hity ≥10
            emit_audio_impact(clamped, pi.mass * wallImpact * wallImpact, pi.material, pi.objectId);
        }
        let wall_mu = sqrt(max(pi.friction * simulation_xpbd_materials_friction(SolidType_rock), 0.0));
        var v = clamped - pi.prevPos; // prędkość implicit po clampie
        if (clamped.x != pi.pos.x) {
            let support = abs(v.x) + 9.81 * simulation_params_dt();
            v.x = 0.0;
            v.y = sign(v.y) * max(0.0, abs(v.y) - wall_mu * support);
        }
        if (clamped.y != pi.pos.y) {
            let support = abs(v.y) + 9.81 * simulation_params_dt();
            v.y = 0.0;
            v.x = sign(v.x) * max(0.0, abs(v.x) - wall_mu * support);
        }
        pi.pos = clamped;
        pi.prevPos = clamped - v;
    } else {
        pi.pos = clamped;
    }
    particles_set_pos(i, pi.pos);
    particles_set_prevPos(i, pi.prevPos);
    particles_set_temp(i, pi.temp);
}
