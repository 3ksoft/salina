// Odsprzężenie grupy kolizji od MPM (Physics.setGroupMpmCoupling): (od płynu z gazem, od sypkiego),
// 0 = pełna reakcja na bryłę, 1 = żadna.
fn mpmDecoupling(g: u32) -> vec2<f32> {
    if (g == 0u || g > 255u) { return vec2<f32>(0.0); }
    return vec2<f32>(bitcast<f32>(xpbd_acc.groupMpmCoupling[g * 2u]), bitcast<f32>(xpbd_acc.groupMpmCoupling[g * 2u + 1u]));
}

@compute @workgroup_size(64)
fn mpmGridSolve(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let gridRes = i32(state.mpmGridRes); let idx = i32(id.x); if (idx >= gridRes * gridRes) { return; }
    let m_heavy = loadGridFixed(&mpm_grid[idx].mass);
    let m_gas = bitcast<f32>(atomicLoad(&mpm_grid[idx].gas_mass));
    let m_total = m_heavy + m_gas;
    
    if (m_total <= 1e-6) {
        atomicStore(&mpm_grid[idx].velX, 0u);
        atomicStore(&mpm_grid[idx].velY, 0u);
        atomicStore(&mpm_grid[idx].gas_velX, 0u);
        atomicStore(&mpm_grid[idx].gas_velY, 0u);
        atomicStore(&mpm_grid[idx].temp, 0u);
        atomicStore(&mpm_grid[idx].temp_next, 0u);
        atomicStore(&mpm_grid[idx].heat_capacity, 0u);
        return;
    }

    var vx_heavy = 0.0;
    var vy_heavy = 0.0;
    if (m_heavy > 1e-6) {
        vx_heavy = loadGridFixed(&mpm_grid[idx].velX) / m_heavy;
        vy_heavy = loadGridFixed(&mpm_grid[idx].velY) / m_heavy;
        vx_heavy *= simulation.params.mpmDamping; vy_heavy *= simulation.params.mpmDamping;
    }

    var vx_gas = 0.0;
    var vy_gas = 0.0;
    if (m_gas > 1e-6) {
        vx_gas = bitcast<f32>(atomicLoad(&mpm_grid[idx].gas_velX)) / m_gas;
        vy_gas = bitcast<f32>(atomicLoad(&mpm_grid[idx].gas_velY)) / m_gas;
        vx_gas *= simulation.params.mpmGasDamping; vy_gas *= simulation.params.mpmGasDamping;
    }

    if (m_heavy > 1e-6 && m_gas > 1e-6) {
        let max_drag = 1.0;
        let drag = min(simulation.params.mpmDrag * state.dt, max_drag);
        let delta_v_x = (vx_heavy - vx_gas) * drag;
        let delta_v_y = (vy_heavy - vy_gas) * drag;
        
        let max_transfer = 0.45;
        let scale_heavy = clamp(m_gas / m_total, 0.0, max_transfer);
        let scale_gas = clamp(m_heavy / m_total, 0.0, max_transfer);

        vx_heavy -= delta_v_x * scale_heavy;
        vy_heavy -= delta_v_y * scale_heavy;
        vx_gas   += delta_v_x * scale_gas;
        vy_gas   += delta_v_y * scale_gas;
    }

    let cx = idx % gridRes;
    let cy = idx / gridRes;
    // Dyfuzja zachowuje energię cieplną: T = Σ(m*c*T) / Σ(m*c). Wcześniej mianownikiem
    // była sama masa, przez co mieszaniny gazów o różnym specificHeat widziały różne temperatury.
    var thermal_energy = bitcast<f32>(atomicLoad(&mpm_grid[idx].temp));
    var heat_capacity = bitcast<f32>(atomicLoad(&mpm_grid[idx].heat_capacity));
    let neighbors = array<vec2<i32>, 4>(
        vec2<i32>(-1, 0), vec2<i32>(1, 0), vec2<i32>(0, -1), vec2<i32>(0, 1)
    );
    for (var n_idx = 0; n_idx < 4; n_idx++) {
        let nx = cx + neighbors[n_idx].x;
        let ny = cy + neighbors[n_idx].y;
        if (nx >= 0 && nx < gridRes && ny >= 0 && ny < gridRes) {
            let n_grid_idx = ny * gridRes + nx;
            let neighbor_capacity = bitcast<f32>(atomicLoad(&mpm_grid[n_grid_idx].heat_capacity));
            if (neighbor_capacity > 1e-6) {
                thermal_energy += bitcast<f32>(atomicLoad(&mpm_grid[n_grid_idx].temp)) * 0.1;
                heat_capacity += neighbor_capacity * 0.1;
            }
        }
    }
    let grid_temperature = select(20.0, thermal_energy / heat_capacity, heat_capacity > 1e-6);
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
            if (cell_x < 0 || cell_x >= i32(GRID_CELL_SIZE) || cell_y < 0 || cell_y >= i32(GRID_CELL_SIZE)) { continue; }
            let ncell = u32(cell_x) + u32(cell_y) * GRID_CELL_SIZE;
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
            boundary_vel = colliderVelocity(c, state.dt);
            boundary_is_xpbd = false;
        }
    }

    let heavy_before = vec2<f32>(vx_heavy, vy_heavy);
    let gas_before = vec2<f32>(vx_gas, vy_gas);
    if (minD <= 0.0) {
        if (m_heavy > 1e-6) {
            let relative = vec2<f32>(vx_heavy, vy_heavy) - boundary_vel;
            let vn = dot(relative, bestN);
            if (vn < 0.0) {
                vx_heavy -= vn * bestN.x; vy_heavy -= vn * bestN.y;
            }
            // Opór płynu przy ścianie (mpmWallDrag): prędkość styczna względem brzegu maleje z czasem,
            // tylko płynna część masy węzła (sypkie ma własne tarcie na cząstkach).
            let drag = simulation.params.mpmWallDrag;
            if (drag > 0.0) {
                let m_gran = clamp(bitcast<f32>(atomicLoad(&mpm_grid[idx].granular)), 0.0, m_heavy);
                let rel = vec2<f32>(vx_heavy, vy_heavy) - boundary_vel;
                let vt = rel - dot(rel, bestN) * bestN;
                let k = (1.0 - exp(-drag * state.dt)) * (1.0 - m_gran / m_heavy);
                vx_heavy -= vt.x * k; vy_heavy -= vt.y * k;
            }
        }
        if (m_gas > 1e-6) {
            let relative = vec2<f32>(vx_gas, vy_gas) - boundary_vel;
            let vn = dot(relative, bestN);
            if (vn < 0.0) {
                vx_gas -= vn * bestN.x; vy_gas -= vn * bestN.y;
            }
        }
    }

    // Equal-and-opposite momentum exchange for a dynamic XPBD owner. Multiple grid
    // nodes may hit one edge, hence the existing saturating fixed-point accumulator.
    if (boundary_is_xpbd && minD <= 0.0) {
        // Odsprzężona grupa (Physics.setGroupMpmCoupling): sypka część masy heavy liczy się jak
        // sypkie, reszta jak płyn, gaz jak płyn. Płyn i tak dostaje warunek brzegowy — bryła go
        // wypiera, tylko reakcja nie wraca.
        let decouple = mpmDecoupling(boundary_group);
        let m_gran = clamp(bitcast<f32>(atomicLoad(&mpm_grid[idx].granular)), 0.0, m_heavy);
        let granular_fraction = select(0.0, m_gran / m_heavy, m_heavy > 1e-6);
        let heavy_scale = 1.0 - mix(decouple.x, decouple.y, granular_fraction);
        let gas_scale = 1.0 - decouple.x;
        let delta_momentum = (vec2<f32>(vx_heavy, vy_heavy) - heavy_before) * (m_heavy * heavy_scale)
            + (vec2<f32>(vx_gas, vy_gas) - gas_before) * (m_gas * gas_scale);
        let reaction_force = -delta_momentum / max(state.dt, 1e-6);
        let force_a = reaction_force * (1.0 - boundary_t);
        let force_b = reaction_force * boundary_t;
        atomicAddFixedClamped(&xpbd_acc.forces[boundary_idx_a].x, force_a.x, 1e5);
        atomicAddFixedClamped(&xpbd_acc.forces[boundary_idx_a].y, force_a.y, 1e5);
        atomicAddFixedClamped(&xpbd_acc.forces[boundary_idx_b].x, force_b.x, 1e5);
        atomicAddFixedClamped(&xpbd_acc.forces[boundary_idx_b].y, force_b.y, 1e5);
    }

    atomicStore(&mpm_grid[idx].velX, bitcast<u32>(vx_heavy * m_heavy));
    atomicStore(&mpm_grid[idx].velY, bitcast<u32>(vy_heavy * m_heavy));
    atomicStore(&mpm_grid[idx].gas_velX, bitcast<u32>(vx_gas * m_gas));
    atomicStore(&mpm_grid[idx].gas_velY, bitcast<u32>(vy_gas * m_gas));
}
