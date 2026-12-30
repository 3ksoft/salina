// Odplątywanie przeplecionych brył.
//
// Kontakt punkt–odcinek (solveMeshCollisions) jest lokalny i dwustronny: cząstkę, która znalazła
// się ZA cudzym brzegiem (przeskok w substepie, bryła zespawnowana albo wyrosła na innej, ścisk),
// pcha od najbliższego punktu krawędzi, czyli w głąb bryły, a głębiej niż promień kontaktu nie
// widzi jej wcale. Przeplecione brzegi zostawały przeplecione na zawsze.
//
// Per cząstka: najbliższa krawędź brzegowa każdej cudzej grupy kolizji (do PEN_SLOTS grup)
// w promieniu PEN_SEARCH_RADIUS, z siatki krawędzi (constraint_grid: środki odcinków, skan 5×5
// komórek jak w kontakcie MPM). Znak odległości daje strona bryły krawędzi (solidSide). Gdy
// najbliższym punktem jest wspólny wierzchołek dwóch krawędzi, rozstrzyga ta, do której cząstka
// leży bardziej prostopadle (mniejszy rzut poza odcinek) — i tylko wtedy, gdy w skanie jest druga
// krawędź tej grupy kończąca się w tym samym punkcie (po pozycji, nie indeksie: kontur pocięty na
// kawałki ma na stykach zdublowane cząstki). Otwarty koniec konturu nie zgaduje strony.
//
// W środku → constraint punkt–odcinek jak w kontakcie (te same wagi końców), ale w stronę
// najbliższego punktu brzegu i z celem „na zewnątrz o promień kontaktu". Korekta jest przycięta
// tak, żeby cząstka wychodziła względem krawędzi najwyżej z depenetrationSpeed ponad własny ruch
// w głąb: świeże przejście przez brzeg cofamy w całości, a głęboki przeplot rozchodzi się
// łagodnie, zamiast wystrzelić. Grupy, z których cząstka wychodzi, trafiają do xpbd_acc.inside[j]
// (trwałe między substepami) — solveMeshCollisions pomija te pary. Cząstkę, która już minęła
// brzeg, prowadzimy dalej przez pas kontaktu, aż do promienia kontaktu: zwykły kontakt
// dopchnąłby ją od zera do pełnego promienia jednym ruchem, czyli wystrzałem.

const PEN_SLOTS: u32 = 4u;
// Głębokość, do której widać bycie w środku. Skan ±2 komórek (1.6 wu) gwarantuje środki odcinków
// do 3.2 wu na oś, więc krawędzie do ~2·(3.2 − R − dryf w substepie) ≈ 2.6 wu długości.
const PEN_SEARCH_RADIUS: f32 = 1.5;
// Wiele cząstek w środku popycha te same końce cudzej krawędzi — jak w kontakcie, relaksacja.
const PEN_RELAX: f32 = 0.5;
// Remis odległości = ten sam punkt (wspólny wierzchołek liczony z dwóch krawędzi).
const PEN_TIE_EPS: f32 = 1e-5;
// Lustro ENGINE.PARTICLE_FLAG_MESH (schema/src/engine.ts): cząstka triangulowanego mesha.
const PARTICLE_FLAG_MESH_BIT: u32 = 1u;

fn groupCentroid(g: u32) -> vec2<f32> {
    let n = f32(max(xpbd_acc_groupCount(g), 1u));
    let x = f32(bitcast<i32>(xpbd_acc_groupSum_x(g)));
    let y = f32(bitcast<i32>(xpbd_acc_groupSum_y(g)));
    return vec2<f32>(x, y) / (GROUP_CENTROID_SCALE * n);
}

// Komórka siatki krawędzi z krawędzią ruchomej bryły (bitmapa z buildConstraintGrid).
fn cellHasDynamicEdge(key: u32) -> bool {
    return (xpbd_acc_dynamicCells(key >> 5u) & (1u << (key & 31u))) != 0u;
}

