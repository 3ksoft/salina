@compute @workgroup_size(64)
fn buildMpmSortKeys(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i >= arrayLength(&mpm_particles)) { return; }
    let state = unpack_words_to_simulation_state(state_raw);
    let pt = unpack_mpm_particle(mpm_particles[i]);
    var key = 0xffffffffu;
    if (pt.mass > 0.0) {
        let grid_res = i32(state.mpmGridRes);
        let dx = state.mpm_dx;
        let margin = 2.0 * dx;
        let px = clamp(pt.pos.x, state.domainOffset.x + margin, state.domainOffset.x + f32(grid_res) * dx - margin);
        let py = clamp(pt.pos.y, state.domainOffset.y + margin, state.domainOffset.y + f32(grid_res) * dx - margin);
        let base_x = clamp(
            i32(floor((px - state.domainOffset.x) * state.mpm_invDx - 0.5)),
            0i,
            grid_res - 3,
        );
        let base_y = clamp(
            i32(floor((py - state.domainOffset.y) * state.mpm_invDx - 0.5)),
            0i,
            grid_res - 3,
        );
        key = u32(base_x + base_y * grid_res);
    }
    spatial_sort_set_keys(i, key);
    spatial_sort_set_values(i, i);
}
