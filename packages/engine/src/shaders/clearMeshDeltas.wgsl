@compute @workgroup_size(64)
fn clearMeshDeltas(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    xpbd_acc_set_deltas_x(i, 0u);
    xpbd_acc_set_deltas_y(i, 0u);
}
