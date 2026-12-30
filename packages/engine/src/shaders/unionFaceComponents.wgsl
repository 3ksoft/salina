fn componentRoot(faceIdx: u32) -> u32 {
    var node = faceIdx;
    for (var hop = 0u; hop < 16u; hop++) {
        let parent = mesh_topology_faceComponent(node);
        if (parent == node || parent == 0xffffffffu) { return parent; }
        node = parent;
    }
    return node;
}

@compute @workgroup_size(64)
fn unionFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let activeIdx = id.x;
    let activeCount = mesh_topology_activeCount();
    if (activeIdx >= activeCount || activeIdx >= MESH_TOPOLOGY_ACTIVESLOTS_LEN) { return; }
    let slot = mesh_topology_activeSlots(activeIdx);
    let faceARef = mesh_topology_edges_faceA(slot);
    let faceBRef = mesh_topology_edges_faceB(slot);
    if (faceARef == 0u || faceBRef == 0u) { return; }
    let faceA = faceARef - 1u;
    let faceB = faceBRef - 1u;
    if (mesh_topology_faceAlive(faceA) == 0u ||
        mesh_topology_faceAlive(faceB) == 0u) { return; }

    let constraintRef = mesh_topology_edges_constraintIdx(slot);
    if (constraintRef != 0u) {
        let raw = constraints[constraintRef - 1u];
        if (get_constraint_tag(raw) == ConstraintTag_DistanceConstraint &&
            unpack_constraint_as_distance_constraint(raw).broken != 0u) { return; }
    }

    let rootA = componentRoot(faceA);
    let rootB = componentRoot(faceB);
    if (rootA == 0xffffffffu || rootB == 0xffffffffu || rootA == rootB) { return; }
    let lower = min(rootA, rootB);
    let higher = max(rootA, rootB);
    mesh_topology_faceComponent_min(higher, lower);
}
