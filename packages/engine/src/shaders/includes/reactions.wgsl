fn reactions_hash(x: u32) -> u32 {
    var a = x;
    a = (a ^ 61u) ^ (a >> 16u);
    a = a + (a << 3u);
    a = a ^ (a >> 4u);
    a = a * 0x27d4eb2du;
    a = a ^ (a >> 15u);
    return a;
}

// Z numerem kroku (state.tick): cząstka stojąca w miejscu z tą samą temperaturą (leżące trociny,
// płonące na stałych 700°) losowała inaczej co krok tylko dzięki niemu. W obrębie kroku podkroki
// losują to samo.
fn get_reaction_rand(pos: vec2<f32>, temp: f32) -> f32 {
    let tick = unpack_words_to_simulation_state(state_raw).tick;
    let seed = bitcast<u32>(pos.x * 1000.0) ^ bitcast<u32>(pos.y * 1000.0) ^ bitcast<u32>(temp) ^ (tick * 0x9E3779B9u);
    return f32(reactions_hash(seed) & 0xFFFFu) / 65535.0;
}

// Ziarno spalone w gaz i para skroplona w wodę dostają promień cząstki płynu (mpmFluidRadius; 0 = bez zmian).
// Bez tego produkt zostawał z promieniem ziarna (trociny 1.4 × mpmGrainSpacing), a woda ze skroplonej pary
// z trocin była ~3× większa niż z rozlewu.
// Ustawia ją handle_thermodynamics_and_reactions (argument fluid_radius) — include bez wiązania simulation.
var<private> reaction_fluid_radius: f32 = 0.0;

fn take_fluid_radius(pt: ptr<function, MpmParticle>) {
    if (reaction_fluid_radius > 0.0) { (*pt).radius = reaction_fluid_radius; }
}

// Płonący olej grzeje się co najmniej do tej temperatury (°C): świeci, zapala sąsiadów, gotuje wodę.
const OIL_FLAME_TEMP: f32 = 700.0;

// Spalanie metanu. Zwraca masę cząstki, gdy spłonęła (zdarzenie spalania), inaczej 0.
fn react_methane_combustion(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    max_neighbor_temp: f32,
    burn_rate: f32,
    steam_max: f32
) -> f32 {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 537.0 || max_neighbor_temp >= 450.0;
    let has_oxygen = local_oxygen_density > 0.0;

    if (is_hot_enough && has_oxygen) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let burn_modifier = clamp(o2_fuel_ratio / 2.0, 0.15, 1.5);
        // Konwersja zachowuje masę cząstki. Poprzedni model powoli odejmował masę przez wiele
        // sekund i tworzył produkt dopiero z resztki <0.005, więc płomień wizualnie stał w miejscu.
        let reaction_chance = clamp(1.6 * burn_modifier * burn_rate * state.dt, 0.0, 0.35);
        let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
        if (rand_val < reaction_chance) {
            let p_complete_combustion = clamp(o2_fuel_ratio / 2.0, 0.1, steam_max);
            let product_rand = get_reaction_rand((*pt).pos.yx, (*pt).temp + 17.0);
            if (product_rand < p_complete_combustion) {
                (*pt).material = GasType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp = max((*pt).temp + 650.0, 900.0);
            return (*pt).mass;
        }
    }
    return 0.0;
}

// Płonący olej (i trociny — z własnym, wolniejszym burn_rate): gorący (sam albo sąsiad > 250°) przy
// tlenie — z cząstek albo z powietrza na wierzchu plamy. Grzeje się do płomienia i z szansą
// 0.25·burn_rate na sekundę spala się cały:
// zwykle w dym (co), czasem w parę. Zwraca masę spalonej cząstki albo 0. Dawniej cząstka traciła
// 6% masy na sekundę i stawała się gazem dopiero przy masie 0.005 — próg bezwzględny, więc drobne
// cząstki spalały się od razu, a grube kilkanaście sekund.
fn react_oil_combustion(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    max_neighbor_temp: f32,
    burn_rate: f32
) -> f32 {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 250.0 || max_neighbor_temp > 250.0;
    let has_oxygen = local_oxygen_density > 0.01;
    if (!is_hot_enough || !has_oxygen) { return 0.0; }

    (*pt).temp = max((*pt).temp, OIL_FLAME_TEMP);
    let reaction_chance = clamp(0.25 * burn_rate * state.dt, 0.0, 0.35);
    if (get_reaction_rand((*pt).pos, (*pt).temp) >= reaction_chance) { return 0.0; }
    let product_rand = get_reaction_rand((*pt).pos.yx, (*pt).temp + 23.0);
    if (product_rand < 0.1) {
        (*pt).material = MpmType_steam;
    } else {
        (*pt).material = MpmType_co;
    }
    (*pt).temp += 80.0;
    take_fluid_radius(pt);
    // Gaz zaczyna bez ciśnienia cieczy i bez jej pola afinicznego (jak kropla przy skraplaniu);
    // trociny (sypkie) — też bez odkształcenia F.
    (*pt).J = 1.0;
    (*pt).C0 = vec2<f32>(0.0);
    (*pt).C1 = vec2<f32>(0.0);
    (*pt).F0 = vec2<f32>(1.0, 0.0);
    (*pt).F1 = vec2<f32>(0.0, 1.0);
    return (*pt).mass;
}

