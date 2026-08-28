@compute @workgroup_size(64)
fn mpmErase (@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let p = id.x; if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]);
    if (pt.mass <= 0.0) { return; }
    if (state.eraseActive == 1u) {
        let dx = pt.pos.x - state.erasePos.x;
        let dy = pt.pos.y - state.erasePos.y;
        if (dx*dx + dy*dy < state.eraseRadiusSq) {
            pt.mass = 0.0;
            pt.vel = vec2<f32>(0.0);
            pt.C0 = vec2<f32>(0.0, 0.0);
            pt.C1 = vec2<f32>(0.0, 0.0);
            pt.temp = 20.0;
            pt.J = 1.0;
            mpm_particles[p] = pack_mpm_particle(pt);
        }
    }
}