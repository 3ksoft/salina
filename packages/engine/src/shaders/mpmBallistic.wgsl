// Lekka adwekcja balistyczna MPM (mpmMode: "ballistic") — bez siatki P2G/GridSolve/G2P ani sortowania.
// Cząstki dostają grawitację/strefy z applyZonesMpm, lecą z tłumieniem, zapisują mpmStart dla CCD
// w solveMpmXpbdCollisions i znikają po mpmIsolatedLifetime, gdy jest ustawiony.
@compute @workgroup_size(64)
fn mpmBallistic(@builtin(global_invocation_id) id: vec3<u32>) {
    let p = id.x;
    if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]);
    if (pt.mass <= 0.0) { return; }

    let state = unpack_words_to_simulation_state(state_raw);
    let mat = simulation_materials(min(pt.material, SIMULATION_MATERIALS_LEN - 1u));
    let dx = state.mpm_dx;
    let dt = state.dt;
    let mpmRadius = pt.radius * sqrt(max(pt.J, 0.0));
    let wall = mpm_wall_bounds(state.worldBounds, dx);

    // Początek toru dla CCD w solveMpmXpbdCollisions.
    spatial_sort_set_mpmStart(2u * p, pt.pos.x);
    spatial_sort_set_mpmStart(2u * p + 1u, pt.pos.y);

    if (pt.stuck != 0u) {
        pt.vel = vec2<f32>(0.0);
        mpm_particles[p] = pack_mpm_particle(pt);
        return;
    }

    let is_gas = mat.phase == MaterialPhase_gas;
    let damp = select(simulation_params_mpmDamping(), simulation_params_mpmGasDamping(), is_gas);
    pt.vel *= damp;

    if (mat.maxSpeed > 0.0) {
        let speed = length(pt.vel);
        if (speed > mat.maxSpeed) { pt.vel *= mat.maxSpeed / speed; }
    }

    pt.pos += pt.vel * dt;

    // Ściany świata: zatrzymanie w głąb i tarcie styczne dla sypkich.
    let b_min_x = wall.x + mpmRadius;
    let b_max_x = wall.z - mpmRadius;
    let b_min_y = wall.y + mpmRadius;
    let b_max_y = wall.w - mpmRadius;
    let land = mpmRadius * (1.0 - mpm_landing(p, pt.pos));
    let mu = select(mat.friction, 0.0, is_gas);
    if (pt.pos.x < b_min_x || pt.pos.x > b_max_x) {
        pt.pos.x = clamp(pt.pos.x, b_min_x - land, b_max_x + land);
        pt.vel.x = 0.0;
        if (mu > 0.0) { pt.vel.y *= max(0.0, 1.0 - mu * 0.5); }
    }
    if (pt.pos.y < b_min_y || pt.pos.y > b_max_y) {
        pt.pos.y = clamp(pt.pos.y, b_min_y - land, b_max_y + land);
        pt.vel.y = 0.0;
        if (mu > 0.0) { pt.vel.x *= max(0.0, 1.0 - mu * 0.5); }
    }

    // Czas życia efektu (mpmIsolatedLifetime): kosmetyczny gruz/krople znikają, zamiast wisieć w nieskończoność.
    let life = simulation_params_mpmIsolatedLifetime();
    if (life > 0.0 && !is_gas) {
        pt.idle += dt;
        if (pt.idle > life) {
            pt.mass = 0.0;
            pt.vel = vec2<f32>(0.0);
            pt.J = 1.0;
        }
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
