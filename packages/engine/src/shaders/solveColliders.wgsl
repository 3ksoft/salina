// Raport kontaktów: suma z kroku (groupContacts, dla CPU) i z bieżącego podkroku (substepContacts, dla kodu gry
// w Physics.onSubstep) — ten sam układ słów.
fn contactAdd(i: u32, v: u32) {
    atomicAdd(&xpbd_acc.groupContacts[i], v);
    atomicAdd(&xpbd_acc.substepContacts[i], v);
}
fn contactOr(i: u32, v: u32) {
    atomicOr(&xpbd_acc.groupContacts[i], v);
    atomicOr(&xpbd_acc.substepContacts[i], v);
}

// Kolidery (Simulation.colliders) dla cząstek XPBD: wypchnięcie wzdłuż normalnej z odległości
// ze znakiem i tarcie pozycyjne (przemieszczenie styczne w podkroku, najwyżej μ·głębokość —
// jak tarcie kontaktu w XPBD). Napęd w kontakcie grupy (Physics.setGroupTraction) ciągnie poślizg
// do zadanej prędkości zamiast do zera, jak w solveMeshCollisions. Każdy wątek pisze tylko swoją
// cząstkę, więc bez akumulatorów. Woła się w każdej iteracji kolizji, po applyMeshDeltas.
//
// Półka a bryła z wielu cząstek: górne cząstki przeskakującej od dołu bryły są już nad półką,
// a reszta pod nią — zatrzymane same wieszały bryłę na półce (a postać, której kula ma spód
// niżej niż obręcz, stała na obręczy z kulą w półce). Cząstka bryły staje na półce tylko, gdy
// nad półką jest cała bryła: żadna jej cząstka w zasięgu półki nie była na początku substepu pod
// wierzchem (xpbd_acc.shelfBelow, w układzie półki — test „najniższy punkt pod środkiem bryły"
// przepuszczał bryłę leżącą na pochyłej). Bryła okrakiem przelatuje w obie strony, ląduje dopiero
// ta, która półkę minęła.
// Kopia z solveMeshCollisions: prędkość poślizgu, przyczepność μ, najmniejsza normalna.y podłoża
// z napędem, flaga, limit przyspieszenia stopy (0 = bez), najmniejsza normalna.y zbocza z samym tarciem,
// hamowanie przy nadmiernej prędkości w zadanym kierunku (0 = jak accel).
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

// Kopia z solveMeshCollisions: jadąc w zadanym kierunku szybciej niż zadano, stopa hamuje najwyżej
// `brake`, w pozostałych przypadkach `accel` (0 = bez limitu).
fn footAccelLimit(f: Foot, along: f32, goal: f32) -> f32 {
    if (f.brake > 0.0 && along * goal > 0.0 && abs(along) > abs(goal)) { return f.brake; }
    return f.accel;
}

