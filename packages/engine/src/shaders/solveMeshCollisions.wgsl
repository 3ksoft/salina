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

// Największa dźwignia korekty końca segmentu liny (wielokrotność penetracji).
const ROPE_MAX_LEVER: f32 = 3.0;

fn cross2(a: vec2<f32>, b: vec2<f32>) -> f32 {
    return a.x * b.y - a.y * b.x;
}

// Chwila (0..1 substepu), w której punkt P przeszedł przez segment AB między początkiem substepu
// (a0, b0, p0) a teraz (a1, b1, p1), albo −1. Przejście = zmiana strony prostej AB, a w chwili
// przejścia (interpolacja liniowa odległości ze znakiem) rzut P leży na segmencie — minięcie końca
// segmentu to nie przejście. Segment obrócony w substepie o ponad 90° zmienia stronę każdego punktu,
// więc wtedy nie orzekamy.
fn ropeCrossTime(a0: vec2<f32>, b0: vec2<f32>, p0: vec2<f32>, a1: vec2<f32>, b1: vec2<f32>, p1: vec2<f32>) -> f32 {
    if (dot(b0 - a0, b1 - a1) <= 0.0) { return -1.0; }
    let s0 = cross2(b0 - a0, p0 - a0);
    let s1 = cross2(b1 - a1, p1 - a1);
    if (s0 * s1 >= 0.0) { return -1.0; }
    let tau = s0 / (s0 - s1);
    let a = mix(a0, a1, tau);
    let e = mix(b0, b1, tau) - a;
    let el = dot(e, e);
    if (el <= 1e-8) { return -1.0; }
    let t = dot(mix(p0, p1, tau) - a, e) / el;
    return select(-1.0, tau, t >= 0.0 && t <= 1.0);
}

fn capLength(d: vec2<f32>, maxLen: f32) -> vec2<f32> {
    let l = length(d);
    return select(d, d * (maxLen / l), l > maxLen);
}

