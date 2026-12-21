// Odsprzężenie grupy kolizji od MPM (Physics.setGroupMpmCoupling): (od płynu z gazem, od sypkiego),
// 0 = pełna reakcja na bryłę, 1 = żadna.
fn mpmDecoupling(g: u32) -> vec2<f32> {
    if (g == 0u || g > 255u) { return vec2<f32>(0.0); }
    return vec2<f32>(bitcast<f32>(xpbd_acc.groupMpmCoupling[g * 2u]), bitcast<f32>(xpbd_acc.groupMpmCoupling[g * 2u + 1u]));
}

// Siła na cząstkę XPBD: suma w stałym przecinku z nasyceniem każdej osi (fixedClampedSum w helpers.wgsl).
fn addXpbdForce(i: u32, f: vec2<f32>, limit: f32) {
    let max_fixed = fixedClampLimit(limit);
    var old_x = atomicLoad(&xpbd_acc.forces[i].x);
    loop {
        let r = atomicCompareExchangeWeak(&xpbd_acc.forces[i].x, old_x, fixedClampedSum(old_x, f.x, max_fixed));
        if (r.exchanged) { break; }
        old_x = r.old_value;
    }
    var old_y = atomicLoad(&xpbd_acc.forces[i].y);
    loop {
        let r = atomicCompareExchangeWeak(&xpbd_acc.forces[i].y, old_y, fixedClampedSum(old_y, f.y, max_fixed));
        if (r.exchanged) { break; }
        old_y = r.old_value;
    }
}

// Wymiana pędu między dwiema fazami jednego węzła: pęd się zachowuje, prędkość względna maleje o
// współczynnik `decay` (exp(−k·dt), niejawnie, więc działa przy każdym dt). Każda faza dostaje część
// ważoną masą drugiej.
fn exchangePhases(va: ptr<function, vec2<f32>>, vb: ptr<function, vec2<f32>>, ma: f32, mb: f32, decay: f32) {
    let m = ma + mb;
    let v_cm = (ma * (*va) + mb * (*vb)) / m;
    let rel = ((*va) - (*vb)) * decay;
    *va = v_cm + rel * (mb / m);
    *vb = v_cm - rel * (ma / m);
}

// Opór ośrodka (gaz) wobec cięższej fazy: liniowy, ten sam rachunek co dla pojedynczej fazy ciężkiej.
fn dragAgainstGas(vh: ptr<function, vec2<f32>>, vg: ptr<function, vec2<f32>>, m_phase: f32, m_gas: f32, dt: f32) {
    let m_pair = m_phase + m_gas;
    let drag = min(simulation.params.mpmDrag * dt, 1.0);
    let delta_v = ((*vh) - (*vg)) * drag;
    let max_transfer = 0.45;
    let scale_phase = clamp(m_gas / m_pair, 0.0, max_transfer);
    let scale_gas = clamp(m_phase / m_pair, 0.0, max_transfer);
    *vh = (*vh) - delta_v * scale_phase;
    *vg = (*vg) + delta_v * scale_gas;
}

// Warunek brzegowy: znika składowa normalna prędkości skierowana w brzeg.
// Dolny próg limitu reakcji płynu na krawędź XPBD (wu/s na węzeł i podkrok) — patrz mpmGridSolve.
const MPM_REACTION_MIN_DV: f32 = 2.0;

fn clipIntoBoundary(v: vec2<f32>, boundary_vel: vec2<f32>, n: vec2<f32>) -> vec2<f32> {
    let vn = dot(v - boundary_vel, n);
    return select(v, v - vn * n, vn < 0.0);
}

