@compute @workgroup_size(64)
fn snapshotStructuralDegree(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i >= XPBD_WORKSPACE_STRUCTURALDEGREESNAPSHOT_LEN) { return; }
    var value = atomicLoad(&structural_degree.values[i]);
    if ((unpack_particle(particles[i]).flags & 1u) != 0u) {
        value |= 0x20000000u;
    }
    // Bit 28 odróżnia historyczne pochodzenie z mesha od faktycznego udziału
    // w przynajmniej jednym żywym face aktualnej topologii.
    if (atomicLoad(&mesh_topology.particleInMesh[i]) != 0u) {
        value |= 0x10000000u;
    }
    structural_degree_snapshot[i] = value;
}
