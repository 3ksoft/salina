@compute @workgroup_size(64)
fn solveMpmXpbdCollisions(@builtin(global_invocation_id) id: vec3<u32>) {
    let state = unpack_words_to_simulation_state(state_raw);
    let p = id.x; if (p >= arrayLength(&mpm_particles)) { return; }
    var pt = unpack_mpm_particle(mpm_particles[p]); if (pt.mass <= 0.0) { return; }
    let mat = simulation.materials[min(pt.material, SIMULATION_MATERIALS_LEN - 1u)];

    let mpmRadius = pt.radius * sqrt(max(pt.J, 0.0));

    let particleCell = getCellIDClamp(pt.pos);
    for (var dy_c = -2; dy_c <= 2; dy_c++) {
        for (var dx_c = -2; dx_c <= 2; dx_c++) {
            let cell_x = i32(particleCell.x) + dx_c;
            let cell_y = i32(particleCell.y) + dy_c;
            if (cell_x < 0 || cell_x >= i32(GRID_CELL_SIZE) || cell_y < 0 || cell_y >= i32(GRID_CELL_SIZE)) { continue; }
            let ncell = u32(cell_x) + u32(cell_y) * GRID_CELL_SIZE;
            let range = atomicLoad(&spatials.constraint_grid[ncell]);
            let start = select(range & 0xffffu, 0u, range == 0xffffffffu);
            let count = select(range >> 16u, SPATIALS_CONSTRAINT_NEXT_LEN, range == 0xffffffffu);
            for (var item = start; item < start + count; item++) {
                let ci = spatials.constraint_next[item];
                let c = constraints[ci];
                let dc = unpack_constraint_as_distance_constraint(c);

                let idxA = u32(dc.idxA);
                let idxB = u32(dc.idxB);
                let particleA = unpack_particle(particles[idxA]);
                let particleB = unpack_particle(particles[idxB]);
                let a = particleA.pos;
                let b = particleB.pos;

                let ab = b - a;
                let ap = pt.pos - a;
                let ab_len_sq = dot(ab, ab);
                if (ab_len_sq <= 1e-6) { continue; }

                var t = dot(ap, ab) / ab_len_sq;
                t = clamp(t, 0.0, 1.0);
                let closest = a + t * ab;
                var d_vec = pt.pos - closest;
                var dist = length(d_vec);

                // Cienka lina/outline nadal potrzebuje numerycznego contact skin. Bez minimum
                // szybka cząstka gazu może przeskoczyć całą strefę kontaktu w jednym substepie.
                let edge_radius = max(mix(particleA.radius, particleB.radius, t), 0.15);
                let coll_r = mpmRadius + edge_radius;
                // CCD dla cienkich granic: pozycja po G2P może znaleźć się już po drugiej
                // stronie krawędzi. Wtedy kontakt punktowy widzi cząstkę oddalającą się i
                // przepuszcza ją. Przecięcie toru środka z odcinkiem wykrywa taki przeskok.
                let old_pos = pt.pos - pt.vel * state.dt;
                let edge_cross = (b.x - a.x) * (pt.pos.y - a.y) - (b.y - a.y) * (pt.pos.x - a.x);
                let old_edge_cross = (b.x - a.x) * (old_pos.y - a.y) - (b.y - a.y) * (old_pos.x - a.x);
                let crossed_side = edge_cross * old_edge_cross <= 0.0;
                let crossing_fraction = clamp(abs(old_edge_cross) / max(abs(old_edge_cross - edge_cross), 1e-8), 0.0, 1.0);
                let crossing_pos = mix(old_pos, pt.pos, crossing_fraction);
                let crossing_edge_t = dot(crossing_pos - a, ab) / ab_len_sq;
                let swept_near_edge = crossed_side && crossing_edge_t >= 0.0 && crossing_edge_t <= 1.0;
                if (dist >= coll_r && !swept_near_edge) { continue; }

                if (swept_near_edge) {
                    let edge_normal = normalize(vec2<f32>(-ab.y, ab.x));
                    let side = select(-1.0, 1.0, old_edge_cross >= 0.0);
                    d_vec = edge_normal * side;
                    dist = 0.0;
                    // Zachowaj stronę, z której cząstka nadleciała. To jest korekta wyłącznie
                    // dla tunelowania; zwykły kontakt nadal korzysta z miękkiego biasu niżej.
                    pt.pos = a + crossing_edge_t * ab + d_vec * coll_r;
                }
                if (dist <= 1e-5 && !swept_near_edge) { continue; }

                let n = select(d_vec / max(dist, 1e-5), d_vec, swept_near_edge);
                let penetration = coll_r - dist;
                let inv_mass_mpm = 1.0 / max(pt.mass, 1e-8);
                let inv_mass_a = invMassOfParticle(particleA);
                let inv_mass_b = invMassOfParticle(particleB);
                let wa = 1.0 - t;
                let wb = t;
                let edge_inv_mass = wa * wa * inv_mass_a + wb * wb * inv_mass_b;
                let effective_inv_mass = inv_mass_mpm + edge_inv_mass;

                let vel_a = select((particleA.pos - particleA.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_mass_a == 0.0);
                let vel_b = select((particleB.pos - particleB.prevPos) / max(state.dt, 1e-6), vec2<f32>(0.0), inv_mass_b == 0.0);
                let edge_vel = wa * vel_a + wb * vel_b;
                let relative_vel = pt.vel - edge_vel;
                let relative_vn = dot(relative_vel, n);

                var phase_response = simulation.params.mpmXpbdFluidResponse;
                var contact_solid_fraction = clamp(pt.solidFraction, 0.0, 1.0);
                if (mat.phase == MaterialPhase_gas) {
                    phase_response = simulation.params.mpmXpbdGasResponse;
                    contact_solid_fraction = 0.0;
                } else if (mat.phase == MaterialPhase_solid) {
                    phase_response = simulation.params.mpmXpbdSolidResponse;
                    contact_solid_fraction = 1.0;
                } else {
                    phase_response = mix(
                        simulation.params.mpmXpbdFluidResponse,
                        simulation.params.mpmXpbdSolidResponse,
                        contact_solid_fraction
                    );
                }

                // Ordinary contact has already been resolved on the MPM grid, where it is
                // visible to APIC C and J. This particle pass owns only swept CCD: applying
                // the regular impulse here as well would count the same wall twice.
                let slop_fraction = mix(0.05, 0.015, contact_solid_fraction);
                let slop = slop_fraction * coll_r;
                let separation_speed = simulation.params.mpmXpbdStiffness * phase_response * max(penetration - slop, 0.0);
                let closing_impulse = max(-relative_vn, 0.0) / max(effective_inv_mass, 1e-8);
                var bias_impulse = separation_speed / max(effective_inv_mass, 1e-8);
                bias_impulse = min(bias_impulse, simulation.params.mpmXpbdMaxForce * max(phase_response, 0.0) * state.dt);
                let normal_impulse = select(0.0, closing_impulse + bias_impulse, swept_near_edge);
                var impulse = n * normal_impulse;

                // Tarcie Coulomba korzysta z tego samego impulsu, więc również zachowuje pęd.
                let tangent_vel = relative_vel - relative_vn * n;
                let tangent_speed = length(tangent_vel);
                let contact_friction = mix(mat.friction, max(mat.friction, 0.15), contact_solid_fraction);
                if (contact_friction > 0.0 && tangent_speed > 1e-6) {
                    let tangent_impulse = min(tangent_speed / max(effective_inv_mass, 1e-8), contact_friction * normal_impulse);
                    impulse -= (tangent_vel / tangent_speed) * tangent_impulse;
                }

                pt.vel += impulse * inv_mass_mpm;

                let force_vec = -impulse / max(state.dt, 1e-6);
                let fA = force_vec * (1.0 - t); 
                let fB = force_vec * t;

                if (idxA < XPBD_ACCUMULATORS_FORCES_LEN) {
                    atomicAdd(&xpbd_acc.forces[idxA].x, bitcast<u32>(i32(fA.x * MPM_FP_SCALE)));
                    atomicAdd(&xpbd_acc.forces[idxA].y, bitcast<u32>(i32(fA.y * MPM_FP_SCALE)));
                }
                if (idxB < XPBD_ACCUMULATORS_FORCES_LEN) {
                    atomicAdd(&xpbd_acc.forces[idxB].x, bitcast<u32>(i32(fB.x * MPM_FP_SCALE)));
                    atomicAdd(&xpbd_acc.forces[idxB].y, bitcast<u32>(i32(fB.y * MPM_FP_SCALE)));
                }

                // Zachowująca energię wymiana cieplna MPM↔XPBD. Efektywna przewodność jest
                // harmoniczną obu materiałów, więc izolator po dowolnej stronie ogranicza kontakt.
                let xpbdMatA = simulation.xpbd_materials[min(particleA.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)];
                let xpbdMatB = simulation.xpbd_materials[min(particleB.material, SIMULATION_XPBD_MATERIALS_LEN - 1u)];
                let contactTemp = mix(particleA.temp, particleB.temp, t);
                let contactConductivity = mix(xpbdMatA.conductivity, xpbdMatB.conductivity, t);
                let contactSpecificHeat = mix(xpbdMatA.specificHeat, xpbdMatB.specificHeat, t);
                let contactMass = max(mix(particleA.mass, particleB.mass, t), 1e-6);
                let mpmCapacity = max(pt.mass * mat.specificHeat, 1e-6);
                let xpbdCapacity = max(contactMass * contactSpecificHeat, 1e-6);
                let conductivity = effectiveConductivity(mat.conductivity, contactConductivity);
                // Cap α jak w solveXpbdHeatConduction: cząstka MPM może dotykać wielu krawędzi
                // naraz (Jacobi po kontaktach) — bez capa metal dawał współczynnik ≫1 → runaway.
                let thermalAlpha = min(1.0 - exp(-conductivity * state.dt * 5.0), 1.0 / 8.0);
                let reducedCapacity = (mpmCapacity * xpbdCapacity) / (mpmCapacity + xpbdCapacity);
                let energyToMpm = (contactTemp - pt.temp) * reducedCapacity * thermalAlpha;

                // Clamp SYMETRYCZNY (skala na całą wymianę) — osobne clampy stron tworzyły
                // energię z niczego (MPM dostawało pełne E, XPBD oddawało obcięte).
                var deltaMpm = energyToMpm / mpmCapacity;
                var deltaTempA = (-energyToMpm * (1.0 - t)) / max(particleA.mass * xpbdMatA.specificHeat, 1e-6);
                var deltaTempB = (-energyToMpm * t) / max(particleB.mass * xpbdMatB.specificHeat, 1e-6);
                let overshoot = max(abs(deltaMpm), max(abs(deltaTempA), abs(deltaTempB)));
                if (overshoot > 1000.0) {
                    let s = 1000.0 / overshoot;
                    deltaMpm *= s;
                    deltaTempA *= s;
                    deltaTempB *= s;
                }
                pt.temp += deltaMpm;
                atomicAddFixedClamped(&xpbd_acc.thermal[idxA], deltaTempA, 1000.0);
                atomicAddFixedClamped(&xpbd_acc.thermal[idxB], deltaTempB, 1000.0);
            }
        }
    }

    mpm_particles[p] = pack_mpm_particle(pt);
}
