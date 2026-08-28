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

@compute @workgroup_size(64)
fn attachMeshTopologyConstraints(@builtin(global_invocation_id) id: vec3<u32>) {
    let constraintIdx = id.x;
    if (constraintIdx >= arrayLength(&constraints)) { return; }
    let raw = constraints[constraintIdx];
    if (get_constraint_tag(raw) != ConstraintTag_DistanceConstraint) { return; }
    let edge = unpack_constraint_as_distance_constraint(raw);
    if (edge.isRope != 0u) { return; }

    let key = topologyEdgeKey(edge.idxA, edge.idxB);
    let start = topologyHash(key) & TOPOLOGY_EDGE_MASK;
    for (var probe = 0u; probe < TOPOLOGY_MAX_PROBES; probe++) {
        let slot = (start + probe) & TOPOLOGY_EDGE_MASK;
        let found = atomicLoad(&mesh_topology.edges[slot].key);
        if (found == key) {
            atomicStore(&mesh_topology.edges[slot].constraintIdx, constraintIdx + 1u);
            return;
        }
        if (found == 0u) { return; }
    }
}
