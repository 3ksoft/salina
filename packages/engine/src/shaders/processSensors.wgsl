// Sensory — odczyty świata dla gry i edytora (RegionSensor: ułamek populacji wewnątrz
// kształtu SDF, BreakSensor: ułamek zerwanych więzów, AbsorbSensor: liczniki cząstek, razem i po materiale,
// skasowanych przez absorbery albo przeniesionych przez pompy z tym samym tally). Jeden WORKGROUP (64 wątki) na
// sensor: wątki dzielą między siebie pętlę po cząstkach/więzach, wynik składają atomikami
// w pamięci workgroupu i wątek 0 zapisuje odczyt do slotu sensora. Dispatch =
// sensorCount workgroupów (Physics.dispatchWorkgroupsFor). Bariery stoją poza
// warunkami zależnymi od id, żeby analiza jednorodności WGSL je przepuściła — dlatego
// nieaktywny slot nie robi `return`, tylko wnosi zera.
var<workgroup> wg_inside: atomic<u32>;
var<workgroup> wg_total: atomic<u32>;

// x: 1 gdy więz jest kruszalny (distance/bending/area), y: broken, z: idxA (właściciel).
fn breakableInfo(raw: Constraint) -> vec3<u32> {
    let tag = get_constraint_tag(raw);
    if (tag == ConstraintTag_DistanceConstraint) {
        let c = unpack_constraint_as_distance_constraint(raw);
        return vec3<u32>(1u, c.broken, c.idxA);
    } else if (tag == ConstraintTag_BendingConstraint) {
        let c = unpack_constraint_as_bending_constraint(raw);
        return vec3<u32>(1u, c.broken, c.idxA);
    } else if (tag == ConstraintTag_AreaConstraint) {
        let c = unpack_constraint_as_area_constraint(raw);
        return vec3<u32>(1u, c.broken, c.idxA);
    }
    return vec3<u32>(0u, 0u, 0u);
}

@compute @workgroup_size(64)
fn processSensors(@builtin(global_invocation_id) id: vec3<u32>) {
    let lane = id.x % 64u;
    let sensorSlots = arrayLength(&sensors);
    let sensorIdx = min(id.x / 64u, sensorSlots - 1u);
    let raw = sensors[sensorIdx];
    let tag = get_sensor_tag(raw);
    let valid = (id.x / 64u) < sensorSlots && tag != SensorTag_none;

    if (lane == 0u) {
        atomicStore(&wg_inside, 0u);
        atomicStore(&wg_total, 0u);
    }
    workgroupBarrier();

    var inside = 0u;
    var total = 0u;
    if (valid) {
        let state = unpack_words_to_simulation_state(state_raw);
        if (tag == SensorTag_RegionSensor) {
            let rs = unpack_sensor_as_region_sensor(raw);
            // Wyłączony sensor nie liczy nic: odczyt 0 / count 0 / nie wyzwolony.
            let particleCount = select(0u, min(atomicLoad(&xpbd_alloc.particleCount), arrayLength(&particles)), rs.enabled != 0u);
            for (var i = lane; i < particleCount; i += 64u) {
                let p = unpack_particle(particles[i]);
                if (p.mass <= 0.0) { continue; }
                if (rs.objectId != 0u && p.objectId != rs.objectId) { continue; }
                total += 1u;
                if (sdfInside(p.pos, rs.pos, rs.rotation, rs.shape, rs.size)) { inside += 1u; }
            }
            // MPM liczy się tylko dla sensora „świata" — cząstki MPM nie mają objectId.
            if (rs.enabled != 0u && rs.includeMpm != 0u && rs.objectId == 0u) {
                let mpmCount = min(state.mpmParticleCount, arrayLength(&mpm_particles));
                for (var i = lane; i < mpmCount; i += 64u) {
                    let mp = unpack_mpm_particle(mpm_particles[i]);
                    if (mp.mass <= 0.0) { continue; }
                    total += 1u;
                    if (sdfInside(mp.pos, rs.pos, rs.rotation, rs.shape, rs.size)) { inside += 1u; }
                }
            }
        } else if (tag == SensorTag_BreakSensor) {
            let bs = unpack_sensor_as_break_sensor(raw);
            let constraintCount = select(0u, min(atomicLoad(&xpbd_alloc.constraintCount), arrayLength(&constraints)), bs.enabled != 0u);
            for (var i = lane; i < constraintCount; i += 64u) {
                let info = breakableInfo(constraints[i]);
                if (info.x == 0u) { continue; }
                if (bs.objectId != 0u) {
                    let owner = unpack_particle(particles[info.z]).objectId;
                    if (owner != bs.objectId) { continue; }
                }
                total += 1u;
                inside += info.y;
            }
            // Więzy usunięte przez kompaktowanie liczą się jako zerwane (raz, w wątku 0).
            if (lane == 0u && bs.enabled != 0u) {
                total += bs.removed;
                inside += bs.removed;
            }
        }
    }
    atomicAdd(&wg_inside, inside);
    atomicAdd(&wg_total, total);
    workgroupBarrier();

    if (lane == 0u && valid) {
        let insideAll = atomicLoad(&wg_inside);
        let totalAll = atomicLoad(&wg_total);
        var value = 0.0;
        if (totalAll > 0u) { value = f32(insideAll) / f32(totalAll); }
        if (tag == SensorTag_RegionSensor) {
            var rs = unpack_sensor_as_region_sensor(raw);
            rs.state = value;
            rs.count = insideAll;
            rs.triggered = select(0u, 1u, totalAll > 0u && value >= rs.threshold);
            sensors[sensorIdx] = pack_sensor_from_region_sensor(rs);
        } else if (tag == SensorTag_BreakSensor) {
            var bs = unpack_sensor_as_break_sensor(raw);
            bs.state = value;
            bs.count = insideAll;
            bs.triggered = select(0u, 1u, totalAll > 0u && value >= bs.threshold);
            sensors[sensorIdx] = pack_sensor_from_break_sensor(bs);
        } else if (tag == SensorTag_AbsorbSensor) {
            var ab = unpack_sensor_as_absorb_sensor(raw);
            // Wyłączony sensor czyta zera.
            var sum = 0u;
            for (var m = 0u; m < ABSORB_SENSOR_COUNTS_LEN; m++) {
                let n = select(0u, atomicLoad(&spatials.absorbed[absorbedSlot(ab.tally, m)]), ab.enabled != 0u);
                ab.counts[m] = n;
                sum += n;
            }
            ab.count = sum;
            sensors[sensorIdx] = pack_sensor_from_absorb_sensor(ab);
        }
    }
}
