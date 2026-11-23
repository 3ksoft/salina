fn atomicAddF32(addr: ptr<storage, atomic<u32>, read_write>, val: f32) {
    var old_val = atomicLoad(addr);
    loop {
        let old_float = bitcast<f32>(old_val);
        let new_float = old_float + val;
        let new_uint  = bitcast<u32>(new_float);
        let res = atomicCompareExchangeWeak(addr, old_val, new_uint);
        if (res.exchanged) { break; }
        old_val = res.old_value;
    }
}

// Akumulatory XPBD przechowują signed fixed-point w atomic<u32>. Zwykłe atomicAdd
// zawijało się po przekroczeniu i32 (wystarczało ~2048 kontaktów po 1000 K), zamieniając
// dodatnie ciepło w wielomilionowe temperatury ujemne. CAS pozwala nasycić SUMĘ, a nie
// tylko pojedynczy wkład.
fn atomicAddFixedClamped(addr: ptr<storage, atomic<u32>, read_write>, val: f32, limit: f32) {
    let max_fixed = i32(min(max(limit, 0.0) * MPM_FP_SCALE, 2147483520.0));
    let delta_fixed = i32(clamp(round(val * MPM_FP_SCALE), -f32(max_fixed), f32(max_fixed)));
    var old_bits = atomicLoad(addr);
    loop {
        let old_fixed = bitcast<i32>(old_bits);
        let new_fixed = clamp(old_fixed + delta_fixed, -max_fixed, max_fixed);
        let res = atomicCompareExchangeWeak(addr, old_bits, bitcast<u32>(new_fixed));
        if (res.exchanged) { break; }
        old_bits = res.old_value;
    }
}

// Deterministyczna akumulacja heavy-phase P2G. Dodawanie integerów nie zależy od
// kolejności workgroupów, w przeciwieństwie do emulowanego atomic-f32 przez CAS.
fn atomicAddGridFixed(addr: ptr<storage, atomic<u32>, read_write>, val: f32) {
    atomicAdd(addr, bitcast<u32>(i32(round(val * MPM_GRID_FP_SCALE))));
}

fn loadGridFixed(addr: ptr<storage, atomic<u32>, read_write>) -> f32 {
    return f32(bitcast<i32>(atomicLoad(addr))) / MPM_GRID_FP_SCALE;
}

fn effectiveConductivity(a: f32, b: f32) -> f32 {
    let ka = max(a, 0.0);
    let kb = max(b, 0.0);
    return select(0.0, 2.0 * ka * kb / (ka + kb), ka + kb > 1e-8);
}

// Zerwana krawędź brzegu zostaje geometrią szczeliny (Physics: fractureBoundary — woda nie wchodzi w pęknięcie),
// ale tylko póki jej końce są blisko: najwyżej FRACTURE_EDGE_MAX_STRETCH długości ze spawnu. Dalej to już dwa
// odłamki, a krawędź między nimi była niewidzialną ścianą przez pół świata — dla MPM (siatka krawędzi) i brył
// (solveMeshCollisions).
const FRACTURE_EDGE_MAX_STRETCH: f32 = 1.5;
fn boundaryEdgeLive(e: DistanceConstraint, a: vec2<f32>, b: vec2<f32>) -> bool {
    if (e.broken == 0u) { return true; }
    let rest = select(e.restValue, e.originalRest, e.originalRest > 1e-6);
    return length(b - a) <= FRACTURE_EDGE_MAX_STRETCH * rest;
}

// Czy cząstka wychodzi z bryły grupy g (maska xpbd_acc.inside z resolvePenetrations: do 4 × u8,
// 0 = pusto).
fn insideGroup(mask: u32, g: u32) -> bool {
    if (g == 0u || mask == 0u) { return false; }
    return extractBits(mask, 0u, 8u) == g || extractBits(mask, 8u, 8u) == g ||
        extractBits(mask, 16u, 8u) == g || extractBits(mask, 24u, 8u) == g;
}

// Komórka Spatials.absorbed: licznik `tally` (1..ABSORB_TALLIES; 0 i większe przypinamy do
// skrajnych) przy materiale MPM `material`.
fn absorbedSlot(tally: u32, material: u32) -> u32 {
    let tallies = SPATIALS_ABSORBED_LEN / SIMULATION_MATERIALS_LEN;
    let t = min(max(tally, 1u), tallies) - 1u;
    return t * SIMULATION_MATERIALS_LEN + min(material, SIMULATION_MATERIALS_LEN - 1u);
}

