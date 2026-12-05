const DEAD_FACE_EDGE_MASK: u32 = 131071u;
const DEAD_FACE_MAX_PROBES: u32 = 128u;

fn deadFaceEdgeKey(aRaw: u32, bRaw: u32) -> u32 {
    let a = min(aRaw, bRaw);
    let b = max(aRaw, bRaw);
    return a * 16384u + b + 1u;
}

fn deadFaceHash(key: u32) -> u32 {
    var x = key;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

// Lustro SLIVER_EDGE_SQ_PER_AREA z solveConstraints.wgsl.
const FACE_SLIVER_EDGE_SQ_PER_AREA: f32 = 56.25;

// Wierzchołek siedzi w cudzej bryle albo z niej wychodzi (maska grup z resolvePenetrations).
fn faceVertexInside(i: u32) -> bool {
    return i < XPBD_ACCUMULATORS_INSIDE_LEN && xpbd_acc.inside[i] != 0u;
}

// Lustro ENGINE.PARTICLE_SPILL_SHIFT (schema/src/engine.ts): wysyp cząstki, MpmType + 1 (0 — gruz wg materiału).
const PARTICLE_SPILL_SHIFT: u32 = 25u;

fn particleSpill(flags: u32) -> u32 {
    return (flags >> PARTICLE_SPILL_SHIFT) & 31u;
}

// Wierzchołek gorętszy niż zapłon swojego materiału (XpbdMaterial.ignitionTemp > 0).
fn faceVertexHot(p: Particle) -> bool {
    let ign = simulation.xpbd_materials[min(p.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)].ignitionTemp;
    return ign > 0.0 && p.temp >= ign;
}

fn faceBurnHash(faceIdx: u32, tick: u32) -> f32 {
    var x = faceIdx * 747796405u + tick * 2891336453u + 1u;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return f32(x >> 8u) / 16777216.0;
}

fn faceEdgeBroken(a: u32, b: u32) -> bool {
    let key = deadFaceEdgeKey(a, b);
    let start = deadFaceHash(key) & DEAD_FACE_EDGE_MASK;
    for (var probe = 0u; probe < DEAD_FACE_MAX_PROBES; probe++) {
        let slot = (start + probe) & DEAD_FACE_EDGE_MASK;
        let found = atomicLoad(&mesh_topology.edges[slot].key);
        if (found == 0u) { return false; }
        if (found != key) { continue; }
        let constraintRef = atomicLoad(&mesh_topology.edges[slot].constraintIdx);
        if (constraintRef == 0u) { return false; }
        let raw = constraints[constraintRef - 1u];
        return get_constraint_tag(raw) == ConstraintTag_DistanceConstraint
            && unpack_constraint_as_distance_constraint(raw).broken != 0u;
    }
    return false;
}

@compute @workgroup_size(64)
fn markDeadFaces(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= arrayLength(&mesh_faces)) { return; }
    if (atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { return; }
    var face = unpack_mesh_face(mesh_faces[faceIdx]);
    if (face.alive == 0u) {
        atomicStore(&mesh_topology.faceAlive[faceIdx], 0u);
        return;
    }

    // Pęknięcia zapamiętane w ściance (MeshFace.brokenEdges) plus zauważone teraz. Sam odczyt więzów nie wystarcza:
    // po rozszczepieniu wierzchołków więz pękniętej krawędzi wspólnej z sąsiadem zostaje przy jednym z nich, a drugi
    // ma ją na nowych indeksach bez więzu — faceEdgeBroken mówi wtedy „cała” i ścianka żyła z jednym prawdziwym
    // bokiem, rozciągana przez pół ekranu (test 5.66).
    var mask = face.brokenEdges;
    mask |= select(0u, 1u, faceEdgeBroken(face.idxA, face.idxB));
    mask |= select(0u, 2u, faceEdgeBroken(face.idxB, face.idxC));
    mask |= select(0u, 4u, faceEdgeBroken(face.idxC, face.idxA));
    let pa = unpack_particle(particles[face.idxA]);
    let pb = unpack_particle(particles[face.idxB]);
    let pc = unpack_particle(particles[face.idxC]);
    // Drzazga: bok ponad skalę trójkąta ze spawnu × 3 (FACE_SLIVER_EDGE_SQ_PER_AREA, lustro bezpiecznika więzu pola
    // w solveConstraints). Krawędź bez więzu (po rozszczepieniu został przy sąsiedzie) faceEdgeBroken uznaje za
    // całą, więc ścianka trzymana samym polem żyła, rysując kolec przez pół świata. Trójkąty
    // z trzema nieruchomymi wierzchołkami mogą być smukłe już w geometrii terenu.
    if (face.restArea > 0.0 && (pa.isStatic == 0u || pb.isStatic == 0u || pc.isStatic == 0u)) {
        let ab = pb.pos - pa.pos;
        let bc = pc.pos - pb.pos;
        let ca = pa.pos - pc.pos;
        if (max(dot(ab, ab), max(dot(bc, bc), dot(ca, ca))) > FACE_SLIVER_EDGE_SQ_PER_AREA * face.restArea) { mask = 7u; }
    }
    // Zapłon: wierzchołek gorętszy niż zapłon jego materiału — ścianka płonie z szansą burnRate · dt na krok solvera
    // (losowo: sąsiednie ścianki dzielą wierzchołki, bez tego ogień szedł o rząd ścianek na podkrok). Umiera jak
    // pęknięta, a ziarna z FaceDeath.temp wychodzą gorącym paliwem (Physics.faceGrains).
    {
        var hot = pa;
        if (faceVertexHot(pb) && (!faceVertexHot(hot) || pb.temp > hot.temp)) { hot = pb; }
        if (faceVertexHot(pc) && (!faceVertexHot(hot) || pc.temp > hot.temp)) { hot = pc; }
        if (faceVertexHot(hot)) {
            let rate = simulation.xpbd_materials[min(hot.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)].burnRate;
            let state = unpack_words_to_simulation_state(state_raw);
            if (faceBurnHash(faceIdx, state.tick) < rate * state.dt) { mask = 7u; }
        }
    }
    // Area constraint opisuje sztywność pola, nie istnienie powierzchni. Może
    // pęknąć wcześniej niż szkielet distance; usunięcie wtedy face wygryzało
    // duże połacie poprawnej geometrii. Face umiera dopiero po utracie większości
    // swojej topologicznej ramy.
    if (countOneBits(mask) < 2u) {
        if (mask != face.brokenEdges) {
            face.brokenEdges = mask;
            mesh_faces[faceIdx] = pack_mesh_face(face);
        }
        return;
    }

    face.brokenEdges = mask;
    face.alive = 0u;
    mesh_faces[faceIdx] = pack_mesh_face(face);
    atomicStore(&mesh_topology.faceAlive[faceIdx], 0u);

    // Zdarzenie dla Physics.fractureGrains: trójkąt teraz (zanim osierocone wierzchołki odpadną i wpadną
    // w bryłę — z własną bryłą się nie zderzają) i przesunięcie jego środka w tym podkroku.
    let slot = atomicAdd(&faceDeaths.cursor, 1u);
    if (slot < FACE_DEATHS_EVENTS_LEN) {
        let d = ((pa.pos - pa.prevPos) + (pb.pos - pb.prevPos) + (pc.pos - pc.prevPos)) / 3.0;
        // Ścianka w cudzej bryle (wierzchołek z niej wychodzi — xpbd_acc.inside z resolvePenetrations): miejsce
        // zajęte, ziarna nie sypią się (restArea −1, Physics.faceGrains). Wysypane trafiały do wnętrza tamtej —
        // blaszany robot pękający pod gumową kaczką napompował ją złomem jak balon aż do wybuchu (test 5.70).
        let occupied = faceVertexInside(face.idxA) || faceVertexInside(face.idxB) || faceVertexInside(face.idxC);
        // ENGINE.PARTICLE_FLAG_NO_DEBRIS: podpory we wnętrzu pustej skorupy nie są materiałem na odłamki.
        let support = 0x80000000u;
        let materialVertices = select(1.0, 0.0, (pa.flags & support) != 0u)
            + select(1.0, 0.0, (pb.flags & support) != 0u)
            + select(1.0, 0.0, (pc.flags & support) != 0u);
        let rest = select(face.restArea * (materialVertices / 3.0), -1.0, occupied || materialVertices == 0.0);
        // Wysyp ścianki: wspólny dla co najmniej dwóch wierzchołków — brzeg zawartości (jeden wierzchołek we
        // wnętrzu) sypie jeszcze gruzem skorupy.
        let sa = particleSpill(pa.flags);
        let sb = particleSpill(pb.flags);
        let sc = particleSpill(pc.flags);
        let spill = select(select(0u, sb, sb == sc), sa, sa == sb || sa == sc);
        // Materiał najgorętszego wierzchołka: spalona ścianka sypie jego paliwem (brzeg drewna z plastikiem).
        var hot = pa;
        if (pb.temp > hot.temp) { hot = pb; }
        if (pc.temp > hot.temp) { hot = pc; }
        faceDeaths.events[slot] = pack_face_death(FaceDeath(pa.pos.x, pa.pos.y, pb.pos.x, pb.pos.y, pc.pos.x, pc.pos.y, d.x, d.y, u32(hot.material), u32(pa.collisionGroupId), rest, spill, hot.temp));
    }
}
