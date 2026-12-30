var<workgroup> collision_block_counts: array<u32, 128>;
var<workgroup> collision_block_offsets: array<u32, 128>;

@compute @workgroup_size(128)
fn scanGridSnap(@builtin(local_invocation_id) id: vec3<u32>) {
    let tid = id.x;
    // Tylko używana część siatki (params.collisionGrid*): pojemność to 64k komórek, a jedna grupa
    // robocza przechodzi je szeregowo — mały świat płaciłby za cały bufor.
    let cell_count = min(gridCellCount(), SPATIALS_COLLISION_GRID_LEN);
    let block_size = (cell_count + 127u) / 128u;
    let begin = tid * block_size;
    let end = min(begin + block_size, cell_count);
    var block_count = 0u;
    for (var cell = begin; cell < end; cell++) {
        block_count += spatials_collision_grid(cell);
    }
    collision_block_counts[tid] = block_count;
    workgroupBarrier();
    if (tid == 0u) {
        var running = 0u;
        for (var block = 0u; block < 128u; block++) {
            collision_block_offsets[block] = running;
            running += collision_block_counts[block];
        }
    }
    workgroupBarrier();
    var offset = collision_block_offsets[tid];
    for (var cell = begin; cell < end; cell++) {
        let count = spatials_collision_grid(cell);
        spatial_sort_set_values(cell, offset);
        spatials_set_collision_grid(cell, offset | (count << 16u));
        offset += count;
    }
}
