@compute @workgroup_size(64)
fn scatterGridSnap(@builtin(global_invocation_id) id: vec3<u32>) {
    let particle_idx = id.x;
    if (particle_idx >= SPATIALS_COLLISION_NEXT_LEN) { return; }
    let cell = spatial_sort_keys(particle_idx);
    if (cell >= SPATIALS_COLLISION_GRID_LEN) { return; }
    let output = spatial_sort_values_add(cell, 1u);
    spatials_set_collision_next(output, particle_idx);
}