fn react_oxygen_consumption(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    max_neighbor_temp: f32,
    burn_rate: f32
) {
    let state = unpack_words_to_simulation_state(state_raw);
    let is_hot_enough = (*pt).temp >= 450.0 || max_neighbor_temp >= 450.0;
    let has_fuel = local_methane_density > 0.0;

    if (is_hot_enough && has_fuel) {
        let o2_fuel_ratio = local_oxygen_density / (local_methane_density + 1e-5);
        let consumption_modifier = clamp(2.0 / (o2_fuel_ratio + 1e-5), 0.2, 1.8);
        // O2 zużywa się około dwa razy szybciej niż CH4 (stosunek stechiometryczny 2:1),
        // również przez konwersję całej cząstki bez kasowania masy układu.
        let reaction_chance = clamp(3.2 * consumption_modifier * burn_rate * state.dt, 0.0, 0.45);
        let rand_val = get_reaction_rand((*pt).pos, (*pt).temp);
        if (rand_val < reaction_chance) {
            let p_steam = clamp(o2_fuel_ratio / 2.0, 0.15, 0.85);
            let product_rand = get_reaction_rand((*pt).pos.yx, (*pt).temp + 31.0);
            if (product_rand < p_steam) {
                (*pt).material = GasType_steam;
            } else {
                (*pt).material = MpmType_co;
            }
            (*pt).temp = max((*pt).temp + 300.0, 700.0);
        }
    }
}

// Wrzenie od 100°. Bez ciepła parowania (boil_span = 0) od razu para. Z nim (boil_span = L / cp —
// °C nadwyżki ponad 100 na całą przemianę) wrząca woda trzyma 100°, a w parę zamienia się z szansą
// (T − 100) / boil_span: nadwyżka ciepła z otoczenia idzie w parowanie, więc woda w ogniu długo
// trzyma węzeł przy 100° i paruje stopniowo.
// Solanka wrze tak samo, tylko zostaje z niej sypka sól (vaporize).
fn react_evaporation(pt: ptr<function, MpmParticle>, boil_span: f32, grain: vec2<f32>) {
    if ((*pt).temp < 100.0) { return; }
    if (boil_span <= 0.0) {
        vaporize(pt, grain);
        (*pt).temp -= 15.0;
        return;
    }
    let chance = ((*pt).temp - 100.0) / boil_span;
    let boil = get_reaction_rand((*pt).pos, (*pt).temp) < chance;
    (*pt).temp = 100.0;
    if (boil) { vaporize(pt, grain); }
}

// Cząstka paruje (z wierzchu tafli albo wrzeniem): woda w parę, solanka w ziarno sypkiej soli (masa i promień
// `grain` — x, y — jak z rozpadu XPBD, brine_grain w G2P); woda z solanki znika bez pary, a pozostałe ziarna
// (mpmBrineGrains − 1) dosypuje Physics ze zdarzenia, które zapisuje G2P. Zaczyna bez ciśnienia cieczy i jej
// pola afinicznego, ziarno bez odkształcenia F. true — wyszła para.
fn vaporize(pt: ptr<function, MpmParticle>, grain: vec2<f32>) -> bool {
    let residue = (*pt).material == MpmType_brine;
    if (residue) {
        (*pt).mass = grain.x;
        (*pt).radius = grain.y;
    }
    (*pt).material = select(GasType_steam, MpmType_saltgrain, residue);
    (*pt).solidFraction = 0.0;
    (*pt).J = 1.0;
    (*pt).C0 = vec2<f32>(0.0);
    (*pt).C1 = vec2<f32>(0.0);
    (*pt).F0 = vec2<f32>(1.0, 0.0);
    (*pt).F1 = vec2<f32>(0.0, 1.0);
    return !residue;
}

fn react_condensation(
    pt: ptr<function, MpmParticle>,
    local_steam_density: f32
) {
    let Tc = clamp((*pt).temp, -50.0, 300.0);
    let P_sat = 0.61078 * exp((17.27 * Tc) / (Tc + 237.3));
    let P_v = local_steam_density * 100.0;

    if (P_v > P_sat) {
        (*pt).material = MpmType_water;
        (*pt).solidFraction = 0.0;
        take_fluid_radius(pt);
        (*pt).temp += 10.0;
        // Kropla zaczyna bez ciśnienia i bez afinicznego pola prędkości gazu (rozprężanie pary).
        // Dawne J = 0.8 to 20% ściśnięcia wody — przy gamma 7 ciśnienie ~3.8·bulk wybijało świeżą
        // kroplę i wodę wokół z prędkością 10–90 wu/s (test 2.22).
        (*pt).J = 1.0;
        (*pt).C0 = vec2<f32>(0.0);
        (*pt).C1 = vec2<f32>(0.0);
    }
}

