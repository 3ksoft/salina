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

fn set_mpm_result_particle(result: ptr<function, MpmResult>, idx: u32, mp: MpmParticle) {
    if (idx == 0u) { (*result).mpm[0u] = mp; }
    else if (idx == 1u) { (*result).mpm[1u] = mp; }
    else if (idx == 2u) { (*result).mpm[2u] = mp; }
    else if (idx == 3u) { (*result).mpm[3u] = mp; }
    else if (idx == 4u) { (*result).mpm[4u] = mp; }
    else if (idx == 5u) { (*result).mpm[5u] = mp; }
    else if (idx == 6u) { (*result).mpm[6u] = mp; }
    else if (idx == 7u) { (*result).mpm[7u] = mp; }
}

fn write_mpm_result_to_query(q_idx: u32, unpacked: MpmResult) {
    // Typ jawnie: gdy rozmiar MpmResult się zmieni (np. nowe pole w MpmParticle), shader się nie
    // skompiluje, zamiast po cichu kopiować za mało słów — liczniki za cząstkami czytały się jako 0.
    let tmp: array<u32, 174> = pack_mpm_result_to_words(unpacked);
    queries[q_idx][0u] = 0u;
    for (var w = 0u; w < 174u; w++) {
        queries[q_idx][w + 2u] = tmp[w];
    }
    queries[q_idx][0u] = insertBits(0u, 1u, 0u, 8u);
}

@compute @workgroup_size(64)
fn processQueriesMpm(@builtin(global_invocation_id) id: vec3<u32>) {
    let q_idx = id.x;
    if (q_idx >= 4u) { return; }

    let tag = get_query_tag_direct(q_idx);

    if (tag == QueryTag_RadiusQuery) {
        let rq = unpack_query_as_radius_query_direct(q_idx);
        let center = rq.pos;
        let r = rq.radius;
        let r_sq = r * r;
        let q_type = rq.queryType;

        if (q_type == QueryType_mpm) {
            var result: MpmResult;
            result.kind = QueryTag_MpmResult;
            result.water = 0u;
            result.steam = 0u;
            result.oxygen = 0u;
            result.methane = 0u;
            result.co = 0u;
            result.oil = 0u;
            result.mud = 0u;
            result.nitrogen = 0u;
            result.sampleCount = 0u;
            result.totalCount = 0u;
            result.avgTemp = 20.0;
            result.maxTemp = -1000.0;

            var tempSum = 0.0;
            let mpm_len = arrayLength(&mpm_particles);
            for (var i = 0u; i < mpm_len; i++) {
                let mp = unpack_mpm_particle(mpm_particles[i]);
                if (mp.mass <= 0.0) { continue; }
                let d_vec = mp.pos - center;
                if (dot(d_vec, d_vec) <= r_sq) {
                    if (result.sampleCount < QUERY_RESULT_MAX) {
                        set_mpm_result_particle(&result, result.sampleCount, mp);
                        result.sampleCount += 1u;
                    }
                    result.totalCount += 1u;
                    tempSum += mp.temp;
                    result.maxTemp = max(result.maxTemp, mp.temp);
                    if (mp.material == MpmType_water) { result.water += 1u; }
                    else if (mp.material == MpmType_steam) { result.steam += 1u; }
                    else if (mp.material == MpmType_oxygen) { result.oxygen += 1u; }
                    else if (mp.material == MpmType_methane) { result.methane += 1u; }
                    else if (mp.material == MpmType_co) { result.co += 1u; }
                    else if (mp.material == MpmType_oil) { result.oil += 1u; }
                    else if (mp.material == MpmType_splinter) { result.mud += 1u; }
                    else if (mp.material == MpmType_nitrogen) { result.nitrogen += 1u; }
                }
            }
            if (result.totalCount > 0u) {
                result.avgTemp = tempSum / f32(result.totalCount);
            } else {
                result.maxTemp = 20.0;
            }
            write_mpm_result_to_query(q_idx, result);
        }
    } else if (tag == QueryTag_TelemetryResult) {
        var mpm_count = 0u;
        var total_ke = 0.0;
        var temp_sum = 0.0;
        var max_temp = -1000.0;

        let mpm_len = arrayLength(&mpm_particles);
        for (var i = 0u; i < mpm_len; i++) {
            let mp = unpack_mpm_particle(mpm_particles[i]);
            if (mp.mass > 0.0) {
                mpm_count += 1u;
                let vel_sq = dot(mp.vel, mp.vel);
                total_ke += 0.5 * mp.mass * vel_sq;
                temp_sum += mp.temp;
                max_temp = max(max_temp, mp.temp);
            }
        }

        var avg_temp = 20.0;
        if (mpm_count > 0u) {
            avg_temp = temp_sum / f32(mpm_count);
        } else {
            max_temp = 20.0;
        }

        queries[q_idx][0u] = insertBits(0u, QueryTag_TelemetryResult, 0u, 8u);
        queries[q_idx][1u] = 0u;
        queries[q_idx][2u] = mpm_count;
        queries[q_idx][3u] = 0u;
        queries[q_idx][4u] = 0u;
        queries[q_idx][5u] = bitcast<u32>(total_ke);
        queries[q_idx][6u] = bitcast<u32>(avg_temp);
        queries[q_idx][7u] = bitcast<u32>(max_temp);
        queries[q_idx][8u] = 0u;
    }
}