// Komórka z nieruchomą krawędzią albo cząstką (bitmapa z buildConstraintGrid i buildGridSnap).
fn cellHasStatic(key: u32) -> bool {
    return (xpbd_acc_staticCells(key >> 5u) & (1u << (key & 31u))) != 0u;
}

@compute @workgroup_size(64)
fn resolvePenetrations(@builtin(global_invocation_id) id: vec3<u32>) {
    let j = id.x; if (j >= XPBD_ACCUMULATORS_INSIDE_LEN) { return; }
    let wasInside = xpbd_acc_inside(j);
    let pj = unpack_particle(particles_snap[j]);
    // Koniec liny przypięty do bryły siedzi w niej z założenia (jak w solveMeshCollisions).
    if (pj.mass <= 0.0 || pj.collisionGroupId == 0u || pj.topoIndex.y > 0.5) {
        xpbd_acc_set_inside(j, 0u);
        return;
    }
    let wP = invMassOfParticle(pj);
    let posP = pj.pos;
    // Nieruchoma cząstka (np. wierzchołek terenu) rozplątuje się tylko z ruchomą bryłą: przegląda
    // wyłącznie komórki z krawędziami ruchomych brył. Cząstki terenu to zwykle większość wszystkich,
    // a każda przeglądała 5×5 komórek pełnych krawędzi terenu w każdym substepie.
    let staticP = wP <= 0.0;
    // Ruchomy duch rozplątuje się tylko z krawędziami nieruchomymi: przegląda wyłącznie komórki
    // z czymś nieruchomym (xpbd_acc.staticCells) — kopie postaci w jednym miejscu nie skanują siebie.
    let g0 = pj.collisionGroupId;
    let ghostP = pj.isStatic == 0u && (xpbd_acc_collisionGhost(g0 >> 5u) & (1u << (g0 & 31u))) != 0u;

    var slotGroup: array<u32, 4>;   // 0 = wolny
    var slotDist: array<f32, 4>;
    var slotEdge: array<u32, 4>;
    var slotExcess: array<f32, 4>;  // rzut poza odcinek (0 = najbliższy punkt we wnętrzu krawędzi)
    var slotAtEnd: array<u32, 4>;   // najbliższy punkt to koniec krawędzi
    var slotQ: array<vec2<f32>, 4>; // ten najbliższy punkt
    var slotPaired: array<u32, 4>;  // widać drugą krawędź kończącą się w slotQ
    for (var k = 0u; k < PEN_SLOTS; k++) {
        slotGroup[k] = 0u;
        slotDist[k] = PEN_SEARCH_RADIUS;
        slotEdge[k] = NO_IDX;
        slotExcess[k] = 0.0;
        slotAtEnd[k] = 0u;
        slotQ[k] = vec2<f32>(0.0, 0.0);
        slotPaired[k] = 0u;
    }

    // Środek krawędzi długości do ~2.6 wu może leżeć o PEN_SEARCH_RADIUS + 1.3 wu od posP.
    // Zakres w jednostkach świata: przy cellSize = 1.6 daje 3×3..4×4 zamiast stałego 5×5 (8×8 wu).
    let scanR = vec2<f32>(PEN_SEARCH_RADIUS + 1.3);
    let cMin = getCellIDClamp(posP - scanR);
    let cMax = getCellIDClamp(posP + scanR);
    let penRadiusSq = PEN_SEARCH_RADIUS * PEN_SEARCH_RADIUS;
    for (var cy = cMin.y; cy <= cMax.y; cy++) {
        for (var cx = cMin.x; cx <= cMax.x; cx++) {
            let ncell = gridCellKey(vec2<u32>(cx, cy));
            if (staticP && !cellHasDynamicEdge(ncell)) { continue; }
            if (ghostP && !cellHasStatic(ncell)) { continue; }
            let range = spatials_constraint_grid(ncell);
            if (range == 0u) { continue; }
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials_constraint_next(item);
                if (constraints_tag(ci) != ConstraintTag_DistanceConstraint) { continue; }
                if (constraints_distance_constraint_solidSide(ci) == 0u ||
                    constraints_distance_constraint_isRope(ci) != 0u ||
                    constraints_distance_constraint_isBoundary(ci) == 0u) { continue; }
                let idxA = constraints_distance_constraint_idxA(ci);
                let idxB = constraints_distance_constraint_idxB(ci);
                if (idxA == j || idxB == j) { continue; }
                let g = particles_snap_collisionGroupId(idxA);
                if (g == 0u || g == g0) { continue; }

                // Szybkie odrzucenie po AABB odcinka zanim rozpakujemy cząstki i policzymy rzut.
                let aPos = particles_snap_pos(idxA);
                let bPos = particles_snap_pos(idxB);
                let eMin = min(aPos, bPos);
                let eMax = max(aPos, bPos);
                if (posP.x < eMin.x - PEN_SEARCH_RADIUS || posP.x > eMax.x + PEN_SEARCH_RADIUS ||
                    posP.y < eMin.y - PEN_SEARCH_RADIUS || posP.y > eMax.y + PEN_SEARCH_RADIUS) { continue; }

                // Para wyłączona z kolizji (Physics.setGroupsCollide) — nie rozplątujemy jej też.
                let fkey = min(g, g0) * 256u + max(g, g0);
                if ((xpbd_acc_collisionFilter(fkey >> 5u) & (1u << (fkey & 31u))) != 0u) { continue; }
                let pA = unpack_particle(particles_snap[idxA]);
                let pB = unpack_particle(particles_snap[idxB]);
                if (pA.mass <= 0.0 || pB.mass <= 0.0) { continue; }
                // Nieruchoma cząstka w nieruchomej bryle — nie ma czego przesuwać.
                if (wP <= 0.0 && invMassOfParticle(pA) <= 0.0 && invMassOfParticle(pB) <= 0.0) { continue; }
                // Duch (Physics.setGroupGhost) rozplątuje się tylko z nieruchomymi.
                let ghostPair = (xpbd_acc_collisionGhost(g >> 5u) & (1u << (g & 31u))) != 0u ||
                    (xpbd_acc_collisionGhost(g0 >> 5u) & (1u << (g0 & 31u))) != 0u;
                if (ghostPair && pj.isStatic == 0u && !(pA.isStatic != 0u && pB.isStatic != 0u)) { continue; }

                let ab = bPos - aPos;
                let lenSq = dot(ab, ab);
                if (lenSq <= 1e-8) { continue; }
                let tRaw = dot(posP - aPos, ab) / lenSq;
                // Końce dokładnie (bez a + 1·ab), żeby wspólny wierzchołek dał z obu krawędzi tę
                // samą odległość.
                let q = select(select(aPos + tRaw * ab, bPos, tRaw >= 1.0), aPos, tRaw <= 0.0);
                let pq = posP - q;
                let dSq = dot(pq, pq);
                if (dSq >= penRadiusSq) { continue; }
                let d = sqrt(dSq);
                let excess = max(max(-tRaw, tRaw - 1.0), 0.0) * sqrt(lenSq);
                let atEnd = u32(tRaw <= 0.0 || tRaw >= 1.0);

                var s = PEN_SLOTS;
                for (var k = 0u; k < PEN_SLOTS; k++) {
                    if (slotGroup[k] == g) { s = k; break; }
                }
                if (s == PEN_SLOTS) {
                    for (var k = 0u; k < PEN_SLOTS; k++) {
                        if (slotGroup[k] == 0u) { s = k; break; }
                    }
                }
                if (s == PEN_SLOTS) {
                    // Więcej cudzych grup w zasięgu niż slotów: wypieramy najdalszą.
                    var worst = 0u;
                    for (var k = 1u; k < PEN_SLOTS; k++) {
                        if (slotDist[k] > slotDist[worst]) { worst = k; }
                    }
                    if (d >= slotDist[worst]) { continue; }
                    s = worst;
                    slotGroup[s] = 0u;
                }

                if (slotGroup[s] == 0u || d < slotDist[s] - PEN_TIE_EPS) {
                    slotGroup[s] = g;
                    slotDist[s] = d;
                    slotEdge[s] = ci;
                    slotExcess[s] = excess;
                    slotAtEnd[s] = atEnd;
                    slotQ[s] = q;
                    slotPaired[s] = 0u;
                } else if (d <= slotDist[s] + PEN_TIE_EPS && ci != slotEdge[s]) {
                    let sameEnd = atEnd != 0u && slotAtEnd[s] != 0u && distance(q, slotQ[s]) <= PEN_TIE_EPS;
                    if (sameEnd) { slotPaired[s] = 1u; }
                    if (excess < slotExcess[s]) {
                        slotEdge[s] = ci;
                        slotExcess[s] = excess;
                        if (!sameEnd) {
                            slotAtEnd[s] = atEnd;
                            slotQ[s] = q;
                            slotPaired[s] = 0u;
                        }
                    }
                }
            }
        }
    }

    var insideMask = 0u;
    var insideCount = 0u;
    for (var k = 0u; k < PEN_SLOTS; k++) {
        if (slotGroup[k] == 0u) { continue; }
        if (slotAtEnd[k] != 0u && slotPaired[k] == 0u) { continue; }
        let e = unpack_constraint_as_distance_constraint(constraints[slotEdge[k]]);
        let pA = unpack_particle(particles_snap[e.idxA]);
        let pB = unpack_particle(particles_snap[e.idxB]);
        // Dwie dynamiczne bryły zachodzące na siebie: wypycha tylko jedna strona pary. Puste
        // w środku bryły (pierścienie) mają dwa lokalnie poprawne wyjścia — „A wychodzi z B" i „B
        // obejmuje A" — i cząstki obu stron wybierały różne, a ich korekty się znosiły. Wypycha
        // lżejsza (większa inverse mass), przy remisie grupa o mniejszym id; druga strona tylko
        // milknie w kontakcie dwustronnym (flaga), który wpychałby ją głębiej. Teren i inne
        // nieruchome strony zostają obustronne — tam spór rozstrzyga bryła, która może się ruszyć.
        // Cząstka bez obrysu (poza meshem — np. postać-kulka z jednej cząstki) wypycha się zawsze:
        // nikt nie wykryje, że coś siedzi w NIEJ, więc druga strona pary nie ma czym wyjść.
        let wEdge = max(invMassOfParticle(pA), invMassOfParticle(pB));
        let mayPush = wP <= 0.0 || wEdge <= 0.0 || (pj.flags & PARTICLE_FLAG_MESH_BIT) == 0u ||
            wP > wEdge * 1.0001 || (wP >= wEdge * 0.9999 && pj.collisionGroupId < slotGroup[k]);
        let ab = pB.pos - pA.pos;
        let lenSq = dot(ab, ab);
        let t = clamp(dot(posP - pA.pos, ab) / lenSq, 0.0, 1.0);
        let q = pA.pos + t * ab;
        // Zewnątrz po prawej krawędzi, gdy bryła po lewej (solidSide 1), i odwrotnie.
        let nLeft = vec2<f32>(-ab.y, ab.x) * inverseSqrt(lenSq);
        let nOut = select(nLeft, -nLeft, e.solidSide == 1u);
        let fromQ = posP - q;
        let dist = length(fromQ);
        let inside = dot(fromQ, nOut) < 0.0;
        // Odległość ze znakiem (< 0 w środku) i kierunek wyjścia.
        let sd = select(dist, -dist, inside);
        var n = select(nOut, fromQ / dist * select(1.0, -1.0, inside), dist > 1e-6);
        let minDist = pj.radius + mix(pA.radius, pB.radius, t);
        // Na zewnątrz zajmujemy się tylko cząstką, która z tej bryły wychodzi (pas kontaktu).
        let wasExiting = insideGroup(wasInside, slotGroup[k]);
        if (sd >= minDist || (!inside && !(wasExiting && mayPush))) { continue; }

        insideMask |= slotGroup[k] << (8u * insideCount);
        insideCount++;
        if (inside && wP > 0.0 && wEdge > 0.0) {
            let key = min(pj.collisionGroupId, slotGroup[k]) * 256u + max(pj.collisionGroupId, slotGroup[k]);
            xpbd_acc_tangled_or(key >> 5u, 1u << (key & 31u));
        }
        if (!mayPush) { continue; }
        if (inside && wP > 0.0 && wEdge > 0.0) {
            // Dwie dynamiczne bryły: wspólny kierunek wyjścia dla całej bryły — od środka tamtej
            // przez środek mojej. Najbliższy brzeg dla każdej cząstki ciała całego w środku
            // innego leży gdzie indziej (rozciąganie na wszystkie strony, siły się znoszą).
            // Gdzie najbliższy brzeg zgadza się z tym kierunkiem, mieszamy oba (wychodzi bokiem
            // długiej bryły, a nie wzdłuż niej). Wspólny środek → umownie w górę.
            let away = groupCentroid(pj.collisionGroupId) - groupCentroid(slotGroup[k]);
            let awayLen = length(away);
            let coh = select(vec2<f32>(0.0, 1.0), away / awayLen, awayLen > 0.05);
            n = select(coh, normalize(n + coh), dot(n, coh) > 0.0);
        }

        // Własny ruch cząstki wzdłuż n w tym substepie (dodatni = już wychodzi); ruch w głąb
        // kompensujemy w całości — przeskok przez brzeg cofa się od razu, a pęd nie przenosi
        // cząstki na wylot. Celowo BEZ ruchu krawędzi: krawędź bywa pchana korektą innej pary
        // i gdy dwie pary oceniają sprzecznie (np. zgnieciona bryła na terenie), kompensacja
        // cudzej korekty to dodatnie sprzężenie: korekta → prędkość → większa korekta → wybuch.
        let relOut = dot(pj.pos - contactPrevPos(pj), n);
        // Głębiej = wolniej (do 1/4 prędkości przy PEN_SEARCH_RADIUS). Ciało całe w środku innego
        // każdą cząstką wychodzi przez inny, najbliższy jej brzeg; przy równej prędkości siły się
        // znoszą i ciało tylko się rozciąga. Płytsza strona ciągnie mocniej → wychodzi tędy.
        let depthScale = select(1.0, clamp(1.0 - dist / PEN_SEARCH_RADIUS, 0.25, 1.0), inside);
        let maxCorr = max(simulation_params_depenetrationSpeed() * depthScale * simulation_params_dt() - relOut, 0.0);
        let corr = min(minDist - sd, maxCorr);
        if (corr <= 0.0) { continue; }

        let wA = invMassOfParticle(pA);
        let wB = invMassOfParticle(pB);
        let u = 1.0 - t;
        let denom = wP + u * u * wA + t * t * wB;
        if (denom <= 1e-8) { continue; }
        let lambda = corr / denom * PEN_RELAX;

        let dP = n * (lambda * wP);
        xpbd_acc_deltas_x_add(j, bitcast<u32>(i32(dP.x * MPM_FP_SCALE)));
        xpbd_acc_deltas_y_add(j, bitcast<u32>(i32(dP.y * MPM_FP_SCALE)));
        if (wA > 0.0) {
            let dA = -n * (lambda * wA * u);
            xpbd_acc_deltas_x_add(e.idxA, bitcast<u32>(i32(dA.x * MPM_FP_SCALE)));
            xpbd_acc_deltas_y_add(e.idxA, bitcast<u32>(i32(dA.y * MPM_FP_SCALE)));
        }
        if (wB > 0.0) {
            let dB = -n * (lambda * wB * t);
            xpbd_acc_deltas_x_add(e.idxB, bitcast<u32>(i32(dB.x * MPM_FP_SCALE)));
            xpbd_acc_deltas_y_add(e.idxB, bitcast<u32>(i32(dB.y * MPM_FP_SCALE)));
        }
    }
    xpbd_acc_set_inside(j, insideMask);
}