// Czarny proch: utleniacz ma w sobie — płonie bez tlenu (zasypany też), od 250° (sam albo sąsiad), w ułamku
// sekundy (GUNPOWDER_BURN × mpmBurnRate na sekundę): ziarno w dym (co) w temperaturze wybuchu, gorący gaz
// rozpycha kupkę i zapala sąsiednie ziarna w następnym kroku. Zwraca masę spalonego ziarna albo 0.
const GUNPOWDER_BURN: f32 = 40.0;
// Plastikowy złom płonie jak trociny, tylko wolniej (× mpmSplinterBurnRate) i zawsze w dym.
const SCRAP_BURN: f32 = 0.5;

fn react_gunpowder(pt: ptr<function, MpmParticle>, max_neighbor_temp: f32, burn_rate: f32) -> f32 {
    let state = unpack_words_to_simulation_state(state_raw);
    if ((*pt).temp < 250.0 && max_neighbor_temp <= 250.0) { return 0.0; }
    (*pt).temp = max((*pt).temp, 600.0);
    let reaction_chance = clamp(GUNPOWDER_BURN * burn_rate * state.dt, 0.0, 0.6);
    if (get_reaction_rand((*pt).pos, (*pt).temp) >= reaction_chance) { return 0.0; }
    (*pt).material = MpmType_co;
    (*pt).temp = max((*pt).temp + 900.0, 1500.0);
    take_fluid_radius(pt);
    (*pt).J = 1.0;
    (*pt).C0 = vec2<f32>(0.0);
    (*pt).C1 = vec2<f32>(0.0);
    (*pt).F0 = vec2<f32>(1.0, 0.0);
    (*pt).F1 = vec2<f32>(0.0, 1.0);
    return (*pt).mass;
}

// `air` — tlen z powietrza dla tej cząstki (mpmAmbientAir × dostęp do powietrza, liczy G2P), dodawany
// do tlenu z cząstek; `burn_rate` — mpmBurnRate (metan, tlen), `oil_burn_rate` — mpmOilBurnRate,
// `splinter_burn_rate` — mpmSplinterBurnRate, `methane_steam_max` — mpmMethaneSteamMax, `boil_span` —
// ciepło parowania wody w °C nadwyżki (mpmBoilHeat / cp; 0 = od razu para), `brine_grain` — masa i promień
// ziarna soli z odparowanej solanki (vaporize). `fluid_radius` — mpmFluidRadius (take_fluid_radius).
// Zwraca masę paliwa, które właśnie spłonęło do końca (metan, olej, trociny), inaczej 0 — G2P zapisuje
// z tego zdarzenie spalania.
fn handle_thermodynamics_and_reactions(
    pt: ptr<function, MpmParticle>,
    local_oxygen_density: f32,
    local_methane_density: f32,
    local_steam_density: f32,
    max_neighbor_temp: f32,
    air: f32,
    burn_rate: f32,
    oil_burn_rate: f32,
    splinter_burn_rate: f32,
    methane_steam_max: f32,
    boil_span: f32,
    brine_grain: vec2<f32>,
    fluid_radius: f32,
    grid_idx: i32
) -> f32 {
    reaction_fluid_radius = fluid_radius;
    let old_material = (*pt).material;
    let oxygen = local_oxygen_density + air;

    if (old_material == MpmType_methane) {
        return react_methane_combustion(pt, oxygen, local_methane_density, max_neighbor_temp, burn_rate, methane_steam_max);
    } else if (old_material == MpmType_oil) {
        return react_oil_combustion(pt, oxygen, max_neighbor_temp, oil_burn_rate);
    } else if (old_material == MpmType_splinter) {
        // Trociny płoną jak olej (żar, ten sam dym), tylko wolniej — własne tempo.
        return react_oil_combustion(pt, oxygen, max_neighbor_temp, splinter_burn_rate);
    } else if (old_material == MpmType_scrap) {
        let burnt = react_oil_combustion(pt, oxygen, max_neighbor_temp, splinter_burn_rate * SCRAP_BURN);
        if (burnt > 0.0) { (*pt).material = MpmType_co; }
        return burnt;
    } else if (old_material == MpmType_crumbs) {
        // Okruszki płoną jak trociny (to samo tempo i dym).
        return react_oil_combustion(pt, oxygen, max_neighbor_temp, splinter_burn_rate);
    } else if (old_material == MpmType_gunpowder) {
        return react_gunpowder(pt, max_neighbor_temp, burn_rate);
    } else if (old_material == MpmType_oxygen) {
        react_oxygen_consumption(pt, local_oxygen_density, local_methane_density, max_neighbor_temp, burn_rate);
    } else if (old_material == MpmType_water || old_material == MpmType_brine) {
        react_evaporation(pt, boil_span, brine_grain);
    } else if (old_material == GasType_steam) {
        react_condensation(pt, local_steam_density);
    }
    return 0.0;
}
