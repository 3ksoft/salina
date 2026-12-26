// constraint_grid[cell] = packed(start,count), constraint_next[start..] = constraint indices.
@compute @workgroup_size(64)
fn finalizeConstraintGrid(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    let count = min(atomicLoad(&xpbd_alloc.constraintCount), SPATIALS_CONSTRAINT_NEXT_LEN);
    if (i >= count) { return; }

    let key = spatial_sort_keys(i);
    spatials_set_constraint_next(i, spatial_sort_values(i));
    if (key >= SPATIALS_CONSTRAINT_GRID_LEN) { return; }
    if (i > 0u && spatial_sort_keys(i - 1u) == key) { return; }

    var end = i + 1u;
    while (end < count && spatial_sort_keys(end) == key) { end += 1u; }
    let run_count = end - i;
    // Przy desktopowym limicie 65536 pełny bufor nie mieści count w 16 bitach.
    // Preset mobile ma mniejszy limit, więc sentinel pozostaje po prostu nieosiągalny.
    let full_domain_run = SPATIALS_CONSTRAINT_NEXT_LEN > 0xffffu &&
        i == 0u && run_count == SPATIALS_CONSTRAINT_NEXT_LEN;
    let packed = select(i | (run_count << 16u), 0xffffffffu, full_domain_run);
    spatials_set_constraint_grid(key, packed);
}
