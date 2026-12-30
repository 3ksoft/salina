// collision_grid[cell] = packed(start,count), collision_next[start..] = particle indices.
// Diagnostyczna ścieżka A/B dla pełnego radix sortu; produkcyjnie używamy counting sortu.
@compute @workgroup_size(64)
fn finalizeGridSnapRadix(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    let count = min(atomicLoad(&xpbd_alloc.particleCount), SPATIALS_COLLISION_NEXT_LEN);
    if (i >= count) { return; }

    let key = spatial_sort_keys(i);
    spatials_set_collision_next(i, spatial_sort_values(i));
    if (key >= SPATIALS_COLLISION_GRID_LEN) { return; }
    if (i > 0u && spatial_sort_keys(i - 1u) == key) { return; }

    var end = i + 1u;
    while (end < count && spatial_sort_keys(end) == key) { end += 1u; }
    let run_count = end - i;
    spatials_set_collision_grid(key, i | (run_count << 16u));
}