@compute @workgroup_size(64)
fn mpmGridSolve(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let gridRes = i32(state.mpmGridRes); let idx = i32(id.x); if (idx >= gridRes * gridRes) { return; }
    let m_fluid = fromGridFixed(atomicLoad(&mpm_grid[idx].fluid_mass));
    let m_grain = fromGridFixed(atomicLoad(&mpm_grid[idx].grain_mass));
    let m_gas = fromGridFixed(atomicLoad(&mpm_grid[idx].gas_mass));
    let m_total = m_fluid + m_grain + m_gas;

    // Komórki nietknięte przez P2G są już wyzerowane (clearBuffer / mpmClearGrid) — pomijamy 9 atomicStore.
    if (m_total == 0.0) { return; }
    if (m_total <= 1e-6) {
        atomicStore(&mpm_grid[idx].fluid_velX, 0u);
        atomicStore(&mpm_grid[idx].fluid_velY, 0u);
        atomicStore(&mpm_grid[idx].grain_velX, 0u);
        atomicStore(&mpm_grid[idx].grain_velY, 0u);
        atomicStore(&mpm_grid[idx].gas_velX, 0u);
        atomicStore(&mpm_grid[idx].gas_velY, 0u);
        atomicStore(&mpm_grid[idx].temp, 0u);
        atomicStore(&mpm_grid[idx].temp_next, 0u);
        atomicStore(&mpm_grid[idx].heat_capacity, 0u);
        return;
    }

    var v_fluid = vec2<f32>(0.0);
    if (m_fluid > 1e-6) {
        v_fluid = vec2<f32>(fromGridFixed(atomicLoad(&mpm_grid[idx].fluid_velX)), fromGridFixed(atomicLoad(&mpm_grid[idx].fluid_velY))) / m_fluid;
        v_fluid *= simulation.params.mpmDamping;
    }
    var v_grain = vec2<f32>(0.0);
    if (m_grain > 1e-6) {
        v_grain = vec2<f32>(fromGridFixed(atomicLoad(&mpm_grid[idx].grain_velX)), fromGridFixed(atomicLoad(&mpm_grid[idx].grain_velY))) / m_grain;
        v_grain *= simulation.params.mpmDamping;
    }
    // Wiatr (mpmAirField): prędkość powietrza w otwartym węźle pola; niebo i węzły poza polem (air_k = 0) — spokojne.
    let in_air = simulation.params.mpmAirField != 0u && bitcast<f32>(atomicLoad(&mpm_grid[idx].air_k)) > 0.0;
    let v_air = select(vec2<f32>(0.0), vec2<f32>(bitcast<f32>(atomicLoad(&mpm_grid[idx].air_velX)), bitcast<f32>(atomicLoad(&mpm_grid[idx].air_velY))), in_air);
    var v_gas = vec2<f32>(0.0);
    if (m_gas > 1e-6) {
        v_gas = vec2<f32>(fromGridFixed(atomicLoad(&mpm_grid[idx].gas_velX)), fromGridFixed(atomicLoad(&mpm_grid[idx].gas_velY))) / m_gas;
        // Tłumienie gazu to opór powietrza — względem wiatru, nie względem nieruchomego tła (inaczej hamowało dym
        // w przeciągu do ~1/3 prędkości powietrza).
        v_gas = v_air + (v_gas - v_air) * simulation.params.mpmGasDamping;
    }

    // Przesiąkanie: ciecz i sypkie w jednym węźle wymieniają pęd (mpmPorousDrag).
    if (m_fluid > 1e-6 && m_grain > 1e-6) {
        exchangePhases(&v_fluid, &v_grain, m_fluid, m_grain, exp(-simulation.params.mpmPorousDrag * state.dt));
    }
    // Opór gazu wobec każdej z faz ciężkich osobno.
    if (m_fluid > 1e-6 && m_gas > 1e-6) { dragAgainstGas(&v_fluid, &v_gas, m_fluid, m_gas, state.dt); }
    if (m_grain > 1e-6 && m_gas > 1e-6) { dragAgainstGas(&v_grain, &v_gas, m_grain, m_gas, state.dt); }
    // Przeciąg (mpmAirField): gaz w otwartym węźle pola powietrza dochodzi do prędkości powietrza z oporem
    // mpmAirDrag — dym i para lecą z wentylacją. Niebo i węzły poza polem (air_k = 0) bez oporu.
    if (in_air && m_gas > 1e-6) {
        v_gas = v_air + (v_gas - v_air) * exp(-simulation.params.mpmAirDrag * state.dt);
    }

    let cx = idx % gridRes;
    let cy = idx / gridRes;
    // Dyfuzja zachowuje energię cieplną: T = Σ(m*c*T) / Σ(m*c). Wcześniej mianownikiem
    // była sama masa, przez co mieszaniny gazów o różnym specificHeat widziały różne temperatury.
    // Energia jest względem MPM_HEAT_REF_TEMP (stały przecinek, patrz constants.wgsl).
    var thermal_energy = fromHeatFixed(atomicLoad(&mpm_grid[idx].temp));
    var heat_capacity = fromGridFixed(atomicLoad(&mpm_grid[idx].heat_capacity));
    let neighbors = array<vec2<i32>, 4>(
        vec2<i32>(-1, 0), vec2<i32>(1, 0), vec2<i32>(0, -1), vec2<i32>(0, 1)
    );
    for (var n_idx = 0; n_idx < 4; n_idx++) {
        let nx = cx + neighbors[n_idx].x;
        let ny = cy + neighbors[n_idx].y;
        if (nx >= 0 && nx < gridRes && ny >= 0 && ny < gridRes) {
            let n_grid_idx = ny * gridRes + nx;
            let neighbor_capacity = fromGridFixed(atomicLoad(&mpm_grid[n_grid_idx].heat_capacity));
            if (neighbor_capacity > 1e-6) {
                thermal_energy += fromHeatFixed(atomicLoad(&mpm_grid[n_grid_idx].temp)) * 0.1;
                heat_capacity += neighbor_capacity * 0.1;
            }
        }
    }
    let grid_temperature = select(20.0, MPM_HEAT_REF_TEMP + thermal_energy / heat_capacity, heat_capacity > 1e-6);
    atomicStore(&mpm_grid[idx].temp_next, bitcast<u32>(grid_temperature));

    let domain_offset = state.domainOffset;
    let gx = f32(idx % gridRes) * state.mpm_dx + domain_offset.x;
    let gy = f32(idx / gridRes) * state.mpm_dx + domain_offset.y;

    // World bounds are only a cheap safety boundary. Physical contact and friction
    // belong to XPBD boundary edges.
    var minD = 1000.0;
    var bestN = vec2<f32>(0.0, 1.0);
    var boundary_vel = vec2<f32>(0.0);
    var boundary_idx_a = 0u;
    var boundary_idx_b = 0u;
    var boundary_t = 0.0;
    var boundary_is_xpbd = false;
    var boundary_group = 0u;
    let grid_pos = vec2<f32>(gx, gy);

    let wall = mpm_wall_bounds(state.worldBounds, state.mpm_dx);
    let world_distances = vec4<f32>(
        gx - wall.x,
        wall.z - gx,
        gy - wall.y,
        wall.w - gy,
    );
    // The particle centre is clamped one physical particle radius before the wall,
    // while the quadratic transfer has a 1.5-cell support, so the grid needs a contact
    // skin to see the wall before the emergency particle projection. It is expressed as
    // a shifted SDF, not as a second axis-specific BC path.
    // Two cells, measured from the outset MPM wall plane (mpm_wall_bounds) — the fluid
    // density anchor is calibrated for this stand-off (test 9.1).
    let world_contact_skin = 2.0 * state.mpm_dx;
    minD = world_distances.x - world_contact_skin;
    bestN = vec2<f32>(1.0, 0.0);
    if (world_distances.y - world_contact_skin < minD) { minD = world_distances.y - world_contact_skin; bestN = vec2<f32>(-1.0, 0.0); }
    if (world_distances.z - world_contact_skin < minD) { minD = world_distances.z - world_contact_skin; bestN = vec2<f32>(0.0, 1.0); }
    if (world_distances.w - world_contact_skin < minD) { minD = world_distances.w - world_contact_skin; bestN = vec2<f32>(0.0, -1.0); }

    // Dynamic XPBD boundaries join the same query. The existing midpoint hash keeps
    // this local; the generous 5x5 scan also covers long/coarse boundary segments.
    // Osobno najbliższa NIERUCHOMA krawędź ze stroną (teren): po pętli węzeł po stronie gruntu
    // dostaje normalną na zewnątrz (jak wypchnięcie cząstek w solveMpmXpbdCollisions).
    var solid_len = 1e9;
    var solid_excess = 1e9;
    var solid_inside = false;
    var solid_n = vec2<f32>(0.0);
    var solid_r = 0.0;
    var solid_a = 0u;
    var solid_b = 0u;
    var solid_t = 0.0;
    var solid_group = 0u;
    let boundary_cell = getCellIDClamp(grid_pos);
    for (var dy_c = -2; dy_c <= 2; dy_c++) {
        for (var dx_c = -2; dx_c <= 2; dx_c++) {
            let cell_x = i32(boundary_cell.x) + dx_c;
            let cell_y = i32(boundary_cell.y) + dy_c;
            let ncell = gridCellKeyAt(cell_x, cell_y);
            if (ncell == NO_IDX) { continue; }
            let range = atomicLoad(&spatials.constraint_grid[ncell]);
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials.constraint_next[item];
                let raw_constraint = constraints[ci];
                if (get_constraint_tag(raw_constraint) != ConstraintTag_DistanceConstraint) { continue; }
                let edge = unpack_constraint_as_distance_constraint(raw_constraint);
                if (edge.isBoundary == 0u || edge.collidesWithMpm == 0u) { continue; }
                let idx_a = u32(edge.idxA);
                let idx_b = u32(edge.idxB);
                let pa = unpack_particle(particles[idx_a]);
                let pb = unpack_particle(particles[idx_b]);
                // Duch (np. niesiony przedmiot) nie jest ścianą dla płynu.
                let ghostG = pa.collisionGroupId;
                if (ghostG != 0u && (xpbd_acc.collisionGhost[ghostG >> 5u] & (1u << (ghostG & 31u))) != 0u) { continue; }
                let ab = pb.pos - pa.pos;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-8) { continue; }
                let edge_t = clamp(dot(grid_pos - pa.pos, ab) / ab_len_sq, 0.0, 1.0);
                let closest = mix(pa.pos, pb.pos, edge_t);
                let delta = grid_pos - closest;
                let delta_len = length(delta);
                let edge_radius = max(mix(pa.radius, pb.radius, edge_t), MPM_EDGE_MIN_RADIUS_CELLS * state.mpm_dx);
                // Grid contact must cover the transfer support, not only the visible
                // XPBD particle radius. One grid cell keeps the centre-side stencil
                // constrained while CCD still handles a true one-step crossing.
                let edge_dist = delta_len - edge_radius - simulation.params.mpmEdgeSkin * state.mpm_dx;
                if (edge.solidSide != 0u && invMassOfParticle(pa) == 0.0 && invMassOfParticle(pb) == 0.0) {
                    // Remis odległości (wspólny wierzchołek) rozstrzyga krawędź, na którą węzeł rzutuje
                    // bardziej prostopadle — jak w solveMpmXpbdCollisions.
                    let t_raw = dot(grid_pos - pa.pos, ab) / ab_len_sq;
                    let excess = max(max(-t_raw, t_raw - 1.0), 0.0) * sqrt(ab_len_sq);
                    if (delta_len < solid_len - 1e-5 || (delta_len <= solid_len + 1e-5 && excess < solid_excess)) {
                        let n_left = vec2<f32>(-ab.y, ab.x) * inverseSqrt(ab_len_sq);
                        // Zewnątrz po prawej krawędzi, gdy bryła po lewej (solidSide 1), i odwrotnie.
                        solid_n = select(n_left, -n_left, edge.solidSide == 1u);
                        solid_len = delta_len;
                        solid_excess = excess;
                        solid_inside = dot(grid_pos - pa.pos, solid_n) < 0.0;
                        solid_r = edge_radius;
                        solid_a = idx_a;
                        solid_b = idx_b;
                        solid_t = edge_t;
                        solid_group = pa.collisionGroupId;
                    }
                }
                if (edge_dist < minD) {
                    minD = edge_dist;
                    // Exactly on an edge there is no radial direction. Boundary rings
                    // are oriented, so their left-hand normal supplies the legal side;
                    // away from the centreline the radial normal keeps thin/open edges
                    // two-sided as before.
                    bestN = select(
                        normalize(vec2<f32>(-ab.y, ab.x)),
                        delta / max(delta_len, 1e-6),
                        delta_len > 1e-6,
                    );
                    let inv_a = getInvMass(idx_a);
                    let inv_b = getInvMass(idx_b);
                    let vel_a = select((pa.pos - pa.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_a == 0.0);
                    let vel_b = select((pb.pos - pb.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_b == 0.0);
                    boundary_vel = mix(vel_a, vel_b, edge_t);
                    boundary_idx_a = idx_a;
                    boundary_idx_b = idx_b;
                    boundary_t = edge_t;
                    boundary_is_xpbd = true;
                    boundary_group = pa.collisionGroupId;
                }
            }
        }
    }
    // Węzeł w gruncie: normalna NA ZEWNĄTRZ i odległość ujemna. Dwustronny warunek (normalna od linii
    // krawędzi) zabierał tu ruch w górę — węzły pod linią i nad nią trzymały gęstą wodę, która
    // dotknęła konturu, dokładnie na linii (w mniam ~60% wody przy gruncie; test 5.46).
    if (solid_inside) {
        let d_in = -solid_len - solid_r - simulation.params.mpmEdgeSkin * state.mpm_dx;
        if (d_in < minD) {
            minD = d_in;
            bestN = solid_n;
            boundary_vel = vec2<f32>(0.0);
            boundary_idx_a = solid_a;
            boundary_idx_b = solid_b;
            boundary_t = solid_t;
            boundary_is_xpbd = true;
            boundary_group = solid_group;
        }
    }

    // Kolidery: dokładna odległość i normalna z kształtu. Odstęp jak przy ścianach świata
    // (pół komórki od brzegu) — pod niego skalibrowana jest kotwica gęstości w G2P (test 9.1).
    // Półka trzyma tylko wodę nad sobą: węzły w jej zakresie i nad dolną krawędzią dostają
    // normalną w górę, a warunek zabiera wyłącznie ruch w dół — woda od dołu przechodzi.
    let collider_count = min(simulation.colliderCount, SIMULATION_COLLIDERS_LEN);
    for (var k = 0u; k < collider_count; k++) {
        let c = colliderPlaced(simulation.colliders[k]);
        // Kratka (passMpm / passMask) — siatka jej nie widzi; zatrzymane materiały odbija rzut cząstek.
        if (c.enabled == 0u || colliderGridBlind(c)) { continue; }
        var cd = 0.0;
        var cn = vec2<f32>(0.0, 1.0);
        if (c.oneWay != 0u) {
            let shelf = colliderShelf(c, grid_pos, 0.0);
            if (shelf.y == 0.0 || shelf.x < -2.0 * c.size.y) { continue; }
            cd = max(shelf.x, 0.0);
            cn = rotate(vec2<f32>(0.0, 1.0), c.rotation);
        } else {
            let s = colliderSdf(c, grid_pos);
            cd = s.x;
            cn = s.yz;
        }
        let collider_dist = cd - 0.5 * state.mpm_dx;
        if (collider_dist < minD) {
            minD = collider_dist;
            bestN = cn;
            boundary_vel = colliderVelocity(c, grid_pos, state.dt);
            boundary_is_xpbd = false;
        }
    }

    let fluid_before = v_fluid;
    let grain_before = v_grain;
    let gas_before = v_gas;
    if (minD <= 0.0) {
        if (m_fluid > 1e-6) {
            v_fluid = clipIntoBoundary(v_fluid, boundary_vel, bestN);
            // Opór płynu przy ścianie (mpmWallDrag): prędkość styczna względem brzegu maleje z czasem.
            // Sypkie ma własne tarcie na cząstkach.
            let drag = simulation.params.mpmWallDrag;
            if (drag > 0.0) {
                let rel = v_fluid - boundary_vel;
                let vt = rel - dot(rel, bestN) * bestN;
                v_fluid -= vt * (1.0 - exp(-drag * state.dt));
            }
        }
        if (m_grain > 1e-6) { v_grain = clipIntoBoundary(v_grain, boundary_vel, bestN); }
        if (m_gas > 1e-6) { v_gas = clipIntoBoundary(v_gas, boundary_vel, bestN); }
    }

    // Equal-and-opposite momentum exchange for a dynamic XPBD owner. Multiple grid
    // nodes may hit one edge, hence the existing saturating fixed-point accumulator.
    if (boundary_is_xpbd && minD <= 0.0) {
        // Odsprzężona grupa (Physics.setGroupMpmCoupling): płyn z gazem i sypkie liczone osobno.
        // Każda faza i tak dostaje warunek brzegowy — bryła ją wypiera, tylko reakcja nie wraca.
        let decouple = mpmDecoupling(boundary_group);
        let delta_momentum = (v_fluid - fluid_before) * (m_fluid * (1.0 - decouple.x))
            + (v_grain - grain_before) * (m_grain * (1.0 - decouple.y))
            + (v_gas - gas_before) * (m_gas * (1.0 - decouple.x));
        let reaction_force = -delta_momentum / max(state.dt, 1e-6);
        // Limit zmiany prędkości końca krawędzi z jednego węzła w podkroku: tyle, ile stracił płyn (względem
        // brzegu), ale nie mniej niż MPM_REACTION_MIN_DV. Bez limitu reakcja szła ze stosunkiem mas — węzeł oleju
        // w dziurze zgniecionej galarety (cząstki ~0.01) albo w bryle, która weszła w inną, oddawał lekkim
        // wierzchołkom setki wu/s w jednym podkroku. Dolny próg zostawia wypór: woda prawie nie zmienia prędkości,
        // a podtrzymuje lekkie ciało ułamkami wu/s na podkrok (test 5.37). Cięższe od płynu w węźle — bez zmian.
        let dv_node = max(length(v_fluid - fluid_before), max(length(v_grain - grain_before), length(v_gas - gas_before)));
        let dv_force = max(dv_node, MPM_REACTION_MIN_DV) / max(state.dt, 1e-6);
        var force_a = reaction_force * (1.0 - boundary_t);
        var force_b = reaction_force * boundary_t;
        let cap_a = dv_force / max(getInvMass(boundary_idx_a), 1e-9);
        let cap_b = dv_force / max(getInvMass(boundary_idx_b), 1e-9);
        if (length(force_a) > cap_a) { force_a *= cap_a / length(force_a); }
        if (length(force_b) > cap_b) { force_b *= cap_b / length(force_b); }
        addXpbdForce(boundary_idx_a, force_a, 1e5);
        addXpbdForce(boundary_idx_b, force_b, 1e5);
    }
    atomicStore(&mpm_grid[idx].fluid_velX, bitcast<u32>(v_fluid.x * m_fluid));
    atomicStore(&mpm_grid[idx].fluid_velY, bitcast<u32>(v_fluid.y * m_fluid));
    atomicStore(&mpm_grid[idx].grain_velX, bitcast<u32>(v_grain.x * m_grain));
    atomicStore(&mpm_grid[idx].grain_velY, bitcast<u32>(v_grain.y * m_grain));
    atomicStore(&mpm_grid[idx].gas_velX, bitcast<u32>(v_gas.x * m_gas));
    atomicStore(&mpm_grid[idx].gas_velY, bitcast<u32>(v_gas.y * m_gas));
}
