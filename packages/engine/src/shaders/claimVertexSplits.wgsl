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

fn allocateParticleCopy(sourceIdx: u32) -> u32 {
    loop {
        let count = atomicLoad(&xpbd_alloc.particleCount);
        if (count >= MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN) { return sourceIdx; }
        let claimed = atomicCompareExchangeWeak(&xpbd_alloc.particleCount, count, count + 1u);
        if (claimed.exchanged) {
            particles[count] = particles[sourceIdx];
            return count;
        }
    }
    // Nieosiągalne (pętla wychodzi tylko przez return), ale naga (WGSL → GLSL dla hosta w Godocie) wymaga
    // wartości zwrotnej na końcu funkcji.
    return sourceIdx;
}

// Faza claim: zwycięzca CAS-a wpisuje klucz, alokuje kopię particla i publikuje
// wynik w splitValues. Przegrani NIC nie czekają — wartości czyta dopiero
// planVertexSplit w NASTĘPNYM dispatchu (granica dispatchu = gwarancja widoczności).
// Spin-wait wewnątrz jednego dispatchu wieszał Adreno (brak forward progress
// między inwokacjami) → VK_ERROR_DEVICE_LOST przy pierwszym pęknięciu mesha.
fn claimVertex(sourceIdx: u32, component: u32) {
    if (atomicLoad(&mesh_topology.primaryComponent[sourceIdx]) == component) { return; }
    let key = component * 16384u + sourceIdx + 1u;
    let start = splitHash(key) & SPLIT_MASK;
    for (var probe = 0u; probe < 128u; probe++) {
        let slot = (start + probe) & SPLIT_MASK;
        var observed = atomicLoad(&mesh_topology.splitKeys[slot]);
        if (observed == 0u) {
            let claimed = atomicCompareExchangeWeak(&mesh_topology.splitKeys[slot], 0u, key);
            observed = claimed.old_value;
            if (claimed.exchanged) {
                let result = allocateParticleCopy(sourceIdx);
                atomicStore(&mesh_topology.splitValues[slot], result + 1u);
                return;
            }
        }
        if (observed == key) { return; }
    }
}

@compute @workgroup_size(64)
fn claimVertexSplits(@builtin(global_invocation_id) id: vec3<u32>) {
    let faceIdx = id.x;
    if (faceIdx >= MESH_TOPOLOGY_FACECOMPONENT_LEN ||
        atomicLoad(&mesh_topology.faceAlive[faceIdx]) == 0u) { return; }
    let component = atomicLoad(&mesh_topology.faceComponent[faceIdx]);
    if (component == 0xffffffffu) { return; }
    let face = unpack_mesh_face(mesh_faces[faceIdx]);
    claimVertex(face.idxA, component);
    claimVertex(face.idxB, component);
    claimVertex(face.idxC, component);
}
