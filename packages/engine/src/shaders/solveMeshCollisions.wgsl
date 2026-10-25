fn emit_audio_impact(pos: vec2<f32>, energy: f32, material: u32, group_id: u32) {
    if (audioSignals.enabled == 0u || energy <= 0.0) { return; }
    let slot = atomicAdd(&audioSignals.cursor, 1u);
    if (slot >= AUDIO_SIGNALS_IMPACTS_LEN) { return; }
    var impact: AudioImpact;
    impact.pos = pos;
    impact.energy = max(energy, 0.0); // RAW m*v^2 — normalizacja (1-exp(-E/E0)) na CPU
    impact.material = material;
    impact.groupId = group_id;
    audioSignals.impacts[slot] = pack_audio_impact(impact);
}

// Para grup wyłączona z kolizji przez Physics.setGroupsCollide.
fn pairFiltered(a: u32, b: u32) -> bool {
    if (a == 0u || b == 0u || a == b) { return false; }
    let key = min(a, b) * 256u + max(a, b);
    return (xpbd_acc.collisionFilter[key >> 5u] & (1u << (key & 31u))) != 0u;
}

fn isGhost(g: u32) -> bool {
    return g != 0u && (xpbd_acc.collisionGhost[g >> 5u] & (1u << (g & 31u))) != 0u;
}

// Napęd w kontakcie grupy (Physics.setGroupTraction): prędkość poślizgu (wu/s), przyczepność μ,
// najmniejsza normalna.y podłoża z napędem, flaga (1 = włączony), limit przyspieszenia stopy
// (wu/s², 0 = bez), najmniejsza normalna.y zbocza z samym tarciem stopy (≥ minNy = brak),
// hamowanie przy nadmiernej prędkości w zadanym kierunku (0 = jak accel). Kopia w solveColliders —
// wspólny include nie wchodzi w grę, większość pipeline'ów nie ma bindingu xpbd_acc.
struct Foot { speed: f32, grip: f32, minNy: f32, on: f32, accel: f32, slopeNy: f32, brake: f32 }

fn groupFoot(g: u32) -> Foot {
    if (g == 0u || g > 255u) { return Foot(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0); }
    let k = g * 8u;
    return Foot(
        bitcast<f32>(xpbd_acc.groupTraction[k]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 1u]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 2u]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 3u]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 4u]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 5u]),
        bitcast<f32>(xpbd_acc.groupTraction[k + 6u]),
    );
}

// Stopa dotyka podłoża (z napędem) albo zbocza z samym tarciem: up = normalna.y od strony stopy.
fn footTouches(f: Foot, up: f32) -> bool {
    return f.on > 0.5 && up >= min(f.minNy, f.slopeNy);
}

// Limit przyspieszenia stopy w tym kontakcie: `along` = względne przemieszczenie styczne w podkroku,
// `goal` = zadane. Jadąc w zadanym kierunku szybciej niż zadano, stopa hamuje najwyżej `brake`
// (zbiegając ze zbocza, postać przyspiesza); w pozostałych przypadkach `accel`. 0 = bez limitu.
fn footAccelLimit(f: Foot, along: f32, goal: f32) -> f32 {
    if (f.brake > 0.0 && along * goal > 0.0 && abs(along) > abs(goal)) { return f.brake; }
    return f.accel;
}

