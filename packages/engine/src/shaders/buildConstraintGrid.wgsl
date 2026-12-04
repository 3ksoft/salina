// Per-constraint: rejestruje boundary-distance constraint pod komórką jego punktu środkowego.
// MPM-particle scan w mpmG2p szuka constraintów w 5×5 sąsiadujących komórkach (zob. NOTES.md #2).
// Siatka obejmuje WSZYSTKIE żywe brzegi (też collidesWithMpm=false; zerwane — póki boundaryEdgeLive) — czyta ją też
// resolvePenetrations; przebiegi MPM odsiewają flagę same.
//
// Krawędź martwej cząstki (masa 0) nie trafia do siatki — jak martwa cząstka do siatki cząstek
// (buildGridSnap). Gra „usuwa" bryłę zerując masę, a slot zwalnia dopiero kompaktowanie: martwe
// krawędzie zbierały się w komórce, w której gra odkłada martwe cząstki, i każdy skan 5×5 obok
// niej (rozplątywanie, kontakt i siatka MPM) przechodził je szeregowo w każdym substepie — w mniam
// po kilku minutach kopania krok rósł z 13 do 30 ms. Woda odbijała się też od bryły zabitej
// w miejscu, bo kontakt MPM nie sprawdzał masy. Test 5.25.
//
// Komórki z krawędzią, której koniec jest ruchomy, trafiają do xpbd_acc.dynamicCells — nieruchome
// cząstki w resolvePenetrations przeglądają tylko je. Komórki z krawędzią nieruchomą — do
// xpbd_acc.staticCells (razem z nieruchomymi cząstkami z buildGridSnap); duchy przeglądają tylko je.
@compute @workgroup_size(64)
fn buildConstraintGrid(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    var key = 0xffffffffu;
    if (get_constraint_tag(c) == ConstraintTag_DistanceConstraint) {
        let flags = unpack_constraint_as_distance_constraint(c);
        if (flags.isBoundary != 0u) {
            let a = unpack_particle(particles[flags.idxA]);
            let b = unpack_particle(particles[flags.idxB]);
            if (a.mass > 0.0 && b.mass > 0.0 && boundaryEdgeLive(flags, a.pos, b.pos)) {
                key = gridCellKey(getCellIDClamp((a.pos + b.pos) * 0.5));
                if (invMassOfParticle(a) > 0.0 || invMassOfParticle(b) > 0.0) {
                    atomicOr(&xpbd_acc.dynamicCells[key >> 5u], 1u << (key & 31u));
                }
                // Krawędź nieruchoma (oba końce isStatic) — tylko z takimi rozplątuje się duch.
                if (a.isStatic != 0u && b.isStatic != 0u) {
                    atomicOr(&xpbd_acc.staticCells[key >> 5u], 1u << (key & 31u));
                }
            }
        }
    }
    atomicStore(&spatial_sort.keys[i], key);
    atomicStore(&spatial_sort.values[i], i);
}
