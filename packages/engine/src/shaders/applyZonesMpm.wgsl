@compute @workgroup_size(64)

fn applyZonesMpm(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let p = id.x; if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]);
    if (pt.mass <= 0.0) { return; }

    // 1. Absorbers
    for (var i = 0u; i < SIMULATION_ABSORBERS_LEN; i++) {
        if (get_game_object_tag(simulation.absorbers[i]) != GameObjectTag_Absorber) { continue; }
        let abs = unpack_game_object_as_absorber(simulation.absorbers[i]);
        if (abs.enabled == 0u) { continue; }
        if (sdfInside(pt.pos, abs.pos, abs.rotation, abs.shape, abs.size)) {
            if (materialInMask(abs.filterMaterials, pt.material)) {
                if (abs.tally != 0u) {
                    atomicAdd(&spatials.absorbed[absorbedSlot(abs.tally, pt.material)], 1u);
                }
                pt.mass = 0.0;
                pt.vel = vec2<f32>(0.0);
                pt.J = 1.0;
                break;
            }
        }
    }

    // 1b. Przeniesienia (pompy): tylko w komórkach, w które sięga jakiś wlot (prepareTransfers).
    // Pierwszy pasujący wlot z wolnym budżetem przestawia cząstkę do swojego wylotu.
    if (pt.mass > 0.0 && simulation.transferCount > 0u) {
        let cell = getCellIDClamp(pt.pos);
        let key = cell.x + cell.y * GRID_CELL_SIZE;
        if ((atomicLoad(&spatials.transferCells[key >> 5u]) & (1u << (key & 31u))) != 0u) {
            let count = min(simulation.transferCount, SIMULATION_TRANSFERS_LEN);
            for (var i = 0u; i < count; i++) {
                let t = simulation.transfers[i];
                if (t.enabled == 0u) { continue; }
                if (!materialInMask(t.filterMaterials, pt.material)) { continue; }
                if (!sdfInside(pt.pos, t.pos, t.rotation, t.shape, t.size)) { continue; }
                if (atomicAdd(&spatials.transferTaken[i], 1u) >= spatials.transferBudget[i]) { continue; }
                if (t.tally != 0u) {
                    atomicAdd(&spatials.absorbed[absorbedSlot(t.tally, pt.material)], 1u);
                }
                // Losowo w kole wylotu (równomiernie po polu): cząstek w jednym punkcie siatka już nie
                // rozdzieli.
                let h1 = hash((p * 747796405u) ^ bitcast<u32>(pt.pos.x) ^ (bitcast<u32>(pt.pos.y) * 2654435761u) ^ state.tick);
                let h2 = hash(h1);
                let angle = f32(h1 >> 8u) / 16777216.0 * 6.2831853;
                let radius = t.outletRadius * sqrt(f32(h2 >> 8u) / 16777216.0);
                pt.pos = t.outlet + vec2<f32>(cos(angle), sin(angle)) * radius;
                pt.vel = t.outletVel;
                pt.C0 = vec2<f32>(0.0);
                pt.C1 = vec2<f32>(0.0);
                pt.F0 = vec2<f32>(1.0, 0.0);
                pt.F1 = vec2<f32>(0.0, 1.0);
                pt.J = 1.0;
                pt.idle = 0.0;
                break;
            }
        }
    }

    // 2. Heaters
    for (var i = 0u; i < SIMULATION_HEATERS_LEN; i++) {
        if (get_game_object_tag(simulation.heaters[i]) != GameObjectTag_Heater) { continue; }
        let heat = unpack_game_object_as_heater(simulation.heaters[i]);
        if (heat.enabled == 0u || heat.affectMpm == 0u) { continue; }
        if (sdfInside(pt.pos, heat.pos, heat.rotation, heat.shape, heat.size)) {
            let alpha = clamp(state.dt * heat.power * 0.1, 0.0, 1.0);
            pt.temp = mix(pt.temp, heat.targetTemp, alpha);
        }
    }

    // 3. Forces
    for (var i = 0u; i < SIMULATION_FORCES_LEN; i++) {
        if (get_game_object_tag(simulation.forces[i]) != GameObjectTag_Force) { continue; }
        let f = unpack_game_object_as_force(simulation.forces[i]);
        if (f.enabled == 0u || f.affectMpm == 0u) { continue; }
        // MPM nie ma objectId — strefa przypięta do obiektu XPBD go nie dotyczy.
        if (f.objectId != 0u) { continue; }
        // Strefa tylko dla wybranych materiałów MPM (maska, np. ssanie wody).
        if (f.filterMaterials != 0u && (f.filterMaterials & (1u << min(pt.material, 31u))) == 0u) { continue; }
        if (f.field == ForceField_drive) {
            if (sdfInside(pt.pos, f.pos, f.rotation, f.shape, f.size)) {
                pt.vel += driveDeltaV(pt.vel, f, state.dt);
            }
            continue;
        }

        let mat = simulation.materials[min(pt.material, SIMULATION_MATERIALS_LEN - 1u)];
        let base_dv = applyForceField(pt.pos, f);
        let is_gas = mat.phase == MaterialPhase_gas;
        let is_fluid = mat.phase == MaterialPhase_fluid;
        // Gaz porusza się względem implicitnego powietrza/azotu o density=1.0.
        // a_net = g * (1 - rho_air/rho_gas): lekki gaz wznosi się, ciężki opada,
        // azot w temperaturze pokojowej jest neutralny. Temperatura zmienia rho ~ 1/T.
        let absolute_temp = max(pt.temp + 273.15, 1.0);
        let effective_density = mat.density * (293.15 / absolute_temp);
        let buoyancy_scale = clamp(1.0 - 1.0 / max(effective_density, 0.05), -3.0, 1.0);
        // Płyny: konwekcja Boussinesq — gorący płyn lżejszy, więc efektywna grawitacja maleje
        // z temperaturą. 0.0015/°C to przesada vs fizyka wody (~2e-4) dla WIDOCZNEJ konwekcji;
        // clamp trzyma lavę/kriopłyny w sensownym zakresie (0.5×..1.3×).
        let fluid_scale = clamp(1.0 - 0.0015 * (pt.temp - 20.0), 0.5, 1.3);
        var force_scale = 1.0;
        if (f.buoyancy != 0u) {
            if (is_gas) { force_scale = buoyancy_scale; }
            else if (is_fluid) { force_scale = fluid_scale; }
        }
        let scaled_dv = base_dv * force_scale;
        pt.vel += scaled_dv;
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
