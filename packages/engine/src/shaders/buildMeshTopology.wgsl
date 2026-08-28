const TOPOLOGY_EDGE_MASK: u32 = 131071u;
const TOPOLOGY_MAX_PROBES: u32 = 128u;

fn topologyEdgeKey(aRaw: u32, bRaw: u32) -> u32 {
    let a = min(aRaw, bRaw);
    let b = max(aRaw, bRaw);
    return a * 16384u + b + 1u;
}

fn topologyHash(key: u32) -> u32 {
    var x = key;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

fn insertTopologyEdge(a: u32, b: u32, faceIdx: u32) {
    let key = topologyEdgeKey(a, b);
    let start = topologyHash(key) & TOPOLOGY_EDGE_MASK;
    for (var probe = 0u; probe < TOPOLOGY_MAX_PROBES; probe++) {
        let slot = (start + probe) & TOPOLOGY_EDGE_MASK;
        var observed = atomicLoad(&mesh_topology.edges[slot].key);
        var inserted = false;
        if (observed == 0u) {
            let claimed = atomicCompareExchangeWeak(&mesh_topology.edges[slot].key, 0u, key);
            if (claimed.exchanged || claimed.old_value == key) {
                observed = key;
                inserted = claimed.exchanged;
            }
        }
        if (observed == key) {
            if (inserted) {
                let activeIdx = atomicAdd(&mesh_topology.activeCount, 1u);
                if (activeIdx < 131072u) {
                    mesh_topology.activeSlots[activeIdx] = slot;
                } else {
                    atomicStore(&mesh_topology.overflow, 1u);
                }
            }
            let encodedFace = faceIdx + 1u;
            var firstValue = atomicLoad(&mesh_topology.edges[slot].faceA);
            if (firstValue == 0u) {
                let first = atomicCompareExchangeWeak(&mesh_topology.edges[slot].faceA, 0u, encodedFace);
                if (first.exchanged || first.old_value == encodedFace) { return; }
                firstValue = first.old_value;
            }
            if (firstValue == encodedFace) { return; }
            var secondValue = atomicLoad(&mesh_topology.edges[slot].faceB);
            if (secondValue == 0u) {
                let second = atomicCompareExchangeWeak(&mesh_topology.edges[slot].faceB, 0u, encodedFace);
                if (second.exchanged) { return; }
            }
            return;
        }
    }
    atomicStore(&mesh_topology.overflow, 1u);
}

@compute @workgroup_size(64)
fn buildMeshTopology(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_DATA_FACES_LEN) { return; }
    let face = unpack_mesh_face(mesh_faces[faceIdx]);
    if (face.alive == 0u) { return; }
    atomicStore(&mesh_topology.faceAlive[faceIdx], 1u);
    atomicStore(&mesh_topology.particleInMesh[face.idxA], 1u);
    atomicStore(&mesh_topology.particleInMesh[face.idxB], 1u);
    atomicStore(&mesh_topology.particleInMesh[face.idxC], 1u);
    insertTopologyEdge(face.idxA, face.idxB, faceIdx);
    insertTopologyEdge(face.idxB, face.idxC, faceIdx);
    insertTopologyEdge(face.idxC, face.idxA, faceIdx);
}