// Czy maska materiałów (bity 1 << MpmType, 0 = każdy) wpuszcza materiał.
fn materialInMask(mask: u32, material: u32) -> bool {
    return mask == 0u || ((mask >> min(material, 31u)) & 1u) != 0u;
}

fn getCellIDClamp(pos: vec2<f32>) -> vec2<u32> {
    // cellSize musi być >= maksymalna odległość interakcji (radius * 2 = 1.0).
    // Dla pionowych granic świata 102.4 ([-51.2, 51.2]) ustawiamy cellSize = 1.6,
    // dzięki czemu siatka 64x64 pokrywa pionowo dokładnie cały obszar gry,
    // eliminując ciasny 'clamping' na krawędziach.
    let cellSize = 1.6; 
    let gridW = 64u; 
    let gridH = 64u;
    
    // Offset 51.2 centruje siatkę na punkcie (0.0, 0.0) układu współrzędnych świata
    let x = clamp(u32(floor((pos.x + 51.2) / cellSize)), 0u, gridW - 1u);
    let y = clamp(u32(floor((pos.y + 51.2) / cellSize)), 0u, gridH - 1u);
    return vec2<u32>(x, y);
}

// Szybki, bezstanowy hasz całkowitoliczbowy dla GPU
fn hash(x: u32) -> u32 {
    var a = x;
    a = (a ^ 61u) ^ (a >> 16u);
    a = a + (a << 3u);
    a = a ^ (a >> 4u);
    a = a * 0x27d4eb2du;
    a = a ^ (a >> 15u);
    return a;
}

// Generuje losowy wektor 2D o długości z przedziału [-1.0, 1.0]
fn rand_vec2(seed: u32) -> vec2<f32> {
    let h1 = hash(seed);
    let h2 = hash(h1);
    let r1 = f32(h1 & 0xFFFFu) / 65535.0;
    let r2 = f32(h2 & 0xFFFFu) / 65535.0;
    return vec2<f32>(r1 * 2.0 - 1.0, r2 * 2.0 - 1.0);
}

// Ułamek odległości kontaktu (½–1), na który wypchnięcie stawia cząstkę MPM od ściany, kolidera
// albo gruntu — inny dla każdej cząstki i kroku. Wypchnięcie na stałą odległość od dwóch ścian
// naraz (narożnik, dołek \/) stawiało każdą cząstkę z narożnego kwadratu w tym samym punkcie,
// a cząstek w jednym punkcie siatka już nie rozdzieli.
fn mpm_landing(p: u32, pos: vec2<f32>) -> f32 {
    let h = hash((p * 747796405u) ^ bitcast<u32>(pos.x) ^ (bitcast<u32>(pos.y) * 2654435761u));
    return 0.5 + 0.5 * f32(h >> 8u) / 16777216.0;
}

// Ciśnienie Taita fazy nie-gazowej MPM. Wspólne dla mpmP2g (stress) i mpmG2p (granica
// plastyczności sypkich zależna od docisku) — dwa osobne wzory rozjechałyby siłę i projekcję.
// Gołe liczby zamiast MpmMaterial: helpers trafia też do programów bez bindingu simulation.
fn mpm_tait_pressure(bulk: f32, gamma: f32, negScale: f32, multMax: f32, J: f32, jMin: f32, jMax: f32) -> f32 {
    let compression = pow(clamp(J, jMin, jMax), -gamma);
    var pressure = bulk * (compression - 1.0);
    if (pressure < 0.0) { pressure *= negScale; }
    return clamp(pressure, -bulk, bulk * multMax);
}

// Ściany świata widziane przez MPM. Grid zatrzymuje MPM skórką 2 komórek przed ścianą
// (mpmGridSolve), a na ten dystans skalibrowana jest kotwica gęstości wody (test 9.1 —
// skórka 1 komórki psuła prądy przyścienne). Zamiast ruszać kalibrację, cały układ
// (skórka, clamp cząstek, kotwica, tarcie) liczy się od płaszczyzny odsuniętej o 1.5 komórki
// NA ZEWNĄTRZ: MPM zatrzymuje się ~0.5 komórki od widocznej ściany, a nie 2 komórki przed
// nią (niewidzialna półka nad podłogą). XPBD dalej zderza się z prawdziwą ścianą.
fn mpm_wall_bounds(wb: vec4<f32>, dx: f32) -> vec4<f32> {
    let e = MPM_WALL_OUTSET_CELLS * dx;
    return wb + vec4<f32>(-e, -e, e, e);
}

