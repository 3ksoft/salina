@compute @workgroup_size(64)
fn applyMeshDeltas(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let p = unpack_particle(particles[i]);
    if (p.mass <= 0.0) { return; }
    let dx = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].x, 0u))) / MPM_FP_SCALE;
    let dy = f32(bitcast<i32>(atomicExchange(&xpbd_acc.deltas[i].y, 0u))) / MPM_FP_SCALE;
    var pp = unpack_particle(particles[i]);
    pp.pos += vec2<f32>(dx, dy);
    particles[i] = pack_particle(pp);
}
