// Raport obiektów, część 2: środek masy i jego prędkość każdej bryły z sum części 1 (względem
// kotwicy) i położenie kotwicy — gotowe wartości dla CPU i dla części 3 (pole względem środka).

@compute @workgroup_size(64)
fn reportObjectFinish(@builtin(global_invocation_id) id: vec3<u32>) {
    let o = id.x; if (o >= OBJECT_REPORTS_OBJECTS_LEN) { return; }
    let anchor = atomicLoad(&object_report.objects[o].anchor);
    let m = f32(atomicLoad(&object_report.objects[o].mass)) / OBJECT_REPORT_MASS_SCALE;
    if (anchor == 0u || m <= 0.0) { return; }
    let a = unpack_particle(particles[0xFFFFFFFFu - anchor]).pos;
    let k = 1.0 / (OBJECT_REPORT_SCALE * m);
    let sum = vec2<f32>(
        f32(bitcast<i32>(atomicLoad(&object_report.objects[o].sum.x))),
        f32(bitcast<i32>(atomicLoad(&object_report.objects[o].sum.y))),
    );
    let vel = vec2<f32>(
        f32(bitcast<i32>(atomicLoad(&object_report.objects[o].vel.x))),
        f32(bitcast<i32>(atomicLoad(&object_report.objects[o].vel.y))),
    );
    object_report.objects[o].center = a + sum * k;
    object_report.objects[o].anchorPos = a;
    object_report.objects[o].velocity = vel * k;
}
