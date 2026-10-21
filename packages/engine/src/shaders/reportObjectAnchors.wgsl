// Raport obiektów, część 0 (Physics.objectReports): kotwica każdej bryły — jej ruchoma cząstka
// o najniższym indeksie. Część 1 sumuje położenia względem niej (małe liczby, bez przepełnień).

@compute @workgroup_size(64)
fn reportObjectAnchors(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let p = unpack_particle(particles[i]);
    if (p.mass <= 0.0 || p.isStatic != 0u || p.objectId == 0u) { return; }
    atomicMax(&object_report.objects[min(p.objectId, 255u)].anchor, 0xFFFFFFFFu - i);
}
