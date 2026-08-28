// mpmCellRanges[cell] = packed(start,count) into the arrays sorted by buildMpmSortKeys.
@compute @workgroup_size(64)
fn finalizeMpmSortRanges(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    let state = unpack_words_to_simulation_state(state_raw);
    let count = state.mpmParticleCount;
    if (i >= count) { return; }

    let key = atomicLoad(&spatial_sort.keys[i]);
    if (key >= SPATIAL_SORT_WORKSPACE_MPMCELLRANGES_LEN) { return; }
    if (i > 0u && atomicLoad(&spatial_sort.keys[i - 1u]) == key) { return; }

    var end = i + 1u;
    while (end < count && atomicLoad(&spatial_sort.keys[end]) == key) { end += 1u; }
    atomicStore(&spatial_sort.mpmCellRanges[key], i | ((end - i) << 16u));
}
