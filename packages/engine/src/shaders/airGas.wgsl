// Pola stężeń powietrza (air_gas, cztery kanały naraz: x — zużyte powietrze, y–w na metan, CO i temperaturę), raz na
// krok po airSolve, z air_gas do air_gas_tmp (Physics kopiuje wynik z powrotem):
//  - przenoszenie z przepływem: schemat pod wiatr na ściankach węzła (napływ niesie wartość sąsiada), w postaci
//    adwekcyjnej — przy niedokładnie zbieżnym φ (∇·v ≠ 0) stężenie nie wychodzi poza [0, 1],
//  - dyfuzja przez otwarte ścianki (obie strony k > 0),
//  - dryf w pionie (drift > 0 opada, < 0 unosi się) ze strumieniem c·(1 − c_cel), więc kieszeń pod stropem
//    albo przy spągu nasyca się do 1, a nie ponad,
//  - źródła (AirPass.sources): objętość rate·dt rozłożona na koło radius, z nasyceniem (kanały x–z),
//  - świeże powietrze: porty o stałym ciśnieniu (niebo, łapacz) trzymają 0, miech rozcieńcza węzeł wdmuchiwanym
//    świeżym powietrzem. Ściana (k = 0) ma 0, więc świeżo przekopany węzeł zaczyna od świeżego powietrza,
//  - temperatura (kanał w, ponad otoczenie) płynie z prędkością z wyporem (jak w airSolve) i stygnie: wallCooling za
//    każdą ściankę ze skałą, airCooling wszędzie.

fn gasFace(kc: f32, kn: f32) -> f32 {
    return select(0.0, 2.0 * kc * kn / (kc + kn), kc > 0.0 && kn > 0.0);
}

// Zmiana stężenia węzła (na sekundę) przez ściankę z sąsiadem n; up = 1 — sąsiad nad węzłem, −1 — pod, 0 — z boku.
fn gasThroughFace(n: u32, kc: f32, c: vec4<f32>, phi: f32, up: f32) -> vec4<f32> {
    let kf = gasFace(kc, air_k[n]);
    if (kf <= 0.0) { return vec4<f32>(0.0); }
    let dx = air_pass.dx;
    let cn = air_gas[n];
    // Prędkość przez ściankę w stronę sąsiada (z wyporem jak w airSolve); ujemna to napływ od niego.
    let v = -kf * ((air_phi[n] - phi) / dx - up * air_pass.buoyancy * 0.5 * dot(air_pass.lift, c + cn));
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
    if (kc <= 0.0) { air_gas_tmp[idx] = vec4<f32>(0.0); return; }
    let port = (air_cells[idx] >> 8u) & 0xFFu;
    var fresh = 0.0;
    if (port != 0u) {
        let p = air_ports.ports[port];
        if (p.fixed != 0u) { air_gas_tmp[idx] = vec4<f32>(0.0); return; }
        fresh = max(p.source, 0.0);
    }
    let dx = air_pass.dx;
    let c = air_gas[idx];
    let phi = air_phi[idx];
    var dc = vec4<f32>(0.0);
    // Ścianki ze skałą (sąsiad zamknięty albo poza prostokątem) — stygnięcie temperatury.
    var walls = 0.0;
    if (x > air_pass.x0) { dc += gasThroughFace(idx - 1u, kc, c, phi, 0.0); walls += select(0.0, 1.0, air_k[idx - 1u] <= 0.0); } else { walls += 1.0; }
    if (x + 1u < air_pass.x0 + w) { dc += gasThroughFace(idx + 1u, kc, c, phi, 0.0); walls += select(0.0, 1.0, air_k[idx + 1u] <= 0.0); } else { walls += 1.0; }
    if (y > air_pass.y0) { dc += gasThroughFace(idx - res, kc, c, phi, -1.0); walls += select(0.0, 1.0, air_k[idx - res] <= 0.0); } else { walls += 1.0; }
    if (y + 1u < air_pass.y0 + air_pass.h) { dc += gasThroughFace(idx + res, kc, c, phi, 1.0); walls += select(0.0, 1.0, air_k[idx + res] <= 0.0); } else { walls += 1.0; }
    dc.w -= c.w * (air_pass.wallCooling * walls + air_pass.airCooling);
    // Miech wdmuchuje świeże powietrze: objętość fresh·dt na pole węzła dx².
    dc -= c * (fresh / (dx * dx));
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
}
