@compute @workgroup_size(64)
fn compressFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN) { return; }
    let parent = atomicLoad(&mesh_topology.faceComponent[faceIdx]);
    if (parent == 0xffffffffu || parent == faceIdx) { return; }
    let grandParent = atomicLoad(&mesh_topology.faceComponent[parent]);
    if (grandParent != 0xffffffffu) {
        atomicStore(&mesh_topology.faceComponent[faceIdx], grandParent);
    }
}
