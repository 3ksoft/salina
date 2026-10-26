// Rozklejanie skupisk MPM (params.mpmDeclumpSpacing). Siatka (komórka ≫ odstęp cząstek) nie widzi,
// jak cząstki leżą w komórce: cząstki w tym samym miejscu dostają z G2P tę samą prędkość i zostają
// razem na zawsze, a skupisko ściśnięte poniżej gęstości spoczynkowej pompuje ciśnienie (J z masy
// siatki) i rozrzuca sąsiadów. Para bliżej niż ułamek odstępu spoczynkowego (√(masa/gęstość))
// rozsuwa się, każda o połowę braku; cząstki w tym samym punkcie — w losowym kierunku z pary,
// przeciwnym dla obu. Sąsiedzi tylko z tej samej komórki sortowania (sąsiednie wpisy w posortowanej
// tablicy). Przesunięcie trafia do spatial_sort.mpmShift, a nakłada je solveMpmXpbdCollisions przed
// torem kroku (CCD łapie przejście przez krawędź). Osobny przebieg: czyta pozycje innych cząstek,
// których nikt w tym czasie nie zapisuje.
//
// Przy krawędziach (tylko cząstki, które w ogóle mają przesunięcie): bliżej niż komórka od krawędzi
// w ruchu (szybciej niż DECLUMP_EDGE_SPEED) — wcale; ruchu krawędzi CCD nie widzi, a rozsunięta przy
// niej woda zostawała w środku tonącej bryły (test 5.37). Przy stojącej — bez składowej w jej stronę.
const DECLUMP_SCAN: u32 = 32u;
const DECLUMP_EDGE_SPEED: f32 = 0.5;

fn declump_near_edges(pos: vec2<f32>, shift_in: vec2<f32>, mpm_radius: f32, dx: f32, dt: f32) -> vec2<f32> {
    var shift = shift_in;
    let reach = mpm_radius + dx;
    let cell = getCellIDClamp(pos);
    for (var dy_c = -2; dy_c <= 2; dy_c++) {
        for (var dx_c = -2; dx_c <= 2; dx_c++) {
            let cell_x = i32(cell.x) + dx_c;
            let cell_y = i32(cell.y) + dy_c;
            if (cell_x < 0 || cell_x >= i32(GRID_CELL_SIZE) || cell_y < 0 || cell_y >= i32(GRID_CELL_SIZE)) { continue; }
            let range = atomicLoad(&spatials.constraint_grid[u32(cell_x) + u32(cell_y) * GRID_CELL_SIZE]);
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let raw_constraint = constraints[spatials.constraint_next[item]];
                if (get_constraint_tag(raw_constraint) != ConstraintTag_DistanceConstraint) { continue; }
                let edge = unpack_constraint_as_distance_constraint(raw_constraint);
                if (edge.collidesWithMpm == 0u) { continue; }
                let pa = unpack_particle(particles[u32(edge.idxA)]);
                let pb = unpack_particle(particles[u32(edge.idxB)]);
                let ab = pb.pos - pa.pos;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-8) { continue; }
                let t = clamp(dot(pos - pa.pos, ab) / ab_len_sq, 0.0, 1.0);
                let delta = pos - mix(pa.pos, pb.pos, t);
                let dist = length(delta);
                let gap = dist - max(mix(pa.radius, pb.radius, t), MPM_EDGE_MIN_RADIUS_CELLS * dx);
                if (gap >= reach) { continue; }
                let moved = mix(pa.pos - pa.prevPos, pb.pos - pb.prevPos, t);
                if (length(moved) > DECLUMP_EDGE_SPEED * dt) { return vec2<f32>(0.0); }
                if (dist > 1e-6) {
                    let n = delta / dist;
                    shift -= n * min(dot(shift, n), 0.0);
                }
            }
        }
    }
    return shift;
}

@compute @workgroup_size(64)
fn mpmDeclump(@builtin(global_invocation_id) id: vec3<u32>) {
    let sorted_i = id.x;
    if (sorted_i >= arrayLength(&mpm_particles)) { return; }
    let key = atomicLoad(&spatial_sort.keys[sorted_i]);
    if (key == 0xffffffffu) { return; }
    let p = atomicLoad(&spatial_sort.values[sorted_i]);
    let pt = unpack_mpm_particle(mpm_particles[p]);
    let mat = simulation.materials[min(pt.material, SIMULATION_MATERIALS_LEN - 1u)];
    var shift = vec2<f32>(0.0);
    if (pt.mass > 0.0 && mat.phase != MaterialPhase_gas) {
        let h = simulation.params.mpmDeclumpSpacing * sqrt(pt.mass / max(mat.density, 1e-6));
        let n = arrayLength(&mpm_particles);
        for (var side = 0u; side < 2u; side++) {
            for (var k = 1u; k <= DECLUMP_SCAN; k++) {
                if (side == 0u && k > sorted_i) { break; }
                let j = select(sorted_i + k, sorted_i - k, side == 0u);
                if (j >= n || atomicLoad(&spatial_sort.keys[j]) != key) { break; }
                let q = atomicLoad(&spatial_sort.values[j]);
                if (bitcast<f32>(mpm_particles[q][12u]) <= 0.0) { continue; }
                let q_mat = extractBits(mpm_particles[q][18u], 8u, 8u);
                if (simulation.materials[min(q_mat, SIMULATION_MATERIALS_LEN - 1u)].phase == MaterialPhase_gas) { continue; }
                let d = pt.pos - vec2<f32>(bitcast<f32>(mpm_particles[q][0u]), bitcast<f32>(mpm_particles[q][1u]));
                let dist = length(d);
                if (dist >= h) { continue; }
                var dir = d / max(dist, 1e-12);
                if (dist < 1e-4 * h) {
                    let r = rand_vec2(hash(min(p, q) * 0x9e3779b9u) ^ max(p, q));
                    dir = select(vec2<f32>(1.0, 0.0), normalize(r), dot(r, r) > 1e-6) * select(-1.0, 1.0, p < q);
                }
                shift += dir * (0.5 * (h - dist));
            }
        }
        // Najwyżej ćwierć progu na podkrok: skupisko rozchodzi się w kilka klatek, bez skoku.
        let len = length(shift);
        if (len > 0.25 * h) { shift *= 0.25 * h / len; }
        if (len > 0.0) {
            let state = unpack_words_to_simulation_state(state_raw);
            shift = declump_near_edges(pt.pos, shift, pt.radius * sqrt(max(pt.J, 0.0)), state.mpm_dx, state.dt);
        }
    }
    spatial_sort.mpmShift[p] = pack2x16float(shift);
}