// Raport kontaktów grupy (Physics.setGroupContactReport): `n` od powierzchni do ciała grupy.
// Kopia w solveColliders (wspólny include nie ma bindingu xpbd_acc).
fn reportContact(g: u32, n: vec2<f32>, kind: u32) {
    if (g == 0u || g > 255u || (xpbd_acc.contactReport[g >> 5u] & (1u << (g & 31u))) == 0u) { return; }
    let k = g * CONTACT_WORDS;
    atomicAdd(&xpbd_acc.groupContacts[k + 8u], bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
    atomicAdd(&xpbd_acc.groupContacts[k + 9u], bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
    atomicAdd(&xpbd_acc.groupContacts[k + 10u], 1u);
    if (n.y > CONTACT_SUPPORT_NY) {
        atomicAdd(&xpbd_acc.groupContacts[k], bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
        atomicAdd(&xpbd_acc.groupContacts[k + 1u], bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
        atomicAdd(&xpbd_acc.groupContacts[k + 2u], 1u);
    }
    if (n.x > 0.5) { atomicAdd(&xpbd_acc.groupContacts[k + 3u], 1u); }
    if (n.x < -0.5) { atomicAdd(&xpbd_acc.groupContacts[k + 4u], 1u); }
    if (n.y < -0.5) { atomicAdd(&xpbd_acc.groupContacts[k + 5u], 1u); }
    atomicOr(&xpbd_acc.groupContacts[k + 7u], kind);
}

// Para dynamicznych brył przepleciona w tym substepie (bitmapa z resolvePenetrations).
fn pairTangled(a: u32, b: u32) -> bool {
    if (a == 0u || b == 0u || a == b) { return false; }
    let key = min(a, b) * 256u + max(a, b);
    return (atomicLoad(&xpbd_acc.tangled[key >> 5u]) & (1u << (key & 31u))) != 0u;
}

// Kolidery (Simulation.colliders) kontra KRAWĘDŹ brzegowa. solveColliders pcha z kolidera tylko
// cząstki, więc kolider cieńszy niż (rozciągnięta) krawędź przechodził między dwiema cząstkami
// obręczy — róg ścianki 0.15 wu wchodził w puszkę dociśniętą kotwicami niesienia i bryła zostawała
// na nim nadziana. Róg to nieruchoma „cząstka" o promieniu zaokrąglenia (rounded_box: size.z,
// box: 0; circle: jeden „róg" w środku o promieniu koła); kontakt punkt–odcinek jak w pętli
// głównej, z wP = 0. Na płaskiej ścianie nic nie robi: krawędź leżąca na boku jest o r + R od
// środka rogu, czyli akurat w styku. Półki (oneWay) pomijamy — krawędź przelatuje przez nie od dołu;
// odwrotne kratki (passXpbd) też — bryły przez nie przechodzą.
fn solveColliderCorners(pA: Particle, pB: Particle, idxA: u32, idxB: u32, wA: f32, wB: f32) {
    let count = min(simulation.colliderCount, SIMULATION_COLLIDERS_LEN);
    let ab = pB.pos - pA.pos;
    let ab_len_sq = dot(ab, ab);
    if (ab_len_sq <= 1e-8) { return; }
    let thickMax = max(pA.radius, pB.radius);
    for (var k = 0u; k < count; k++) {
        let c0 = simulation.colliders[k];
        if (c0.enabled == 0u || c0.oneWay != 0u || c0.passXpbd != 0u) { continue; }
        let c = colliderPlaced(c0);
        // Szybkie odrzucenie: środek kolidera dalej od odcinka niż jego zasięg.
        let tc = clamp(dot(c.pos - pA.pos, ab) / ab_len_sq, 0.0, 1.0);
        if (length(c.pos - (pA.pos + tc * ab)) > length(c.size.xy) + thickMax) { continue; }
        var rc = 0.0;
        var corners = 4u;
        if (c.shape == SdfShape_circle) {
            rc = c.size.x;
            corners = 1u;
        } else if (c.shape == SdfShape_rounded_box) {
            rc = clamp(c.size.z, 0.0, min(c.size.x, c.size.y));
        }
        let ext = c.size.xy - vec2<f32>(rc);
        for (var q = 0u; q < corners; q++) {
            var lp = vec2<f32>(0.0);
            if (corners == 4u) {
                lp = vec2<f32>(select(-ext.x, ext.x, (q & 1u) != 0u), select(-ext.y, ext.y, (q & 2u) != 0u));
            }
            let center = c.pos + rotate(lp, c.rotation);
            let t = clamp(dot(center - pA.pos, ab) / ab_len_sq, 0.0, 1.0);
            let closest = pA.pos + t * ab;
            let d_vec = closest - center;
            let dist = length(d_vec);
            let minDist = rc + mix(pA.radius, pB.radius, t);
            if (dist >= minDist) { continue; }
            // Róg na samej krawędzi: prostopadle, na stronę, z której krawędź przyszła (prevPos).
            var n = d_vec / max(dist, 1e-6);
            if (dist < 1e-5) {
                n = vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq);
                if (dot(mix(pA.prevPos, pB.prevPos, t) - center, n) < 0.0) { n = -n; }
            }
            let u = 1.0 - t;
            let v = t;
            let denom = u * u * wA + v * v * wB;
            if (denom <= 1e-8) { continue; }
            let lambda = (minDist - dist) / denom * 0.4;
            reportContact(pA.collisionGroupId, n, CONTACT_COLLIDER);
            // Tarcie Coulomba pozycyjne jak w kontakcie punkt–odcinek (kolider stoi).
            let tang = vec2<f32>(n.y, -n.x);
            let edgeMove = mix(pA.pos - pA.prevPos, pB.pos - pB.prevPos, t);
            let mu = sqrt(max(mix(pA.friction, pB.friction, t) * c.friction, 0.0)) * simulation.params.contactFriction;
            let lambdaT = clamp(dot(edgeMove, tang) / denom * 0.4, -mu * lambda, mu * lambda);
            let corr = n * lambda - tang * lambdaT;
            if (wA > 0.0) {
                let dA = corr * (wA * u);
                atomicAdd(&xpbd_acc.deltas[idxA].x, bitcast<u32>(i32(dA.x * MPM_FP_SCALE)));
                atomicAdd(&xpbd_acc.deltas[idxA].y, bitcast<u32>(i32(dA.y * MPM_FP_SCALE)));
            }
            if (wB > 0.0) {
                let dB = corr * (wB * v);
                atomicAdd(&xpbd_acc.deltas[idxB].x, bitcast<u32>(i32(dB.x * MPM_FP_SCALE)));
                atomicAdd(&xpbd_acc.deltas[idxB].y, bitcast<u32>(i32(dB.y * MPM_FP_SCALE)));
            }
        }
    }
}

@compute @workgroup_size(64)
fn solveMeshCollisions(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    if (get_constraint_tag(c) != ConstraintTag_DistanceConstraint) { return; }
    let flags = unpack_constraint_as_distance_constraint(c);
    if (flags.isBoundary == 0u) { return; }

    let idxA = flags.idxA;
    let idxB = flags.idxB;
    
    let pA = unpack_particle(particles_snap[idxA]);
    let pB = unpack_particle(particles_snap[idxB]);
    if (pA.mass <= 0.0 || pB.mass <= 0.0) { return; }
    
    let posA = pA.pos;
    let posB = pB.pos;
    
    // Obramowanie segmentu AB rozszerzone tak, by broad-phase objęło pełen zasięg kontaktu:
    // grubość liny + maksymalny promień cząstki (grid zakłada max interakcji ~0.5). Za mały pad
    // = narrow phase poprawny, ale część kontaktów nigdy nie trafia do przeszukiwanych komórek.
    let pad = max(pA.radius, pB.radius) + max(simulation.params.maxParticleRadius, 0.5);
    let minX = min(posA.x, posB.x) - pad;
    let maxX = max(posA.x, posB.x) + pad;
    let minY = min(posA.y, posB.y) - pad;
    let maxY = max(posA.y, posB.y) + pad;
    
    let cellMin = getCellIDClamp(vec2<f32>(minX, minY));
    let cellMax = getCellIDClamp(vec2<f32>(maxX, maxY));
    
    // Z lokalnych kopii (snap) — mass/isStatic nie zmieniają się w obrębie solve.
    let wA = invMassOfParticle(pA);
    let wB = invMassOfParticle(pB);
    if (wA + wB > 0.0) { solveColliderCorners(pA, pB, idxA, idxB, wA, wB); }

    for (var cy = cellMin.y; cy <= cellMax.y; cy++) {
        for (var cx = cellMin.x; cx <= cellMax.x; cx++) {
            let ncell = cx + cy * GRID_CELL_SIZE;
            if (ncell < 0 || ncell >= SPATIALS_COLLISION_GRID_LEN) { continue; }
            
            let range = atomicLoad(&spatials.collision_grid[ncell]);
            let start = range & 0xffffu;
            let count = range >> 16u;
            for (var item = start; item < start + count; item++) {
                let j = spatials.collision_next[item];
                
                // Pomijamy własne końce krawędzi
                if (j == idxA || j == idxB) { continue; }
                
                let pj = unpack_particle(particles_snap[j]);
                if (pj.mass <= 0.0) { continue; }
                // Cząstkę wychodzącą z tej bryły prowadzi resolvePenetrations: w środku kontakt
                // dwustronny pchałby ją od najbliższego punktu krawędzi (w głąb), a tuż za brzegiem
                // wystrzeliłby ją z pasa kontaktu jednym ruchem.
                if (insideGroup(xpbd_acc.inside[j], pA.collisionGroupId)) { continue; }
                if (pairTangled(pj.collisionGroupId, pA.collisionGroupId)) { continue; }
                if (pairFiltered(pj.collisionGroupId, pA.collisionGroupId)) { continue; }
                // Duch zderza się tylko z nieruchomym (teren): ruchomy duch kontra ruchoma druga strona → nic.
                let edgeStatic = pA.isStatic != 0u && pB.isStatic != 0u;
                if (pj.isStatic == 0u && !edgeStatic && (isGhost(pj.collisionGroupId) || isGhost(pA.collisionGroupId))) { continue; }

                // W stawie constraint mocujący endpoint i kontakt kolizyjny próbowały jednocześnie
                // przyciągać i odpychać te same fragmenty, generując stałą „widmową” siłę.
                // Pomijamy wyłącznie kontakt zewnętrzny końcowego segmentu/endpointu liny.
                let sameGroup = pj.collisionGroupId == pA.collisionGroupId;
                let ropeEndSegment = flags.isRope != 0u && (pA.topoIndex.y > 0.5 || pB.topoIndex.y > 0.5);
                let ropeEndpointParticle = pj.topoIndex.y > 0.5;
                if (!sameGroup && (ropeEndSegment || ropeEndpointParticle)) { continue; }
                
                // Ten sam obiekt (grupa): pozwalamy na SELF-COLLISION (lina zwija się na sobie),
                // ale wykluczamy lokalną topologię. topoIndex.x = indeks węzła: lina sekwencyjny
                // (0,1,2,…), mesh jednolite 0. Sąsiednie węzły (|Δ|<=2) i meshe (Δ=0) → skip;
                // dalekie części liny → kolidują. A i B to ten sam obiekt, więc grupa jedna.
                if (sameGroup) {
                    let dTopo = min(abs(pj.topoIndex.x - pA.topoIndex.x), abs(pj.topoIndex.x - pB.topoIndex.x));
                    if (dTopo <= 2.5) { continue; }
                }
                
                let posP = pj.pos;
                let ab = posB - posA;
                let ap = posP - posA;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-6) { continue; }
                
                var t = dot(ap, ab) / ab_len_sq;
                t = clamp(t, 0.0, 1.0);
                let closest = posA + t * ab;
                let d_vec = posP - closest;
                let dist = length(d_vec);
                
                let thickness = mix(pA.radius, pB.radius, t); // promień wzdłuż segmentu (różne końce)
                let minDist = pj.radius + thickness;

                if (dist < minDist) {
                    // Fallback przy dist≈0: prostopadła do segmentu, nie stałe (0,1) (bez biasu w górę).
                    let n = select(d_vec / dist, vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq), dist < 1e-5);
                    let penetration = minDist - dist;

                    // Constraint punkt–segment: Q=(1-t)A+tB, C=|P-Q|-r. Gradienty ∇P=n, ∇A=-(1-t)n,
                    // ∇B=-t n → mianownik ma KWADRATY (u²wA+v²wB), ale korekty każdego końca wg jego
                    // WŁASNEJ inverse mass (wA/wB), nie wspólnego wC — inaczej łamie zachowanie pędu.
                    // wP → 0 dla static/paused/empty (nie spychamy przypiętych/przeszkód).
                    let u = 1.0 - t;
                    let v = t;
                    let wP = invMassOfParticle(pj);
                    let denom = wP + u * u * wA + v * v * wB;

                    if (denom > 1e-8) {
                        let edgeVel = mix(pA.pos - pA.prevPos, pB.pos - pB.prevPos, t);
                        let relativeVel = (pj.pos - pj.prevPos) - edgeVel;
                        let impactSpeed = max(-dot(relativeVel, n) / max(simulation.params.dt, 1e-5), 0.0);
                        if (impactSpeed > 4.0) { // próg anty-plumkowy: jitter osadzonego stosu ~1.5–3 wu/s, realne hity ≥10
                            let lo = min(pj.objectId, pA.objectId);
                            let hi = max(pj.objectId, pA.objectId);
                            emit_audio_impact(closest, pj.mass * impactSpeed * impactSpeed, pj.material, lo * 257u + hi);
                        }
                        let lambda = penetration / denom * 0.4; // relaksacja 0.4
                        // Raport kontaktów: P widzi powierzchnię krawędzi (normalna n do niego),
                        // krawędź — cząstkę P (normalna −n).
                        reportContact(pj.collisionGroupId, n, select(CONTACT_DYNAMIC, CONTACT_STATIC, edgeStatic));
                        reportContact(pA.collisionGroupId, -n, select(CONTACT_DYNAMIC, CONTACT_STATIC, pj.isStatic != 0u));

                        // Tarcie Coulomba, pozycyjne (jak kontakt w XPBD): przesunięcie styczne P
                        // względem krawędzi w tym podkroku ściągamy do zera, najwyżej μ·korekta
                        // normalna — stoi na zboczu do atan μ, hamuje z μ·g. Napęd w kontakcie
                        // (setGroupTraction) ciągnie zamiast tego do zadanego poślizgu, z własną
                        // przyczepnością. Stopą jest P (podłoże pod nim: n w górę) albo krawędź
                        // (P pod nią: −n w górę) — cel wzdłuż stycznej wychodzi ten sam. Ta sama
                        // relaksacja co normalna: wierzchołek konturu daje P dwa kontakty naraz.
                        let tang = vec2<f32>(n.y, -n.x);
                        var mu = sqrt(max(pj.friction * mix(pA.friction, pB.friction, t), 0.0)) * simulation.params.contactFriction;
                        var slipGoal = 0.0;
                        var limitT = mu * lambda;
                        let footP = groupFoot(pj.collisionGroupId);
                        let footE = groupFoot(pA.collisionGroupId);
                        var foot = footP;
                        var up = n.y;
                        if (!footTouches(footP, n.y)) {
                            foot = footE;
                            up = -n.y;
                        }
                        if (footTouches(foot, up)) {
                            mu = foot.grip;
                            limitT = mu * lambda;
                            // Napęd tylko na podłożu; stromsze zbocze ma samo tarcie stopy (zjeżdża się
                            // hamowanym poślizgiem, nie po lodzie).
                            if (up >= foot.minNy) { slipGoal = foot.speed * simulation.params.dt; }
                            // Noga ma skończoną siłę: względna prędkość styczna zmienia się najwyżej
                            // o accel·dt na substep (rozłożone na iteracje kolizji; λT·denom to zmiana
                            // względnego przemieszczenia). Lądowanie z pędem hamuje poślizgiem.
                            let accel = footAccelLimit(foot, dot(relativeVel, tang), slipGoal);
                            if (accel > 0.0) {
                                let iters = f32(max(simulation.params.collisionIterations, 1u));
                                let dt = simulation.params.dt;
                                limitT = min(limitT, accel * dt * dt / (denom * iters));
                            }
                        }
                        let slip = dot(relativeVel, tang) - slipGoal;
                        let lambdaT = clamp(slip / denom * 0.4, -limitT, limitT);
                        // Korekta P na jednostkę wP; końce krawędzi dostają ją z przeciwnym znakiem.
                        let corr = n * lambda - tang * lambdaT;

                        // Akumulator atomowy: w jednej klatce wiele krawędzi wpisuje do tej samej
                        // cząstki (j) i wspólnych końców (idxA/B) — zapisy non-atomic byłyby race'em.
                        let deltaP = corr * wP;
                        atomicAdd(&xpbd_acc.deltas[j].x, bitcast<u32>(i32(deltaP.x * MPM_FP_SCALE)));
                        atomicAdd(&xpbd_acc.deltas[j].y, bitcast<u32>(i32(deltaP.y * MPM_FP_SCALE)));

                        if (wA > 0.0) {
                            let dA = -corr * (wA * u);
                            atomicAdd(&xpbd_acc.deltas[idxA].x, bitcast<u32>(i32(dA.x * MPM_FP_SCALE)));
                            atomicAdd(&xpbd_acc.deltas[idxA].y, bitcast<u32>(i32(dA.y * MPM_FP_SCALE)));
                        }
                        if (wB > 0.0) {
                            let dB = -corr * (wB * v);
                            atomicAdd(&xpbd_acc.deltas[idxB].x, bitcast<u32>(i32(dB.x * MPM_FP_SCALE)));
                            atomicAdd(&xpbd_acc.deltas[idxB].y, bitcast<u32>(i32(dB.y * MPM_FP_SCALE)));
                        }
                    }
                }
            }
        }
    }
}
