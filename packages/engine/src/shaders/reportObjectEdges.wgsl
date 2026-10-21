// Raport obiektów, część 3: krawędzie brzegowe bryły — ile ich jest, największe rozciągnięcie
// (długość / originalRest) i 2 × pole ze znakiem strony bryły (solidSide), ujemne dla bryły
// wywiniętej na lewą stronę. Iloczyny liczone względem środka bryły z części 2: z bezwzględnymi
// współrzędnymi suma by przepełniła i32, a dla zamkniętego obwodu punkt odniesienia nie zmienia wyniku.

@compute @workgroup_size(64)
fn reportObjectEdges(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    if (get_constraint_tag(c) != ConstraintTag_DistanceConstraint) { return; }
    let e = unpack_constraint_as_distance_constraint(c);
    if (e.isBoundary == 0u || e.broken != 0u) { return; }
    let pa = unpack_particle(particles[e.idxA]);
    let pb = unpack_particle(particles[e.idxB]);
    if (pa.mass <= 0.0 || pb.mass <= 0.0 || pa.objectId == 0u) { return; }
    let o = min(pa.objectId, 255u);
    if (atomicLoad(&object_report.objects[o].count) == 0u) { return; }
    atomicAdd(&object_report.objects[o].edges, 1u);
    var rest = e.originalRest;
    if (rest <= 1e-6) { rest = e.restValue; }
    if (rest > 1e-6) {
        let ratio = length(pb.pos - pa.pos) / rest;
        atomicMax(&object_report.objects[o].stretch, u32(round(min(ratio, 1e5) * OBJECT_REPORT_STRETCH_SCALE)));
    }
    if (e.solidSide != 0u) {
        let center = object_report.objects[o].center;
        let a = pa.pos - center;
        let b = pb.pos - center;
        let cross = select(-1.0, 1.0, e.solidSide == 1u) * (a.x * b.y - a.y * b.x);
        atomicAdd(&object_report.objects[o].area, bitcast<u32>(i32(round(cross * OBJECT_REPORT_AREA_SCALE))));
    }
}
