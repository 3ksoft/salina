fn conductXpbdHeat(idxA: u32, idxB: u32, dt: f32) {
    if (idxA >= XPBD_ACCUMULATORS_THERMAL_LEN || idxB >= XPBD_ACCUMULATORS_THERMAL_LEN || idxA == idxB) {
        return;
    }

    let particleA = unpack_particle(particles[idxA]);
    let particleB = unpack_particle(particles[idxB]);
    if (abs(particleB.temp - particleA.temp) < 1e-4) { return; }
    let materialA = simulation_xpbd_materials(min(particleA.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));
    let materialB = simulation_xpbd_materials(min(particleB.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));

    let capacityA = max(particleA.mass * materialA.specificHeat, 1e-6);
    let capacityB = max(particleB.mass * materialB.specificHeat, 1e-6);
    let conductivity = effectiveConductivity(materialA.conductivity, materialB.conductivity);
    // CFL dyfuzji: α liczone PER PARA (Jacobi), a cząstka uczestniczy w wielu parach naraz
    // (krawędzie + brace + area + bending → do ~16). Bez capa metal (conductivity 50 →
    // α=0.65/parę) dawał efektywny współczynnik ≫1 = wykładniczą oscylację temperatur,
    // rozsiewaną niedeterministycznie przez kolejność atomiców ("eksplozja termiczna").
    let thermalAlpha = min(1.0 - exp(-conductivity * dt * 5.0), 1.0 / 16.0);
    let reducedCapacity = (capacityA * capacityB) / (capacityA + capacityB);
    let energyToA = (particleB.temp - particleA.temp) * reducedCapacity * thermalAlpha;

    // Clamp SYMETRYCZNY: skalujemy energię pary tak, by żadna strona nie przekroczyła
    // ±1000°/krok — osobne clampowanie stron tworzyło energię z niczego (jedna strona
    // oddawała mniej niż druga dostawała) i napędzało ratchet grzewczy.
    var deltaTempA = energyToA / capacityA;
    var deltaTempB = -energyToA / capacityB;
    let overshoot = max(abs(deltaTempA), abs(deltaTempB));
    if (overshoot > 1000.0) {
        let s = 1000.0 / overshoot;
        deltaTempA *= s;
        deltaTempB *= s;
    }
    let bitsA = toXpbdThermalFixed(deltaTempA, 1000.0);
    let bitsB = toXpbdThermalFixed(deltaTempB, 1000.0);
    if (bitsA != 0u) { xpbd_acc_thermal_add(idxA, bitsA); }
    if (bitsB != 0u) { xpbd_acc_thermal_add(idxB, bitsB); }
}

@compute @workgroup_size(64)
fn solveXpbdHeatConduction(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i >= arrayLength(&constraints)) { return; }

    let state = unpack_words_to_simulation_state(state_raw);
    let c = constraints[i];
    let tag = get_constraint_tag(c);

    if (tag == ConstraintTag_DistanceConstraint) {
        let dc = unpack_constraint_as_distance_constraint(c);
        if (dc.broken != 0u) { return; }
        conductXpbdHeat(dc.idxA, dc.idxB, state.dt);
    } else if (tag == ConstraintTag_AreaConstraint) {
        let ac = unpack_constraint_as_area_constraint(c);
        if (ac.broken != 0u) { return; }
        conductXpbdHeat(ac.idxA, ac.idxB, state.dt);
        conductXpbdHeat(ac.idxB, ac.idxC, state.dt);
        conductXpbdHeat(ac.idxC, ac.idxA, state.dt);
    } else if (tag == ConstraintTag_BendingConstraint) {
        let bc = unpack_constraint_as_bending_constraint(c);
        if (bc.broken != 0u) { return; }
        conductXpbdHeat(bc.idxA, bc.idxB, state.dt);
        conductXpbdHeat(bc.idxB, bc.idxC, state.dt);
        conductXpbdHeat(bc.idxC, bc.idxA, state.dt);
    }
}