// Serwo prędkości strefy field=drive (zmiana prędkości na substep). Wołający sprawdza kształt
// i objectId — tu tylko prawo sterowania. Wykładnicze dążenie jest stabilne dla każdego
// driveGain·dt (nigdy nie przestrzeli celu), limit ogranicza przyspieszenie.
fn driveDeltaV(vel: vec2<f32>, f: Force, dt: f32) -> vec2<f32> {
    let k = 1.0 - exp(-max(f.driveGain, 0.0) * dt);
    var dv = (f.force - vel) * k;
    if (f.driveMaxAccel > 0.0) {
        let lim = f.driveMaxAccel * dt;
        let l = length(dv);
        if (l > lim) { dv = dv * (lim / l); }
    }
    return dv;
}

fn applyForceField(pos: vec2<f32>, f: Force) -> vec2<f32> {
    let state = unpack_words_to_simulation_state(state_raw);
    // drive i spin potrzebują prędkości cząstki (spin też środka bryły) — obsługuje je wołający.
    if (f.field == ForceField_drive || f.field == ForceField_spin) { return vec2<f32>(0.0); }
    let f_len = length(f.force);
    if (f_len < 1e-5) { return vec2<f32>(0.0); }

    // Bramka kształtu przez wspólny SDF — force respektuje box/circle/ellipse/rhombus + rotację.
    if (!sdfInside(pos, f.pos, f.rotation, f.shape, f.size)) { return vec2<f32>(0.0); }

    // Vortex: styczny wir wokół środka strefy. |force| = przyspieszenie styczne; znak
    // accelerationX wybiera skrętność (>=0 → CCW, <0 → CW). Składowa dośrodkowa (0.3·mag)
    // trzyma cząstki na orbicie zamiast wyrzucać spiralą na zewnątrz. Ramp r/(r+0.5)
    // wygasza siłę przy osi (bez osobliwości kierunku w r=0).
    if (f.field == ForceField_vortex) {
        let delta = pos - f.pos;
        let r = length(delta);
        if (r < 1e-4) { return vec2<f32>(0.0); }
        let radial = delta / r;
        let spin = select(-1.0, 1.0, f.force.x >= 0.0);
        let tangent = vec2<f32>(-radial.y, radial.x) * spin;
        let ramp = r / (r + 0.5);
        return (tangent - radial * 0.3) * (f_len * ramp * state.dt);
    }

    // Radial (odkurzacz/magnes): siła dośrodkowa ku środkowi strefy. |force| = przyspieszenie,
    // znak accelerationX: >=0 ssie do środka, <0 odpycha. Falloff liniowy do krawędzi strefy
    // (0.35 na brzegu — zasięg wciąż ciągnie), ramp przy osi jak w vortex (bez osobliwości).
    if (f.field == ForceField_radial) {
        let delta = f.pos - pos;
        let r = length(delta);
        if (r < 1e-4) { return vec2<f32>(0.0); }
        let dir = delta / r;
        let sgn = select(-1.0, 1.0, f.force.x >= 0.0);
        let R = max(f.size.x, 1e-3);
        let fade = clamp(1.0 - r / R, 0.0, 1.0);
        let ramp = r / (r + 0.5);
        return dir * (sgn * f_len * (0.35 + 0.65 * fade) * ramp * state.dt);
    }

    // Cone (fan): f.pos = apex wentylatora (start strzałki w edytorze), f.force = kierunek
    // + siła nadmuchu, f.size.x = zasięg (loader koduje SDF circle(range) wokół apexu — bramka
    // wyżej ucina poza zasięgiem). Strumień rozchodzi się promieniście od apexu (stożek):
    // najmocniej na osi (cos² kąta), słabnie z odległością (podłoga 0.35 — koniec zasięgu
    // wciąż dmucha). Cząstki z boku są rozpychane na zewnątrz, jak przy prawdziwym wentylatorze.
    if (f.field == ForceField_cone) {
        let dir = f.force / f_len;
        let delta = pos - f.pos;
        let d = length(delta);
        if (d < 1e-4) { return dir * (f_len * state.dt); }
        let rdir = delta / d;
        let along = dot(rdir, dir);
        if (along <= 0.0) { return vec2<f32>(0.0); }
        let angular = along * along;
        let fade = clamp(1.0 - d / max(f.size.x, 1e-3), 0.0, 1.0);
        return rdir * (f_len * angular * (0.35 + 0.65 * fade) * state.dt);
    }

    // force/gravity: jednorodny wektor w strefie.
    let dir = f.force / f_len;
    return dir * (f_len * state.dt);
}
