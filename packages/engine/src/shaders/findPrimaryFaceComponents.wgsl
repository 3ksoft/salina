fn recordPrimary(particleIdx: u32, component: u32) {
    if (particleIdx < MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN) {
        atomicMin(&mesh_topology.primaryComponent[particleIdx], component);
    }
}

@compute @workgroup_size(64)
fn findPrimaryFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN ||
        atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { return; }
    let component = atomicLoad(&mesh_topology.faceComponent[faceIdx]);
    if (component == 0xffffffffu) { return; }
    let face = unpack_mesh_face(mesh_faces[faceIdx]);
    recordPrimary(face.idxA, component);
    recordPrimary(face.idxB, component);
    recordPrimary(face.idxC, component);
}
