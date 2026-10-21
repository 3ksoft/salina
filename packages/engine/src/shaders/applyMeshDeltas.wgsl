@compute @workgroup_size(64)
fn applyMeshDeltas(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    if (particles_mass(i) <= 0.0) { return; }
    let dx = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].x, 0u))) / MPM_FP_SCALE;
    let dy = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].y, 0u))) / MPM_FP_SCALE;
    particles_set_pos(i, particles_pos(i) + vec2<f32>(dx, dy));
}
