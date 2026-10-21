// Raport obiektów, część 4: żywe ścianki siatki bryły i ile z nich jest odwróconych. Spawn i import
// ujednolicają nawinięcie (przeciwnie do zegara), więc odwrócona ścianka to przekręcona, zmięta albo
// przebita bryła — bez sprawdzania przecięć obwodu na CPU. Ścianka z trzech cząstek obwodu na jednej
// prostej ma pole ~0 już przy spawnie i lada ugięcie przewraca jej znak — liczy się więc dopiero
// pole poniżej −OBJECT_REPORT_INVERTED · (|ab|² + |ac|²) / 2 (sinus kąta odwrócenia).

@compute @workgroup_size(64)
fn reportObjectFaces(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&mesh_faces)) { return; }
    let f = unpack_mesh_face(mesh_faces[i]);
    if (f.alive == 0u || f.objectId == 0u) { return; }
    let o = min(f.objectId, 255u);
    if (atomicLoad(&object_report.objects[o].count) == 0u) { return; }
    let a = unpack_particle(particles[f.idxA]).pos;
    let ab = unpack_particle(particles[f.idxB]).pos - a;
    let ac = unpack_particle(particles[f.idxC]).pos - a;
    atomicAdd(&object_report.objects[o].faces, 1u);
    let cross = ab.x * ac.y - ab.y * ac.x;
    if (cross < -OBJECT_REPORT_INVERTED * 0.5 * (dot(ab, ab) + dot(ac, ac))) {
        atomicAdd(&object_report.objects[o].inverted, 1u);
    }
}
