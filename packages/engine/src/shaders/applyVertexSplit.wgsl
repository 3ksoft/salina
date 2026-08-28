@compute @workgroup_size(64)
fn applyVertexSplit(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN ||
        atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { return; }
    var face = unpack_mesh_face(mesh_faces[faceIdx]);
    face.idxA = mesh_topology.faceRewriteA[faceIdx];
    face.idxB = mesh_topology.faceRewriteB[faceIdx];
    face.idxC = mesh_topology.faceRewriteC[faceIdx];
    mesh_faces[faceIdx] = pack_mesh_face(face);
}
