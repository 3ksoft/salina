@compute @workgroup_size(64)
fn buildGridSnap(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= SPATIALS_COLLISION_NEXT_LEN) { return; }
    let snap = unpack_particle(particles_snap[i]);
    let cell = gridCellKey(getCellIDClamp(snap.pos));
    let is_active = snap.mass > 0.0 && snap.collisionGroupId != 0u;
    spatial_sort_set_keys(i, select(0xffffffffu, cell, is_active));
    spatial_sort_set_values(i, i);
    if (is_active) {
        spatials_collision_grid_add(cell, 1u);
        // Komórka z nieruchomą cząstką — tylko takie przegląda krawędź ducha; z ruchomą — tylko takie przegląda
        // nieruchoma krawędź terenu w solveMeshCollisions.
        if (snap.isStatic != 0u) { xpbd_acc_staticCells_or(cell >> 5u, 1u << (cell & 31u)); }
        else { xpbd_acc_dynamicCells_or(cell >> 5u, 1u << (cell & 31u)); }
    }
}
