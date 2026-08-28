const SPLIT_MASK: u32 = 131071u;

fn splitHash(key: u32) -> u32 {
    var x = key;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

// Czysty lookup w split mapie wypełnionej przez claimVertexSplits (poprzedni
// dispatch). Bez CAS-ów i bez czekania — wartość albo już jest, albo vertex
// zostaje przy oryginalnym indeksie (mapa pełna / alokator wyczerpany).
fn plannedVertex(sourceIdx: u32, component: u32) -> u32 {
    if (atomicLoad(&mesh_topology.primaryComponent[sourceIdx]) == component) {
        return sourceIdx;
    }
    let key = component * 16384u + sourceIdx + 1u;
    let start = splitHash(key) & SPLIT_MASK;
    for (var probe = 0u; probe < 128u; probe++) {
        let slot = (start + probe) & SPLIT_MASK;
        let observed = atomicLoad(&mesh_topology.splitKeys[slot]);
        if (observed == key) {
            let encoded = atomicLoad(&mesh_topology.splitValues[slot]);
            if (encoded != 0u) { return encoded - 1u; }
            return sourceIdx;
        }
        if (observed == 0u) { return sourceIdx; }
    }
    return sourceIdx;
}

@compute @workgroup_size(64)
fn planVertexSplit(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN ||
        atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { return; }
    let component = atomicLoad(&mesh_topology.faceComponent[faceIdx]);
    if (component == 0xffffffffu) { return; }
    let face = unpack_mesh_face(mesh_faces[faceIdx]);
    mesh_topology.faceRewriteA[faceIdx] = plannedVertex(face.idxA, component);
    mesh_topology.faceRewriteB[faceIdx] = plannedVertex(face.idxB, component);
    mesh_topology.faceRewriteC[faceIdx] = plannedVertex(face.idxC, component);
}
