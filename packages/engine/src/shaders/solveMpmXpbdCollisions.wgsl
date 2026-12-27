// Raport kontaktów: suma z kroku (groupContacts, dla CPU) i z bieżącego podkroku (substepContacts, dla kodu gry
// w Physics.onSubstep) — ten sam układ słów.
fn contactAdd(i: u32, v: u32) {
    xpbd_acc_groupContacts_add(i, v);
    xpbd_acc_substepContacts_add(i, v);
}
fn contactOr(i: u32, v: u32) {
    xpbd_acc_groupContacts_or(i, v);
    xpbd_acc_substepContacts_or(i, v);
}

// Ciepło do cząstki XPBD: zwykłe atomicAdd w skali XPBD_THERMAL_FP_SCALE (bez CAS; suma clampowana przy odczycie w integrate).
fn addXpbdHeat(i: u32, val: f32, limit: f32) {
    let bits = toXpbdThermalFixed(val, limit);
    if (bits != 0u) { xpbd_acc_thermal_add(i, bits); }
}

// Raport kontaktów grupy krawędzi (Physics.setGroupContactReport) od MPM: `n` od MPM do ciała.
// Sypkie od spodu liczy się jako podpora (słowo 6) i wchodzi do normalnej wszystkich kontaktów.
// Płyn ma własne sumy (słowa 11–15): liczbę kontaktów, normalne — z nich gra ocenia zanurzenie
// (woda tylko pod spodem: średnia normalna w górę, ciało całe w wodzie: znoszą się) — i prędkość
// cząstek, czyli prąd wokół ciała. Sypkie tak samo liczbę i normalne (16–18): zasypanie, a w 19
// sumę gęstości (lekkie trociny łatwiej rozgarnąć niż żwir). Gaz tylko jako flaga.
fn reportMpmContact(g: u32, n: vec2<f32>, phase: u32, vel: vec2<f32>, density: f32) {
    if (g == 0u || g > 255u || (xpbd_acc_contactReport(g >> 5u) & (1u << (g & 31u))) == 0u) { return; }
    let k = g * CONTACT_WORDS;
    var kind = CONTACT_MPM_FLUID;
    if (phase == MaterialPhase_solid) {
        kind = CONTACT_MPM_SOLID;
        if (n.y > CONTACT_SUPPORT_NY) { contactAdd(k + 6u, 1u); }
        // Sypkie jest powierzchnią jak każda inna (normalna do odbicia z wszystkich kontaktów).
        contactAdd(k + 8u, bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 9u, bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 10u, 1u);
        contactAdd(k + 16u, 1u);
        contactAdd(k + 17u, bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 18u, bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 19u, u32(round(clamp(density, 0.0, 100.0) * CONTACT_DENSITY_SCALE)));
    } else if (phase == MaterialPhase_gas) {
        kind = CONTACT_MPM_GAS;
    } else {
        contactAdd(k + 11u, 1u);
        contactAdd(k + 12u, bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 13u, bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
        let v = clamp(vel, vec2<f32>(-1000.0), vec2<f32>(1000.0));
        contactAdd(k + 14u, bitcast<u32>(i32(round(v.x * CONTACT_VELOCITY_SCALE))));
        contactAdd(k + 15u, bitcast<u32>(i32(round(v.y * CONTACT_VELOCITY_SCALE))));
    }
    contactOr(k + 7u, kind);
}

// Odsprzężenie grupy kolizji od MPM (Physics.setGroupMpmCoupling): (od płynu z gazem, od sypkiego),
// 0 = pełna reakcja na bryłę, 1 = żadna.
fn mpmDecoupling(g: u32) -> vec2<f32> {
    if (g == 0u || g > 255u) { return vec2<f32>(0.0); }
    return vec2<f32>(bitcast<f32>(xpbd_acc_groupMpmCoupling(g * 2u)), bitcast<f32>(xpbd_acc_groupMpmCoupling(g * 2u + 1u)));
}

// Kwas żre cząstkę bryły (XpbdMaterial.acidRate): +rate·dt pełnej korozji (255) z losowym zaokrągleniem —
// w podkroku przyrost to ułamek jednostki u8. Zapis bez atomiku: kilka cząstek kwasu przy tej samej cząstce
// bryły może zgubić przyrost (korozja tylko wolniejsza); reszta słowa cząstki w tym przebiegu się nie zmienia.
fn corrodeParticle(i: u32, current: u32, rate: f32, dt: f32, seed: u32) {
    if (rate <= 0.0 || current >= 255u) { return; }
    let r = f32(hash(seed) >> 8u) / 16777216.0;
    let inc = u32(floor(rate * dt * 255.0 + r));
    if (inc > 0u) { particles_set_salinity(i, min(255u, current + inc)); }
}

@compute @workgroup_size(64)
fn solveMpmXpbdCollisions(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let p = id.x; if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]); if (pt.mass <= 0.0) { return; }
    let mat = simulation_materials(min(pt.material, SIMULATION_MATERIALS_LEN - 1u));

    let mpmRadius = pt.radius * sqrt(max(pt.J, 0.0));

    // CCD dla cienkich granic: pozycja po G2P może znaleźć się już po drugiej stronie krawędzi.
    // Tor kroku (start → koniec) liczymy RAZ, przed pętlą, i szukamy NAJWCZEŚNIEJSZEGO
    // przecięcia ze wszystkimi krawędziami. Wcześniej każda krawędź liczyła start od nowa
    // z pozycji i prędkości poprawionych przez poprzednią, a korekta odsuwała cząstkę o cały
    // promień kontaktu — w ostrym wcięciu węższym niż ten promień lądowała za drugą ścianką
    // i woda przeciekała (test 5.4e). Punkt toru przed pierwszym przecięciem leży po dobrej
    // stronie wszystkich krawędzi naraz.
    // Start zapisuje G2P. Odtwarzany z pos − vel·dt bywał po złej stronie krawędzi: szum gazu i płynu
    // zmienia prędkość już po adwekcji, a mpmFluidDiffusion rusza samą pozycję. CCD nie widziało wtedy
    // przejścia albo wypychało cząstkę na zewnątrz — gaz uciekał z zamkniętego pudła (test 5.4g).
    let path_start = vec2<f32>(spatial_sort_mpmStart(2u * p), spatial_sort_mpmStart(2u * p + 1u));
    // Rozsunięcie skupiska (mpmDeclump) wchodzi w tor kroku — CCD łapie przejście przez krawędź.
    // Związana (MpmParticle.stuck) stoi — rozsunięcie jej nie rusza.
    if (simulation_params_mpmDeclumpSpacing() > 0.0 && pt.stuck == 0u) { pt.pos += unpack2x16float(spatial_sort_mpmShift(p)); }
    // Lepkie (MpmMaterial.sticky): dotknęło nieruchomego brzegu — wiąże się na końcu (stuck).
    let sticky = mat.sticky != 0u;
    let stick_skin = simulation_params_mpmStickSkin();
    var stick = false;
    let path_end = pt.pos;
    let path = path_end - path_start;
    var hit_fraction = 2.0;
    var hit_a = 0u;
    var hit_b = 0u;
    var hit_t = 0.0;
    var hit_normal = vec2<f32>(0.0);
    var hit_coll_r = 0.0;
    // Najbliższa krawędź NIERUCHOMEJ bryły ze stroną (solidSide, np. teren) — do wypchnięcia
    // cząstki, która mimo CCD znalazła się w środku. Teren jest pusty w środku: MPM, które tam
    // trafi (szybki gaz przy ściance, ścisk w wąskiej szczelinie, dosypany grunt), zostawało na
    // zawsze. Remis odległości (wspólny wierzchołek) rozstrzyga krawędź, na którą cząstka rzutuje
    // bardziej prostopadle — jak w resolvePenetrations.
    var solid_d = MPM_SOLID_SEARCH;
    var solid_excess = 0.0;
    var solid_q = vec2<f32>(0.0);
    var solid_out = vec2<f32>(0.0);
    var solid_r = 0.0;
    var solid_found = false;
    // Kwas przy bryle z acidRate > 0: suma rate·waga z kontaktów — z niej szansa zobojętnienia po pętli.
    // mpmAcidRate 0 wyłącza kwas w ogóle (gruz i bryły).
    let no_xpbd_feedback = (state.mpmFlags & MPM_FLAG_NO_XPBD_FEEDBACK) != 0u;
    let is_acid = !no_xpbd_feedback && pt.material == MpmType_acid && simulation_params_mpmAcidRate() > 0.0;
    var acid_work = 0.0;

    let scanR = vec2<f32>(2.0 + length(path));
    let cMin = getCellIDClamp(pt.pos - scanR);
    let cMax = getCellIDClamp(pt.pos + scanR);
    for (var cy = cMin.y; cy <= cMax.y; cy++) {
        for (var cx = cMin.x; cx <= cMax.x; cx++) {
            let ncell = gridCellKey(vec2<u32>(cx, cy));
            let range = spatials_constraint_grid(ncell);
            if (range == 0u) { continue; }
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials_constraint_next(item);
                let c = constraints[ci];
                let dc = unpack_constraint_as_distance_constraint(c);
                if (dc.collidesWithMpm == 0u) { continue; }

                let idxA = u32(dc.idxA);
                let idxB = u32(dc.idxB);
                let particleA = unpack_particle(particles[idxA]);
                let particleB = unpack_particle(particles[idxB]);
                // Duch (np. niesiony przedmiot) przechodzi przez płyn bez rozbryzgu.
                let ghostG = particleA.collisionGroupId;
                if (ghostG != 0u && (xpbd_acc_collisionGhost(ghostG >> 5u) & (1u << (ghostG & 31u))) != 0u) { continue; }
                let a = particleA.pos;
                let b = particleB.pos;

                let ab = b - a;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-6) { continue; }

                let t_raw = dot(path_end - a, ab) / ab_len_sq;
                let t = clamp(t_raw, 0.0, 1.0);
                let d_vec = path_end - (a + t * ab);
                let dist = length(d_vec);

                // Cienka lina/outline nadal potrzebuje numerycznego contact skin. Bez minimum
                // szybka cząstka gazu może przeskoczyć całą strefę kontaktu w jednym substepie.
                let edge_radius = max(mix(particleA.radius, particleB.radius, t), MPM_EDGE_MIN_RADIUS_CELLS * state.mpm_dx);
                let coll_r = mpmRadius + edge_radius;

                if (dc.solidSide != 0u && invMassOfParticle(particleA) == 0.0 && invMassOfParticle(particleB) == 0.0) {
                    let excess = max(max(-t_raw, t_raw - 1.0), 0.0) * sqrt(ab_len_sq);
                    if (dist < solid_d - 1e-5 || (dist <= solid_d + 1e-5 && excess < solid_excess)) {
                        let n_left = vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq);
                        solid_d = dist;
                        solid_excess = excess;
                        solid_q = a + t * ab;
                        // Zewnątrz po prawej krawędzi, gdy bryła po lewej (solidSide 1), i odwrotnie.
                        solid_out = select(n_left, -n_left, dc.solidSide == 1u);
                        solid_r = coll_r;
                        solid_found = true;
                    }
                }

                // Przecięcie toru środka z odcinkiem. Zakres t z marginesem (1e-3 wu): tor przez
                // wspólny wierzchołek dwóch krawędzi wypadał numerycznie tuż poza obie.
                let edge_cross = ab.x * (path_end.y - a.y) - ab.y * (path_end.x - a.x);
                let old_edge_cross = ab.x * (path_start.y - a.y) - ab.y * (path_start.x - a.x);
                if (edge_cross * old_edge_cross <= 0.0 && old_edge_cross != edge_cross) {
                    let crossing_fraction = clamp(abs(old_edge_cross) / abs(old_edge_cross - edge_cross), 0.0, 1.0);
                    let crossing_edge_t = dot(path_start + path * crossing_fraction - a, ab) / ab_len_sq;
                    let t_margin = 1e-3 / sqrt(ab_len_sq);
                    // Start bliżej linii terenu niż cofnięcie (pół promienia): cofnięcie stawiało cząstkę
                    // z powrotem na starcie, siatka znów pchała ją lekko w dół — stała na linii na zawsze
                    // (test 5.46). Taką bierze wypchnięcie z gruntu niżej, na odległość kontaktu.
                    let touching = dc.solidSide != 0u && invMassOfParticle(particleA) == 0.0 && invMassOfParticle(particleB) == 0.0
                        && crossing_fraction * length(path) <= 0.5 * mpmRadius;
                    if (!touching && crossing_edge_t >= -t_margin && crossing_edge_t <= 1.0 + t_margin && crossing_fraction < hit_fraction) {
                        // Normalna po stronie, z której cząstka nadleciała.
                        let side = select(-1.0, 1.0, old_edge_cross >= 0.0);
                        hit_fraction = crossing_fraction;
                        hit_a = idxA;
                        hit_b = idxB;
                        hit_t = clamp(crossing_edge_t, 0.0, 1.0);
                        hit_normal = normalize(vec2<f32>(-ab.y, ab.x)) * side;
                        hit_coll_r = coll_r;
                    }
                }

                // Raport kontaktów: MPM w pasie, w którym siatka trzyma je przy krawędzi (~1.5 komórki
                // poza zasięgiem kontaktu) — ciało leżące na żwirze podpiera głównie siatka, nie CCD.
                if (!no_xpbd_feedback && dist < coll_r + 1.5 * state.mpm_dx && dist > 1e-5) {
                    reportMpmContact(particleA.collisionGroupId, -d_vec / dist, mat.phase, pt.vel, mat.density);
                    // Sonda kontaktu (contactChannel w constants.wgsl): także do raportu kanału cząstki.
                    let probe = contactChannel(particleA.flags);
                    if (probe != 0u) { reportMpmContact(probe, -d_vec / dist, mat.phase, pt.vel, mat.density); }
                }

                // Kwas żre końce krawędzi wagowo, w tym samym pasie co raport (płyn stoi ~1.3 komórki od krawędzi,
                // poza promieniem kontaktu): przeżarta cząstka traci więzy (solveConstraints).
                if (is_acid && dist < coll_r + 1.5 * state.mpm_dx) {
                    let rateA = simulation_xpbd_materials_acidRate(min(particleA.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)) * (1.0 - t);
                    let rateB = simulation_xpbd_materials_acidRate(min(particleB.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)) * t;
                    if (rateA + rateB > 0.0) {
                        let seed = (p * 2654435761u) ^ (ci * 0x9E3779B9u) ^ (state.tick * 0xC2B2AE35u);
                        corrodeParticle(idxA, particleA.salinity, rateA, state.dt, seed);
                        corrodeParticle(idxB, particleB.salinity, rateB, state.dt, seed ^ 0x68E31DA4u);
                        acid_work += rateA + rateB;
                    }
                }

                // Lepkie przy nieruchomej krawędzi (teren) — w pasie, w którym trzyma je siatka.
                if (sticky && dist < coll_r + stick_skin && invMassOfParticle(particleA) == 0.0 && invMassOfParticle(particleB) == 0.0) { stick = true; }
                // Zwykły kontakt rozwiązuje grid MPM (widzi go APIC C i J); tu zostaje tylko
                // wymiana ciepła z krawędzią w zasięgu kontaktu.
                if (no_xpbd_feedback || dist >= coll_r || dist <= 1e-5) { continue; }

                // Zachowująca energię wymiana cieplna MPM↔XPBD. Efektywna przewodność jest
                // harmoniczną obu materiałów, więc izolator po dowolnej stronie ogranicza kontakt.
                let contactTemp = mix(particleA.temp, particleB.temp, t);
                if (abs(contactTemp - pt.temp) < 1e-4) { continue; }
                let xpbdMatA = simulation_xpbd_materials(min(particleA.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));
                let xpbdMatB = simulation_xpbd_materials(min(particleB.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));
                let contactConductivity = mix(xpbdMatA.conductivity, xpbdMatB.conductivity, t);
                let contactSpecificHeat = mix(xpbdMatA.specificHeat, xpbdMatB.specificHeat, t);
                let contactMass = max(mix(particleA.mass, particleB.mass, t), 1e-6);
                let mpmCapacity = max(pt.mass * mat.specificHeat, 1e-6);
                let xpbdCapacity = max(contactMass * contactSpecificHeat, 1e-6);
                let conductivity = effectiveConductivity(mat.conductivity, contactConductivity);
                // Cap α jak w solveXpbdHeatConduction: cząstka MPM może dotykać wielu krawędzi
                // naraz (Jacobi po kontaktach) — bez capa metal dawał współczynnik ≫1 → runaway.
                let thermalAlpha = min(1.0 - exp(-conductivity * state.dt * 5.0), 1.0 / 8.0);
                let reducedCapacity = (mpmCapacity * xpbdCapacity) / (mpmCapacity + xpbdCapacity);
                let energyToMpm = (contactTemp - pt.temp) * reducedCapacity * thermalAlpha;

                // Clamp SYMETRYCZNY (skala na całą wymianę) — osobne clampy stron tworzyły
                // energię z niczego (MPM dostawało pełne E, XPBD oddawało obcięte).
                var deltaMpm = energyToMpm / mpmCapacity;
                var deltaTempA = (-energyToMpm * (1.0 - t)) / max(particleA.mass * xpbdMatA.specificHeat, 1e-6);
                var deltaTempB = (-energyToMpm * t) / max(particleB.mass * xpbdMatB.specificHeat, 1e-6);
                let overshoot = max(abs(deltaMpm), max(abs(deltaTempA), abs(deltaTempB)));
                if (overshoot > 1000.0) {
                    let s = 1000.0 / overshoot;
                    deltaMpm *= s;
                    deltaTempA *= s;
                    deltaTempB *= s;
                }
                pt.temp += deltaMpm;
                addXpbdHeat(idxA, deltaTempA, 1000.0);
                addXpbdHeat(idxB, deltaTempB, 1000.0);
            }
        }
    }

    // W środku nieruchomej bryły (a CCD w tym substepie nie złapało przejścia): tuż nad brzeg,
    // bez prędkości w głąb. Cząstka, która przeszła brzeg w tym substepie, wraca przez CCD niżej.
    // Tylko w środku: rzut na odległość kontaktu także nad brzegiem zbiegał w dołku \/ (raz jedna,
    // raz druga ścianka) całą wodę do jednego punktu, której siatka już nie rozdzieli (test 5.47).
    // Przesunięcie wzdłuż normalnej, nie na punkt krawędzi: przy wierzchołku punkt jest wspólny
    // i wszystkie cząstki lądowały w tym samym miejscu. I na losowy ułamek odległości kontaktu
    // (mpm_landing): wypchnięcie na stałą raz od jednej, raz od drugiej ścianki dołka zbierało ziarna
    // w punkty w odległości kontaktu od obu (test 5.51).
    let solid_side = dot(pt.pos - solid_q, solid_out);
    if (solid_found && hit_fraction > 1.0 && solid_side < 0.0) {
        stick = true;
        pt.pos += solid_out * (solid_r * mpm_landing(p, pt.pos) - solid_side);
        let vn = dot(pt.vel, solid_out);
        if (vn < 0.0) { pt.vel -= solid_out * vn; }
    }

    if (hit_fraction <= 1.0) {
        // Cofamy cząstkę po torze tuż przed pierwsze przecięcie (o pół promienia, nie dalej
        // niż do startu) i zabieramy prędkość w głąb krawędzi.
        let path_len = length(path);
        let backoff = min(0.5 * mpmRadius / max(path_len, 1e-8), hit_fraction);
        pt.pos = path_start + path * (hit_fraction - backoff);

        let particleA = unpack_particle(particles[hit_a]);
        let particleB = unpack_particle(particles[hit_b]);
        let n = hit_normal;
        let penetration = hit_coll_r;
        let inv_mass_mpm = 1.0 / max(pt.mass, 1e-8);
        let inv_mass_a = invMassOfParticle(particleA);
        let inv_mass_b = invMassOfParticle(particleB);
        if (inv_mass_a == 0.0 && inv_mass_b == 0.0) { stick = true; }
        let wa = 1.0 - hit_t;
        let wb = hit_t;
        let edge_inv_mass = wa * wa * inv_mass_a + wb * wb * inv_mass_b;
        let effective_inv_mass = inv_mass_mpm + edge_inv_mass;

        let vel_a = select((particleA.pos - particleA.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_mass_a == 0.0);
        let vel_b = select((particleB.pos - particleB.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_mass_b == 0.0);
        let edge_vel = wa * vel_a + wb * vel_b;
        let relative_vel = pt.vel - edge_vel;
        let relative_vn = dot(relative_vel, n);

        var phase_response = simulation_params_mpmXpbdFluidResponse();
        var contact_solid_fraction = clamp(pt.solidFraction, 0.0, 1.0);
        if (mat.phase == MaterialPhase_gas) {
            phase_response = simulation_params_mpmXpbdGasResponse();
            contact_solid_fraction = 0.0;
        } else if (mat.phase == MaterialPhase_solid) {
            phase_response = simulation_params_mpmXpbdSolidResponse();
            contact_solid_fraction = 1.0;
        } else {
            phase_response = mix(
                simulation_params_mpmXpbdFluidResponse(),
                simulation_params_mpmXpbdSolidResponse(),
                contact_solid_fraction
            );
        }

        let slop_fraction = mix(0.05, 0.015, contact_solid_fraction);
        let slop = slop_fraction * hit_coll_r;
        let separation_speed = simulation_params_mpmXpbdStiffness() * phase_response * max(penetration - slop, 0.0);
        let closing_impulse = max(-relative_vn, 0.0) / max(effective_inv_mass, 1e-8);
        var bias_impulse = separation_speed / max(effective_inv_mass, 1e-8);
        bias_impulse = min(bias_impulse, simulation_params_mpmXpbdMaxForce() * max(phase_response, 0.0) * state.dt);
        let normal_impulse = closing_impulse + bias_impulse;
        var impulse = n * normal_impulse;

        // Tarcie Coulomba korzysta z tego samego impulsu, więc również zachowuje pęd.
        let tangent_vel = relative_vel - relative_vn * n;
        let tangent_speed = length(tangent_vel);
        let contact_friction = mix(mat.friction, max(mat.friction, 0.15), contact_solid_fraction);
        if (contact_friction > 0.0 && tangent_speed > 1e-6) {
            let tangent_impulse = min(tangent_speed / max(effective_inv_mass, 1e-8), contact_friction * normal_impulse);
            impulse -= (tangent_vel / tangent_speed) * tangent_impulse;
        }
        // Opór płynu przy ścianie: prędkość styczna po tarciu maleje z czasem kontaktu (lepkość przy
        // brzegu). W impulsie — reakcja trafia też do krawędzi.
        let wall_drag = simulation_params_mpmWallDrag() * (1.0 - contact_solid_fraction);
        if (wall_drag > 0.0 && mat.phase == MaterialPhase_fluid) {
            let rel_after = relative_vel + impulse * inv_mass_mpm;
            let vt_after = rel_after - dot(rel_after, n) * n;
            impulse -= vt_after * ((1.0 - exp(-wall_drag * state.dt)) / max(effective_inv_mass, 1e-8));
        }

        pt.vel += impulse * inv_mass_mpm;

        // Bryła odsprzężona od tej fazy (Physics.setGroupMpmCoupling) lub tryb efektu reakcji nie dostaje.
        if (!no_xpbd_feedback) {
            let decouple = mpmDecoupling(particleA.collisionGroupId);
            let reaction_scale = 1.0 - select(decouple.x, decouple.y, mat.phase == MaterialPhase_solid);
            let force_vec = -impulse * (reaction_scale / max(state.dt, 1e-6));
            let fA = force_vec * (1.0 - hit_t);
            let fB = force_vec * hit_t;
            if (hit_a < XPBD_ACCUMULATORS_FORCES_LEN) {
                let fx = toXpbdForceFixed(fA.x, 1e5);
                let fy = toXpbdForceFixed(fA.y, 1e5);
                if (fx != 0u) { xpbd_acc_forces_x_add(hit_a, fx); }
                if (fy != 0u) { xpbd_acc_forces_y_add(hit_a, fy); }
            }
            if (hit_b < XPBD_ACCUMULATORS_FORCES_LEN) {
                let fx = toXpbdForceFixed(fB.x, 1e5);
                let fy = toXpbdForceFixed(fB.y, 1e5);
                if (fx != 0u) { xpbd_acc_forces_x_add(hit_b, fx); }
                if (fy != 0u) { xpbd_acc_forces_y_add(hit_b, fy); }
            }
        }
    }

    // Kolidery: wypchnięcie z kształtu i zabranie prędkości w głąb, tarcie jak przy krawędziach
    // (woda ma 0). Półka tylko dla cząstki, która na początku kroku była nad nią. Wypchnięcie na
    // losowy ułamek promienia (mpm_landing): na cały promień od podłogi i ściany naraz stawiało
    // każdą cząstkę z narożnika w jednym punkcie — w mniam ~100 cząstek wody w każdym rogu bazy.
    let collider_count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
    for (var k = 0u; k < collider_count; k++) {
        let c = colliderPlaced(simulation_colliders(k));
        // Kratka (passMpm / passMask) przepuszcza swoje materiały.
        if (c.enabled == 0u || colliderPassesMpm(c, pt.material)) { continue; }
        var n = vec2<f32>(0.0, 1.0);
        var depth = 0.0;
        if (c.oneWay != 0u) {
            let before = colliderShelf(c, path_start, mpmRadius);
            if (before.y == 0.0 || before.x < mpmRadius - ONE_WAY_SLOP) { continue; }
            depth = mpmRadius - colliderShelf(c, pt.pos, mpmRadius).x;
            n = rotate(vec2<f32>(0.0, 1.0), c.rotation);
        } else {
            let s = colliderSdf(c, pt.pos);
            depth = mpmRadius - s.x;
            n = s.yz;
        }
        // Lepkie przy stojącym koliderze (przypięty do jadącej bryły — nie: zostałoby w powietrzu).
        if (sticky && depth > -stick_skin && length(colliderVelocity(c, pt.pos, state.dt)) < 1e-3) { stick = true; }
        if (depth <= 0.0) { continue; }
        pt.pos += n * max(depth - mpmRadius * (1.0 - mpm_landing(p, pt.pos)), 0.0);
        // Prędkość względem brzegu (przypięty kolider jedzie z bryłą; zwykły stoi).
        let cv = colliderVelocity(c, pt.pos, state.dt);
        var rel = pt.vel - cv;
        let vn = dot(rel, n);
        if (vn < 0.0) {
            rel -= n * vn;
            let mu = mix(mat.friction, max(mat.friction, 0.15), clamp(pt.solidFraction, 0.0, 1.0)) * c.friction;
            let vt = length(rel);
            if (mu > 0.0 && vt > 1e-6) { rel *= max(0.0, 1.0 - mu * -vn / vt); }
        }
        // Opór płynu przy ścianie (jak przy krawędziach).
        let drag = simulation_params_mpmWallDrag() * (1.0 - clamp(pt.solidFraction, 0.0, 1.0));
        if (drag > 0.0 && mat.phase == MaterialPhase_fluid) {
            let vt = rel - dot(rel, n) * n;
            rel -= vt * (1.0 - exp(-drag * state.dt));
        }
        pt.vel = cv + rel;
    }
    let stick_speed = simulation_params_mpmStickSpeed();
    if (sticky && stick && (stick_speed <= 0.0 || dot(pt.vel, pt.vel) < stick_speed * stick_speed)) { pt.stuck = 1u; }
    if (pt.stuck != 0u) { pt.vel = vec2<f32>(0.0); }

    // Kwas, który żarł bryłę, zobojętnia się w solankę: szansa acid_work·dt / mpmAcidGrains na podkrok, więc
    // jedna cząstka kwasu przeżera średnio mpmAcidGrains cząstek bryły (jak ziaren gruzu w G2P).
    if (acid_work > 0.0) {
        let r = f32(hash((p * 0x85EBCA6Bu) ^ (state.tick * 0x27D4EB2Fu)) >> 8u) / 16777216.0;
        if (r < acid_work * state.dt / max(simulation_params_mpmAcidGrains(), 1e-3)) { pt.material = MpmType_brine; }
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
