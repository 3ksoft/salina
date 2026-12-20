const REWRITE_EDGE_MASK: u32 = 131071u;

fn rewriteEdgeKey(aRaw: u32, bRaw: u32) -> u32 {
    return min(aRaw, bRaw) * 16384u + max(aRaw, bRaw) + 1u;
}

fn rewriteHash(key: u32) -> u32 {
    var x = key;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

fn findRewriteEdge(a: u32, b: u32) -> u32 {
    let key = rewriteEdgeKey(a, b);
    let start = rewriteHash(key) & REWRITE_EDGE_MASK;
    for (var probe = 0u; probe < 128u; probe++) {
        let slot = (start + probe) & REWRITE_EDGE_MASK;
        let found = atomicLoad(&mesh_topology.edges[slot].key);
        if (found == key) { return slot; }
        if (found == 0u) { break; }
    }
    return 0xffffffffu;
}

// Zwraca newParticleIdx+1 dla danego fragmentu; 0 oznacza, że particle nie
// należy do komponentu. Komponent podstawowy zachowuje oryginalny indeks,
// pozostałe są publikowane przez planVertexSplit w split mapie.
// Particle bez komponentu (nie leży w żadnym żywym face, np. piasta kapsuły ze ściankami tylko na
// obwódce) nie mógł zostać rozszczepiony — zostaje sobą w każdym komponencie. Inaczej każdy jego
// więz wyglądał jak przekątna między komponentami i pękał przy każdym przebiegu (test 5.53).
fn componentVertex(sourceIdx: u32, component: u32) -> u32 {
    if (sourceIdx < MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN &&
        atomicLoad(&mesh_topology.primaryComponent[sourceIdx]) == 0xffffffffu) {
        return sourceIdx + 1u;
    }
    if (component == 0xffffffffu || sourceIdx >= MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN) { return 0u; }
    if (atomicLoad(&mesh_topology.primaryComponent[sourceIdx]) == component) {
        return sourceIdx + 1u;
    }
    let key = component * 16384u + sourceIdx + 1u;
    let start = rewriteHash(key) & REWRITE_EDGE_MASK;
    for (var probe = 0u; probe < 128u; probe++) {
        let slot = (start + probe) & REWRITE_EDGE_MASK;
        let found = atomicLoad(&mesh_topology.splitKeys[slot]);
        if (found == key) { return atomicLoad(&mesh_topology.splitValues[slot]); }
        if (found == 0u) { return 0u; }
    }
    return 0u;
}

fn faceContains(face: MeshFace, idx: u32) -> bool {
    return face.idxA == idx || face.idxB == idx || face.idxC == idx;
}

fn rewrittenFromFace(faceIdx: u32, oldIdx: u32) -> u32 {
    let face = unpack_mesh_face(mesh_faces[faceIdx]);
    if (face.idxA == oldIdx) { return mesh_topology.faceRewriteA[faceIdx]; }
    if (face.idxB == oldIdx) { return mesh_topology.faceRewriteB[faceIdx]; }
    if (face.idxC == oldIdx) { return mesh_topology.faceRewriteC[faceIdx]; }
    return oldIdx;
}

fn aliveFaceOnEdge(slot: u32) -> u32 {
    if (slot == 0xffffffffu) { return 0xffffffffu; }
    let aRef = atomicLoad(&mesh_topology.edges[slot].faceA);
    let bRef = atomicLoad(&mesh_topology.edges[slot].faceB);
    if (aRef != 0u && atomicLoad(&mesh_topology.faceAlive[aRef - 1u]) != 0u) { return aRef - 1u; }
    if (bRef != 0u && atomicLoad(&mesh_topology.faceAlive[bRef - 1u]) != 0u) { return bRef - 1u; }
    return 0xffffffffu;
}

fn matchingTriangleFace(slot: u32, a: u32, b: u32, c: u32) -> u32 {
    if (slot == 0xffffffffu) { return 0xffffffffu; }
    let refs = vec2<u32>(atomicLoad(&mesh_topology.edges[slot].faceA),
                         atomicLoad(&mesh_topology.edges[slot].faceB));
    for (var i = 0u; i < 2u; i++) {
        let faceRef = refs[i];
        if (faceRef == 0u) { continue; }
        let faceIdx = faceRef - 1u;
        if (atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { continue; }
        let face = unpack_mesh_face(mesh_faces[faceIdx]);
        if (faceContains(face, a) && faceContains(face, b) && faceContains(face, c)) {
            return faceIdx;
        }
    }
    return 0xffffffffu;
}

// Złącze między bryłami (Physics.addConstraints): końce w różnych obiektach. Przekątne i stawy siatki leżą w jednym
// obiekcie (jeden spawn), więc tylko one idą za rozszczepieniem. Złącze zostaje na swoich indeksach — kopia z
// rozszczepienia trafia do innego komponentu, oryginał zostaje w podstawowym. Wcześniej wyglądało jak przekątna
// między komponentami i pękało przy pierwszym przebiegu, bez zdarzenia (test 5.83). Złącze między częściami
// jednego obiektu (ragdoll) niesie flagę isJoint (test 5.84).
fn betweenObjects(a: u32, b: u32) -> bool {
    return unpack_particle(particles[a]).objectId != unpack_particle(particles[b]).objectId;
}

@compute @workgroup_size(64)
fn rewriteSplitConstraints(@builtin(global_invocation_id) id: vec3<u32>) {
    let constraintIdx = id.x;
    if (constraintIdx >= arrayLength(&constraints)) { return; }
    let raw = constraints[constraintIdx];
    let tag = get_constraint_tag(raw);
    if (tag == ConstraintTag_DistanceConstraint) {
        var edge = unpack_constraint_as_distance_constraint(raw);
        if (edge.isRope != 0u || edge.isJoint != 0u || betweenObjects(edge.idxA, edge.idxB)) { return; }
        let faceIdx = aliveFaceOnEdge(findRewriteEdge(edge.idxA, edge.idxB));
        if (faceIdx != 0xffffffffu) {
            edge.idxA = rewrittenFromFace(faceIdx, edge.idxA);
            edge.idxB = rewrittenFromFace(faceIdx, edge.idxB);
        } else if (edge.broken == 0u) {
            // Cross-brace nie jest krawędzią żadnego face. Zachowujemy go tylko,
            // jeśli oba końce nadal występują w tym samym komponencie.
            var component = atomicLoad(&mesh_topology.primaryComponent[edge.idxA]);
            var a = componentVertex(edge.idxA, component);
            var b = componentVertex(edge.idxB, component);
            if (a == 0u || b == 0u) {
                component = atomicLoad(&mesh_topology.primaryComponent[edge.idxB]);
                a = componentVertex(edge.idxA, component);
                b = componentVertex(edge.idxB, component);
            }
            if (a == 0u || b == 0u) {
                edge.broken = 1u;
            } else {
                edge.idxA = a - 1u;
                edge.idxB = b - 1u;
            }
        }
        constraints[constraintIdx] = pack_constraint_from_distance_constraint(edge);
    } else if (tag == ConstraintTag_AreaConstraint) {
        var area = unpack_constraint_as_area_constraint(raw);
        let slot = findRewriteEdge(area.idxA, area.idxB);
        let faceIdx = matchingTriangleFace(slot, area.idxA, area.idxB, area.idxC);
        if (faceIdx == 0xffffffffu) { return; }
        area.idxA = rewrittenFromFace(faceIdx, area.idxA);
        area.idxB = rewrittenFromFace(faceIdx, area.idxB);
        area.idxC = rewrittenFromFace(faceIdx, area.idxC);
        constraints[constraintIdx] = pack_constraint_from_area_constraint(area);
    } else if (tag == ConstraintTag_BendingConstraint) {
        var bend = unpack_constraint_as_bending_constraint(raw);
        if (bend.broken != 0u) { return; }
        var component = atomicLoad(&mesh_topology.primaryComponent[bend.idxA]);
        var a = componentVertex(bend.idxA, component);
        var b = componentVertex(bend.idxB, component);
        var c = componentVertex(bend.idxC, component);
        if (a == 0u || b == 0u || c == 0u) {
            component = atomicLoad(&mesh_topology.primaryComponent[bend.idxB]);
            a = componentVertex(bend.idxA, component);
            b = componentVertex(bend.idxB, component);
            c = componentVertex(bend.idxC, component);
        }
        if (a == 0u || b == 0u || c == 0u) {
            component = atomicLoad(&mesh_topology.primaryComponent[bend.idxC]);
            a = componentVertex(bend.idxA, component);
            b = componentVertex(bend.idxB, component);
            c = componentVertex(bend.idxC, component);
        }
        if (a == 0u || b == 0u || c == 0u) {
            bend.broken = 1u;
        } else {
            bend.idxA = a - 1u;
            bend.idxB = b - 1u;
            bend.idxC = c - 1u;
        }
        constraints[constraintIdx] = pack_constraint_from_bending_constraint(bend);
    } else if (tag == ConstraintTag_AngleConstraint) {
        // Staw jak bending: trzy wierzchołki muszą trafić do jednego komponentu, inaczej pęka.
        var joint = unpack_constraint_as_angle_constraint(raw);
        if (joint.broken != 0u || joint.isJoint != 0u ||
            betweenObjects(joint.idxA, joint.idxB) || betweenObjects(joint.idxB, joint.idxC)) { return; }
        var component = atomicLoad(&mesh_topology.primaryComponent[joint.idxA]);
        var a = componentVertex(joint.idxA, component);
        var b = componentVertex(joint.idxB, component);
        var c = componentVertex(joint.idxC, component);
        if (a == 0u || b == 0u || c == 0u) {
            component = atomicLoad(&mesh_topology.primaryComponent[joint.idxB]);
            a = componentVertex(joint.idxA, component);
            b = componentVertex(joint.idxB, component);
            c = componentVertex(joint.idxC, component);
        }
        if (a == 0u || b == 0u || c == 0u) {
            component = atomicLoad(&mesh_topology.primaryComponent[joint.idxC]);
            a = componentVertex(joint.idxA, component);
            b = componentVertex(joint.idxB, component);
            c = componentVertex(joint.idxC, component);
        }
        if (a == 0u || b == 0u || c == 0u) {
            joint.broken = 1u;
        } else {
            joint.idxA = a - 1u;
            joint.idxB = b - 1u;
            joint.idxC = c - 1u;
        }
        constraints[constraintIdx] = pack_constraint_from_angle_constraint(joint);
    }
}
