// Przeniesienia (Simulation.transfers) na podkrok — jedna grupa robocza przed applyZonesMpm, po P2G
// (siatka MPM tego podkroku). Wątek na kilka slotów:
//  1. Rozliczenie poprzedniego podkroku: przeniesione (weszło we wlot, najwyżej budżet) schodzą
//     z kredytu.
//  2. Kredyt rośnie o rate·dt, najwyżej do rate·dt + 1 — pompa bez wody nie zbiera zapasu na wyrzut.
//     Budżet podkroku to jego część całkowita; rate = 0 — bez limitu.
//  3. Zatkany wylot (maxPacking > 0): upakowanie MPM przy wylocie od progu — budżet 0.
//  4. Mapa komórek siatki kolizji, w które sięga wlot (kwadrat opisany na kole |size.xy|, więc każdy
//     kształt SDF się mieści) — applyZonesMpm przegląda listę tylko dla cząstek z tych komórek.
// Pusty albo wyłączony slot: budżet 0, kredyt 0. Dispatch tylko przy transferCount > 0.

// Upakowanie MPM przy wylocie: masa z jądra 3×3 (wagi jak w mpmG2p) / pole komórki · gęstość
// najlżejszego niegazowego materiału z maski (sama maska gazów — gęstość 1).
fn transferOutletPacking(t: Transfer, state: SimulationState) -> f32 {
    let gridRes = i32(state.mpmGridRes);
    let dx = state.mpm_dx;
    let g = (t.outlet - state.domainOffset) * state.mpm_invDx;
    let base_x = clamp(i32(floor(g.x - 0.5)), 0i, gridRes - 3);
    let base_y = clamp(i32(floor(g.y - 0.5)), 0i, gridRes - 3);
    let fx = g.x - f32(base_x);
    let fy = g.y - f32(base_y);
    let wx = array<f32, 3>(0.5 * (1.5 - fx) * (1.5 - fx), 0.75 - (fx - 1.0) * (fx - 1.0), 0.5 * (fx - 0.5) * (fx - 0.5));
    let wy = array<f32, 3>(0.5 * (1.5 - fy) * (1.5 - fy), 0.75 - (fy - 1.0) * (fy - 1.0), 0.5 * (fy - 0.5) * (fy - 0.5));
    var mass = 0.0;
    for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
            let node = (base_y + j) * gridRes + (base_x + i);
            mass += wx[i] * wy[j] * (fromGridFixed(atomicLoad(&mpm_grid[node].fluid_mass)) + fromGridFixed(atomicLoad(&mpm_grid[node].grain_mass)));
        }
    }
    var density = 1e30;
    for (var k = 0u; k < SIMULATION_MATERIALS_LEN; k++) {
        if (t.filterMaterials != 0u && ((t.filterMaterials >> min(k, 31u)) & 1u) == 0u) { continue; }
        let mat = simulation_materials(k);
        if (mat.phase == MaterialPhase_gas) { continue; }
        density = min(density, mat.density);
    }
    if (density > 1e29) { density = 1.0; }
    return mass / (dx * dx * max(density, 1e-6));
}

@compute @workgroup_size(64)
fn prepareTransfers(@builtin(local_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    // Tylko słowa używanej części siatki — dalszych komórek nikt nie czyta.
    let words = min((gridCellCount() + 31u) / 32u, SPATIALS_TRANSFERCELLS_LEN);
    for (var w = id.x; w < words; w += 64u) {
        atomicStore(&spatials.transferCells[w], 0u);
    }
    storageBarrier();

    let count = min(simulation_transferCount(), SIMULATION_TRANSFERS_LEN);
    for (var i = id.x; i < SIMULATION_TRANSFERS_LEN; i += 64u) {
        let budget = spatials.transferBudget[i];
        let taken = atomicLoad(&spatials.transferTaken[i]);
        atomicStore(&spatials.transferTaken[i], 0u);
        var credit = max(bitcast<f32>(spatials.transferCredit[i]) - f32(min(taken, budget)), 0.0);

        let t = simulation_transfers(i);
        if (i >= count || t.enabled == 0u) {
            spatials.transferBudget[i] = 0u;
            spatials.transferCredit[i] = bitcast<u32>(0.0);
            continue;
        }

        var next = 0xffffffffu;
        if (t.rate > 0.0) {
            let inflow = t.rate * state.dt;
            credit = min(credit + inflow, inflow + 1.0);
            next = u32(floor(credit));
        } else {
            credit = 0.0;
        }
        if (t.maxPacking > 0.0 && transferOutletPacking(t, state) >= t.maxPacking) { next = 0u; }
        spatials.transferBudget[i] = next;
        spatials.transferCredit[i] = bitcast<u32>(credit);

        let reach = vec2<f32>(length(t.size.xy));
        let lo = getCellIDClamp(t.pos - reach);
        let hi = getCellIDClamp(t.pos + reach);
        for (var cy = lo.y; cy <= hi.y; cy++) {
            for (var cx = lo.x; cx <= hi.x; cx++) {
                let key = gridCellKey(vec2<u32>(cx, cy));
                atomicOr(&spatials.transferCells[key >> 5u], 1u << (key & 31u));
            }
        }
    }
}
