@compute @workgroup_size(64)

fn clearGrid(@builtin(global_invocation_id) id: vec3<u32>) {
    if (id.x < SPATIALS_COLLISION_GRID_LEN) { spatials_set_collision_grid(id.x, 0u); }
}