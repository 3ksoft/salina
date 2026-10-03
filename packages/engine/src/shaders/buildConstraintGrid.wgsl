// Per-constraint: rejestruje boundary-distance constraint pod komórką jego punktu środkowego.
// MPM-particle scan w mpmG2p szuka constraintów w 5×5 sąsiadujących komórkach (zob. NOTES.md #2).
// Siatka obejmuje WSZYSTKIE brzegi (też collidesWithMpm=false) — czyta ją też resolvePenetrations;
// przebiegi MPM odsiewają flagę same.
@compute @workgroup_size(64)
fn buildConstraintGrid(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    var key = 0xffffffffu;
    if (get_constraint_tag(c) == ConstraintTag_DistanceConstraint) {
        let flags = unpack_constraint_as_distance_constraint(c);
        if (flags.isBoundary != 0u) {
            let a = unpack_particle(particles[flags.idxA]).pos;
            let b = unpack_particle(particles[flags.idxB]).pos;
            let cellXY = getCellIDClamp((a + b) * 0.5);
            key = cellXY.x + cellXY.y * GRID_CELL_SIZE;
        }
    }
    atomicStore(&spatial_sort.keys[i], key);
    atomicStore(&spatial_sort.values[i], i);
}
