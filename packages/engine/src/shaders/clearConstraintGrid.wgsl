@compute @workgroup_size(64)
fn clearConstraintGrid(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x < SPATIALS_COLLISION_GRID_LEN) { atomicStore(&spatials.constraint_grid[id.x], 0u); }
}