fn addDelta(idx: u32, d: vec2<f32>) {
    atomicAdd(&xpbd_acc.deltas[idx].x, bitcast<u32>(i32(d.x * MPM_FP_SCALE)));
    atomicAdd(&xpbd_acc.deltas[idx].y, bitcast<u32>(i32(d.y * MPM_FP_SCALE)));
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
    let pad = max(pA.radius, pB.radius) + 0.5;
    // Lina ma test przejścia (niżej) — punkt, który segment minął w tym substepie, leży w obszarze
    // zmiecionym przez segment, więc obramowanie obejmuje też pozycje z początku substepu.
    let isRopeEdge = flags.isRope != 0u && flags.oneSided == 0u;
    var lo = min(posA, posB);
    var hi = max(posA, posB);
    if (isRopeEdge) {
        lo = min(lo, min(pA.prevPos, pB.prevPos));
        hi = max(hi, max(pA.prevPos, pB.prevPos));
    }
    let minX = lo.x - pad;
    let maxX = hi.x + pad;
    let minY = lo.y - pad;
    let maxY = hi.y + pad;
    
    let cellMin = getCellIDClamp(vec2<f32>(minX, minY));
    let cellMax = getCellIDClamp(vec2<f32>(maxX, maxY));
    
    // Z lokalnych kopii (snap) — mass/isStatic nie zmieniają się w obrębie solve.
    let wA = invMassOfParticle(pA);
    let wB = invMassOfParticle(pB);
    // Najgłębsze przejście statycznego punktu przez segment liny (niżej) — wypychamy raz, po pętli.
    var xDepth = -1.0;
    var xPen = 0.0;
    var xN = vec2<f32>(0.0, 0.0);
    var xT = 0.0;
    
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
                
                let tRaw = dot(ap, ab) / ab_len_sq;
                let t = clamp(tRaw, 0.0, 1.0);
                let closest = posA + t * ab;
                let d_vec = posP - closest;
                let dist = length(d_vec);

                let thickness = mix(pA.radius, pB.radius, t); // promień wzdłuż segmentu (różne końce)
                let minDist = pj.radius + thickness;

                // Statyczny punkt (narożnik terenu, kotwica) przeszedł PRZEZ segment liny w tym
                // substepie. Sam test odległości łapie tylko nakładanie (< minDist): napięta lina
                // przeskakiwała narożnik w jednym substepie i zostawała w bryle, a test odległości
                // po drugiej stronie dopychał ją dalej. Zapamiętujemy najgłębsze przejście i po pętli
                // wypychamy segment wzdłuż normalnej na odstęp minDist po właściwej stronie — ruch
                // wzdłuż powierzchni zostaje, więc lina ślizga się po narożniku. (Wypchnięcie tylko do
                // linii zostawiało zakładkę, którą test odległości zamieniał na prędkość — odbicie;
                // cofanie końców po drodze z substepu zabijało też ruch wzdłuż powierzchni i nić
                // naciągnięta na narożnik zamierała w powietrzu.)
                // Tylko punkty statyczne: dla dynamicznych (inne liny, ciała) korekty wielu kontaktów
                // sumowały się w jednym przebiegu i przestrzeliwały — dwie nici zaczepione o siebie
                // eksplodowały.
                if (isRopeEdge && invMassOfParticle(pj) <= 0.0
                    && ropeCrossTime(pA.prevPos, pB.prevPos, pj.prevPos, posA, posB, posP) >= 0.0) {
                    let sPrev = cross2(pB.prevPos - pA.prevPos, pj.prevPos - pA.prevPos);
                    let nX = vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq) * select(-1.0, 1.0, sPrev > 0.0);
                    let depth = max(0.0, -dot(ap, nX));
                    if (depth > xDepth) {
                        xDepth = depth;
                        xPen = minDist + depth;
                        xN = nX;
                        xT = t;
                    }
                    continue;
                }

                var hit = false;
                var n = vec2<f32>(0.0, 0.0);
                var penetration = 0.0;
                // Relaksacja: wiele krawędzi dopisuje do tej samej cząstki w jednym przebiegu.
                var relax = 0.4;
                if (flags.oneSided != 0u && tRaw >= 0.0 && tRaw <= 1.0) {
                    // Krawędź jednostronna: bryła po LEWEJ stronie A→B, zewnątrz = prawa normalna.
                    // Odległość ze znakiem od prostej krawędzi — cząstka, która przeszła na drugą
                    // stronę, dalej jest wypychana NA ZEWNĄTRZ (dwustronna wcisnęłaby ją głębiej).
                    let nOut = vec2<f32>(ab.y, -ab.x) * inverseSqrt(ab_len_sq);
                    let sd = dot(ap, nOut);
                    let sdPrev = dot(pj.prevPos - posA, nOut);
                    let crossed = sdPrev >= 0.0 && sd < 0.0;
                    // Głęboko w środku i już tam była na starcie substepu — to nie jest penetracja
                    // tej krawędzi (np. przeciwna strona ściany cieńszej niż 2·minDist), nie ruszamy.
                    if (sd < minDist && (crossed || sd >= -minDist)) {
                        hit = true;
                        n = nOut;
                        penetration = minDist - sd;
                        // Przejście w jednym substepie: pełna korekta. Przy relaksacji cząstka zostaje
                        // za krawędzią i w następnym substepie startuje już „w środku".
                        if (crossed) { relax = 1.0; }
                    }
                } else if (dist < minDist) {
                    hit = true;
                    // Fallback przy dist≈0: prostopadła do segmentu, nie stałe (0,1) (bez biasu w górę).
                    n = select(d_vec / dist, vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq), dist < 1e-5);
                    penetration = minDist - dist;
                }

                if (hit) {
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
                        let lambda = penetration / denom * relax;

                        // Akumulator atomowy: w jednej klatce wiele krawędzi wpisuje do tej samej
                        // cząstki (j) i wspólnych końców (idxA/B) — zapisy non-atomic byłyby race'em.
                        let deltaP = n * (lambda * wP);
                        atomicAdd(&xpbd_acc.deltas[j].x, bitcast<u32>(i32(deltaP.x * MPM_FP_SCALE)));
                        atomicAdd(&xpbd_acc.deltas[j].y, bitcast<u32>(i32(deltaP.y * MPM_FP_SCALE)));

                        // Lina z (prawie) statycznym końcem: kontakt tuż przy nim obraca segment wokół niego
                        // i drugi koniec dostaje korektę ~ penetracja/u (dźwignia) — lekka nić przy kotwicy
                        // czy przypiętym końcu dostawała kopa na kilka wu w jednym substepie. Ograniczamy
                        // dźwignię; resztę dokładają kolejne iteracje i substepy.
                        let lever = select(1e9, ROPE_MAX_LEVER * penetration * relax, isRopeEdge);
                        if (wA > 0.0) { addDelta(idxA, capLength(-n * (lambda * wA * u), lever)); }
                        if (wB > 0.0) { addDelta(idxB, capLength(-n * (lambda * wB * v), lever)); }
                    }
                }
            }
        }
    }

    // Wypchnięcie po najgłębszym przejściu statycznego punktu (punkt się nie rusza, więc cała korekta
    // idzie na końce segmentu), z tym samym ograniczeniem dźwigni.
    if (xDepth >= 0.0) {
        let u = 1.0 - xT;
        let v = xT;
        let denom = u * u * wA + v * v * wB;
        if (denom > 1e-8) {
            let lambda = xPen / denom;
            // Dźwignia względem głębokości przejścia (skali ruchu w substepie), nie całego odstępu.
            let lever = ROPE_MAX_LEVER * (xDepth + 0.01);
            if (wA > 0.0) { addDelta(idxA, capLength(-xN * (lambda * wA * u), lever)); }
            if (wB > 0.0) { addDelta(idxB, capLength(-xN * (lambda * wB * v), lever)); }
        }
    }
}
