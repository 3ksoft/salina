// Najdłuższy łamliwy więz odległości względem długości przy spawnie (originalRest) — dłuższy pęka od razu.
const MAX_BREAKABLE_STRETCH: f32 = 3.0;
// Najdłuższy bok łamliwego trójkąta (kwadrat) na jednostkę pola ze spawnu: (MAX_BREAKABLE_STRETCH · 2.5)², gdzie
// 2.5·√pole to skala boku trójkąta o tym polu (jak w Physics.faceGrains; prostokątny z siatki ma przeciwprostokątną
// 2·√pole). Dłuższy — drzazga trzymana samym polem — pęka od razu. Lustro w markDeadFaces.wgsl.
const SLIVER_EDGE_SQ_PER_AREA: f32 = 56.25;

// Zerwanie więzu (materiałowe) — indeks do pierścienia zdarzeń, który Physics zbiera co klatkę
// (takeConstraintBreaks). Nadmiar ponad pojemność w jednej klatce przepada.
fn reportBreak(i: u32) {
    let slot = atomicAdd(&constraintBreaks.cursor, 1u);
    if (slot < CONSTRAINT_BREAKS_IDS_LEN) { constraintBreaks.ids[slot] = i; }
}

// Najsilniejsze rwanie strefy wybuchu (Force.tear): próg spada najwyżej do 1 − MAX_TEAR.
const MAX_TEAR: f32 = 0.9;

// Mnożnik progu pękania więzu w punkcie od stref siły z `tear` > 0 (wybuch): 1 − tear·fade, fade liniowo
// od 1 w środku strefy do 0 przy brzegu; z kilku stref najsilniejsza. 1 = poza strefami.
fn tearScale(at: vec2<f32>) -> f32 {
    var s = 1.0;
    for (var k = 0u; k < SIMULATION_FORCES_LEN; k++) {
        if (get_game_object_tag(simulation.forces[k]) != GameObjectTag_Force) { continue; }
        let f = unpack_game_object_as_force(simulation.forces[k]);
        if (f.enabled == 0u || f.affectXpbd == 0u || f.tear <= 0.0) { continue; }
        if (!sdfInside(at, f.pos, f.rotation, f.shape, f.size)) { continue; }
        var reach = f.size.x;
        if (f.shape != SdfShape_circle) { reach = max(f.size.x, f.size.y); }
        let fade = clamp(1.0 - length(at - f.pos) / max(reach, 1e-3), 0.0, 1.0);
        s = min(s, 1.0 - min(f.tear, MAX_TEAR) * fade);
    }
    return s;
}

// Nowa pozycja cząstki z więzu. Gauss-Seidel (kolory): zapis od razu — kolejny kolor ją widzi.
// Jacobi (params.jacobi): pozycji nie ruszamy, wszystkie więzy liczą z tego samego stanu;
// przesunięcie trafia do akumulatora (fixed-point), applyJacobi uśrednia je po przebiegu.
fn commitPos(i: u32, before: vec2<f32>, after: vec2<f32>) {
    if (simulation.params.jacobi == 0u) {
        particles_set_pos(i, after);
        return;
    }
    let d = after - before;
    atomicAdd(&xpbd_acc.jacobiDelta[i].x, bitcast<u32>(i32(round(d.x * JACOBI_SCALE))));
    atomicAdd(&xpbd_acc.jacobiDelta[i].y, bitcast<u32>(i32(round(d.y * JACOBI_SCALE))));
    atomicAdd(&xpbd_acc.jacobiCount[i], 1u);
}

// Jacobi (główny przebieg): applyJacobi nakłada średnią przesunięć, czyli na cząstkę o n więzach
// (bez kotwic, xpbd_acc.deltas x − y z countConstraintRefs) ~1/n poprawki więzu. λ rośnie tylko o tę
// część Δλ, którą pozycje naprawdę dostały: Σ w|∇C|²/n względem Σ w|∇C|². Pełne Δλ przy 1/n ruchu
// psuło miękkie więzy — w stanie ustalonym C = −α̃λ, więc zawyżone λ to n razy większe ugięcie
// (galareta w ręce wisiała i rozciągała się w skoku). Sztywnych to nie zmienia (α̃λ ≈ 0), zbieżność
// zostaje jak przy zwykłym uśrednianiu — podział masy (Tonge 2012) dawał tu wolniejszy łańcuch.
var<private> jacobiMain: bool;

