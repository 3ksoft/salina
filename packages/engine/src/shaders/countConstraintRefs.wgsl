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
        dc.lambda = 0.0;
        constraints[i] = pack_constraint_from_distance_constraint(dc);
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
        ac.lambda = 0.0;
        constraints[i] = pack_constraint_from_area_constraint(ac);
        atomicAdd(&xpbd_acc.deltas[ac.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[ac.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[ac.idxC].x, 1u);
    } else if (tag == ConstraintTag_BendingConstraint) {
        var bc = unpack_constraint_as_bending_constraint(c);
        if (bc.broken != 0u) { return; }
        bc.lambda = 0.0;
        constraints[i] = pack_constraint_from_bending_constraint(bc);
        atomicAdd(&xpbd_acc.deltas[bc.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[bc.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[bc.idxC].x, 1u);
    } else if (tag == ConstraintTag_AnchorConstraint) {
        var anc = unpack_constraint_as_anchor_constraint(c);
        if (anc.broken != 0u) { return; }
        anc.lambda = 0.0;
        constraints[i] = pack_constraint_from_anchor_constraint(anc);
        atomicOr(&structural_degree.values[anc.idxA], 0x40000000u);
        atomicAdd(&xpbd_acc.deltas[anc.idxA].x, 1u);
    } else if (tag == ConstraintTag_AngleConstraint) {
        var jc = unpack_constraint_as_angle_constraint(c);
        if (jc.broken != 0u) { return; }
        jc.lambda = 0.0;
        jc.motorLambda = 0.0;
        constraints[i] = pack_constraint_from_angle_constraint(jc);
        atomicAdd(&xpbd_acc.deltas[jc.idxA].x, 1u);
        atomicAdd(&xpbd_acc.deltas[jc.idxB].x, 1u);
        atomicAdd(&xpbd_acc.deltas[jc.idxC].x, 1u);
    }
}
