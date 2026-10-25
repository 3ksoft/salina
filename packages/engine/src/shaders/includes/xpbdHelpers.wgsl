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

// Prędkość brzegu kolidera: przypiętego — średnia jego cząstek w tym podkroku (jak brzeg krawędzi
// XPBD w siatce MPM), zwykłego — zero.
fn colliderVelocity(c: Collider, dt: f32) -> vec2<f32> {
    if (c.attachA == 0u) { return vec2<f32>(0.0); }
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
    if (simulation.params.isPaused == 1u) { return 0.0; }
    if (p.mass <= 0.0) { return 0.0; }
    return 1.0 / p.mass;
}

fn materialOfParticle(p: Particle) -> XpbdMaterial {
    return simulation.xpbd_materials[min(p.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)];
}

fn materialScalesVec(m: XpbdMaterial) -> vec4<f32> {
    return vec4<f32>(m.complianceScale, m.breakScale, m.yieldThreshold, m.plasticityRate);
}

fn fractureScalesVec(m: XpbdMaterial) -> vec4<f32> {
    return vec4<f32>(m.compressionBreakScale, m.areaBreakScale, m.damageRate, m.damageRecoveryRate);
}

fn getParticleMaterial(i: u32) -> XpbdMaterial {
    let p = unpack_particle(particles[i]);
    return simulation.xpbd_materials[min(p.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)];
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
    return simulation.params.dt / max(f32(simulation.params.constraintIterations), 1.0);
}
