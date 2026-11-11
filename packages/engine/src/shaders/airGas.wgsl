// Pola stężeń powietrza (air_gas, cztery kanały naraz: x — zużyte powietrze, y–w na metan, CO i temperaturę), raz na
// krok po airSolve, z air_gas do air_gas_tmp (Physics kopiuje wynik z powrotem):
//  - przenoszenie z przepływem: schemat pod wiatr na ściankach węzła (napływ niesie wartość sąsiada), w postaci
//    adwekcyjnej — przy niedokładnie zbieżnym φ (∇·v ≠ 0) stężenie nie wychodzi poza [0, 1],
//  - dyfuzja przez otwarte ścianki (obie strony k > 0),
//  - dryf w pionie (drift > 0 opada, < 0 unosi się) ze strumieniem c·(1 − c_cel), więc kieszeń pod stropem
//    albo przy spągu nasyca się do 1, a nie ponad,
//  - źródła (AirPass.sources): objętość rate·dt rozłożona na koło radius, z nasyceniem (kanały x–z),
//  - świeże powietrze: porty o stałym ciśnieniu (niebo, łapacz) trzymają 0, miech rozcieńcza węzeł wdmuchiwanym
//    powietrzem — świeżym, a miech z dwóch portów (AirPort.pair) tym, co zassał jego wlot; wydatek z charakterystyki
//    (maxPressure), jak w airSolve. Ściana (k = 0) ma 0, więc świeżo przekopany węzeł zaczyna od świeżego powietrza,
//  - temperatura (kanał w, ponad otoczenie) płynie z prędkością z wyporem (jak w airSolve) i stygnie: wallCooling za
//    każdą ściankę ze skałą, airCooling wszędzie,
//  - dla MPM (MpmGridNode.air_*): prędkość powietrza w węźle (średnia ścianek), przewodność i zużyte powietrze po kroku.
//    Zamknięty węzeł bierze zużycie najgorszego otwartego sąsiada (wierzch plamy oleju oddycha powietrzem nad nią),
//    porty o stałym ciśnieniu (niebo) i węzły bez sąsiadów to „poza polem”: świeże, bez oporu powietrza.

fn gasFace(kc: f32, kn: f32) -> f32 {
    return select(0.0, 2.0 * kc * kn / (kc + kn), kc > 0.0 && kn > 0.0);
}

// Prędkość przez ściankę w stronę sąsiada n (z wyporem jak w airSolve); ujemna to napływ od niego.
fn faceVelocity(n: u32, kc: f32, c: vec4<f32>, phi: f32, up: f32) -> f32 {
    let kf = gasFace(kc, air_k[n]);
    if (kf <= 0.0) { return 0.0; }
    return -kf * ((air_phi[n] - phi) / air_pass.dx - up * air_pass.buoyancy * 0.5 * dot(air_pass.lift, c + air_gas[n]));
}

// Pole powietrza dla MPM w węźle (MpmGridNode.air_*): prędkość, przewodność (0 — bez oporu) i zużyte powietrze + 1
// (0 — poza polem).
fn exportToMpm(idx: u32, vel: vec2<f32>, k: f32, stale: f32) {
    atomicStore(&mpm_grid[idx].air_velX, bitcast<u32>(vel.x));
    atomicStore(&mpm_grid[idx].air_velY, bitcast<u32>(vel.y));
    atomicStore(&mpm_grid[idx].air_k, bitcast<u32>(k));
    atomicStore(&mpm_grid[idx].air_stale, bitcast<u32>(select(0.0, stale + 1.0, stale >= 0.0)));
}

// Zużyte powietrze najgorszego otwartego sąsiada (zamknięty węzeł, sąsiad poza prostokątem się nie liczy); −1 — brak.
fn openNeighbourStale(n: u32, inside: bool, worst: f32) -> f32 {
    if (!inside || air_k[n] <= 0.0) { return worst; }
    return max(worst, air_gas[n].x);
}

// Zmiana stężenia węzła (na sekundę) przez ściankę z sąsiadem n; up = 1 — sąsiad nad węzłem, −1 — pod, 0 — z boku.
// v — prędkość przez ściankę (faceVelocity).
fn gasThroughFace(n: u32, kc: f32, c: vec4<f32>, v: f32, up: f32) -> vec4<f32> {
    let kf = gasFace(kc, air_k[n]);
    if (kf <= 0.0) { return vec4<f32>(0.0); }
    let dx = air_pass.dx;
    let cn = air_gas[n];
    var d = (max(-v, 0.0) / dx + air_pass.diffusion / (dx * dx)) * (cn - c);
    let sink = max(air_pass.drift, vec4<f32>(0.0));
    let rise = max(-air_pass.drift, vec4<f32>(0.0));
    if (up > 0.0) { d += (sink * cn * (1.0 - c) - rise * c * (1.0 - cn)) / dx; }
    if (up < 0.0) { d += (rise * cn * (1.0 - c) - sink * c * (1.0 - cn)) / dx; }
    return d;
}