fn jacobiDegree(i: u32) -> f32 {
    return f32(max(1u, atomicLoad(&xpbd_acc.deltas[i].x) - atomicLoad(&xpbd_acc.deltas[i].y)));
}

// Udział Δλ nałożony na pozycje: `applied` = Σ w|∇C|²/n, `full` = Σ w|∇C|².
fn lambdaShare(full: f32, applied: f32) -> f32 {
    if (full <= 0.0) { return 1.0; }
    return applied / full;
}

// Oba końce ramienia oznaczone przez pęknięcie więzu odległości (particles_set_damage 255 — jedyny zapis, nie maleje).
fn armTorn(a: Particle, b: Particle) -> bool {
    return a.damage >= 255u && b.damage >= 255u;
}

// Jacobi liczy wszystkie więzy w każdym dispatchu — kolor nie ma znaczenia.
fn otherPhase(color: u32, phase: u32) -> bool {
    return simulation.params.jacobi == 0u && color != phase;
}

@compute @workgroup_size(64)
fn solveConstraints(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    jacobiMain = simulation.params.jacobi != 0u && (state.phase & JACOBI_ANCHOR_PASS) == 0u;
    // Bound po `arrayLength` — empty sloty w buforze są
    // zerami, czyli tag=0. Bez tag-checka poniżej każdy
    // unused slot ściągałby particle 0 do origin (efekt: pionowy spike z meshu).
    let orderIdx = id.x;
    if (orderIdx >= state.constraintCount) { return; }
    let i = constraint_order[state.constraintOffset + orderIdx];
    if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    let tag = get_constraint_tag(c);
    // Jacobi: kotwice idą osobnym przebiegiem (JACOBI_ANCHOR_PASS w state.phase), reszta bez nich.
    if (simulation.params.jacobi != 0u && (tag == ConstraintTag_AnchorConstraint) != ((state.phase & JACOBI_ANCHOR_PASS) != 0u)) { return; }

    if (tag == ConstraintTag_BendingConstraint) {
        // BendingConstraint
        if (simulation.params.enableBendingConstraints == 0u) { return; }
        var bc = unpack_constraint_as_bending_constraint(c);
        if (bc.broken != 0u || otherPhase(bc.color, state.phase)) { return; }

        let ia = bc.idxA; let ib = bc.idxB; let ic = bc.idxC;
        // Unpack RAZ per wątek — invMass/materiały liczone z lokalnych kopii.
        var pA = unpack_particle(particles[ia]);
        let a0 = pA.pos;
        var pB = unpack_particle(particles[ib]);
        let b0 = pB.pos;
        var pC = unpack_particle(particles[ic]);
        let c0 = pC.pos;
        // Ramię po zerwanej krawędzi: kąt nie zależy od długości ramion, więc bending przez szczelinę trzymałby
        // oderwaną cząstkę „pod kątem” z dowolnej odległości (widmowy więz przez pół kosza). Pękający distance
        // znaczy oba końce damage = 255 — ramię z oboma końcami tak oznaczonymi to zerwana krawędź; bending pęka z nią.
        if (armTorn(pA, pB) || armTorn(pB, pC)) {
            bc.broken = 1u;
            reportBreak(i);
            constraints_set_bending_constraint_broken(i, bc.broken);
            return;
        }
        let wA = invMassOfParticle(pA); let wB = invMassOfParticle(pB); let wC = invMassOfParticle(pC);
        if (frozenInFocus(wA + wB + wC)) { return; }
        let mA = materialOfParticle(pA); let mB = materialOfParticle(pB); let mC = materialOfParticle(pC);
        let matScales = (materialScalesVec(mA) + materialScalesVec(mB) + materialScalesVec(mC)) / 3.0;
        let alpha = bc.compliance * matScales.x / (simulation.params.dt * simulation.params.dt);
        let dx0 = pA.pos.x - pB.pos.x;
        let dy0 = pA.pos.y - pB.pos.y;
        let dx1 = pC.pos.x - pB.pos.x;
        let dy1 = pC.pos.y - pB.pos.y;
        let len0Sq = dx0*dx0 + dy0*dy0;
        let len1Sq = dx1*dx1 + dy1*dy1;
        if (len0Sq < 1e-12 || len1Sq < 1e-12) { return; }

        let angle = atan2(dx0*dy1 - dy0*dx1, dx0*dx1 + dy0*dy1);
        var diff = angle - bc.restValue;
        let PI = 3.14159265359;
        while (diff > PI) { diff -= 2.0 * PI; }
        while (diff < -PI) { diff += 2.0 * PI; }

        let g_ix = dy0 / len0Sq; let g_iy = -dx0 / len0Sq;
        let g_kx = -dy1 / len1Sq; let g_ky = dx1 / len1Sq;
        let g_jx = -g_ix - g_kx; let g_jy = -g_iy - g_ky;
        let sumGradW = wA*(g_ix*g_ix + g_iy*g_iy) + wC*(g_kx*g_kx + g_ky*g_ky) + wB*(g_jx*g_jx + g_jy*g_jy);
        var share = 1.0;
        if (jacobiMain) { share = lambdaShare(sumGradW, wA*(g_ix*g_ix + g_iy*g_iy)/jacobiDegree(ia) + wC*(g_kx*g_kx + g_ky*g_ky)/jacobiDegree(ic) + wB*(g_jx*g_jx + g_jy*g_jy)/jacobiDegree(ib)); }
        if (sumGradW < 1e-12) { return; }

        // XPBD: Δλ = (−C − α̃λ)/(Σw|∇C|² + α̃); λ akumulowany przez iteracje substepu
        // (reset w countConstraintRefs). Bez −α̃λ sztywność rosła z liczbą iteracji.
        let dLambda = (-diff - alpha * bc.lambda) / (sumGradW + alpha);
        bc.lambda += dLambda * share;
        pA.pos.x += wA * dLambda * g_ix; pA.pos.y += wA * dLambda * g_iy;
        pC.pos.x += wC * dLambda * g_kx; pC.pos.y += wC * dLambda * g_ky;
        pB.pos.x += wB * dLambda * g_jx; pB.pos.y += wB * dLambda * g_jy;
        commitPos(ia, a0, pA.pos);
        commitPos(ib, b0, pB.pos);
        commitPos(ic, c0, pC.pos);

        let effBreakThreshold = bc.breakThreshold * matScales.y;
        if (effBreakThreshold > 0.0) {
            let fracture = (fractureScalesVec(mA) + fractureScalesVec(mB) + fractureScalesVec(mC)) / 3.0;
            let wetSum = f32(pA.wetness) + f32(pB.wetness) + f32(pC.wetness);
            let wet = wetSum / (3.0 * 255.0);
            let eff_thresh = effBreakThreshold * (1.0 - wet * 0.7);
            var orig = bc.originalRest;
            if (orig == 0.0) { orig = bc.restValue; }
            var total_diff = angle - orig;
            while (total_diff > PI) { total_diff -= 2.0 * PI; }
            while (total_diff < -PI) { total_diff += 2.0 * PI; }
            let overload = max(abs(total_diff) / max(eff_thresh, 1e-6) - 1.0, 0.0);
            bc.damage = clamp(bc.damage + overload * fracture.z * fractureStepDt()
                              - select(fracture.w * fractureStepDt(), 0.0, overload > 0.0), 0.0, 1.0);
            if (bc.damage >= 1.0) {
                bc.broken = 1u;
                reportBreak(i);
            } else if (abs(diff) > eff_thresh * matScales.z) {
                bc.restValue += diff * matScales.w * simulation.params.dt;
            }
        }
        constraints_set_bending_constraint_lambda(i, bc.lambda);
        if (effBreakThreshold > 0.0) {
            constraints_set_bending_constraint_damage(i, bc.damage);
            constraints_set_bending_constraint_broken(i, bc.broken);
            constraints_set_bending_constraint_restValue(i, bc.restValue);
        }

    } else if (tag == ConstraintTag_AreaConstraint) {
        // AreaConstraint
        if (simulation.params.enableAreaConstraints == 0u) { return; }
        var ac = unpack_constraint_as_area_constraint(c);
        if (ac.broken != 0u || otherPhase(ac.color, state.phase)) { return; }

        let ia = ac.idxA; let ib = ac.idxB; let ic = ac.idxC;
        var pA = unpack_particle(particles[ia]);
        let a0 = pA.pos;
        var pB = unpack_particle(particles[ib]);
        let b0 = pB.pos;
        var pC = unpack_particle(particles[ic]);
        let c0 = pC.pos;
        let wA = invMassOfParticle(pA); let wB = invMassOfParticle(pB); let wC = invMassOfParticle(pC);
        if (frozenInFocus(wA + wB + wC)) { return; }
        let mA = materialOfParticle(pA); let mB = materialOfParticle(pB); let mC = materialOfParticle(pC);
        let matScales = (materialScalesVec(mA) + materialScalesVec(mB) + materialScalesVec(mC)) / 3.0;
        let alpha = ac.compliance * matScales.x / (simulation.params.dt * simulation.params.dt);
        let currentArea = 0.5 * ((pB.pos.x-pA.pos.x)*(pC.pos.y-pA.pos.y) - (pB.pos.y-pA.pos.y)*(pC.pos.x-pA.pos.x));
        let C_val = currentArea - ac.restValue;
        let gradA = vec2<f32>(0.5*(pB.pos.y-pC.pos.y), 0.5*(pC.pos.x-pB.pos.x));
        let gradB = vec2<f32>(0.5*(pC.pos.y-pA.pos.y), 0.5*(pA.pos.x-pC.pos.x));
        let gradC = vec2<f32>(0.5*(pA.pos.y-pB.pos.y), 0.5*(pB.pos.x-pA.pos.x));
        let sumGradW = wA*dot(gradA,gradA) + wB*dot(gradB,gradB) + wC*dot(gradC,gradC);
        var share = 1.0;
        if (jacobiMain) { share = lambdaShare(sumGradW, wA*dot(gradA,gradA)/jacobiDegree(ia) + wB*dot(gradB,gradB)/jacobiDegree(ib) + wC*dot(gradC,gradC)/jacobiDegree(ic)); }
        if (sumGradW < 1e-12) { return; }

        // XPBD: pełna forma z akumulacją λ (patrz komentarz w gałęzi bending).
        let dLambda = (-C_val - alpha * ac.lambda) / (sumGradW + alpha);
        ac.lambda += dLambda * share;
        pA.pos += wA * dLambda * gradA;
        pB.pos += wB * dLambda * gradB;
        pC.pos += wC * dLambda * gradC;
        commitPos(ia, a0, pA.pos);
        commitPos(ib, b0, pB.pos);
        commitPos(ic, c0, pC.pos);

        let effBreakThreshold = ac.breakThreshold * matScales.y;
        if (effBreakThreshold > 0.0) {
            let fracture = (fractureScalesVec(mA) + fractureScalesVec(mB) + fractureScalesVec(mC)) / 3.0;
            let wet = (f32(pA.wetness) + f32(pB.wetness) + f32(pC.wetness)) / (3.0 * 255.0);
            let eff_thresh = effBreakThreshold * fracture.y * (1.0 - wet * 0.7);
            var orig = ac.originalRest;
            if (orig == 0.0) { orig = ac.restValue; }
            let inv_orig = 1.0 / max(abs(orig), 1e-6);
            let overload = max(abs(currentArea - orig) * inv_orig / max(eff_thresh, 1e-6) - 1.0, 0.0);
            let neighborDamage = max(f32(pA.damage), max(f32(pB.damage), f32(pC.damage))) / 255.0;
            let propagated = neighborDamage * getConstraintPropagationRate(ia, ib, ic);
            ac.damage = clamp(ac.damage + (overload * fracture.z + propagated) * fractureStepDt()
                              - select(fracture.w * fractureStepDt(), 0.0, overload > 0.0 || propagated > 0.0), 0.0, 1.0);
            // Bezpiecznik drzazgi: pole prawie bez zmian, ale bok ponad SLIVER_EDGE_SQ_PER_AREA (skala trójkąta
            // ze spawnu × MAX_BREAKABLE_STRETCH). Trójkąt, który trzyma już tylko więz pola (więzy boków pękły albo
            // po rozszczepieniu zostały przy sąsiedzie), ciągnął wierzchołek w cienki kolec przez pół świata.
            let ab = pB.pos - pA.pos;
            let bc = pC.pos - pB.pos;
            let ca = pA.pos - pC.pos;
            if (max(dot(ab, ab), max(dot(bc, bc), dot(ca, ca))) > SLIVER_EDGE_SQ_PER_AREA * abs(orig)) { ac.damage = 1.0; }
            if (ac.damage >= 1.0) {
                ac.broken = 1u;
                reportBreak(i);
            } else if (abs(C_val) * inv_orig > eff_thresh * matScales.z) {
                ac.restValue += C_val * matScales.w * simulation.params.dt;
            }
        }
        constraints_set_area_constraint_lambda(i, ac.lambda);
        if (effBreakThreshold > 0.0) {
            constraints_set_area_constraint_damage(i, ac.damage);
            constraints_set_area_constraint_broken(i, ac.broken);
            constraints_set_area_constraint_restValue(i, ac.restValue);
        }

    } else if (tag == ConstraintTag_DistanceConstraint) {
        // DistanceConstraint
        if (simulation.params.enableDistanceConstraints == 0u) { return; }
        var dc = unpack_constraint_as_distance_constraint(c);
        if (dc.broken != 0u || otherPhase(dc.color, state.phase)) { return; }

        let ia = dc.idxA; let ib = dc.idxB;
        var pA = unpack_particle(particles[ia]);
        let a0 = pA.pos;
        var pB = unpack_particle(particles[ib]);
        let b0 = pB.pos;
        let wA = invMassOfParticle(pA); let wB = invMassOfParticle(pB);
        if (frozenInFocus(wA + wB)) { return; }
        let mA = materialOfParticle(pA); let mB = materialOfParticle(pB);
        let matScales = (materialScalesVec(mA) + materialScalesVec(mB)) * 0.5;
        let alpha = dc.compliance * matScales.x / (simulation.params.dt * simulation.params.dt);
        let d = pA.pos - pB.pos;
        let dist = length(d);
        if (dist < 1e-6) { return; }
        let n = d / dist;
        // Luz (minRatio/maxRatio): poza zakresem więz działa do bliższej granicy, wewnątrz nie
        // koryguje i zeruje λ. Plastyczność/fracture niżej liczą się wtedy od aktywnej granicy.
        var goal = dc.restValue;
        if (dc.maxRatio > 0.0 || dc.minRatio > 0.0) {
            let lo = select(-1.0, dc.restValue * dc.minRatio, dc.minRatio > 0.0);
            let hi = select(1e30, dc.restValue * dc.maxRatio, dc.maxRatio > 0.0);
            if (dist > hi) {
                goal = hi;
            } else if (dist < lo) {
                goal = lo;
            } else {
                constraints_set_distance_constraint_lambda(i, 0.0);
                return;
            }
        }
        let C_val = dist - goal;
        let wSum = wA + wB;
        var share = 1.0;
        if (jacobiMain) { share = lambdaShare(wSum, wA / jacobiDegree(ia) + wB / jacobiDegree(ib)); }
        if (wSum + alpha <= 0.0) { return; }

        // Tłumienie XPBD (Macklin 2016): γ = α·damping/dt, względny ruch końców w tym podkroku wzdłuż więzu.
        // Bez podatności nie ma czego tłumić. Ruch bryły jako całości i obrót nie zmieniają długości — nie hamuje ich.
        var gamma = 0.0;
        var relMove = 0.0;
        if (dc.damping > 0.0 && alpha > 0.0) {
            gamma = dc.compliance * matScales.x * dc.damping / simulation.params.dt;
            relMove = dot(n, (pA.pos - pA.prevPos) - (pB.pos - pB.prevPos));
        }
        // XPBD: pełna forma z akumulacją λ (patrz komentarz w gałęzi bending).
        let dLambda = (-C_val - alpha * dc.lambda - gamma * relMove) / ((1.0 + gamma) * wSum + alpha);
        dc.lambda += dLambda * share;
        pA.pos += n * (dLambda * wA);
        pB.pos -= n * (dLambda * wB);
        commitPos(ia, a0, pA.pos);
        commitPos(ib, b0, pB.pos);

        let effBreakThreshold = dc.breakThreshold * matScales.y;
        if (effBreakThreshold > 0.0) {
            let fracture = (fractureScalesVec(mA) + fractureScalesVec(mB)) * 0.5;
            let wet = (f32(pA.wetness) + f32(pB.wetness)) / (2.0 * 255.0);
            let dmgProp = 0.5 * (mA.damagePropagation + mB.damagePropagation);
            let dmg = (f32(pA.damage) + f32(pB.damage)) / (2.0 * 255.0);
            // Korozja od kwasu (Particle.salinity, bardziej przeżarty koniec): więz słabnie do 20% progu.
            let corroded = max(pA.salinity, pB.salinity);
            let corr = f32(corroded) / 255.0;
            let eff_thresh = effBreakThreshold * (1.0 - wet * 0.7) * (1.0 - dmg * 0.9 * dmgProp) * (1.0 - corr * 0.8);
            var orig = dc.originalRest;
            if (orig <= 1e-6) { orig = dc.restValue; }
            let inv_orig = 1.0 / orig;
            let stretchStrain = max((dist - orig) * inv_orig, 0.0);
            let compressionStrain = max((orig - dist) * inv_orig, 0.0);
            let stretchUtilization = stretchStrain / max(eff_thresh, 1e-6);
            let compressionUtilization = compressionStrain / max(eff_thresh * max(fracture.x, 1e-3), 1e-6);
            let overload = max(max(stretchUtilization, compressionUtilization) - 1.0, 0.0);
            dc.damage = clamp(dc.damage + overload * fracture.z * fractureStepDt()
                              - select(fracture.w * fractureStepDt(), 0.0, overload > 0.0), 0.0, 1.0);
            // Bezpiecznik: łamliwy więz rozciągnięty ponad MAX_BREAKABLE_STRETCH długości pęka od razu, niezależnie
            // od materiału i narastania uszkodzeń. Bez niego guma (próg z breakScale do 400%, wolne damageRate)
            // ciągnęła trójkąty w kolce przez pół kosza i plątała bryłę w kłąb, którego nic nie rozplątywało.
            if (stretchStrain > MAX_BREAKABLE_STRETCH - 1.0) { dc.damage = 1.0; }
            // Przeżarta kwasem cząstka (korozja, salinity 255) traci wszystkie łamliwe więzy odległości — odpada jak gruz.
            if (corroded >= 255u) { dc.damage = 1.0; }
            // Wybuch (Force.tear): rozciągnięty ponad obniżony próg pęka od razu. Strefy sprawdza tylko więz
            // rozciągnięty ponad (1 − MAX_TEAR) progu — spokojne nie płacą za pętlę po strefach (&& skraca).
            // Poza strefami (skala 1) przeciążony więz zbiera uszkodzenia jak dotąd.
            if (stretchStrain > eff_thresh * (1.0 - MAX_TEAR)) {
                let torn = tearScale(0.5 * (pA.pos + pB.pos));
                if (torn < 1.0 && stretchStrain > eff_thresh * torn) { dc.damage = 1.0; }
            }
            if (dc.damage >= 1.0) {
                dc.broken = 1u;
                reportBreak(i);
                constraints_set_distance_constraint_lambda(i, dc.lambda);
                constraints_set_distance_constraint_damage(i, dc.damage);
                constraints_set_distance_constraint_broken(i, dc.broken);
                particles_set_damage(ia, 255u);
                particles_set_damage(ib, 255u);
                return;
            }
            if (C_val > 0.0) {
                if (C_val * inv_orig > eff_thresh * matScales.z) {
                    dc.restValue += C_val * matScales.w * simulation.params.dt;
                }
            } else {
                let crush_threshold = eff_thresh * matScales.z * 0.5;
                if (abs(C_val) * inv_orig > crush_threshold) {
                    dc.restValue += C_val * matScales.w * simulation.params.dt;
                }
            }
        }
        constraints_set_distance_constraint_lambda(i, dc.lambda);
        if (effBreakThreshold > 0.0) {
            constraints_set_distance_constraint_damage(i, dc.damage);
            constraints_set_distance_constraint_broken(i, dc.broken);
            constraints_set_distance_constraint_restValue(i, dc.restValue);
        }

    } else if (tag == ConstraintTag_AnchorConstraint) {
        // AnchorConstraint
        if (simulation.params.enableAnchorConstraints == 0u) { return; }
        var ac = unpack_constraint_as_anchor_constraint(c);
        if (ac.broken != 0u || otherPhase(ac.color, state.phase)) { return; }

        let ia = ac.idxA;
        var pA = unpack_particle(particles[ia]);
        let a0 = pA.pos;
        let wA = invMassOfParticle(pA);
        if (frozenInFocus(wA)) { return; }
        let matScales = materialScalesVec(materialOfParticle(pA));
        let alpha = ac.compliance * matScales.x / (simulation.params.dt * simulation.params.dt);
        let d = pA.pos - ac.pos;
        let dist = length(d);
        if (dist < 1e-6) { return; }
        let n = d / dist;
        let C_val = dist;
        if (wA + alpha <= 0.0) { return; }
        // Tłumienie XPBD (Macklin 2016): γ = α·damping/dt, ruch w tym podkroku względem celu
        // (vel) wzdłuż ramienia. Bez podatności nie ma czego tłumić.
        var gamma = 0.0;
        var relMove = 0.0;
        if (ac.damping > 0.0 && alpha > 0.0) {
            gamma = ac.compliance * matScales.x * ac.damping / simulation.params.dt;
            relMove = dot(n, (pA.pos - pA.prevPos) - ac.vel * simulation.params.dt);
        }
        // XPBD: pełna forma z akumulacją λ (patrz komentarz w gałęzi bending).
        var dLambda = (-C_val - alpha * ac.lambda - gamma * relMove) / ((1.0 + gamma) * wA + alpha);
        // maxForce: limit impulsu na substep (λ ma jednostkę siła·dt²). 0 = bez limitu.
        if (ac.maxForce > 0.0) {
            let maxLambda = ac.maxForce * simulation.params.dt * simulation.params.dt;
            let capped = clamp(ac.lambda + dLambda, -maxLambda, maxLambda);
            dLambda = capped - ac.lambda;
        }
        ac.lambda += dLambda;
        pA.pos += n * dLambda * wA;
        commitPos(ia, a0, pA.pos);
        constraints_set_anchor_constraint_lambda(i, ac.lambda);

    } else if (tag == ConstraintTag_AngleConstraint) {
        // AngleConstraint — staw A→B(wierzchołek)→C, kąt tym samym atan2 co bending. Dwa
        // niezależne więzy XPBD na wspólnych gradientach: LIMIT (jednostronny do bliższej
        // granicy minAngle/maxAngle, podatność materiałowa) i MOTOR (napęd do restValue jako
        // celu, własne motorCompliance, |λ| ≤ motorTorque·dt²). Staw się nie kruszy.
        if (simulation.params.enableAngleConstraints == 0u) { return; }
        var jc = unpack_constraint_as_angle_constraint(c);
        if (jc.broken != 0u || otherPhase(jc.color, state.phase)) { return; }

        let ia = jc.idxA; let ib = jc.idxB; let ic = jc.idxC;
        var pA = unpack_particle(particles[ia]);
        let a0 = pA.pos;
        var pB = unpack_particle(particles[ib]);
        let b0 = pB.pos;
        var pC = unpack_particle(particles[ic]);
        let c0 = pC.pos;
        let wA = invMassOfParticle(pA); let wB = invMassOfParticle(pB); let wC = invMassOfParticle(pC);
        if (frozenInFocus(wA + wB + wC)) { return; }
        let mA = materialOfParticle(pA); let mB = materialOfParticle(pB); let mC = materialOfParticle(pC);
        let matScales = (materialScalesVec(mA) + materialScalesVec(mB) + materialScalesVec(mC)) / 3.0;
        let dt2 = simulation.params.dt * simulation.params.dt;
        let dx0 = pA.pos.x - pB.pos.x;
        let dy0 = pA.pos.y - pB.pos.y;
        let dx1 = pC.pos.x - pB.pos.x;
        let dy1 = pC.pos.y - pB.pos.y;
        let len0Sq = dx0*dx0 + dy0*dy0;
        let len1Sq = dx1*dx1 + dy1*dy1;
        // worldAxis: kąt B→C względem osi x świata, A nie bierze udziału (gradient A = 0).
        let worldAxis = jc.worldAxis != 0u;
        if (len1Sq < 1e-12 || (!worldAxis && len0Sq < 1e-12)) { return; }

        var angle = atan2(dy1, dx1);
        var g_ix = 0.0; var g_iy = 0.0;
        if (!worldAxis) {
            angle = atan2(dx0*dy1 - dy0*dx1, dx0*dx1 + dy0*dy1);
            g_ix = dy0 / len0Sq; g_iy = -dx0 / len0Sq;
        }
        var diff = angle - jc.restValue;
        let PI = 3.14159265359;
        while (diff > PI) { diff -= 2.0 * PI; }
        while (diff < -PI) { diff += 2.0 * PI; }

        let g_kx = -dy1 / len1Sq; let g_ky = dx1 / len1Sq;
        let g_jx = -g_ix - g_kx; let g_jy = -g_iy - g_ky;
        let sumGradW = wA*(g_ix*g_ix + g_iy*g_iy) + wC*(g_kx*g_kx + g_ky*g_ky) + wB*(g_jx*g_jx + g_jy*g_jy);
        var share = 1.0;
        if (jacobiMain) { share = lambdaShare(sumGradW, wA*(g_ix*g_ix + g_iy*g_iy)/jacobiDegree(ia) + wC*(g_kx*g_kx + g_ky*g_ky)/jacobiDegree(ic) + wB*(g_jx*g_jx + g_jy*g_jy)/jacobiDegree(ib)); }
        if (sumGradW < 1e-12) { return; }

        var C_lim = 0.0;
        if (diff > jc.maxAngle) { C_lim = diff - jc.maxAngle; }
        else if (diff < jc.minAngle) { C_lim = diff - jc.minAngle; }
        var dl = 0.0;
        if (C_lim != 0.0) {
            let alpha = jc.compliance * matScales.x / dt2;
            let dLambda = (-C_lim - alpha * jc.lambda) / (sumGradW + alpha);
            jc.lambda += dLambda * share;
            dl += dLambda;
        } else {
            jc.lambda = 0.0;
        }
        if (jc.motorTorque > 0.0) {
            let alphaM = jc.motorCompliance / dt2;
            // Tłumienie silnika: obrót w tym podkroku (∇C·Δx) względem celu obracanego z motorRate.
            var gammaM = 0.0;
            var relM = 0.0;
            if (jc.motorDamping > 0.0 && jc.motorCompliance > 0.0) {
                gammaM = jc.motorCompliance * jc.motorDamping / simulation.params.dt;
                relM = g_ix * (pA.pos.x - pA.prevPos.x) + g_iy * (pA.pos.y - pA.prevPos.y)
                     + g_kx * (pC.pos.x - pC.prevPos.x) + g_ky * (pC.pos.y - pC.prevPos.y)
                     + g_jx * (pB.pos.x - pB.prevPos.x) + g_jy * (pB.pos.y - pB.prevPos.y)
                     - jc.motorRate * simulation.params.dt;
            }
            let want = (-diff - alphaM * jc.motorLambda - gammaM * relM) / ((1.0 + gammaM) * sumGradW + alphaM);
            let maxLambda = jc.motorTorque * dt2;
            let capped = clamp(jc.motorLambda + want, -maxLambda, maxLambda);
            dl += capped - jc.motorLambda;
            jc.motorLambda = capped;
        }
        if (dl != 0.0) {
            pA.pos.x += wA * dl * g_ix; pA.pos.y += wA * dl * g_iy;
            pC.pos.x += wC * dl * g_kx; pC.pos.y += wC * dl * g_ky;
            pB.pos.x += wB * dl * g_jx; pB.pos.y += wB * dl * g_jy;
            // worldAxis: idxA = idxB — drugi wpis tej samej cząstki rozcieńczałby średnią Jacobiego.
            if (!worldAxis) { commitPos(ia, a0, pA.pos); }
            commitPos(ib, b0, pB.pos);
            commitPos(ic, c0, pC.pos);
        }
        constraints_set_angle_constraint_lambda(i, jc.lambda);
        constraints_set_angle_constraint_motorLambda(i, jc.motorLambda);
    }
}
