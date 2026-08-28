
@compute @workgroup_size(64)
fn solveParticleCollisions(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x; if (i >= arrayLength(&particles)) { return; }
    let pi = unpack_particle(particles_snap[i]);
    if (pi.mass <= 0.0) { return; }

    var pos = pi.pos;
    let prevPi = unpack_particle(particles[i]);
    var prevPos = prevPi.prevPos;
    let invMass_i = 1.0 / pi.mass;
    let cell = getCellIDClamp(pos);
    for (var cy = -1; cy <= 1; cy++) {
        for (var cx = -1; cx <= 1; cx++) {
            let ncell = (cell.x + u32(cx)) + (cell.y + u32(cy)) * GRID_CELL_SIZE;
            if (ncell < 0 || ncell >= 4096u) { continue; }
            let range = atomicLoad(&spatials.collision_grid[ncell]);
            let start = range & 0xffffu;
            let count = range >> 16u;
            for (var item = start; item < start + count; item++) {
                let j = spatials.collision_next[item];
                if (i == j) { continue; }
                let pj = unpack_particle(particles_snap[j]);
                let delta = pos - pj.pos;
                let dist = length(delta);
                let minDist = pi.radius + pj.radius;

                if (dist < minDist) {
                    let invMass_j = select(1.0 / pj.mass, 0.0, pj.mass <= 0.0);
                    let wSum = invMass_i + invMass_j;
                    if (wSum > 0.0) {
                        let n = select(delta / dist, vec2<f32>(0.0, 1.0), dist < 1e-5);
                        let penetration = minDist - dist;
                        let p = min(penetration, pi.radius);
                        pos += n * (p * (invMass_i / wSum) * 0.5);
                        let vn = dot(pos - prevPos, n);
                        if (vn < 0.0) { prevPos += n * vn; }
                    }
                }
            }
        }
    }
    var pp = unpack_particle(particles[i]);
    pp.pos = pos;
    pp.prevPos = prevPos;
    particles[i] = pack_particle(pp);
}
