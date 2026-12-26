var<workgroup> active_counts: array<u32, 128>;
var<workgroup> active_offsets: array<u32, 128>;

// Deterministyczna kompaktacja niepustych komórek. Każdy wątek obsługuje spójny
// blok cell IDs, a mały scan 128 sum blokowych wyznacza rozłączne zakresy wyjścia.
@compute @workgroup_size(128)
fn compactMpmActiveCells(@builtin(local_invocation_id) id: vec3<u32>) {
    let tid = id.x;
    // Tylko używana część gridu — pojemność (512²) jest większa niż domyślna rozdzielczość.
    let state = unpack_words_to_simulation_state(state_raw);
    let cell_count = min(state.mpmGridRes * state.mpmGridRes, SPATIAL_SORT_WORKSPACE_MPMCELLRANGES_LEN);
    let block_size = (cell_count + 127u) / 128u;
    let begin = tid * block_size;
    let end = min(begin + block_size, cell_count);

    var local_count = 0u;
    for (var cell = begin; cell < end; cell++) {
        if (spatial_sort_mpmCellRanges(cell) != 0u) {
            local_count += 1u;
        }
    }
    active_counts[tid] = local_count;
    workgroupBarrier();

    if (tid == 0u) {
        var running = 0u;
        for (var block = 0u; block < 128u; block++) {
            active_offsets[block] = running;
            running += active_counts[block];
        }
        spatial_sort_set_mpmActiveCellCount(running);
    }
    workgroupBarrier();

    var output = active_offsets[tid];
    for (var cell = begin; cell < end; cell++) {
        if (spatial_sort_mpmCellRanges(cell) != 0u) {
            spatial_sort_set_mpmActiveCells(output, cell);
            output += 1u;
        }
    }
}
