@compute @workgroup_size(64)
fn compressFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN) { return; }
    let parent = mesh_topology_faceComponent(faceIdx);
    if (parent == 0xffffffffu || parent == faceIdx) { return; }
    let grandParent = mesh_topology_faceComponent(parent);
    if (grandParent != 0xffffffffu) {
        mesh_topology_set_faceComponent(faceIdx, grandParent);
    }
}
