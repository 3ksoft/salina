// Lekkie kolizje MPM→XPBD i koliderów dla trybów mpmMode "effect" i "ballistic" (bez sił zwrotnych,
// ciepła, kwasu i raportu kontaktu na XPBD). Mniej zmiennych żywych w pętli = wyższa zajętość warpów
// na słabszych GPU (np. Adreno 610) i brak zapisów atomowych do xpbd_acc (binding read-only).
@compute @workgroup_size(64)
fn solveMpmXpbdCollisionsLite(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let p = id.x; if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]); if (pt.mass <= 0.0) { return; }
    let mat = simulation_materials(min(pt.material, SIMULATION_MATERIALS_LEN - 1u));
    let mpmRadius = pt.radius * sqrt(max(pt.J, 0.0));

    let path_start = vec2<f32>(spatial_sort_mpmStart(2u * p), spatial_sort_mpmStart(2u * p + 1u));
    let path_end = pt.pos;
    let path = path_end - path_start;
    let sticky = mat.sticky != 0u;
    let stick_skin = simulation_params_mpmStickSkin();
    var stick = false;

    var hit_fraction = 2.0;
    var hit_a = 0u;
    var hit_b = 0u;
    var hit_t = 0.0;
    var hit_normal = vec2<f32>(0.0);
    var hit_coll_r = 0.0;

    var solid_d = MPM_SOLID_SEARCH;
    var solid_excess = 0.0;
    var solid_q = vec2<f32>(0.0);
    var solid_out = vec2<f32>(0.0);
    var solid_r = 0.0;
    var solid_found = false;

    let min_edge_r = MPM_EDGE_MIN_RADIUS_CELLS * state.mpm_dx;
    let scanR = vec2<f32>(1.5 + length(path));
    let cMin = getCellIDClamp(path_end - scanR);
    let cMax = getCellIDClamp(path_end + scanR);
    for (var cy = cMin.y; cy <= cMax.y; cy++) {
        for (var cx = cMin.x; cx <= cMax.x; cx++) {
            let range = spatials_constraint_grid(gridCellKey(vec2<u32>(cx, cy)));
            if (range == 0u) { continue; }
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials_constraint_next(item);
                if (constraints_distance_constraint_collidesWithMpm(ci) == 0u) { continue; }
                let idxA = u32(constraints_distance_constraint_idxA(ci));
                let idxB = u32(constraints_distance_constraint_idxB(ci));
                let a = particles_pos(idxA);
                let b = particles_pos(idxB);

                let ab = b - a;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-6) { continue; }

                let t_raw = dot(path_end - a, ab) / ab_len_sq;
                let t = clamp(t_raw, 0.0, 1.0);
                let dist = length(path_end - (a + t * ab));
                let edge_cross = ab.x * (path_end.y - a.y) - ab.y * (path_end.x - a.x);
                let old_edge_cross = ab.x * (path_start.y - a.y) - ab.y * (path_start.x - a.x);
                let crossed = edge_cross * old_edge_cross <= 0.0 && old_edge_cross != edge_cross;
                let solidSide = constraints_distance_constraint_solidSide(ci);
                if (!crossed && !(solidSide != 0u && dist <= solid_d + 1e-5) && !sticky) { continue; }

                let ghostG = particles_collisionGroupId(idxA);
                if (ghostG != 0u && (xpbd_acc_collisionGhost(ghostG >> 5u) & (1u << (ghostG & 31u))) != 0u) { continue; }

                let coll_r = mpmRadius + max(mix(particles_radius(idxA), particles_radius(idxB), t), min_edge_r);
                let staticEdge = particles_isStatic(idxA) != 0u && particles_isStatic(idxB) != 0u;

                if (solidSide != 0u && staticEdge && dist <= solid_d + 1e-5) {
                    let excess = max(max(-t_raw, t_raw - 1.0), 0.0) * sqrt(ab_len_sq);
                    if (dist < solid_d - 1e-5 || excess < solid_excess) {
                        let n_left = vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq);
                        solid_d = dist;
                        solid_excess = excess;
                        solid_q = a + t * ab;
                        solid_out = select(n_left, -n_left, solidSide == 1u);
                        solid_r = coll_r;
                        solid_found = true;
                    }
                }

                if (crossed) {
                    let frac = clamp(abs(old_edge_cross) / abs(old_edge_cross - edge_cross), 0.0, 1.0);
                    let edge_t = dot(path_start + path * frac - a, ab) / ab_len_sq;
                    let inv_len = inverseSqrt(ab_len_sq);
                    let t_margin = 1e-3 * inv_len;
                    let touching = solidSide != 0u && staticEdge && frac * length(path) <= 0.5 * mpmRadius;
                    if (!touching && edge_t >= -t_margin && edge_t <= 1.0 + t_margin && frac < hit_fraction) {
                        let side = select(-1.0, 1.0, old_edge_cross >= 0.0);
                        hit_fraction = frac;
                        hit_a = idxA;
                        hit_b = idxB;
                        hit_t = clamp(edge_t, 0.0, 1.0);
                        hit_normal = vec2<f32>(-ab.y, ab.x) * (inv_len * side);
                        hit_coll_r = coll_r;
                    }
                }

                if (sticky && staticEdge && dist < coll_r + stick_skin) { stick = true; }
            }
        }
    }

    let solid_side = dot(pt.pos - solid_q, solid_out);
    if (solid_found && hit_fraction > 1.0 && solid_side < 0.0) {
        stick = true;
        pt.pos += solid_out * (solid_r * mpm_landing(p, pt.pos) - solid_side);
        let vn = dot(pt.vel, solid_out);
        if (vn < 0.0) { pt.vel -= solid_out * vn; }
    }

    if (hit_fraction <= 1.0) {
        let path_len = length(path);
        let backoff = min(0.5 * mpmRadius / max(path_len, 1e-8), hit_fraction);
        pt.pos = path_start + path * (hit_fraction - backoff);

        let pA = unpack_particle(particles[hit_a]);
        let pB = unpack_particle(particles[hit_b]);
        let invA = invMassOfParticle(pA);
        let invB = invMassOfParticle(pB);
        if (invA == 0.0 && invB == 0.0) { stick = true; }
        let velA = select((pA.pos - pA.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), invA == 0.0);
        let velB = select((pB.pos - pB.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), invB == 0.0);
        let edge_vel = mix(velA, velB, hit_t);
        let n = hit_normal;
        var rel = pt.vel - edge_vel;
        let vn = dot(rel, n);
        if (vn < 0.0) {
            rel -= n * vn;
            let mu = select(mat.friction, 0.0, mat.phase == MaterialPhase_gas);
            if (mu > 0.0) {
                let vt = rel - dot(rel, n) * n;
                let vt_len = length(vt);
                if (vt_len > 1e-6) { rel -= vt * min(1.0, mu * (-vn) / vt_len); }
            }
            pt.vel = edge_vel + rel;
        }
    }

    // Kolidery: ściany kosza, podłoga, prasa, półki.
    let collider_count = min(simulation_colliderCount(), SIMULATION_COLLIDERS_LEN);
    for (var k = 0u; k < collider_count; k++) {
        let c = colliderPlaced(simulation_colliders(k));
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
        if (sticky && depth > -stick_skin && length(colliderVelocity(c, pt.pos, state.dt)) < 1e-3) { stick = true; }
        if (depth <= 0.0) { continue; }
        pt.pos += n * max(depth - mpmRadius * (1.0 - mpm_landing(p, pt.pos)), 0.0);
        let cv = colliderVelocity(c, pt.pos, state.dt);
        var rel = pt.vel - cv;
        let vn = dot(rel, n);
        if (vn < 0.0) {
            rel -= n * vn;
            let mu = select(max(mat.friction, c.friction), 0.0, mat.phase == MaterialPhase_gas);
            if (mu > 0.0) {
                let vt = rel - dot(rel, n) * n;
                let vt_len = length(vt);
                if (vt_len > 1e-6) { rel -= vt * min(1.0, mu * (-vn) / vt_len); }
            }
        }
        let drag = simulation_params_mpmWallDrag() * (1.0 - clamp(pt.solidFraction, 0.0, 1.0));
        if (drag > 0.0 && mat.phase == MaterialPhase_fluid) {
            let vt = rel - dot(rel, n) * n;
            rel -= vt * (1.0 - exp(-drag * state.dt));
        }
        pt.vel = cv + rel;
    }

    if (sticky && stick) { pt.stuck = 1u; pt.vel = vec2<f32>(0.0); }
    mpm_particles[p] = pack_mpm_particle(pt);
}
