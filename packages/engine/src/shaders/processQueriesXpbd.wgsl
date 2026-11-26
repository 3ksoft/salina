const QUERY_RESULT_MAX: u32 = 8u;

fn get_query_tag_direct(q_idx: u32) -> u32 {
    return extractBits(queries[q_idx][0u], 0u, 8u);
}

fn unpack_query_as_radius_query_direct(q_idx: u32) -> RadiusQuery {
    var tmp: array<u32, 6>;
    for (var w = 0u; w < 6u; w++) {
        tmp[w] = queries[q_idx][w + 2u];
    }
    return unpack_words_to_radius_query(tmp);
}

fn set_xpbd_result_particle(result: ptr<function, XpbdResult>, idx: u32, p: Particle) {
    if (idx == 0u) { (*result).xpbd[0u] = p; }
    else if (idx == 1u) { (*result).xpbd[1u] = p; }
    else if (idx == 2u) { (*result).xpbd[2u] = p; }
    else if (idx == 3u) { (*result).xpbd[3u] = p; }
    else if (idx == 4u) { (*result).xpbd[4u] = p; }
    else if (idx == 5u) { (*result).xpbd[5u] = p; }
    else if (idx == 6u) { (*result).xpbd[6u] = p; }
    else if (idx == 7u) { (*result).xpbd[7u] = p; }
}

fn write_xpbd_result_to_query(q_idx: u32, unpacked: XpbdResult) {
    let tmp = pack_xpbd_result_to_words(unpacked);
    queries[q_idx][0u] = 0u;
    for (var w = 0u; w < 114u; w++) {
        queries[q_idx][w + 2u] = tmp[w];
    }
    queries[q_idx][0u] = insertBits(0u, 4u, 0u, 8u);
}

@compute @workgroup_size(64)
fn processQueriesXpbd(@builtin(global_invocation_id) id: vec3<u32>) {
    let q_idx = id.x;
    if (q_idx >= 4u) { return; }

    let tag = get_query_tag_direct(q_idx);

    if (tag == QueryTag_RadiusQuery) {
        let rq = unpack_query_as_radius_query_direct(q_idx);
        let center = rq.pos;
        let r = rq.radius;
        let r_sq = r * r;
        let q_type = rq.queryType;

        if (q_type == QueryType_xpbd) {
            var result: XpbdResult;
            result.kind = QueryTag_XpbdResult;

            var count = 0u;
            let cell_min = getCellIDClamp(center - vec2<f32>(r));
            let cell_max = getCellIDClamp(center + vec2<f32>(r));
            for (var cy = cell_min.y; cy <= cell_max.y; cy++) {
                for (var cx = cell_min.x; cx <= cell_max.x; cx++) {
                    let ncell = gridCellKey(vec2<u32>(cx, cy));
                    let range = atomicLoad(&spatials.collision_grid[ncell]);
                    let start = range & 0xffffu;
                    let range_count = range >> 16u;
                    for (var item = start; item < start + range_count; item++) {
                        let pi = spatials.collision_next[item];
                        let p = particles[pi];
                        let unpacked_p = unpack_particle(p);
                        if (unpacked_p.mass <= 0.0) { continue; }
                        let d_vec = unpacked_p.pos - center;
                        if (dot(d_vec, d_vec) <= r_sq) {
                            if (count < QUERY_RESULT_MAX) {
                                set_xpbd_result_particle(&result, count, unpack_particle(p));
                                count += 1u;
                            } else {
                                break;
                            }
                        }
                    }
                    if (count >= QUERY_RESULT_MAX) { break; }
                }
                if (count >= QUERY_RESULT_MAX) { break; }
            }
            write_xpbd_result_to_query(q_idx, result);
        }
    } else if (tag == QueryTag_TelemetryResult) {
        let mpm_particles_count = queries[q_idx][2u];
        let mpm_total_ke = bitcast<f32>(queries[q_idx][5u]);
        let mpm_avg_temp = bitcast<f32>(queries[q_idx][6u]);
        let mpm_max_temp = bitcast<f32>(queries[q_idx][7u]);

        var xpbd_count = 0u;
        var total_ke = 0.0;
        var temp_sum = 0.0;
        var max_temp = -1000.0;

        let particles_len = arrayLength(&particles);
        let state = unpack_words_to_simulation_state(state_raw);
        let dt = state.dt;

        for (var i = 0u; i < particles_len; i++) {
            let p = unpack_particle(particles[i]);
            if (p.mass > 0.0) {
                xpbd_count += 1u;
                var vel = vec2<f32>(0.0);
                if (dt > 1e-6) {
                    vel = (p.pos - p.prevPos) / dt;
                }
                let vel_sq = dot(vel, vel);
                total_ke += 0.5 * p.mass * vel_sq;
                temp_sum += p.temp;
                max_temp = max(max_temp, p.temp);
            }
        }

        var xpbd_avg_temp = 20.0;
        if (xpbd_count > 0u) {
            xpbd_avg_temp = temp_sum / f32(xpbd_count);
        } else {
            max_temp = 20.0;
        }

        var active_constraints = 0u;
        let constraints_len = arrayLength(&constraints);
        for (var i = 0u; i < constraints_len; i++) {
            let c = constraints[i];
            let c_tag = get_constraint_tag(c);
            if (c_tag != ConstraintTag_none) {
                var broken = false;
                if (c_tag == ConstraintTag_DistanceConstraint) {
                    broken = unpack_constraint_as_distance_constraint(c).broken != 0u;
                } else if (c_tag == ConstraintTag_BendingConstraint) {
                    broken = unpack_constraint_as_bending_constraint(c).broken != 0u;
                } else if (c_tag == ConstraintTag_AreaConstraint) {
                    broken = unpack_constraint_as_area_constraint(c).broken != 0u;
                } else if (c_tag == ConstraintTag_AnchorConstraint) {
                    broken = unpack_constraint_as_anchor_constraint(c).broken != 0u;
                } else if (c_tag == ConstraintTag_AngleConstraint) {
                    broken = unpack_constraint_as_angle_constraint(c).broken != 0u;
                }
                if (!broken) {
                    active_constraints += 1u;
                }
            }
        }

        let combined_particles = mpm_particles_count + xpbd_count;
        let combined_ke = mpm_total_ke + total_ke;

        var combined_avg_temp = 20.0;
        let total_temp_weighted = mpm_avg_temp * f32(mpm_particles_count) + temp_sum;
        if (combined_particles > 0u) {
            combined_avg_temp = total_temp_weighted / f32(combined_particles);
        }
        let combined_max_temp = max(mpm_max_temp, max_temp);

        queries[q_idx][0u] = insertBits(0u, QueryTag_TelemetryResult, 0u, 8u);
        queries[q_idx][1u] = 0u;
        queries[q_idx][2u] = mpm_particles_count;
        queries[q_idx][3u] = xpbd_count;
        queries[q_idx][4u] = active_constraints;
        queries[q_idx][5u] = bitcast<u32>(combined_ke);
        queries[q_idx][6u] = bitcast<u32>(combined_avg_temp);
        queries[q_idx][7u] = bitcast<u32>(combined_max_temp);
        queries[q_idx][8u] = 0u;
    }
}
