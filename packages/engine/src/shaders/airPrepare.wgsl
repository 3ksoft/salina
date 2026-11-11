// Pole powietrza, raz na krok przed airSolve: przewodność węzła = k z air_cells (gra) pomniejszone o to,
// co zajmuje w węźle MPM po ostatnim podkroku: masa cieczy × fluidBlocking i szkielet ziaren ×
// grainBlocking (Physics liczy oba tak, żeby węzeł zamykał się, zanim się zapełni — woda w poprzek
// chodnika to korek, nie sito). Węzły portów o stałym ciśnieniu dostają φ = pressure; reszta φ zostaje
// z poprzedniego kroku (start solvera).
@compute @workgroup_size(64)
fn airPrepare(@builtin(global_invocation_id) id: vec3<u32>) {
    let w = air_pass.w;
    if (id.x >= w * air_pass.h) { return; }
    let x = air_pass.x0 + id.x % w;
    let y = air_pass.y0 + id.x / w;
    let idx = y * air_pass.res + x;
    let cell = air_cells[idx];
    let fluid = max(f32(bitcast<i32>(atomicLoad(&mpm_grid[idx].fluid_mass))) / MPM_GRID_FP_SCALE, 0.0);
    let solid = max(f32(bitcast<i32>(atomicLoad(&mpm_grid[idx].grain_solid))) / MPM_GRID_FP_SCALE, 0.0);
    let open = clamp(1.0 - fluid * air_pass.fluidBlocking - solid * air_pass.grainBlocking, 0.0, 1.0);
    air_k[idx] = f32(cell & 0xFFu) / 255.0 * open;
    let port = (cell >> 8u) & 0xFFu;
    if (port != 0u) {
        let p = air_ports.ports[port];
        if (p.fixed != 0u) { air_phi[idx] = p.pressure; }
    }
}
