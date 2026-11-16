@compute @workgroup_size(64)
fn updateMeshBoundaries(@builtin(global_invocation_id) id: vec3<u32>) {
    let activeIdx = id.x;
    let activeCount = atomicLoad(&mesh_topology.activeCount);
    if (activeIdx >= activeCount || activeIdx >= 131072u) { return; }
    let slot = mesh_topology.activeSlots[activeIdx];
    if (atomicLoad(&mesh_topology.edges[slot].key) == 0u) { return; }

    let faceA = atomicLoad(&mesh_topology.edges[slot].faceA);
    let faceB = atomicLoad(&mesh_topology.edges[slot].faceB);
    let aliveA = faceA != 0u && atomicLoad(&mesh_topology.faceAlive[faceA - 1u]) != 0u;
    let aliveB = faceB != 0u && atomicLoad(&mesh_topology.faceAlive[faceB - 1u]) != 0u;
    let constraintRef = atomicLoad(&mesh_topology.edges[slot].constraintIdx);
    if (constraintRef == 0u) { return; }
    let constraintIdx = constraintRef - 1u;
    let raw = constraints[constraintIdx];
    if (get_constraint_tag(raw) != ConstraintTag_DistanceConstraint) { return; }
    var edge = unpack_constraint_as_distance_constraint(raw);
    // Krawędź z jednym face jest brzegiem zewnętrznym. Zerwana krawędź pomiędzy
    // dwoma zachowanymi faces jest brzegiem pęknięcia: solver XPBD ją pomija,
    // ale nadal chroni objętość przed MPM.
    let outer = aliveA != aliveB;
    edge.isBoundary = u32(outer || (aliveA && aliveB && edge.broken != 0u));
    if (!outer) {
        // Pęknięcie (bryła po obu stronach) albo krawędź wewnętrzna — strona nieznana.
        edge.solidSide = 0u;
    } else {
        // Brzeg zewnętrzny: bryła leży po stronie żywego trójkąta. Stronę bierzemy z topologii, nie z położeń —
        // ścianki są nawinięte CCW od spawnu (Physics: counterClockwise), więc krawędź idąca w kolejności
        // trójkąta (A→B, B→C, C→A) ma bryłę po lewej. Z położeń zgnieciona bryła (galareta pod prasą, dziesiątki
        // wywiniętych trójkątów) dostawała brzeg pęknięcia z bryłą po złej stronie — na stałe — i kolizje
        // wystrzeliwały przez niego cząstki z setkami wu/s.
        let face = unpack_mesh_face(mesh_faces[select(faceB, faceA, aliveA) - 1u]);
        let a = edge.idxA;
        let b = edge.idxB;
        let forward = (face.idxA == a && face.idxB == b) || (face.idxB == a && face.idxC == b) || (face.idxC == a && face.idxA == b);
        edge.solidSide = select(2u, 1u, forward);
    }
    constraints[constraintIdx] = pack_constraint_from_distance_constraint(edge);
}
