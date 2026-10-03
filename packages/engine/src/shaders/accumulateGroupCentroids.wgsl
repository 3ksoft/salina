// Środki brył (dynamicznych cząstek) per grupa kolizji dla resolvePenetrations: suma pozycji
// w fixed-point (GROUP_CENTROID_SCALE) i liczba. Akumulatory zeruje czyszczenie xpbd_acc na
// początku substepu. Czytają je resolvePenetrations i solveColliders (półki).

@compute @workgroup_size(64)
fn accumulateGroupCentroids(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= XPBD_ACCUMULATORS_INSIDE_LEN) { return; }
    let p = unpack_particle(particles_snap[i]);
    if (p.mass <= 0.0 || p.isStatic != 0u || p.collisionGroupId == 0u) { return; }
    let g = min(p.collisionGroupId, 255u);
    atomicAdd(&xpbd_acc.groupSum[g].x, bitcast<u32>(i32(round(p.pos.x * GROUP_CENTROID_SCALE))));
    atomicAdd(&xpbd_acc.groupSum[g].y, bitcast<u32>(i32(round(p.pos.y * GROUP_CENTROID_SCALE))));
    atomicAdd(&xpbd_acc.groupCount[g], 1u);
    // Najniższy punkt z POCZĄTKU substepu (prevPos), jak test pojedynczej cząstki w półce: z pozycji
    // po kroku szybko spadająca bryła miała spód już w półce i przelatywała przez nią.
    atomicMax(&xpbd_acc.groupLow[g], u32(max((GROUP_LOW_OFFSET - (p.prevPos.y - p.radius)) * GROUP_CENTROID_SCALE, 1.0)));
}
