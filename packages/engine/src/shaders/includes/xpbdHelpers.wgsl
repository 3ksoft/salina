fn getInvMass(i: u32) -> f32 {
    let p = unpack_particle(particles[i]);
    return invMassOfParticle(p);
}

// Kolider przypięty do cząstek (Collider.attachA/attachB = indeks + 1): środek na środku odcinka
// między nimi (albo na attachA) przesunięty o pos — pozycja z tego samego podkroku co bryła.
fn colliderPlaced(c: Collider) -> Collider {
    if (c.attachA == 0u) { return c; }
    let last = arrayLength(&particles) - 1u;
    let a = unpack_particle(particles[min(c.attachA - 1u, last)]).pos;
    var b = a;
    if (c.attachB != 0u) { b = unpack_particle(particles[min(c.attachB - 1u, last)]).pos; }
    var o = c;
    o.pos = (a + b) * 0.5 + c.pos;
    return o;
}

// Prędkość obrotu kolidera w punkcie p: angVel × (p − pos), + = przeciwnie do zegara.
fn colliderSpin(c: Collider, p: vec2<f32>) -> vec2<f32> {
    let r = p - c.pos;
    return c.angVel * vec2<f32>(-r.y, r.x);
}

// Prędkość brzegu kolidera w punkcie p: przypiętego — średnia jego cząstek w tym podkroku (jak brzeg
// krawędzi XPBD w siatce MPM), zwykłego — vel i angVel od gry (0 dla nieruchomego).
fn colliderVelocity(c: Collider, p: vec2<f32>, dt: f32) -> vec2<f32> {
    if (c.attachA == 0u) { return c.vel + colliderSpin(c, p); }
    let last = arrayLength(&particles) - 1u;
    let pa = unpack_particle(particles[min(c.attachA - 1u, last)]);
    var v = (pa.pos - pa.prevPos) / max(dt, 1e-6);
    if (c.attachB != 0u) {
        let pb = unpack_particle(particles[min(c.attachB - 1u, last)]);
        v = (v + (pb.pos - pb.prevPos) / max(dt, 1e-6)) * 0.5;
    }
    return v;
}

// === Warianty STRUKTURALNE (2026-07-21): hot-shadery rozpakowują cząstkę RAZ i liczą
// z lokalnej kopii. Stare gettery po indeksie robiły pełny unpack per wywołanie
// (solveConstraints: do ~10 unpacków na wątek) — koszt ALU/bandwidth + register pressure
// (podejrzany o miscompile na Adreno). ===

fn invMassOfParticle(p: Particle) -> f32 {
    if (p.isStatic != 0u) { return 0.0; }
    if (simulation_params_isPaused() == 1u) { return 0.0; }
    if (frozenParticle(p)) { return 0.0; }
    if (p.mass <= 0.0) { return 0.0; }
    return 1.0 / p.mass;
}

// Podkrok samego obiektu skupienia (Physics.focus): reszta świata stoi jak statyczna.
fn frozenParticle(p: Particle) -> bool {
    return simulation_params_focusFrozen() != 0u && p.objectId != simulation_params_focusObjectId();
}

// Więz bez dynamicznego końca w podkroku skupienia: pomijamy go w całości. Inaczej zamrożone
// odkształcenie świata dalej zbierałoby uszkodzenia i płynięcie (restValue) w czasie gracza.
fn frozenInFocus(wSum: f32) -> bool {
    return simulation_params_focusFrozen() != 0u && wSum <= 0.0;
}

// Poprzednia pozycja dla geometrii kontaktu (CCD, strona krawędzi): faktyczne przesunięcie w tym podkroku.
// Cząstka zamrożona w podkroku skupienia stoi, więc dla niej to pos. Sam prevPos zostaje — trzyma prędkość
// świata (Verlet) na jego następny podkrok.
fn contactPrevPos(p: Particle) -> vec2<f32> {
    if (frozenParticle(p)) { return p.pos; }
    return p.prevPos;
}

