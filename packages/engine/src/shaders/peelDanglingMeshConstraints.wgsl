@compute @workgroup_size(64)
fn peelDanglingMeshConstraints(@builtin(global_invocation_id) id: vec3<u32>) {
    let constraintIdx = id.x;
    if (constraintIdx >= arrayLength(&constraints)) { return; }
    let raw = constraints[constraintIdx];
    if (get_constraint_tag(raw) != ConstraintTag_DistanceConstraint) { return; }
    var edge = unpack_constraint_as_distance_constraint(raw);
    if (edge.broken != 0u || edge.isRope != 0u) { return; }

    let inMeshA = atomicLoad(&mesh_topology.particleInMesh[edge.idxA]) != 0u;
    let inMeshB = atomicLoad(&mesh_topology.particleInMesh[edge.idxB]) != 0u;
    if (!inMeshA || !inMeshB) { return; } // standalone constraint
    let degreeA = atomicLoad(&structural_degree.values[edge.idxA]);
    let degreeB = atomicLoad(&structural_degree.values[edge.idxB]);
    let anchored = ((degreeA | degreeB) & 0x40000000u) != 0u;
    let dangling = (degreeA & 0xffffu) <= 1u || (degreeB & 0xffffu) <= 1u;
    if (anchored || !dangling) { return; }

    edge.broken = 1u;
    constraints[constraintIdx] = pack_constraint_from_distance_constraint(edge);
}
