// Pół iteracji red-black SOR pola powietrza: węzły koloru air_pass.parity ((x + y) & 1), w miejscu.
// Równanie węzła: Σ k_f·(φ_i − φ_n) = s·(1 − φ_i / (±maxPressure)), gdzie k_f to średnia harmoniczna
// przewodności sąsiadów. Ściana (k = 0) zamyka ściankę, więc warunek Neumanna wychodzi sam. Wydatek
// miecha maleje z ciśnieniem (AirPort.maxPressure), więc zamknięta komora z miechem staje na skończonym
// ciśnieniu. Węzły portów o stałym ciśnieniu stoją (φ ustawia airPrepare), poza prostokątem przebiegu
// nie ma sąsiadów.

fn airFace(kc: f32, kn: f32) -> f32 {
    return select(0.0, 2.0 * kc * kn / (kc + kn), kc > 0.0 && kn > 0.0);
}

@compute @workgroup_size(64)
fn airSolve(@builtin(global_invocation_id) id: vec3<u32>) {
    let hw = air_pass.w / 2u;
    if (id.x >= hw * air_pass.h) { return; }
    let y = air_pass.y0 + id.x / hw;
    let x = air_pass.x0 + 2u * (id.x % hw) + ((air_pass.x0 + y + air_pass.parity) & 1u);
    let res = air_pass.res;
    let idx = y * res + x;
    let kc = air_k[idx];
    if (kc <= 0.0) { return; }
    let port = (air_cells[idx] >> 8u) & 0xFFu;
    var source = 0.0;
    var sum_k = 0.0;
    if (port != 0u) {
        let p = air_ports.ports[port];
        if (p.fixed != 0u) { return; }
        source = p.source;
        if (p.maxPressure > 0.0) { sum_k = abs(p.source) / p.maxPressure; }
    }
    var sum = 0.0;
    if (x > air_pass.x0) {
        let kf = airFace(kc, air_k[idx - 1u]);
        sum_k += kf; sum += kf * air_phi[idx - 1u];
    }
    if (x + 1u < air_pass.x0 + air_pass.w) {
        let kf = airFace(kc, air_k[idx + 1u]);
        sum_k += kf; sum += kf * air_phi[idx + 1u];
    }
    if (y > air_pass.y0) {
        let kf = airFace(kc, air_k[idx - res]);
        sum_k += kf; sum += kf * air_phi[idx - res];
    }
    if (y + 1u < air_pass.y0 + air_pass.h) {
        let kf = airFace(kc, air_k[idx + res]);
        sum_k += kf; sum += kf * air_phi[idx + res];
    }
    if (sum_k <= 0.0) { return; }
    let phi = air_phi[idx];
    air_phi[idx] = phi + air_pass.omega * ((sum + source) / sum_k - phi);
}
