@compute @workgroup_size(64)
fn mpmClearGrid (@builtin(global_invocation_id) id: vec3<u32>) {
    let idx = id.x; if (idx >= arrayLength(&mpm_grid)) { return; }
    atomicStore(&mpm_grid[idx].fluid_mass, 0u);
    atomicStore(&mpm_grid[idx].fluid_velX, 0u);
    atomicStore(&mpm_grid[idx].fluid_velY, 0u);
    atomicStore(&mpm_grid[idx].grain_mass, 0u);
    atomicStore(&mpm_grid[idx].grain_velX, 0u);
    atomicStore(&mpm_grid[idx].grain_velY, 0u);
    atomicStore(&mpm_grid[idx].grain_solid, 0u);
    atomicStore(&mpm_grid[idx].gas_mass, 0u);
    atomicStore(&mpm_grid[idx].gas_velX, 0u);
    atomicStore(&mpm_grid[idx].gas_velY, 0u);
    atomicStore(&mpm_grid[idx].temp, 0u);
    atomicStore(&mpm_grid[idx].temp_next, 0u);
    atomicStore(&mpm_grid[idx].heat_capacity, 0u);
    atomicStore(&mpm_grid[idx].steam, 0u);
    atomicStore(&mpm_grid[idx].oxygen, 0u);
    atomicStore(&mpm_grid[idx].methane, 0u);
    atomicStore(&mpm_grid[idx].co, 0u);
    atomicStore(&mpm_grid[idx].water, 0u);
    atomicStore(&mpm_grid[idx].saltgrain, 0u);
    atomicStore(&mpm_grid[idx].water_n, 0u);
    // Liczniki sąsiadów (kwas, gruz, związane) — bez tego przy polu powietrza rosły z podkroku na podkrok.
    atomicStore(&mpm_grid[idx].acid, 0u);
    atomicStore(&mpm_grid[idx].debris, 0u);
    atomicStore(&mpm_grid[idx].stuck, 0u);
    atomicStore(&mpm_grid[idx].temp_max, 0u);
}
