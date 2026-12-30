// Rozdzieranie przecięciem: więz łamliwej, ruchomej bryły, przez który przechodzi brzeg innej bryły, pęka.
//
// Przecinające się krawędzie dwóch brył to stan, którego kontakt nie dopuszcza (trzyma odstęp promienia) — jedna
// bryła jest już w drugiej. Kontakt pary przeplecionej (tangled) jest celowo miękki, a rozplątywanie
// (resolvePenetrations) wypycha najwyżej z depenetrationSpeed, więc ciężka bryła wchodziła w lekką szybciej, niż
// tamta zdążyła wyjść (lokomotywa w gumowej kaczce), a nabita na nieruchomą bryłę zostawała na niej. Prawdziwy
// przedmiot, przez który coś przechodzi, rwie się — tu pęka każdy jego więz (także wewnętrzny), który przecina
// cudzy brzeg, i dalej działa zwykła maszyneria pękania (martwe ścianki, rozszczepienie, kawałki).
//
// Rwie się strona, która może ustąpić: ruchoma bryła na nieruchomej (teren, statyczne XPBD) zawsze; z dwóch
// ruchomych — miększa (complianceScale materiału, przy remisie obie). Nieruchoma sama od przecięcia nie pęka.
// Liny i więzy bez progu pękania (breakThreshold 0) nie rwą się nigdy. Przebieg raz na podkrok, po kolizjach
// (Physics.tearOnCrossing): przecięcie, które kontakt zdążył cofnąć, nie liczy się.

fn tearReportBreak(i: u32) {
    let slot = atomicAdd(&constraintBreaks.cursor, 1u);
    if (slot < CONSTRAINT_BREAKS_IDS_LEN) { constraintBreaks.ids[slot] = i; }
}

fn tearSoftness(p: Particle) -> f32 {
    return materialOfParticle(p).complianceScale;
}

fn tearCross(a: vec2<f32>, b: vec2<f32>) -> f32 { return a.x * b.y - a.y * b.x; }

// Odcinki AB i CD przecinają się właściwie (końce każdego ściśle po obu stronach drugiego).
fn tearSegmentsCross(a: vec2<f32>, b: vec2<f32>, c: vec2<f32>, d: vec2<f32>) -> bool {
    let ab = b - a;
    let cd = d - c;
    let d1 = tearCross(ab, c - a);
    let d2 = tearCross(ab, d - a);
    let d3 = tearCross(cd, a - c);
    let d4 = tearCross(cd, b - c);
    return d1 * d2 < 0.0 && d3 * d4 < 0.0;
}

@compute @workgroup_size(64)
fn tearCrossedConstraints(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let raw = constraints[i];
    if (get_constraint_tag(raw) != ConstraintTag_DistanceConstraint) { return; }
    var dc = unpack_constraint_as_distance_constraint(raw);
    if (dc.broken != 0u || dc.isRope != 0u || dc.breakThreshold <= 0.0) { return; }
    let pA = unpack_particle(particles[dc.idxA]);
    let pB = unpack_particle(particles[dc.idxB]);
    if (pA.mass <= 0.0 || pB.mass <= 0.0) { return; }
    if (invMassOfParticle(pA) <= 0.0 && invMassOfParticle(pB) <= 0.0) { return; }
    let g = pA.collisionGroupId;
    if (g == 0u) { return; }
    if ((xpbd_acc_collisionGhost(g >> 5u) & (1u << (g & 31u))) != 0u) { return; }
    let soft = 0.5 * (tearSoftness(pA) + tearSoftness(pB));

    let abMin = min(pA.pos, pB.pos);
    let abMax = max(pA.pos, pB.pos);
    let cell = getCellIDClamp((pA.pos + pB.pos) * 0.5);
    for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
            let cx = i32(cell.x) + dx;
            let cy = i32(cell.y) + dy;
            let ncell = gridCellKeyAt(cx, cy);
            if (ncell == NO_IDX) { continue; }
            let range = spatials_constraint_grid(ncell);
            if (range == 0u) { continue; }
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials_constraint_next(item);
                if (ci == i) { continue; }
                if (constraints_tag(ci) != ConstraintTag_DistanceConstraint) { continue; }
                let idxC = constraints_distance_constraint_idxA(ci);
                let h = particles_collisionGroupId(idxC);
                if (h == 0u || h == g) { continue; }
                let idxD = constraints_distance_constraint_idxB(ci);
                let cPos = particles_pos(idxC);
                let dPos = particles_pos(idxD);
                if (max(cPos.x, dPos.x) < abMin.x || min(cPos.x, dPos.x) > abMax.x ||
                    max(cPos.y, dPos.y) < abMin.y || min(cPos.y, dPos.y) > abMax.y) { continue; }
                if (!tearSegmentsCross(pA.pos, pB.pos, cPos, dPos)) { continue; }

                let e = unpack_constraint_as_distance_constraint(constraints[ci]);
                if (e.isBoundary == 0u || e.isRope != 0u || e.broken != 0u) { continue; }
                // Para wyłączona z kolizji (Physics.setGroupsCollide) i duchy — przenikają się z założenia.
                let fkey = min(g, h) * 256u + max(g, h);
                if ((xpbd_acc_collisionFilter(fkey >> 5u) & (1u << (fkey & 31u))) != 0u) { continue; }
                if ((xpbd_acc_collisionGhost(h >> 5u) & (1u << (h & 31u))) != 0u) { continue; }
                let qC = unpack_particle(particles[idxC]);
                let qD = unpack_particle(particles[idxD]);
                if (qC.mass <= 0.0 || qD.mass <= 0.0) { continue; }
                let staticOther = invMassOfParticle(qC) <= 0.0 && invMassOfParticle(qD) <= 0.0;
                if (!staticOther && soft < 0.999 * 0.5 * (tearSoftness(qC) + tearSoftness(qD))) { continue; }

                dc.broken = 1u;
                dc.damage = 1.0;
                constraints[i] = pack_constraint_from_distance_constraint(dc);
                tearReportBreak(i);
                particles_set_damage(dc.idxA, 255u);
                particles_set_damage(dc.idxB, 255u);
                return;
            }
        }
    }
}