// Kopia z solveMeshCollisions: raport kontaktów grupy, `n` od powierzchni do ciała.
fn reportContact(g: u32, n: vec2<f32>, kind: u32) {
    if (g == 0u || g > 255u || (xpbd_acc.contactReport[g >> 5u] & (1u << (g & 31u))) == 0u) { return; }
    let k = g * CONTACT_WORDS;
    contactAdd(k + 8u, bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
    contactAdd(k + 9u, bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
    contactAdd(k + 10u, 1u);
    if (n.y > CONTACT_SUPPORT_NY) {
        contactAdd(k, bitcast<u32>(i32(round(n.x * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 1u, bitcast<u32>(i32(round(n.y * CONTACT_NORMAL_SCALE))));
        contactAdd(k + 2u, 1u);
    }
    if (n.x > 0.5) { contactAdd(k + 3u, 1u); }
    if (n.x < -0.5) { contactAdd(k + 4u, 1u); }
    if (n.y < -0.5) { contactAdd(k + 5u, 1u); }
    contactOr(k + 7u, kind);
}

// Sonda kontaktu (contactChannel w constants.wgsl): ten sam kontakt także do raportu kanału cząstki.
fn reportProbe(flags: u32, n: vec2<f32>, kind: u32) {
    let c = contactChannel(flags);
    if (c != 0u) { reportContact(c, n, kind); }
}

@compute @workgroup_size(64)
fn solveColliders(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
    if (count == 0u) { return; }
    var pi = unpack_particle(particles[i]);
    if (invMassOfParticle(pi) == 0.0) { return; }
    let g = min(pi.collisionGroupId, 255u);
    let members = select(0u, atomicLoad(&xpbd_acc.groupCount[g]), g != 0u);
    let foot = groupFoot(pi.collisionGroupId);
    // Grupa schodząca z półki (Physics.setGroupDropThrough) przelatuje przez wszystkie półki.
    let dropThrough = g != 0u && (xpbd_acc.dropThrough[g >> 5u] & (1u << (g & 31u))) != 0u;
    var moved = false;
    for (var k = 0u; k < count; k++) {
        // Odwrotna kratka (passXpbd) zatrzymuje tylko MPM — pomijana, zanim przypięty kolider
        // przeczyta swoje cząstki.
        let c0 = simulation_colliders(k);
        if (c0.enabled == 0u || c0.passXpbd != 0u) { continue; }
        // Kolider jednej grupy (onlyGroup) — reszta przez niego przechodzi.
        if (c0.onlyGroup != 0u && c0.onlyGroup != pi.collisionGroupId) { continue; }
        let c = colliderPlaced(c0);
        var n = vec2<f32>(0.0, 1.0);
        var depth = 0.0;
        if (c.oneWay != 0u) {
            if (dropThrough) { continue; }
            // Półka: tylko to, co na początku podkroku (prevPos) było nad nią CAŁE (z zapasem
            // ONE_WAY_SLOP na ugięcie leżącej cząstki) — od dołu i z boku przelatuje. Przy „środek
            // nad wierzchem" przelatująca od dołu duża kula dostawała wypchnięcie o resztę promienia
            // w jednym podkroku (~70 wu/s) i wylatywała pod sufit.
            let before = colliderShelf(c, pi.prevPos, pi.radius);
            if (before.y == 0.0 || before.x < pi.radius - ONE_WAY_SLOP) { continue; }
            let bit = g * SIMULATION_COLLIDERS_LEN + k;
            if (members > 1u && (atomicLoad(&xpbd_acc.shelfBelow[bit >> 5u]) & (1u << (bit & 31u))) != 0u) { continue; }
            let now = colliderShelf(c, pi.pos, pi.radius);
            depth = pi.radius - now.x;
            n = rotate(vec2<f32>(0.0, 1.0), c.rotation);
        } else {
            // Szybka cząstka (więcej niż pół promienia na podkrok) mogła przeskoczyć cienki kolider:
            // gdy środek zaczynał poza nim, drogę od prevPos przechodzimy krokami po pół promienia
            // (najwyżej 16) i stawiamy środek tuż przed wejściem w kolider (doszukanym połowieniem) —
            // zwykły kontakt niżej wypycha ją wtedy od strony wejścia, a nie przez ściankę na drugą.
            let path = pi.pos - pi.prevPos;
            let travel = length(path);
            if (travel > pi.radius * 0.5 && colliderSdf(c, pi.prevPos).x > 0.0) {
                let steps = min(16u, u32(ceil(travel / (pi.radius * 0.5))));
                for (var k = 1u; k <= steps; k++) {
                    if (colliderSdf(c, pi.prevPos + path * (f32(k) / f32(steps))).x > 0.0) { continue; }
                    var lo = f32(k - 1u) / f32(steps);
                    var hi = f32(k) / f32(steps);
                    for (var b = 0u; b < 6u; b++) {
                        let mid = 0.5 * (lo + hi);
                        if (colliderSdf(c, pi.prevPos + path * mid).x > 0.0) { lo = mid; } else { hi = mid; }
                    }
                    pi.pos = pi.prevPos + path * lo;
                    moved = true;
                    break;
                }
            }
            let s = colliderSdf(c, pi.pos);
            depth = pi.radius - s.x;
            n = s.yz;
        }
        if (depth <= 0.0) { continue; }
        reportContact(pi.collisionGroupId, n, CONTACT_COLLIDER);
        reportProbe(pi.flags, n, CONTACT_COLLIDER);
        pi.pos += n * depth;
        let tang = vec2<f32>(n.y, -n.x);
        var mu = sqrt(max(pi.friction * c.friction, 0.0)) * simulation_params_contactFriction();
        // Poślizg względem powierzchni kolidera: pas taśmociągu jedzie wzdłuż stycznej, a ruchomy kolider (vel od gry)
        // i obracany (angVel) niesie to, co na nim leży. Przypięty kolider jak dotąd bez prędkości (attachA: vel zignorowane).
        let carried = select(dot(c.vel + colliderSpin(c, pi.pos), tang), 0.0, c.attachA != 0u);
        let surface = (c.surfaceSpeed + carried) * simulation_params_dt();
        var slipGoal = surface;
        var limit = mu * depth;
        if (foot.on > 0.5 && n.y >= min(foot.minNy, foot.slopeNy)) {
            mu = foot.grip;
            limit = mu * depth;
            // Napęd tylko na podłożu; stromiej samo tarcie stopy. Noga ma skończoną siłę (jak
            // w solveMeshCollisions): poślizg zmienia się najwyżej o accel·dt na substep.
            if (n.y >= foot.minNy) { slipGoal += foot.speed * simulation_params_dt(); }
            let accel = footAccelLimit(foot, dot(pi.pos - pi.prevPos, tang) - surface, slipGoal - surface);
            if (accel > 0.0) {
                let dt = simulation_params_dt();
                limit = min(limit, accel * dt * dt / f32(max(simulation_params_collisionIterations(), 1u)));
            }
        }
        let slip = dot(pi.pos - pi.prevPos, tang) - slipGoal;
        pi.pos -= tang * clamp(slip, -limit, limit);
        moved = true;
    }
    if (moved) { particles_set_pos(i, pi.pos); }
}