// Przesunięcie `p` w podkroku tak, jak widzi je przez tarcie i napęd stopy cząstka `other`. Obiekt skupienia
// żyje w pełnym czasie, świat w focusTimeScale: prędkość świata (pos − prevPos, w czasie świata — także
// zamrożonego, bo prevPos zostaje) skalujemy do czasu obiektu, w każdym podkroku jednakowo. Wtedy gruz
// niesie gracza dokładnie o swoje przesunięcie: ani K razy za daleko (pełna prędkość w każdym podkroku),
// ani prawie wcale (0 w podkrokach skupienia i skok w podkroku świata, który napęd stopy uśrednia).
// Pary bez obiektu skupienia — zwykłe pos − prevPos.
fn focusMotion(p: Particle, other: Particle) -> vec2<f32> {
    let focus = simulation_params_focusObjectId();
    let v = p.pos - p.prevPos;
    if (focus == 0u || p.objectId == focus || other.objectId != focus) { return v; }
    return v * simulation_params_focusTimeScale();
}

fn materialOfParticle(p: Particle) -> XpbdMaterial {
    return simulation_xpbd_materials(min(p.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));
}

fn materialScalesVec(m: XpbdMaterial) -> vec4<f32> {
    return vec4<f32>(m.complianceScale, m.breakScale, m.yieldThreshold, m.plasticityRate);
}

fn fractureScalesVec(m: XpbdMaterial) -> vec4<f32> {
    return vec4<f32>(m.compressionBreakScale, m.areaBreakScale, m.damageRate, m.damageRecoveryRate);
}

fn getParticleMaterial(i: u32) -> XpbdMaterial {
    let p = unpack_particle(particles[i]);
    return simulation_xpbd_materials(min(p.material, SIMULATION_XPBD_MATERIALS_LEN - 1u));
}

fn getConstraintMaterialScales(ia: u32, ib: u32, ic: u32) -> vec4<f32> {
    let matA = getParticleMaterial(ia);
    var values = vec4<f32>(matA.complianceScale, matA.breakScale,
                           matA.yieldThreshold, matA.plasticityRate);
    var count = 1.0;
    if (ib != NO_IDX) {
        let matB = getParticleMaterial(ib);
        values += vec4<f32>(matB.complianceScale, matB.breakScale,
                            matB.yieldThreshold, matB.plasticityRate);
        count += 1.0;
    }
    if (ic != NO_IDX) {
        let matC = getParticleMaterial(ic);
        values += vec4<f32>(matC.complianceScale, matC.breakScale,
                            matC.yieldThreshold, matC.plasticityRate);
        count += 1.0;
    }
    return values / count;
}

fn getConstraintFractureScales(ia: u32, ib: u32, ic: u32) -> vec4<f32> {
    let matA = getParticleMaterial(ia);
    var values = vec4<f32>(matA.compressionBreakScale, matA.areaBreakScale,
                           matA.damageRate, matA.damageRecoveryRate);
    var count = 1.0;
    if (ib != NO_IDX) {
        let matB = getParticleMaterial(ib);
        values += vec4<f32>(matB.compressionBreakScale, matB.areaBreakScale,
                            matB.damageRate, matB.damageRecoveryRate);
        count += 1.0;
    }
    if (ic != NO_IDX) {
        let matC = getParticleMaterial(ic);
        values += vec4<f32>(matC.compressionBreakScale, matC.areaBreakScale,
                            matC.damageRate, matC.damageRecoveryRate);
        count += 1.0;
    }
    return values / count;
}

fn getConstraintPropagationRate(ia: u32, ib: u32, ic: u32) -> f32 {
    var sum = getParticleMaterial(ia).fracturePropagationRate;
    var count = 1.0;
    if (ib != NO_IDX) { sum += getParticleMaterial(ib).fracturePropagationRate; count += 1.0; }
    if (ic != NO_IDX) { sum += getParticleMaterial(ic).fracturePropagationRate; count += 1.0; }
    return sum / count;
}

fn fractureStepDt() -> f32 {
    return simulation_params_dt() / max(f32(simulation_params_constraintIterations()), 1.0);
}
