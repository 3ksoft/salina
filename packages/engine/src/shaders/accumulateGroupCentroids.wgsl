// Środki brył (dynamicznych cząstek) per grupa kolizji dla resolvePenetrations: suma pozycji
// w fixed-point (GROUP_CENTROID_SCALE) i liczba. Do tego półki, pod którymi bryła choć częściowo
// jest (xpbd_acc.shelfBelow) — dla solveColliders. Akumulatory zeruje czyszczenie xpbd_acc na
// początku substepu.

@compute @workgroup_size(64)
fn accumulateGroupCentroids(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= XPBD_ACCUMULATORS_INSIDE_LEN) { return; }
    let p = unpack_particle(particles_snap[i]);
    if (p.mass <= 0.0 || p.isStatic != 0u || p.collisionGroupId == 0u) { return; }
    let g = min(p.collisionGroupId, 255u);
    atomicAdd(&xpbd_acc.groupSum[g].x, bitcast<u32>(i32(round(p.pos.x * GROUP_CENTROID_SCALE))));
    atomicAdd(&xpbd_acc.groupSum[g].y, bitcast<u32>(i32(round(p.pos.y * GROUP_CENTROID_SCALE))));
    atomicAdd(&xpbd_acc.groupCount[g], 1u);
    // Cząstka w zasięgu półki, która na POCZĄTKU substepu (prevPos) nie była cała nad jej wierzchem —
    // ten sam test co dla pojedynczej cząstki w solveColliders. Z pozycji po kroku szybko spadająca
    // bryła miała spód już w półce i przelatywała przez nią.
    let count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
    for (var k = 0u; k < count; k++) {
        let c0 = simulation_colliders(k);
        if (c0.enabled == 0u || c0.oneWay == 0u || c0.passXpbd != 0u) { continue; }
        let s = colliderShelf(colliderPlaced(c0), p.prevPos, p.radius);
        if (s.y == 0.0 || s.x >= p.radius - ONE_WAY_SLOP) { continue; }
        let bit = g * SIMULATION_COLLIDERS_LEN + k;
        atomicOr(&xpbd_acc.shelfBelow[bit >> 5u], 1u << (bit & 31u));
    }
}
