@compute @workgroup_size(64)
fn clearMeshDeltas(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    atomicStore(&xpbd_acc.deltas[i].x, 0u);
    atomicStore(&xpbd_acc.deltas[i].y, 0u);
}
