// Raport obiektów, część 1: liczba ruchomych cząstek, środek masy i jego prędkość oraz prostokąt
// otaczający każdej bryły (objectId), po całym kroku. Statyczne (teren, kotwice) nie wchodzą —
// obiekt bez ruchomych cząstek ma count = 0 i reszta raportu go pomija. Położenia względem
// kotwicy z części 0; środek składa część 2 (reportObjectFinish), potem krawędzie i ścianki.

@compute @workgroup_size(64)
fn reportObjectParticles(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let p = unpack_particle(particles[i]);
    if (p.mass <= 0.0 || p.isStatic != 0u || p.objectId == 0u) { return; }
    let o = min(p.objectId, 255u);
    let anchor = unpack_particle(particles[0xFFFFFFFFu - atomicLoad(&object_report.objects[o].anchor)]).pos;
    let d = (p.pos - anchor) * p.mass * OBJECT_REPORT_SCALE;
    let v = (p.pos - p.prevPos) / simulation_params_dt() * p.mass * OBJECT_REPORT_SCALE;
    atomicAdd(&object_report.objects[o].count, 1u);
    atomicAdd(&object_report.objects[o].mass, u32(round(p.mass * OBJECT_REPORT_MASS_SCALE)));
    atomicAdd(&object_report.objects[o].sum.x, bitcast<u32>(i32(round(d.x))));
    atomicAdd(&object_report.objects[o].sum.y, bitcast<u32>(i32(round(d.y))));
    atomicAdd(&object_report.objects[o].vel.x, bitcast<u32>(i32(round(v.x))));
    atomicAdd(&object_report.objects[o].vel.y, bitcast<u32>(i32(round(v.y))));
    // Prostokąt z promieniem cząstek; min jako atomicMax z (OFFSET − x), więc 0 po czyszczeniu = pusto.
    let lo = p.pos - vec2<f32>(p.radius);
    let hi = p.pos + vec2<f32>(p.radius);
    atomicMax(&object_report.objects[o].low.x, u32(max((OBJECT_REPORT_BOX_OFFSET - lo.x) * OBJECT_REPORT_SCALE, 1.0)));
    atomicMax(&object_report.objects[o].low.y, u32(max((OBJECT_REPORT_BOX_OFFSET - lo.y) * OBJECT_REPORT_SCALE, 1.0)));
    atomicMax(&object_report.objects[o].high.x, u32(max((OBJECT_REPORT_BOX_OFFSET + hi.x) * OBJECT_REPORT_SCALE, 1.0)));
    atomicMax(&object_report.objects[o].high.y, u32(max((OBJECT_REPORT_BOX_OFFSET + hi.y) * OBJECT_REPORT_SCALE, 1.0)));
}
