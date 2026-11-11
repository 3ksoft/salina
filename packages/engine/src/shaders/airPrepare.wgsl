// Pole powietrza, raz na krok przed airSolve: przewodność węzła = k z air_cells (gra) pomniejszone o to,
// co zajmuje w węźle MPM po ostatnim podkroku: masa cieczy × fluidBlocking i szkielet ziaren ×
// grainBlocking (Physics liczy oba tak, żeby węzeł zamykał się, zanim się zapełni — woda w poprzek
// chodnika to korek, nie sito). Węzły portów o stałym ciśnieniu dostają φ = pressure; reszta φ zostaje
// z poprzedniego kroku (start solvera). Ogień grzeje powietrze: najgorętsza cząstka MPM przy węźle (temp_max, tylko
// powyżej progu reakcji) ciągnie temperaturę węzła (air_gas.w, ponad otoczenie) w górę w tempie fireHeat, najwyżej
// do heatCap — zanim solver policzy z niej wypór.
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
    let k = f32(cell & 0xFFu) / 255.0 * open;
    air_k[idx] = k;
    let hot = bitcast<f32>(atomicLoad(&mpm_grid[idx].temp_max));
    if (k > 0.0 && hot > 0.0) {
        let goal = min(hot - air_pass.ambient, air_pass.heatCap);
        let g = air_gas[idx];
        if (goal > g.w) {
            air_gas[idx] = vec4<f32>(g.xyz, g.w + (goal - g.w) * (1.0 - exp(-air_pass.fireHeat * air_pass.dt)));
        }
    }
    let port = (cell >> 8u) & 0xFFu;
    if (port != 0u) {
        let p = air_ports.ports[port];
        if (p.fixed != 0u) { air_phi[idx] = p.pressure; }
    }
}
