@compute @workgroup_size(64)
fn applyMeshDeltas(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    if (particles_mass(i) <= 0.0) { return; }
    let dx = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].x, 0u))) / MPM_FP_SCALE;
    let dy = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].y, 0u))) / MPM_FP_SCALE;
    var delta = vec2<f32>(dx, dy);
    // Kontakty liny zapisują osobną średnią, żeby gęsta wiązka nie mnożyła korekty
    // przez liczbę sąsiadów. Pozostałe kontakty i rozplątywanie nadal używają deltas.
    let count = atomicExchange(&xpbd_acc.jacobiCount[i], 0u);
    if (count > 0u) {
        let rx = f32(bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].x, 0u)));
        let ry = f32(bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].y, 0u)));
        delta += vec2<f32>(rx, ry) / (MPM_FP_SCALE * f32(count));
    }
    particles_set_pos(i, particles_pos(i) + delta);
}
