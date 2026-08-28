@compute @workgroup_size(64)
fn initFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN) { return; }
    let alive = atomicLoad(&mesh_topology.faceAlive[faceIdx]) != 0u;
    atomicStore(&mesh_topology.faceComponent[faceIdx], select(0xffffffffu, faceIdx, alive));
}
