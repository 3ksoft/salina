fn componentRoot(faceIdx: u32) -> u32 {
    var node = faceIdx;
    for (var hop = 0u; hop < 16u; hop++) {
        let parent = atomicLoad(&mesh_topology.faceComponent[node]);
        if (parent == node || parent == 0xffffffffu) { return parent; }
        node = parent;
    }
    return node;
}

@compute @workgroup_size(64)
fn unionFaceComponents(@builtin(global_invocation_id) id: vec3<u32>) {
    let activeIdx = id.x;
    let activeCount = atomicLoad(&mesh_topology.activeCount);
    if (activeIdx >= activeCount || activeIdx >= MESH_TOPOLOGY_ACTIVESLOTS_LEN) { return; }
    let slot = mesh_topology.activeSlots[activeIdx];
    let faceARef = atomicLoad(&mesh_topology.edges[slot].faceA);
    let faceBRef = atomicLoad(&mesh_topology.edges[slot].faceB);
    if (faceARef == 0u || faceBRef == 0u) { return; }
    let faceA = faceARef - 1u;
    let faceB = faceBRef - 1u;
    if (atomicLoad(&mesh_topology.faceAlive[faceA]) == 0u ||
        atomicLoad(&mesh_topology.faceAlive[faceB]) == 0u) { return; }

    let constraintRef = atomicLoad(&mesh_topology.edges[slot].constraintIdx);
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
    atomicMin(&mesh_topology.faceComponent[higher], lower);
}
