@compute @workgroup_size(64)
fn clearStructuralDegree(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i >= 16384u) { return; }
    atomicStore(&structural_degree.values[i], 0u);
}
