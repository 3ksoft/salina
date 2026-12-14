// Solver Jacobiego (params.jacobi), krok po przebiegu solveConstraints: per cząstka średnia przesunięć
// od więzów z tej iteracji (xpbd_acc.jacobiDelta / jacobiCount, fixed-point) razy γ
// (jacobiRelaxation), do tego przyspieszenie Czebyszewa (Wang 2015, „A Chebyshev Semi-Iterative
// Approach for Accelerating Projective and Position-based Dynamics”):
//   q ← ω·(γ·(q̂ − q) + q − q_prev) + q_prev,   q̂ = q + średnia,
// q_prev — pozycja sprzed poprzedniej iteracji (xpbd_acc.jacobiPrev). Numer iteracji w podkroku
// przychodzi w state.phase; ω z rekurencji Wanga: przez chebyshevDelay iteracji 1, potem
// 2 / (2 − ρ²), dalej 4 / (4 − ρ²·ω). ρ = 0 — sam Jacobi. Cząstka, której w tej iteracji nie ruszył
// żaden więz (luźna lina, wolna cząstka), stoi — bez ekstrapolacji. Akumulatory zeruje po odczycie.
// Więzy liczą Δλ z masą podzieloną między wszystkie więzy cząstki (solveConstraints), a średnia idzie
// po faktycznych wkładach: gdy z dwóch więzów aktywny jest jeden (luźny odcinek liny), domyka się
// w całości jak w Gaussie-Seidlu; gdy aktywne wszystkie — jak przy zwykłym uśrednianiu.
// Przebieg kotwic (JACOBI_ANCHOR_PASS w state.phase, po zwykłym w tej samej iteracji): średnia samych
// kotwic cząstki, bez γ i Czebyszewa — kotwica ciągnie w pełni jak w Gaussie-Seidlu.

fn chebyshevOmega(k: u32, rho: f32, delay: u32) -> f32 {
    if (rho <= 0.0) { return 1.0; }
    var omega = 1.0;
    for (var j = delay + 1u; j <= k; j++) {
        if (j == delay + 1u) {
            omega = 2.0 / (2.0 - rho * rho);
        } else {
            omega = 4.0 / (4.0 - rho * rho * omega);
        }
    }
    return omega;
}

@compute @workgroup_size(64)
fn applyJacobi(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let i = id.x;
    if (i >= arrayLength(&particles) || i >= XPBD_ACCUMULATORS_JACOBICOUNT_LEN) { return; }
    let n = atomicLoad(&xpbd_acc.jacobiCount[i]);
    if ((state.phase & JACOBI_ANCHOR_PASS) != 0u) {
        if (n == 0u) { return; }
        atomicStore(&xpbd_acc.jacobiCount[i], 0u);
        let dx = bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].x, 0u));
        let dy = bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].y, 0u));
        let p = unpack_particle(particles[i]);
        if (invMassOfParticle(p) == 0.0) { return; }
        particles_set_pos(i, p.pos + vec2<f32>(f32(dx), f32(dy)) / (JACOBI_SCALE * f32(n)));
        return;
    }
    if (n == 0u) {
        let p = unpack_particle(particles[i]);
        if (invMassOfParticle(p) == 0.0) { return; }
        xpbd_acc.jacobiPrev[2u * i] = bitcast<u32>(p.pos.x);
        xpbd_acc.jacobiPrev[2u * i + 1u] = bitcast<u32>(p.pos.y);
        return;
    }
    atomicStore(&xpbd_acc.jacobiCount[i], 0u);
    let dx = bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].x, 0u));
    let dy = bitcast<i32>(atomicExchange(&xpbd_acc.jacobiDelta[i].y, 0u));
    let p = unpack_particle(particles[i]);
    let q = p.pos;
    let prev = vec2<f32>(bitcast<f32>(xpbd_acc.jacobiPrev[2u * i]), bitcast<f32>(xpbd_acc.jacobiPrev[2u * i + 1u]));
    xpbd_acc.jacobiPrev[2u * i] = bitcast<u32>(q.x);
    xpbd_acc.jacobiPrev[2u * i + 1u] = bitcast<u32>(q.y);
    if (invMassOfParticle(p) == 0.0) { return; }
    let step = vec2<f32>(f32(dx), f32(dy)) / (JACOBI_SCALE * f32(n)) * simulation.params.jacobiRelaxation;
    let omega = chebyshevOmega(state.phase, simulation.params.chebyshevRho, simulation.params.chebyshevDelay);
    var next = q + step;
    if (omega != 1.0) { next = omega * (step + q - prev) + prev; }
    particles_set_pos(i, next);
}