@compute @workgroup_size(64)
fn airGas(@builtin(global_invocation_id) id: vec3<u32>) {
    let w = air_pass.w;
    if (id.x >= w * air_pass.h) { return; }
    let x = air_pass.x0 + id.x % w;
    let y = air_pass.y0 + id.x / w;
    let res = air_pass.res;
    let idx = y * res + x;
    let kc = air_k[idx];
    let hasL = x > air_pass.x0;
    let hasR = x + 1u < air_pass.x0 + w;
    let hasD = y > air_pass.y0;
    let hasU = y + 1u < air_pass.y0 + air_pass.h;
    if (kc <= 0.0) {
        var worst = -1.0;
        worst = openNeighbourStale(idx - 1u, hasL, worst);
        worst = openNeighbourStale(idx + 1u, hasR, worst);
        worst = openNeighbourStale(idx - res, hasD, worst);
        worst = openNeighbourStale(idx + res, hasU, worst);
        exportToMpm(idx, vec2<f32>(0.0), 0.0, worst);
        air_gas_tmp[idx] = vec4<f32>(0.0);
        return;
    }
    let port = (air_cells[idx] >> 8u) & 0xFFu;
    var fresh = 0.0;
    var inject = vec4<f32>(0.0);
    if (port != 0u) {
        let p = air_ports.ports[port];
        if (p.fixed != 0u) {
            exportToMpm(idx, vec2<f32>(0.0), 0.0, -1.0);
            air_gas_tmp[idx] = vec4<f32>(0.0);
            return;
        }
        if (p.source > 0.0) {
            var flow = p.source;
            let back = select(0.0, air_phi[p.pair], p.pair != 0u);
            if (p.maxPressure > 0.0) { flow *= 1.0 - (air_phi[idx] - back) / p.maxPressure; }
            fresh = max(flow, 0.0);
            if (p.pair != 0u) { inject = air_gas[p.pair]; }
        }
    }
    let dx = air_pass.dx;
    let c = air_gas[idx];
    let phi = air_phi[idx];
    var dc = vec4<f32>(0.0);
    // Prędkości przez ścianki (w stronę sąsiada) i ścianki ze skałą (sąsiad zamknięty albo poza prostokątem) —
    // stygnięcie temperatury.
    var vL = 0.0;
    var vR = 0.0;
    var vD = 0.0;
    var vU = 0.0;
    var walls = 0.0;
    if (hasL) { vL = faceVelocity(idx - 1u, kc, c, phi, 0.0); dc += gasThroughFace(idx - 1u, kc, c, vL, 0.0); walls += select(0.0, 1.0, air_k[idx - 1u] <= 0.0); } else { walls += 1.0; }
    if (hasR) { vR = faceVelocity(idx + 1u, kc, c, phi, 0.0); dc += gasThroughFace(idx + 1u, kc, c, vR, 0.0); walls += select(0.0, 1.0, air_k[idx + 1u] <= 0.0); } else { walls += 1.0; }
    if (hasD) { vD = faceVelocity(idx - res, kc, c, phi, -1.0); dc += gasThroughFace(idx - res, kc, c, vD, -1.0); walls += select(0.0, 1.0, air_k[idx - res] <= 0.0); } else { walls += 1.0; }
    if (hasU) { vU = faceVelocity(idx + res, kc, c, phi, 1.0); dc += gasThroughFace(idx + res, kc, c, vU, 1.0); walls += select(0.0, 1.0, air_k[idx + res] <= 0.0); } else { walls += 1.0; }
    dc.w -= c.w * (air_pass.wallCooling * walls + air_pass.airCooling);
    // Miech wdmuchuje powietrze o składzie inject: objętość fresh·dt na pole węzła dx².
    dc += (inject - c) * (fresh / (dx * dx));
    let pos = air_pass.origin + vec2<f32>(f32(x), f32(y)) * dx;
    let room = vec4<f32>(1.0 - c.xyz, 1.0);
    for (var s = 0u; s < min(air_pass.sourceCount, AIR_PASS_SOURCES_LEN); s++) {
        let src = air_pass.sources[s];
        let r = max(src.radius, 0.5 * dx);
        if (distance(pos, src.pos) <= r) { dc += src.rate / (3.14159265 * r * r) * room; }
    }
    var next = c + air_pass.dt * dc;
    next = vec4<f32>(clamp(next.xyz, vec3<f32>(0.0), vec3<f32>(1.0)), next.w);
    air_gas_tmp[idx] = next;
    // Prędkość w węźle: średnia ścianek po każdej osi (v w stronę sąsiada, więc lewa i dolna z minusem).
    exportToMpm(idx, 0.5 * vec2<f32>(vR - vL, vU - vD), kc, next.x);
}
