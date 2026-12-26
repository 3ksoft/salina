@compute @workgroup_size(64)
fn countConstraintRefs(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&constraints)) { return; }
    let c = constraints[i];
    let tag = get_constraint_tag(c);

    // Stopień wierzchołka: liczba ŻYWYCH więzów dotykających każdej cząstki, zapisana w
    // xpbd_acc.deltas[p].x (reużyte — deltas jest wolne w fazie constraintów; kolizyjna pętla
    // czyści je później przed swoim użyciem). solveConstraints czyta degree i tnie danglery
    // (degree<=1 = cząstka wisi na jednej krawędzi). To NIE jest traversal grafu — jeden scatter,
    // każdy więz atomowo +1 swoim końcom.
    //
    // Przy okazji: RESET akumulatora XPBD λ. Ten pass biega dokładnie raz per substep przed
    // pętlą iteracji solveConstraints — kanoniczny punkt λ:=0 (small-steps XPBD). Każdy wątek
    // pisze wyłącznie swój slot → bez wyścigów.
    if (tag == ConstraintTag_DistanceConstraint) {
        var dc = unpack_constraint_as_distance_constraint(c);
        if (dc.broken != 0u) { return; }
        constraints_set_distance_constraint_lambda(i, 0.0);
        // Dolne 16 bitów = stopień distance. Flagi pozwalają overlayowi odróżnić poprawny
        // endpoint liny/anchor od sieroty mesha bez uzależniania diagnostyki od loadera.
        if (dc.isRope != 0u) {
            atomicOr(&structural_degree.values[dc.idxA], 0x80000000u);
            atomicOr(&structural_degree.values[dc.idxB], 0x80000000u);
        }
        atomicAdd(&structural_degree.values[dc.idxA], 1u);
        atomicAdd(&structural_degree.values[dc.idxB], 1u);
        atomicAdd(&xpbd_acc.deltas[dc.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[dc.idxB].x, 1u);
    } else if (tag == ConstraintTag_AreaConstraint) {
        var ac = unpack_constraint_as_area_constraint(c);
        if (ac.broken != 0u) { return; }
        constraints_set_area_constraint_lambda(i, 0.0);
        atomicAdd(&xpbd_acc.deltas[ac.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[ac.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[ac.idxC].x, 1u);
    } else if (tag == ConstraintTag_BendingConstraint) {
        var bc = unpack_constraint_as_bending_constraint(c);
        if (bc.broken != 0u) { return; }
        constraints_set_bending_constraint_lambda(i, 0.0);
        atomicAdd(&xpbd_acc.deltas[bc.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[bc.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[bc.idxC].x, 1u);
    } else if (tag == ConstraintTag_AnchorConstraint) {
        var anc = unpack_constraint_as_anchor_constraint(c);
        if (anc.broken != 0u) { return; }
        constraints_set_anchor_constraint_lambda(i, 0.0);
        atomicOr(&structural_degree.values[anc.idxA], 0x40000000u);
        atomicAdd(&xpbd_acc.deltas[anc.idxA].x, 1u);
        // Kotwice osobno w .y: Jacobi dzieli masę cząstki między jej więzy bez kotwic (x − y).
        atomicAdd(&xpbd_acc.deltas[anc.idxA].y, 1u);
    } else if (tag == ConstraintTag_AngleConstraint) {
        var jc = unpack_constraint_as_angle_constraint(c);
        if (jc.broken != 0u) { return; }
        constraints_set_angle_constraint_lambda(i, 0.0);
        constraints_set_angle_constraint_motorLambda(i, 0.0);
        // Silnik obrotowy: cel jedzie z motorRate od rzeczywistego kąta (pozycje po integrate),
        // z wyprzedzeniem ≤ π/2 — zablokowany pcha momentem ≤ motorTorque i nie zawraca.
        if (jc.motorSpin != 0u && jc.motorTorque > 0.0) {
            let pA = unpack_particle(particles[jc.idxA]).pos;
            let pB = unpack_particle(particles[jc.idxB]).pos;
            let pC = unpack_particle(particles[jc.idxC]).pos;
            let d0 = pA - pB;
            let d1 = pC - pB;
            var angle = atan2(d1.y, d1.x);
            if (jc.worldAxis == 0u) { angle = atan2(d0.x * d1.y - d0.y * d1.x, dot(d0, d1)); }
            let PI = 3.14159265359;
            var lead = jc.restValue + jc.motorRate * simulation_params_dt() - angle;
            lead = lead - 2.0 * PI * round(lead / (2.0 * PI));
            var rest = angle + clamp(lead, -0.5 * PI, 0.5 * PI);
            rest = rest - 2.0 * PI * round(rest / (2.0 * PI));
            constraints_set_angle_constraint_restValue(i, rest);
        }
        // worldAxis: A nieużywane (idxA = idxB) — bez drugiego wpisu B w stopniu Jacobiego.
        if (jc.worldAxis == 0u) { atomicAdd(&xpbd_acc.deltas[jc.idxA].x, 1u); }
        atomicAdd(&xpbd_acc.deltas[jc.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[jc.idxC].x, 1u);
    }
}
