@compute @workgroup_size(64)
fn buildMpmSortKeys(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i >= arrayLength(&mpm_particles)) { return; }
    let state = unpack_words_to_simulation_state(state_raw);
    let pt = unpack_mpm_particle(mpm_particles[i]);
    var key = 0xffffffffu;
    if (pt.mass > 0.0) {
        let grid_res = i32(state.mpmGridRes);
        let base_x = clamp(
            i32(floor((pt.pos.x - state.domainOffset.x) * state.mpm_invDx - 0.5)),
            0i,
            grid_res - 3,
        );
        let base_y = clamp(
            i32(floor((pt.pos.y - state.domainOffset.y) * state.mpm_invDx - 0.5)),
            0i,
            grid_res - 3,
        );
        key = u32(base_x + base_y * grid_res);
    }
    atomicStore(&spatial_sort.keys[i], key);
    atomicStore(&spatial_sort.values[i], i);
}
