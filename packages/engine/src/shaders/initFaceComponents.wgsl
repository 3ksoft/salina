@compute @workgroup_size(64)
fn initFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN) { return; }
    let alive = mesh_topology_faceAlive(faceIdx) != 0u;
    mesh_topology_set_faceComponent(faceIdx, select(0xffffffffu, faceIdx, alive));
}
