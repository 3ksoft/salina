@compute @workgroup_size(64)
fn buildGridSnap(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= SPATIALS_COLLISION_NEXT_LEN) { return; }
    let snap = unpack_particle(particles_snap[i]);
    let cell = getCellIDClamp(snap.pos).x + getCellIDClamp(snap.pos).y * GRID_CELL_SIZE;
    let is_active = snap.mass > 0.0 && snap.collisionGroupId != 0u;
    atomicStore(&spatial_sort.keys[i], select(0xffffffffu, cell, is_active));
    atomicStore(&spatial_sort.values[i], i);
    if (is_active) {
        atomicAdd(&spatials.collision_grid[cell], 1u);
    }
}
