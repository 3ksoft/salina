// mpmCellRanges[cell] = packed(start,count) into the arrays sorted by buildMpmSortKeys,
// plus active 8x8 grid tiles (covering each cell's 3x3 P2G stencil) for indirect mpmGridSolve.
@compute @workgroup_size(64)
fn finalizeMpmSortRanges(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    let state = unpack_words_to_simulation_state(state_raw);
    let count = state.mpmParticleCount;
    if (i >= count) { return; }

    let key = spatial_sort_keys(i);
    if (key >= SPATIAL_SORT_WORKSPACE_MPMCELLRANGES_LEN) { return; }
    if (i > 0u && spatial_sort_keys(i - 1u) == key) { return; }

    var end = i + 1u;
    while (end < count && spatial_sort_keys(end) == key) { end += 1u; }
    spatial_sort_set_mpmCellRanges(key, i | ((end - i) << 16u));

    // Oznacz kafle 8×8, które dostaną masę z 3×3 jądra P2G dla tej komórki bazowej.
    let grid_res = state.mpmGridRes;
    let tiles_x = (grid_res + 7u) >> 3u;
    let base_x = key % grid_res;
    let base_y = key / grid_res;
    let tx0 = base_x >> 3u;
    let tx1 = min((base_x + 2u) >> 3u, tiles_x - 1u);
    let ty0 = base_y >> 3u;
    let ty1 = min((base_y + 2u) >> 3u, tiles_x - 1u);
    for (var ty = ty0; ty <= ty1; ty++) {
        for (var tx = tx0; tx <= tx1; tx++) {
            let tid = ty * tiles_x + tx;
            let bit = 1u << (tid & 31u);
            if ((mpm_grid_tiles_seen_or(tid >> 5u, bit) & bit) == 0u) {
                let slot = mpm_grid_tiles_dispatchX_add(1u);
                if (slot < MPM_GRID_TILES_TILES_LEN) {
                    mpm_grid_tiles_set_tiles(slot, tid);
                }
            }
        }
    }
}
