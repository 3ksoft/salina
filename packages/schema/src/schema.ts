import { wgsl, scope } from "@schema-pop/schema";

import { $materials } from "./materials";
import { ENGINE } from "./engine";
import { SHADER_IO } from "./shaderIo";

export { ENGINE } from "./engine";

export const $ = scope({
  ...wgsl.import(),
  ...SHADER_IO,
  ...$materials.export(),

  MpmGridNode: {
    // Trzy fazy, każda z własnym pędem: ciecz, sypkie (ziarna), gaz. Sumy z P2G są w stałym przecinku
    // (deterministycznie, constants.wgsl): masy, pędy i wagi MPM_GRID_FP_SCALE, energia cieplna `temp`
    // MPM_HEAT_FP_SCALE względem MPM_HEAT_REF_TEMP. Grid solve zapisuje pędy po rozwiązaniu jako f32 (bitcast),
    // `temp_next`, `temp_max` i pole powietrza też są f32.
    fluid_mass: "au32",
    fluid_velX: "au32",
    fluid_velY: "au32",
    grain_mass: "au32",
    grain_velX: "au32",
    grain_velY: "au32",
    // Objętość szkieletu ziaren jako ułamek pola komórki, Σ w·(m/ρ)·(1 − porowatość)/dx² (stały przecinek).
    // Z niego liczy się miejsce w porach dla cieczy.
    grain_solid: "au32",
    gas_mass: "au32",
    gas_velX: "au32",
    gas_velY: "au32",
    temp: "au32",
    temp_next: "au32",
    heat_capacity: "au32",
    steam: "au32",
    oxygen: "au32",
    methane: "au32",
    co: "au32",
    // Masa wody w węźle — mokre paliwo nie płonie (mpmQuenchWater).
    water: "au32",
    // Ziarna sypkiej soli i cząstki wody przy węźle — suma wag P2G (liczba, nie masa): rozpuszczanie
    // (mpmDissolveRate) liczy pary sąsiadów woda–ziarno.
    saltgrain: "au32",
    water_n: "au32",
    // Cząstki kwasu i sypkich (gruzu) przy węźle — suma wag P2G, jak saltgrain/water_n: kwas żre gruz
    // (mpmAcidRate) na parę sąsiadów kwas–ziarno.
    acid: "au32",
    debris: "au32",
    // Związane cząstki (MpmParticle.stuck) przy węźle — suma wag P2G: lepkie (MpmMaterial.sticky) przy
    // związanych wiąże się samo (mpmStickNeighbors) — pianka narasta od ściany.
    stuck: "au32",
    // Temperatura najgorętszej cząstki przy węźle (f32 przez bitcast, atomicMax — dodatnie f32
    // rosną jak u32). Pisze ją P2G tylko od gorących cząstek i tylko do najbliższego węzła; reakcje
    // zapalają od niej sąsiadów. Średnia `temp` rozmywała jedną gorącą cząstkę wśród zimnych
    // i płomień nie szedł przez gęstą chmurę metanu.
    temp_max: "au32",
    // Pole powietrza w węźle dla MPM (Physics.air, airGas pisze raz na krok; mpmClearGrid ich nie czyści):
    // prędkość powietrza (f32 przez bitcast) i przewodność węzła (0 — ściana, niebo albo poza polem: gaz MPM bez
    // oporu powietrza), zużyte powietrze + 1 (0 — poza polem, świeże). Dla zamkniętego węzła (ciecz, sypkie)
    // zużycie najgorszego otwartego sąsiada — wierzch plamy oleju oddycha powietrzem nad nią.
    air_velX: "au32",
    air_velY: "au32",
    air_k: "au32",
    air_stale: "au32",
    // Liczniki od G2P do airPrepare (stały przecinek MPM_GRID_FP_SCALE): masa spalonego paliwa i rozwianego dymu
    // od ostatniego kroku pola. airPrepare zamienia je na stężenia i zeruje.
    air_burn: "au32",
    air_smoke: "au32",
  },

  none: {
    kind: "'none'",
  },

  AtomicVec2i: {
    x: "au32",
    y: "au32",
  },

  SdfShape: "'circle' | 'box' | 'rounded_box' | 'ellipse' | 'rhombus'",
  Sdf: {
    shape: "SdfShape",
    size: ["vec4f", "=", () => [1, 1, 0, 0]],
  },

  Particle: {
    kind: "'particle'",
    pos: ["vec2f", "=", () => [0, 0]],
    prevPos: ["vec2f", "=", () => [0, 0]],
    mass: "f32 = 0.125",
    friction: "f32",
    radius: "f32",
    isStatic: "boolean = false",
    material: "SolidType",
    objectId: "u8",
    collisionGroupId: "u8",
    wetness: "u8 = 0",
    // Korozja od kwasu (0..255, XpbdMaterial.acidRate). Nazwa historyczna — pole było martwe, a gry tworzą
    // cząstki z `salinity: 0`, więc zmiana nazwy albo nowe pole psułyby je wszystkie. Osłabia więzy cząstki,
    // przy 255 wszystkie jej więzy odległości pękają (solveConstraints); renderer barwi ją jak uszkodzenie.
    salinity: "u8 = 0",
    // damage: akumulator uszkodzeń brittle-fracture (0..255 → 0..1). Pęknięty constraint
    // deponuje tu damagePropagation materiału; sąsiednie constrainty obniżają próg pęknięcia
    // proporcjonalnie → pęknięcie propaguje (szkło kaskaduje, guma nie). Dawniej `porosity` (martwe).
    damage: "u8 = 0",
    // Indeks węzła w topologii obiektu (x). Dla lin sekwencyjny (0,1,2,…) → self-collision
    // wyklucza sąsiednie węzły po |Δ| w solveMeshCollisions. Mesh: jednolite 0 → brak self-collision.
    // Dawniej `uv` (nieużywane w symulacji; render używa własnego UV rogu quada).
    topoIndex: ["vec2f", "=", () => [0, 0]],
    // Trwałe pochodzenie/topologia cząstki. Musi przeżyć GPU vertex rewrite;
    // bit 0 oznacza cząstkę należącą do triangulowanego mesha.
    flags: "u32 = 0",
    temp: `f32 = 20`,
  },

  // --- Constraints ---\n
  "#BaseConstraint": {
    idxA: "u32",
    broken: "boolean = false",
    compliance: "f32 = 0.00001",
    // Akumulator XPBD λ w ramach substepu: Δλ = (−C − α̃λ)/(Σw∇C² + α̃), λ += Δλ.
    // Reset per substep w countConstraintRefs. Bez akumulacji sztywność zależała od
    // liczby iteracji (każda dosypywała pełną korektę) — compliance nie miało semantyki.
    lambda: "f32 = 0",
  },

  "#PairConstraint": {
    "...": "BaseConstraint",
    idxB: "u32",
    restValue: "f32 = 0",
    originalRest: "f32 = 0",
    breakThreshold: "f32 = 0",
    // Ciągły stan fracture 0..1. Narasta od utrzymującego się przeciążenia i może się
    // regenerować poniżej progu; dzięki temu pojedynczy pik solvera nie zrywa więzu.
    damage: "f32 = 0",
  },

  "#TriConstraint": {
    "...": "PairConstraint",
    idxC: "u32",
  },

  DistanceConstraint: {
    "...": "PairConstraint",
    isBoundary: "boolean = false",
    // Wyłącza kontakt MPM bez wyłączania mechaniki więzu ani kolizji XPBD↔XPBD.
    collidesWithMpm: "boolean = true",
    // Odcinek otwartego łańcucha. Solver kolizji używa tej flagi do odfiltrowania kontaktu
    // końcowego segmentu z bryłą mocowania bez wyłączania kolizji całych grup.
    isRope: "boolean = false",
    // Krawędź jednostronna (tylko z isBoundary): bryła leży po LEWEJ stronie kierunku A→B
    // (obwód CCW, y w górę), zewnątrz jest po prawej. Kolizja wypycha na zewnątrz także cząstki,
    // które w tym substepie przeszły za krawędź albo siedzą płytko za nią — dwustronna krawędź
    // wypycha od najbliższego punktu, więc cząstkę, która przeskoczyła, wciska głębiej w bryłę
    // (napięta lina przeciągana przez narożnik pustego obwodu terenu).
    oneSided: "boolean = false",
    // Strona bryły względem kierunku A→B (tylko z isBoundary): 0 = nieznana (lina, pęknięcie,
    // brzeg bez trójkątów), 1 = bryła po LEWEJ (obwód CCW, y w górę), 2 = po PRAWEJ. Spawn
    // meshu wylicza ją z trójkątów, updateMeshBoundaries z żywego trójkąta nowego brzegu; brzeg
    // bez trójkątów (np. kontur terenu) może ją podać sam. resolvePenetrations wypycha z bryły
    // tylko przez krawędzie o znanej stronie.
    solidSide: "u8 = 0",
    // Złącze: końce celowo w różnych komponentach ścianek (szpilka ragdolla między częściami jednego obiektu).
    // Rozszczepianie wierzchołków zostawia je na ich indeksach. Bez flagi więz spoza krawędzi ścianek, którego
    // końce leżą w różnych komponentach, to przekątna przez pęknięcie i pęka. Więzy między obiektami są
    // traktowane jak złącza i bez niej. u8, bo boolean zająłby całe słowo i powiększył unię.
    isJoint: "u8 = 0",
    // Luz: dopuszczalny zakres długości jako wielokrotność restValue. 0 = brak granicy z tej
    // strony; oba 0 = zwykły więz dwustronny. Lina to maxRatio = 1: nie rozciąga się, ale
    // może zwisać. Wewnątrz zakresu solver nie koryguje i zeruje λ.
    minRatio: "f32 = 0",
    maxRatio: "f32 = 0",
    // Tłumienie XPBD (Macklin 2016, γ = α·damping/dt): siła tłumienia damping × względna prędkość końców wzdłuż
    // więzu. Gasi drgania podatnego więzu (sprężyna bez końca bujająca bryłą), nie hamuje ruchu bryły jako całości
    // ani obrotu. Przy compliance 0 nie działa (γ = 0). Mieści się w unii więzów (rozmiar bez zmian).
    damping: "f32 = 0",
    kind: "'distance_constraint'",
  },

  BendingConstraint: {
    "...": "TriConstraint",
    kind: "'bending_constraint'",
  },

  AreaConstraint: {
    "...": "TriConstraint",
    kind: "'area_constraint'",
  },

  AnchorConstraint: {
    "...": "BaseConstraint",
    kind: "'anchor_constraint'",
    pos: ["vec2f", "=", () => [0, 0]],
    // Limit impulsu (siła; λ ma jednostkę siła·dt²): palec ciągnący ciężkie ciało ślizga się
    // zamiast je teleportować. 0 = bez limitu.
    maxForce: "f32 = 0",
    // Tłumienie XPBD (Macklin 2016, γ = α·damping/dt): siła tłumienia damping × prędkość cząstki
    // WZGLĘDEM celu (vel — prędkość punktu pos, którą podaje gra) wzdłuż ramienia. Podatna kotwica
    // bez tłumienia to sprężyna bez końca bujająca ciałem; ruch celu nie jest hamowany. Przy
    // compliance 0 nie działa (γ = 0).
    damping: "f32 = 0",
    vel: ["vec2f", "=", () => [0, 0]],
  },

  // Staw A → B (wierzchołek) → C. Kąt liczony tym samym atan2 co bending; restValue to
  // spoczynkowy kąt i zarazem CEL motoru. minAngle/maxAngle to dopuszczalne wychylenie od
  // restValue (limit jednostronny do bliższej granicy). Nie dziedziczy po PairConstraint:
  // staw się nie kruszy — kruszą się kości (distance) obok.
  AngleConstraint: {
    "...": "BaseConstraint",
    kind: "'angle_constraint'",
    idxB: "u32",
    idxC: "u32",
    restValue: "f32 = 0",
    originalRest: "f32 = 0",
    minAngle: "f32 = -3.14159265",
    maxAngle: "f32 = 3.14159265",
    // Napęd do restValue: 0 = staw bierny. |λ motoru| ≤ motorTorque·dt² (moment, nie siła —
    // gradient kąta ma jednostkę 1/długość). Własna, celowo miękka podatność: sztywny napęd
    // skokowo przestawia staw, a Verlet czyta ten skok jako prędkość.
    motorTorque: "f32 = 0",
    motorCompliance: "f32 = 0.002",
    motorLambda: "f32 = 0",
    // Kąt kierunku B→C względem osi x świata zamiast stawu A→B→C (A nieużywane — idxA = idxB).
    // Gradient działa tylko na B i C jako para sił: obraca bryłę bez ciągnięcia jej w bok (chwyt,
    // obrót trzymanego przedmiotu). restValue, minAngle, maxAngle — kąty świata.
    worldAxis: "boolean = false",
    // Tłumienie silnika (moment na rad/s, γ = motorCompliance·motorDamping/dt) prędkości kątowej
    // względem celu obracanego z motorRate rad/s (gra obraca cel — obrót nie jest hamowany).
    motorDamping: "f32 = 0",
    motorRate: "f32 = 0",
    // Jak DistanceConstraint.isJoint: staw między komponentami jednego obiektu (ragdoll) przeżywa rozszczepianie.
    isJoint: "u8 = 0",
    // 1 = silnik obrotowy (koło, wiatrak): GPU co podkrok przesuwa cel (restValue) o motorRate·dt
    // od RZECZYWISTEGO kąta stawu, z wyprzedzeniem ≤ π/2. Gra ustawia tylko motorRate i motorTorque;
    // zablokowany silnik pcha z momentem ≤ motorTorque, zamiast nawinąć cel za ±π i zawrócić.
    // Limity minAngle/maxAngle liczą się od restValue, więc jadą z celem — limit obrotu daje
    // osobny staw. Zapis całego rekordu z CPU nadpisuje restValue starą kopią (szarpnięcie
    // wstecz ≤ π/2) — pisz tylko pola silnika.
    motorSpin: "u8 = 0",
  },

  Constraint:
    "none | DistanceConstraint | BendingConstraint | AreaConstraint | AnchorConstraint | AngleConstraint",

  Absorber: {
    "...": "Sdf",
    kind: "'absorber'",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    // Tylko cząstki MPM tych materiałów: maska bitów 1 << MpmType, 0 = każdy (jak Force i Transfer).
    filterMaterials: "u32 = 0",
    enabled: "boolean = true",
    // 0 = nie liczy. k > 0 (do ENGINE.ABSORB_TALLIES): każda skasowana cząstka MPM dolicza się do
    // licznika k−1 przy swoim materiale (Spatials.absorbed), który oddaje AbsorbSensor o tym samym
    // `tally` — np. pojemnik, który wie, ile czego wessał, i wylewa dokładnie to samo.
    tally: "u32 = 0",
  },

  Emitter: {
    material: "MpmType",
    rate: "f32 = 30",
    radius: "f32 = 1",
    velocity: ["vec2f", "=", () => [0, 0]],
    temp: `f32 = 20`,
    enabled: "boolean = true",
  },

  Heater: {
    "...": "Sdf",
    kind: "'heater'",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    targetTemp: "f32 = 100",
    power: "f32 = 5",
    affectMpm: "boolean=true",
    affectXpbd: "boolean=true",
    enabled: "boolean = true",
  },

  // Semantyka pola siłowego (applyForceField): force/gravity = jednorodny wektor w strefie
  // (gravity różni się tylko konwencją buoyancy po stronie GUI), cone = wentylator (nadmuch
  // stożkowy z apexu na tylnej krawędzi strefy, cos² na boki + falloff z odległością),
  // vortex = styczny wir wokół środka strefy.
  // radial: siła dośrodkowa ku środkowi strefy (odkurzacz/magnes); znak accelerationX
  // wybiera ssanie (+) vs odpychanie (−). Dodane 2026-07-21 pod vacuum w toy.
  // drive: serwo prędkości — `force` to prędkość DOCELOWA (wu/s), nie przyspieszenie. Liczone per
  // cząstka na GPU z jej bieżącej prędkości, więc nadaje się do sterowania postacią: regulator
  // na CPU widzi stan z opóźnieniem readbacku (pod obciążeniem GPU nawet kilkadziesiąt kroków)
  // i przy takim opóźnieniu wpada w oscylacje. Tempo: driveGain, limit: driveMaxAccel.
  // spin: serwo OBROTU obiektu (tylko strefa przypięta, objectId > 0) wokół jego środka masy —
  // `force.x` to docelowa prędkość kątowa (rad/s, + = przeciwnie do zegara). Prędkość styczna
  // cząstki względem środka dąży do ω·r (driveGain, driveMaxAccel), bez siły wypadkowej — silnik
  // koła: kręci bryłą, a tarcie o podłoże ją toczy. Środek liczy accumulateGroupMotion.
  ForceField: "'cone' | 'drive' | 'force' | 'gravity' | 'radial' | 'spin' | 'vortex'",

  Force: {
    "...": "Sdf",
    kind: "'force'",
    field: "ForceField",
    affectMpm: "boolean=true",
    affectXpbd: "boolean=true",
    buoyancy: "boolean=false",
    rotation: "f32 = 0",
    pos: ["vec2f", "=", () => [0, 0]],
    force: ["vec2f", "=", () => [0, 0]],
    enabled: "boolean = true",
    // 0 = wszystkie cząstki XPBD w kształcie strefy; >0 = tylko cząstki obiektu o tym objectId
    // (strefa „przypięta" do obiektu: postać, silnik rakiety — nie rusza podłoża pod nim).
    // MPM nie ma objectId, więc strefa z objectId > 0 go pomija.
    objectId: "u32 = 0",
    // Tylko field=drive i spin: Δv = (v_cel − v)·(1 − e^(−driveGain·dt)) na substep (1/s),
    // |Δv| ≤ driveMaxAccel·dt (wu/s², 0 = bez limitu; przy spin — styczne przyspieszenie cząstki).
    driveGain: "f32 = 0",
    driveMaxAccel: "f32 = 0",
    // Tylko cząstki MPM tych materiałów: maska bitów 1 << MpmType, 0 = każdy — np. ssanie węża
    // tylko wody (żwiru nie ciągnie) albo pług tylko dla sypkich.
    filterMaterials: "u32 = 0",
    // Rwanie materiału (0..2, tylko z affectXpbd): próg wydłużenia to (1 − tear·fade) normalnego progu.
    // Gdy tear·fade ≥ 1, łamliwy więz odległości pęka bez wydłużenia. Fade spada liniowo od 1 w środku
    // do 0 przy brzegu (promień: size.x, box/elipsa: większy z size.x, size.y).
    tear: "f32 = 0",
  },

  MeshFace: {
    idxA: "u32",
    idxB: "u32",
    idxC: "u32",
    objectId: "u32",
    alive: "boolean = true",
    // Pole trójkąta przy spawnie (wu², bez znaku). Physics.fractureGrains sypie z niego MPM zamiast z pola
    // w chwili śmierci — rozciągnięta ścianka dawała tyle razy więcej masy, ile razy urosła. 0 = spawn liczy je
    // z położeń wierzchołków.
    restArea: "f32 = 0",
    // Krawędzie, które pękły (bity 0–2: AB, BC, CA) — markDeadFaces dopisuje każde zauważone pęknięcie i zabija
    // ściankę przy dwóch. Pamięć zostaje przy ściance: po rozszczepieniu wierzchołków więz pękniętej krawędzi
    // wspólnej z sąsiadem zostaje przy jednym z nich, a drugi ma ją na nowych indeksach bez więzu (wyglądała na całą).
    brokenEdges: "u32 = 0",
  },

  MeshTopologyEdge: {
    key: "au32",
    faceA: "au32",
    faceB: "au32",
    constraintIdx: "au32",
  },

  MeshTopology: {
    edges: `MeshTopologyEdge[] == ${ENGINE.TOPOLOGY_EDGE_SLOTS}`,
    activeSlots: `u32[] == ${ENGINE.TOPOLOGY_EDGE_SLOTS}`,
    faceAlive: `au32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    // Union-find etykiet spójnych fragmentów faces. Zerwane distance edges nie
    // łączą komponentów; wynik jest wejściem przyszłego vertex split.
    faceComponent: `au32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    // Workspace seam splitu. primaryComponent wybiera komponent zachowujący
    // oryginalny particle; hash mapuje (stary particle, component) na jego kopię.
    primaryComponent: `au32[] == ${ENGINE.MAX_PARTICLES}`,
    splitKeys: `au32[] == ${ENGINE.TOPOLOGY_EDGE_SLOTS}`,
    splitValues: `au32[] == ${ENGINE.TOPOLOGY_EDGE_SLOTS}`,
    faceRewriteA: `u32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    faceRewriteB: `u32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    faceRewriteC: `u32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    particleInMesh: `au32[] == ${ENGINE.MAX_PARTICLES}`,
    activeCount: "au32",
    overflow: "au32",
  },

  StructuralDegrees: {
    values: `au32[] == ${ENGINE.MAX_PARTICLES}`,
  },

  XpbdAllocator: {
    particleCount: "au32",
    constraintCount: "au32",
    faceCount: "au32",
  },

  XpbdWorkspace: {
    particlesSnap: `Particle[] == ${ENGINE.MAX_PARTICLES}`,
    acc: "XpbdAccumulators",
    structuralDegree: "StructuralDegrees",
    structuralDegreeSnapshot: `u32[] == ${ENGINE.MAX_PARTICLES}`,
    alloc: "XpbdAllocator",
  },

  MeshData: {
    faces: `MeshFace[] == ${ENGINE.MAX_CONSTRAINTS}`,
    topology: "MeshTopology",
  },

  MeshObject: {
    particles: "Particle[] == 256",
    constraints: "Constraint[] == 512",
    faces: "MeshFace[] == 512",
  },

  GameObject: "none | Absorber | Heater | Force",

  // Kolider: statyczny kształt kolizji dla cząstek XPBD i MPM — zamiast konturu ze statycznych
  // cząstek. Nie ma cząstek (nic nie wchodzi do sortowania), daje dokładną odległość i normalną
  // (woda w narożnikach) i wie, gdzie jest jego wnętrze (wypycha z niego). Kształty: circle
  // (size.x = promień), box (size.xy = połówki), rounded_box (size.z = promień rogu).
  // oneWay: półka — zderza tylko od góry (lokalne +y) to, co na początku podkroku było nad nią;
  // co nadlatuje z dołu albo z boku, przechodzi.
  Collider: {
    "...": "Sdf",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    // Prędkość kątowa kolidera (rad/s, + = przeciwnie do zegara, jak rotation), który gra obraca: brzeg w punkcie p
    // jedzie z vel + angVel × (p − pos), więc obracana platforma (wiatrak, bęben, huśtawka) niesie tarciem bryły i MPM.
    // Jak vel samo nie obraca — rotation ustawia gra. Przypięty kolider (attachA) go nie używa.
    angVel: "f32 = 0",
    enabled: "boolean = false",
    oneWay: "boolean = false",
    // Kratka: MPM (woda, żwir, para) przez nią przelatuje — siatka MPM i cząstki MPM jej nie
    // widzą; cząstki XPBD zderzają się z nią jak zwykle.
    passMpm: "boolean = false",
    // Kratka z filtrem: maska bitów 1 << MpmType materiałów, które przez nią przelatują (0 = żaden;
    // passMpm = wszystkie). Siatka MPM jej nie widzi (węzeł miesza materiały) — zatrzymane materiały
    // odbija rzut cząstek (mpmG2p, solveMpmXpbdCollisions).
    passMask: "u32 = 0",
    // Odwrotna kratka: cząstki XPBD przez nią przechodzą (solveColliders i rogi krawędzi jej nie
    // widzą), MPM zatrzymuje jak zwykła ściana — np. daszek nad ładownią, przez który wpada ładunek,
    // a deszcz nie.
    passXpbd: "boolean = false",
    // Kolider tylko dla jednej grupy kolizji XPBD (collisionGroupId; 0 = dla wszystkich): inne bryły
    // przez niego przechodzą — np. podłoga areny, która trzyma gracza, a gruz przelatuje. MPM widzi
    // go jak zwykle (przepuszczanie MPM — passMpm / passMask).
    onlyGroup: "u32 = 0",
    // Przypięty do cząstek XPBD (indeks + 1; 0 = nie): środek na środku odcinka między attachA
    // i attachB (sama attachA, gdy attachB = 0) przesunięty o pos, a prędkość brzegu to ich średnia
    // z tego podkroku — liczone na GPU, bez opóźnienia odczytu. Z passXpbd: wnętrze bryły-pierścienia
    // zamknięte dla MPM (woda i żwir, które przeskoczyły obwód, nie zostają w środku).
    attachA: "u32 = 0",
    attachB: "u32 = 0",
    friction: "f32 = 0.5",
    // Prędkość powierzchni (wu/s) wzdłuż obrysu, + = zgodnie z zegarem (wierzch w prawo, spód
    // w lewo) — pas taśmociągu. Tarcie i napęd w kontakcie (setGroupTraction) liczą poślizg
    // względem niej. Tylko cząstki XPBD.
    surfaceSpeed: "f32 = 0",
    // Prędkość kolidera (wu/s), który gra przesuwa: tarcie XPBD liczy poślizg względem niej, więc ruchoma platforma
    // niesie bryły, a MPM (siatka, G2P, kontakt z XPBD) widzi ruchomą ścianę. Samo pole nie przesuwa kolidera — pos
    // ustawia gra, najlepiej w każdym podkroku (onSubstep), bo skok raz na klatkę wypycha bryłę w jednym podkroku.
    // Obrót niesie przez angVel. Przypięty kolider (attachA) liczy prędkość z cząstek.
    vel: ["vec2f", "=", () => [0, 0]],
  },

  // Przeniesienie (pompa): cząstkę MPM, która wejdzie we wlot (kształt SDF w pos), GPU przestawia
  // do wylotu — w losowe miejsce koła outletRadius wokół outlet, z prędkością outletVel. Masa,
  // materiał i temperatura zostają, odkształcenie jak u świeżej cząstki (C = 0, F = I, J = 1):
  // nic nie ginie ani nie powstaje, bez odczytu i emitera z CPU, więc kaskada pomp nie zbiera
  // opóźnień. Physics.setTransfers; budżet, zatkanie i mapę komórek wlotów liczy prepareTransfers,
  // przenosi applyZonesMpm.
  Transfer: {
    "...": "Sdf",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    enabled: "boolean = true",
    outlet: ["vec2f", "=", () => [0, 0]],
    outletRadius: "f32 = 0.1",
    outletVel: ["vec2f", "=", () => [0, 0]],
    // Tylko cząstki tych materiałów: maska bitów 1 << MpmType, 0 = każdy.
    filterMaterials: "u32 = 0",
    // Wydajność: najwyżej tyle cząstek na sekundę (ułamek przechodzi na następne podkroki, zapasu
    // ponad jeden podkrok i jedną cząstkę nie zbiera). 0 = bez limitu.
    rate: "f32 = 0",
    // Zatkany wylot: przy upakowaniu MPM w wylocie od maxPacking w górę pompa stoi. Upakowanie jak
    // w mpmG2p (masa z jądra 3×3 / pole komórki · gęstość), względem najlżejszego niegazowego
    // materiału z maski — pełna kałuża to ~1. 0 = bez sprawdzania.
    maxPacking: "f32 = 0",
    // Jak Absorber.tally: k > 0 — każda przeniesiona cząstka dolicza się do licznika k−1 przy swoim
    // materiale (np. do animacji koła pompy). Tylko do odczytu przez AbsorbSensor, przeniesienie od
    // niego nie zależy. 0 = nie liczy.
    tally: "u32 = 0",
  },

  // --- Powietrze (wentylacja) ---
  // Przepływ potencjalny na węzłach siatki MPM: v = −k·∇φ, ∇·v = s. Węzeł ma przewodność k (0 =
  // ściana) i bajt portu z Physics.air.setCells; port to stałe ciśnienie (niebo, łapacz wiatru) albo
  // źródło (miech). φ w wu²/s, więc v = −k·∇φ wychodzi w wu/s. Liczą airPrepare + airSolve raz na krok.
  AirPort: {
    // Węzły portu trzymają φ = pressure (warunek Dirichleta). Inaczej port jest źródłem `source`.
    fixed: "boolean = false",
    pressure: "f32 = 0",
    // Wydatek na jeden węzeł portu, wu²/s (pole 2D na sekundę): dodatni wdmuchuje, ujemny wsysa.
    // Port na n węzłach o łącznym wydatku Q ma source = Q / n.
    source: "f32 = 0",
    // Charakterystyka miecha: wydatek maleje liniowo z ciśnieniem w węźle i znika przy φ = maxPressure
    // (przy ssaniu φ = −maxPressure). Zamknięta komora z miechem staje na tym ciśnieniu zamiast rosnąć
    // bez końca. 0 = źródło idealne (wtedy port musi mieć ujście).
    maxPressure: "f32 = 20",
    // Miech z dwóch portów (wylot wdmuchuje, wlot ssie): węzeł drugiej strony (indeks siatki, 0 — brak). Charakterystyka
    // liczy się wtedy od różnicy ciśnień między stronami, a nie od zera — w kopalni pod ciśnieniem łapacza wylot nie
    // zaczyna ssać — a wylot wdmuchuje powietrze o składzie węzła pair (tego, co wlot zassał), nie świeże.
    pair: "u32 = 0",
  },
  AirPorts: {
    ports: `AirPort[] == ${ENGINE.AIR_PORTS}`,
  },
  // Źródło gazów pola powietrza (Physics.air.setSources): w kole radius wokół pos przybywa rate·dt
  // objętości (wu²) na kanał air_gas — oddech, kaganek. Kanały x–z nasycają się do 1.
  AirSource: {
    pos: ["vec2f", "=", () => [0, 0]],
    radius: "f32 = 0.5",
    rate: ["vec4f", "=", () => [0, 0, 0, 0]],
  },
  // Przebieg pola powietrza: prostokąt węzłów (szerokość parzysta) i parametry. Physics trzyma dwie
  // kopie, po jednej na kolor szachownicy red-black, i pisze je co krok (dt, źródła).
  AirPass: {
    parity: "u32",
    // Szerokość wiersza siatki MPM (mpmGridRes) — indeks węzła to y·res + x.
    res: "u32",
    x0: "u32",
    y0: "u32",
    w: "u32",
    h: "u32",
    omega: "f32",
    // Ubytek przewodności węzła na jednostkę masy cieczy i na ułamek szkieletu ziaren (grain_solid).
    fluidBlocking: "f32",
    grainBlocking: "f32",
    // Pola stężeń (airGas): krok (s), bok komórki i położenie węzła (0, 0) — jak domainOffset.
    dt: "f32",
    dx: "f32",
    origin: "vec2f",
    // Na kanał air_gas: dyfuzja (wu²/s) i dryf w pionie (wu/s, > 0 opada, < 0 unosi się).
    diffusion: "vec4f",
    drift: "vec4f",
    // Temperatura (kanał w, °C ponad otoczeniem `ambient`): wypór b = buoyancy·T w górę (wu/s na °C) w v = −k·(∇φ − b);
    // ogień (temp_max węzła MPM) grzeje powietrze w tempie fireHeat (1/s) do najwyżej heatCap ponad otoczenie;
    // stygnięcie do otoczenia: wallCooling (1/s) za każdą ściankę ze skałą i airCooling (1/s) wszędzie.
    buoyancy: "f32",
    // Wypór od składu powietrza: b = buoyancy·dot(lift, air_gas) — °C „ciepła równoważnego” na jednostkę kanału.
    // Lekki metan unosi jak ciepło, cięższe zużyte powietrze ciągnie w dół; kanał temperatury ma 1.
    lift: "vec4f",
    ambient: "f32",
    fireHeat: "f32",
    heatCap: "f32",
    wallCooling: "f32",
    airCooling: "f32",
    // Spalanie w polu: masa spalonego paliwa i rozwianego dymu MPM (liczniki węzła) na jednostkę stężenia na pole
    // węzła — kanał po kanale, z nasyceniem jak źródła (x–z), temperatura bez. Spalanie w świeżym powietrzu daje
    // burnGas, a przy zużyciu chokeAt (i ponad nim) burnStarved, pomiędzy liniowo — niedotleniony ogień dymi czadem.
    burnGas: "vec4f",
    burnStarved: "vec4f",
    chokeAt: "f32",
    smokeGas: "vec4f",
    sourceCount: "u32",
    sources: `AirSource[] == ${ENGINE.AIR_SOURCES}`,
  },

  // --- Sensors ---
  // Odczyty świata dla gry i edytora: GPU liczy (processSensors.wgsl), CPU czyta co kilka
  // klatek (Physics.setSensors / onSensorsUpdated). Pola state/count/triggered pisze silnik —
  // autor ich nie ustawia. `none` to pusty slot bufora, nie treść.
  RegionSensor: {
    "...": "Sdf",
    kind: "'region_sensor'",
    // Wyłączony sensor nic nie liczy i czyta jako 0 / nie wyzwolony.
    enabled: "boolean = true",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    // Cząstki MPM (woda, gaz) wchodzą do populacji — tylko przy objectId == 0, bo MPM nie
    // ma objectId.
    includeMpm: "boolean = false",
    // Ułamek 0..1, od którego sensor jest `triggered`.
    threshold: "f32 = 0.5",
    // 0 = wszystkie cząstki świata; >0 = tylko obiekt o tym id (ułamek po jego cząstkach).
    objectId: "u32 = 0",
    // Odczyty: ułamek populacji wewnątrz kształtu, ile sztuk, czy próg przekroczony.
    state: "f32 = 0",
    count: "u32 = 0",
    triggered: "boolean = false",
  },

  BreakSensor: {
    kind: "'break_sensor'",
    enabled: "boolean = true",
    // 0 = wszystkie kruszalne więzy świata; >0 = więzy obiektu (po objectId cząstki idxA).
    objectId: "u32 = 0",
    threshold: "f32 = 0.5",
    // Kruszalne więzy celu, które kompaktowanie usunęło (zerwane albo z usuniętą cząstką). Wypełnia host; liczą się
    // jako zerwane, inaczej po kompaktowaniu odczyt spadałby, bo zerwanych więzów nie ma już w buforze.
    removed: "u32 = 0",
    // Odczyty: ułamek zerwanych więzów distance/bending/area, ile zerwanych, próg.
    state: "f32 = 0",
    count: "u32 = 0",
    triggered: "boolean = false",
  },

  AbsorbSensor: {
    kind: "'absorb_sensor'",
    enabled: "boolean = true",
    // Licznik absorberów i przeniesień (Absorber.tally, Transfer.tally), 1..ENGINE.ABSORB_TALLIES.
    tally: "u32 = 1",
    // Odczyt: ile cząstek MPM skasowały absorbery (albo przeniosły pompy) z tym tally od resetu
    // świata — razem i po materiale (counts[MpmType]). Narastająco — odczyt przychodzi co kilka
    // kroków, więc gra liczy różnice między kolejnymi odczytami.
    count: "u32 = 0",
    counts: [`u32[] == ${ENGINE.MPM_MATERIALS}`, "=", () => new Array(ENGINE.MPM_MATERIALS).fill(0)],
  },

  Sensor: "none | RegionSensor | BreakSensor | AbsorbSensor",

  MpmParticle: {
    kind: "'mpm_particle'",
    material: "MpmType",
    pos: ["vec2f", "=", () => [0, 0]],
    vel: ["vec2f", "=", () => [0, 0]],
    C0: ["vec2f", "=", () => [0, 0]],
    C1: ["vec2f", "=", () => [0, 0]],
    F0: ["vec2f", "=", () => [1, 0]],
    F1: ["vec2f", "=", () => [0, 1]],
    mass: "f32 = 1",
    radius: "f32 = 0.1",
    temp: "f32 = 20",
    J: "f32 = 1",
    solidFraction: "f32 = 0",
    // Ile sekund cząstka jest samotna (mało MPM wokół) — po mpmIsolatedLifetime znika (mpmG2p).
    idle: "f32 = 0",
    // Związana: lepki materiał (MpmMaterial.sticky) dotknął nieruchomego brzegu (teren, stojący kolider)
    // albo związanych sąsiadów — stoi w miejscu (prędkość 0, bez adwekcji). Gra może ją zamienić w teren.
    stuck: "boolean = false",
  },

  SimulationParams: {
    substeps: "u32",
    constraintIterations: "u32",
    collisionIterations: "u32",
    globalDamping: "f32",
    mpmDamping: "f32",
    mpmGasDamping: "f32",
    mpmDrag: "f32",
    // Opór przesiąkania (1/s): wymiana pędu ciecz ↔ sypkie w węźle, prędkość względna maleje jak
    // exp(−k·dt). Prędkość ustalona przepływu względnego ≈ g/k — woda przez kupkę i ziarno w wodzie.
    mpmPorousDrag: "f32",
    // Siła ruchów termicznych gazu (losowy kop prędkości ∝ √T na substep, w wu/s·√s). Skala świata:
    // gra w mniejszej skali niż sandbox (wu = mniej metrów) potrzebuje proporcjonalnie mniejszej.
    mpmGasJitter: "f32",
    // Stygnięcie MPM do otoczenia (prawo Newtona): temperatura dąży do mpmAmbientTemp (°C) w tempie
    // mpmAmbientCooling / (gęstość · ciepło właściwe) na sekundę — lekka para traci ciepło szybciej
    // niż woda, lawa wolno. 0 = wyłączone: ciepło tylko krąży między cząstkami i bryłami, więc para
    // zamknięta w jaskini nigdy nie stygnie ani się nie skrapla.
    mpmAmbientTemp: "f32",
    mpmAmbientCooling: "f32",
    // Sprzątanie samotnych cząstek: płyn albo sypkie, wokół którego upakowanie INNYCH cząstek MPM
    // (ich masa w jądrze 3×3 / pole komórki · gęstość; jeden sąsiad to ~0.015–0.03) jest poniżej
    // mpmIsolatedPacking, znika po mpmIsolatedLifetime s samotności — pojedyncze krople i ziarna
    // zostawały na ziemi na zawsze. Gaz pomija. 0 = wyłączone.
    mpmIsolatedLifetime: "f32",
    mpmIsolatedPacking: "f32",
    // Parowanie poniżej wrzenia: cząstka wody na górnej krawędzi tafli (masa sąsiadów rośnie w dół —
    // nie ściana, nie dno) z prawdopodobieństwem mpmEvaporationRate · dt na krok zamienia się w ciepłą
    // parę (mpmEvaporationTemp °C — unosi się, stygnie i skrapla pod stropem). 0 = wyłączone.
    mpmEvaporationRate: "f32",
    mpmEvaporationTemp: "f32",
    // Cienka warstwa paruje szybciej: tempo × (1 + mpmEvaporationThin · (1 − upakowanie)), gdzie
    // upakowanie to masa MPM wokół cząstki względem pełnej wody (1 w głębi, mniej w rzadkiej
    // warstwie). 0 = jak gruba tafla.
    mpmEvaporationThin: "f32",
    // Parowanie solanki z wierzchu tafli, jak mpmEvaporationRate dla wody (to samo mpmEvaporationThin):
    // odparowana zostawia sypką sól (mpmBrineGrains). 0 = solanka nie paruje sama, tylko wrze.
    mpmBrineEvaporationRate: "f32",
    // Rozpuszczanie soli, na parę sąsiadów woda–ziarno (wagi jądra MPM, 1/s): cząstka wody przy ziarnach
    // z prawdopodobieństwem mpmDissolveRate · (ziarna wokół) · dt na krok staje się solanką, a ziarno przy
    // wodzie znika z prawdopodobieństwem mpmBrineGrains razy większym na każdą cząstkę wody wokół — pary
    // liczą się z obu stron tak samo, więc na cząstkę solanki znika średnio mpmBrineGrains ziaren. Solanka
    // soli już nie rozpuszcza (nasycona), więc osiada przy kupce i ją osłania. 0 = wyłączone.
    mpmDissolveRate: "f32",
    // Ile ziaren sypkiej soli jest w cząstce solanki (1 woda + k soli = 1 solanka; ułamek — średnio).
    // Odparowana cząstka solanki (z wierzchu tafli albo wrzeniem) zostaje ziarnem (masa i promień
    // z mpmGrainSpacing); woda z niej znika bez pary. k > 1: pozostałe k − 1 ziaren dosypuje Physics obok
    // (zdarzenie w Spatials.burns z materiałem brine). k < 1: ziarno zostaje z prawdopodobieństwem k, inaczej
    // cząstka znika — sól nie rośnie ponad objętość, którą miała w solance (nasycona solanka to ~26% soli
    // wagowo: przy ziarnie i cząstce wody podobnej wielkości k ≈ 0.1–0.2).
    mpmBrineGrains: "f32",
    // Kwas żre gruz, na parę sąsiadów kwas–ziarno (wagi jądra MPM, 1/s), jak mpmDissolveRate: sypkie przy
    // kwasie znika z prawdopodobieństwem mpmAcidRate · (kwas wokół) · dt na krok, a kwas przy sypkim zobojętnia
    // się w solankę mpmAcidGrains razy rzadziej — na cząstkę kwasu znika średnio mpmAcidGrains ziaren. 0 = wyłączone.
    mpmAcidRate: "f32",
    mpmAcidGrains: "f32",
    // Lepkie (MpmMaterial.sticky): wiąże się (MpmParticle.stuck) w odległości do mpmStickSkin (wu) poza
    // promieniem kontaktu od nieruchomej krawędzi XPBD albo stojącego kolidera — siatka trzyma ziarna
    // ~1.3 komórki od krawędzi, sam promień kontaktu by ich nie złapał — i przy związanych sąsiadach, gdy
    // suma ich wag z jądra 3×3 (jak kwas) przekroczy mpmStickNeighbors (~0.35 — jedno związane w tym samym
    // miejscu). 0 skin — tylko przecięcie i promień kontaktu. Wiąże się tylko wolniejsze niż mpmStickSpeed
    // (wu/s): strumień rozbija się o brzeg i rozlewa, zanim stanie — bez progu ziarna w locie wiązały się
    // od związanego czoła wstecz po torze aż do dyszy (słup zamiast plamy). 0 = bez progu.
    mpmStickSkin: "f32",
    mpmStickNeighbors: "f32",
    mpmStickSpeed: "f32",
    // Odstęp ziaren sypkiego, które powstają w shaderze (solanka → sól): masa gęstość × odstęp², promień
    // 1.4 × odstęp, jak przy rozpadzie XPBD. Ustawia go Physics z degradeGrainSpacing przy każdym uploadzie
    // — nie ustawiać ręcznie.
    mpmGrainSpacing: "f32",
    // Promień cząstki płynu (wu): taki dostaje ziarno (trociny, okruszki, złom, proch) spalone w gaz i para
    // skroplona w wodę — bez tego produkt zostawał z promieniem ziarna (1.4 × mpmGrainSpacing), a woda ze
    // skroplonego dymu z trocin wychodziła ~3× większa niż z rozlewu. 0 = promień bez zmian.
    mpmFluidRadius: "f32",
    // Wsiąkanie w grunt: cząstka wody poniżej mpmSeepageTop (y) z prawdopodobieństwem
    // mpmSeepageRate · (mpmSeepageTop − y) · dt na krok znika — im głębiej, tym szybciej (woda nie
    // zbiera się w jeziora w głębi jaskiń, skąd nie ma jak wyparować). 0 = wyłączone.
    mpmSeepageRate: "f32",
    mpmSeepageTop: "f32",
    mpmFluidDiffusion: "f32",
    jMin: "f32",
    jMax: "f32",
    jRelaxationRate: "f32",
    mpmXpbdStiffness: "f32",
    mpmXpbdMaxForce: "f32",
    mpmXpbdGasResponse: "f32",
    mpmXpbdFluidResponse: "f32",
    mpmXpbdSolidResponse: "f32",
    // Opór płynu przy ścianie (krawędzie XPBD, kolidery): prędkość styczna w kontakcie maleje jak
    // exp(−mpmWallDrag·dt), niezależnie od nacisku — tarcie Coulomba (friction · impuls normalny)
    // ledwo hamuje cienką warstwę na zboczu, która prawie nie naciska. 0 = poślizg jak dotąd.
    mpmWallDrag: "f32",
    // Grubość warstwy siatki MPM przy krawędziach XPBD (w komórkach, ponad promień krawędzi): węzły
    // bliżej dostają warunek brzegowy. 1 = jak dotąd (pokrywa nośnik transferu, płyn stoi ~komórkę
    // od krawędzi); mniej — płyn siada bliżej, CCD cząstek dalej łapie przejścia.
    mpmEdgeSkin: "f32",
    // Rzadki płyn (samotne krople) leci balistycznie jak rzadkie sypkie: poniżej 0.4× tego progu
    // upakowania (masa z jądra 3×3 / pole komórki · gęstość; samotna cząstka wody ~0.1) nie bierze
    // prędkości z siatki — siatka trzymała kroplę na poduszce ciśnienia nad taflą. 0 = wyłączone.
    mpmSparseFluid: "f32",
    // Szum Browna płynu: losowy kopniak prędkości ∝ √dt jak mpmGasJitter. W pełnej tafli siatka go
    // uśrednia, a rozbija zbite grudki i kropelki przyklejone do powierzchni. 0 = wyłączone.
    mpmFluidJitter: "f32",
    // Udział pionu w szumie Browna płynu (1 = kierunek losowy, 0 = tylko w poziomie). Kopniak w pionie
    // podbijał krople, które spadły na cienką warstwę — rzadka, dziurawa warstwa ubijała się ~10 s.
    mpmFluidJitterVertical: "f32",
    // Rozklejanie skupisk MPM (mpmDeclump): para cząstek bliżej niż ten ułamek odstępu spoczynkowego
    // (√(masa/gęstość)) rozsuwa się. Siatka nie widzi, jak cząstki leżą w komórce — cząstki w jednym
    // punkcie mają tę samą prędkość z G2P i zostają razem na zawsze. 0 = wyłączone.
    mpmDeclumpSpacing: "f32",
    // Spalanie bez cząstek tlenu: gęstość tlenu w powietrzu, które reakcje dodają tam, gdzie paliwo
    // ma do niego dostęp — gaz poza cieczą i sypkim, ciecz na wierzchu (komórkę wyżej prawie pusto).
    // Zalane wodą albo zasypane żwirem nie płonie. 0 = tlen tylko z cząstek oxygen.
    mpmAmbientAir: "f32",
    // Mnożnik tempa spalania metanu (i zużycia tlenu) — szansa na krok przemiany paliwa w produkt.
    // 1 = jak w sandboksie; gra z wybuchami chce szybszego płomienia.
    mpmBurnRate: "f32",
    // To samo dla oleju, osobno: wybuch metanu ma być szybki, a płonąca plama oleju — długa.
    mpmOilBurnRate: "f32",
    // To samo dla trocin (splinter): płoną jak olej (od wierzchu kupki, gdzie jest powietrze), tylko
    // dużo wolniej — kupka tli się długo.
    mpmSplinterBurnRate: "f32",
    // Dym i para duszą ogień: powietrze z otoczenia (mpmAmbientAir) przy paliwie maleje z gęstością
    // gazu obojętnego (co + para, masa na pole jak gęstość materiału) — od połowy tej wartości do zera
    // przy pełnej. Pożar w zamkniętym pokoju gaśnie we własnym dymie, polewanie paruje i dusi. Tlen
    // z cząstek (oxygen) zostaje. 0 = wyłączone.
    mpmSmotherDensity: "f32",
    // Ciepło parowania wody (kJ/kg, prawdziwe ~2257): wrząca woda trzyma 100° i zamienia się w parę
    // z szansą (T − 100)·cp / to — nadwyżka ciepła idzie w parowanie, więc woda w ogniu długo chłodzi
    // otoczenie i paruje stopniowo. 0 = jak dotąd: od 100° od razu para.
    mpmBoilHeat: "f32",
    // Mokre paliwo nie płonie: olej, trociny i metan z wodą wokół (gęstość wody w jądrze 3×3, masa na
    // pole — sama woda to 1, co najmniej tyle) nie mają powietrza i nie są cieplejsze niż 100°.
    // 0 = wyłączone.
    mpmQuenchWater: "f32",
    // Największy udział pary (pełnego spalania) w produktach metanu — przy dużym zapasie tlenu; reszta
    // to dym (co). Udział rośnie ze stosunkiem tlenu do metanu do tego progu. 0.85 = jak dotąd.
    mpmMethaneSteamMax: "f32",
    // Dym (co) rozwiewa się: cząstka z prawdopodobieństwem mpmSmokeFade · dt na krok znika — pożar
    // nie zapycha budżetu MPM ani jaskiń. 0 = wyłączone.
    mpmSmokeFade: "f32",
    // Płomień gaśnie: gaz gorętszy niż 200° stygnie dodatkowo jak przez promieniowanie, w °C/s
    // mpmFlameCooling · ((T/1000 K)⁴ − (473/1000 K)⁴). Gazowi J wraca do 1, więc gorący rozpycha
    // się, póki jest gorący. 0 = wyłączone (gorące produkty spalania stygną tylko do otoczenia).
    mpmFlameCooling: "f32",
    // Sprzężenie MPM z polem powietrza (Physics ustawia z Physics.air przy każdym uploadzie): mpmAirField ≠ 0 —
    // spalanie bierze tlen z pola (powietrze z otoczenia maleje liniowo do zera przy zużyciu mpmAirChoke, tempo
    // oleju i trocin też), spalone paliwo i rozwiany dym trafiają do pola (air_burn, air_smoke), a gaz MPM
    // dochodzi do prędkości powietrza z oporem mpmAirDrag (1/s).
    mpmAirField: "u32",
    mpmAirChoke: "f32",
    mpmAirDrag: "f32",
    enableReactions: "u32",
    enableDistanceConstraints: "u32",
    enableBendingConstraints: "u32",
    enableAreaConstraints: "u32",
    enableAnchorConstraints: "u32",
    enableAngleConstraints: "u32",
    worldBounds: "vec4f",
    // Siatka kolizji XPBD (collision_grid, constraint_grid — kontakty, rozplątywanie, krawędzie dla
    // MPM): komórka (cx, cy) obejmuje origin + [cx, cx + 1)·cellSize × [cy, cy + 1)·cellSize, klucz
    // cx + cy·width. Komórka musi być ≥ 2 × typowy promień cząstki — skany idą po 3×3 / 5×5 komórek.
    // collisionGridCellSize ustawia gra (domyślnie 1.6); origin, width i height liczy Physics
    // z worldBounds przy każdym uploadzie (Physics.collisionGrid) — nie ustawiać ręcznie.
    collisionGridCellSize: "f32",
    collisionGridOrigin: "vec2f",
    collisionGridWidth: "u32",
    collisionGridHeight: "u32",
    isPaused: "u32",
    // Skupienie czasu (Physics.focus): obiekt w pełnym czasie (0 — bez skupienia) i skala czasu reszty
    // świata. Tarcie i napęd stopy obiektu widzą prędkość świata przeskalowaną do jego czasu.
    focusObjectId: "u32",
    focusTimeScale: "f32",
    // 1 w podkroku samego obiektu skupienia: reszta świata ma masę odwrotną 0 i stoi (jej prevPos
    // zostaje z ostatniego podkroku świata). Przełączane na GPU kopią między podkrokami, na CPU zawsze 0.
    focusFrozen: "u32",
    phase: "u32",
    dt: "f32",
    // Najwyższa prędkość (wu/s), z jaką resolvePenetrations wyciąga cząstkę z cudzej bryły,
    // ponad jej własny ruch w głąb. Świeże przejście przez brzeg jest cofane w całości, głęboki
    // przeplot (spawn w bryle, ścisk) rozchodzi się z tą prędkością zamiast eksplodować.
    depenetrationSpeed: "f32",
    // Największy promień cząstki XPBD w scenie (Physics podnosi go przy spawnie). Broad-phase
    // kontaktu punkt–odcinek poszerza obramowanie krawędzi o tyle — duża cząstka (np. postać-
    // kulka) wchodziłaby w ścianę, zanim jej środek trafi do skanowanych komórek.
    maxParticleRadius: "f32",
    // Mnożnik tarcia kontaktu punkt–odcinek i kolidera: μ = √(μ cząstki · μ krawędzi) × to.
    // 0 = kontakt bez tarcia (tak było do 2026-10-02 dla krawędzi). Napęd grupy
    // (Physics.setGroupTraction) ma własną przyczepność i od tego nie zależy.
    contactFriction: "f32",
    // Solver więzów to Jacobi: wszystkie więzy naraz z jednego stanu pozycji, przesunięcia
    // uśrednione per cząstka (applyJacobi), z przyspieszeniem Czebyszewa (Wang 2015).
    // Mnożnik uśrednionego przesunięcia (γ; > 1 — nadrelaksacja).
    jacobiRelaxation: "f32",
    // Czebyszew: promień spektralny ρ (0 = wyłączony) i ile pierwszych iteracji podkroku idzie bez
    // niego (ω = 1).
    chebyshevRho: "f32",
    chebyshevDelay: "u32",
  },

  SimulationState: {
    worldBounds: "vec4f",
    domainOffset: "vec2f",
    erasePos: "vec2f",
    eraseActive: "u32",
    eraseRadiusSq: "f32",
    mpm_dx: "f32",
    mpm_invDx: "f32",
    mpmGridRes: "u32",
    mpmGridCellSize: "f32",
    phase: "u32",
    constraintOffset: "u32",
    constraintCount: "u32",
    mpmParticleCount: "u32",
    collectSpatialStats: "u32",
    dt: "f32",
    // Numer kroku (physics.frameCount) — do losowania reakcji: cząstka, która stoi w miejscu (kupka
    // trocin), losowała z samej pozycji i temperatury co krok to samo i nie płonęła nigdy.
    tick: "u32",
    maxZoneTear: "f32",
    // Flagi trybu MPM (constants.wgsl: MPM_FLAG_*), np. wyłączenie sprzężenia zwrotnego MPM→XPBD w trybie efektu.
    mpmFlags: "u32",
  },

  Simulation: {
    // Absorbery: wąż gracza to do 7 naraz (płyny i para), więc 16 kończyło się przy dwóch ssących graczach.
    absorbers: "GameObject[] == 32",
    heaters: "GameObject[] == 16",
    // Sloty stref siły: gry przypinają je do obiektów (postać: push + drive, impulsy, napędy,
    // taśmociągi), więc 16, a potem 32 szybko się kończyło (stworki w mniam). Pętle w applyZones*
    // idą po całej tablicy; puste sloty (wszystkich trzech rodzajów) odpadają po samym tagu, bez
    // rozpakowania strefy.
    forces: "GameObject[] == 64",
    // Kolidery (Physics.setColliders) — shadery idą po pierwszych colliderCount.
    colliders: `Collider[] == ${ENGINE.MAX_COLLIDERS}`,
    colliderCount: "u32 = 0",
    // Przeniesienia — pompy (Physics.setTransfers); shadery idą po pierwszych transferCount.
    transfers: `Transfer[] == ${ENGINE.MAX_TRANSFERS}`,
    transferCount: "u32 = 0",
    params: "SimulationParams",
    // Po jednym na wartość MpmType i SolidType (Physics.ts układa je w kolejności enuma).
    materials: `MpmMaterial[] == ${ENGINE.MPM_MATERIALS}`,
    xpbd_materials: "XpbdMaterial[] == 15",
    xpbd_particles: "u32=0",
  },

  // Przycięte do mpm|xpbd (2026-07-20): constraint/event queries wycięte razem z
  // Raycast/Constraint/EventResult — patrz komentarz przy Query niżej.
  QueryType: "'mpm' | 'xpbd'",

  RadiusQuery: {
    kind: "'radius_query'",
    pos: "vec2f",
    radius: "f32",
    queryType: "QueryType = 'mpm'",
    typesMask: "u32 = 0",
  },

  XpbdResult: {
    kind: "'xpbd_result'",
    xpbd: "Particle[] == 8",
  },

  MpmResult: {
    kind: "'mpm_result'",
    mpm: "MpmParticle[] == 8",
    water: "u32",
    steam: "u32",
    oxygen: "u32",
    methane: "u32",
    co: "u32",
    oil: "u32",
    mud: "u32",
    nitrogen: "u32",
    sampleCount: "u32",
    totalCount: "u32",
    avgTemp: "f32 = 20",
    maxTemp: "f32 = 20",
  },

  TelemetryResult: {
    kind: "'telemetry_result'",
    mpmParticles: "u32",
    xpbdParticles: "u32",
    xpbdConstraints: "u32",
    totalKineticEnergy: "f32",
    averageTemperature: "f32",
    maxTemperature: "f32",
  },

  SpawnMeshObject: {
    kind: "'spawn_mesh_object'",
    item: "MeshObject",
  },

  SpawnMpm: {
    kind: "'spawn_mpm'",
    items: "MpmParticle[] == 512",
  },

  SpawnRequest: "none | SpawnMeshObject | SpawnMpm",

  Query:
    // PRZYCIĘTE pod mobile (2026-07-20): Raycast/Constraint/EventResult wycięte — pipeline
    // processQueriesMpm zabijał proces GPU na części Adreno. Zostaje minimum dla toya
    // (grab/lupa radius + telemetria benchmarków). Lupa raycast/constraint w sandboxie
    // do odtworzenia później jako osobna warstwa. Shadery używają stałych QueryTag_*.
    "none | RadiusQuery | XpbdResult | MpmResult | TelemetryResult",

  Spatials: {
    collision_grid: `au32[] == ${ENGINE.COLLISION_GRID_SIZE}`,
    collision_next: `u32[] == ${ENGINE.MAX_PARTICLES}`,
    constraint_grid: `au32[] == ${ENGINE.COLLISION_GRID_SIZE}`,
    constraint_next: `u32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    // Liczniki Absorber.tally i Transfer.tally, po materiale: indeks (tally − 1) · MPM_MATERIALS +
    // MpmType (absorbedSlot w helpers.wgsl). applyZonesMpm dodaje, processSensors czyta. Czyści je
    // tylko reset świata.
    absorbed: `au32[] == ${ENGINE.ABSORB_TALLIES * ENGINE.MPM_MATERIALS}`,
    // Przeniesienia (Simulation.transfers), po slocie: prepareTransfers pisze, applyZonesMpm czyta.
    // transferCells — mapa bitów komórek siatki kolizji (getCellIDClamp), w które sięga jakiś wlot:
    // cząstka spoza nich listy nie przegląda. transferBudget — ile cząstek wolno przenieść w tym
    // podkroku (0xffffffff = bez limitu), transferTaken — ile weszło we wlot (atomowo; ponad budżet
    // zostają na miejscu), transferCredit — ułamek wydajności na następny podkrok (f32 jako bity).
    // Czyści je tylko reset świata.
    transferCells: `au32[] == ${ENGINE.COLLISION_GRID_SIZE / 32}`,
    transferBudget: `u32[] == ${ENGINE.MAX_TRANSFERS}`,
    transferTaken: `au32[] == ${ENGINE.MAX_TRANSFERS}`,
    transferCredit: `u32[] == ${ENGINE.MAX_TRANSFERS}`,
    // Spalania z reakcji (mpmG2p) — tu, a nie w osobnym buforze, bo mpmG2p ma już komplet 8 buforów
    // storage (domyślny limit WebGPU). MUSI zostać ostatnim polem: Physics kopiuje i czyści końcówkę
    // bufora (SIZEOF_Spatials − SIZEOF_MpmBurns).
    burns: "MpmBurns",
  },

  // Paliwo MPM, które spłonęło do końca (cząstka zmieniła się w produkt spalania): pozycja, masa
  // i materiał paliwa (metan — wybuch, olej — pożar). Ten sam pierścień niesie odparowaną solankę
  // (materiał brine, masa ziarna) — z nich Physics dosypuje ziarna (mpmBrineGrains), do gry nie trafiają.
  // Tylko pola f32/u32, żeby autoSort nie przestawił.
  MpmBurn: {
    x: "f32",
    y: "f32",
    mass: "f32",
    material: "u32",
  },

  // Spalania od ostatniego odczytu: GPU dopisuje pod atomowym kursorem (nadmiar ponad pojemność
  // przepada, ale kursor liczy dalej — gra wie, ile ich było), Physics kopiuje i czyści co klatkę,
  // gdy gra włączy zdarzenia (Physics.combustionEvents, takeCombustionEvents).
  MpmBurns: {
    cursor: "au32",
    events: "MpmBurn[] == 256",
  },

  SpatialSortWorkspace: {
    keys: `au32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    values: `au32[] == ${ENGINE.MAX_CONSTRAINTS}`,
    mpmCellRanges: `au32[] == ${ENGINE.MPM_GRID_SIZE}`,
    mpmActiveCells: `u32[] == ${ENGINE.MPM_MAX_PARTICLES}`,
    mpmActiveCellCount: "au32",
    p2gTotalWorkgroups: "au32",
    p2gSharedWorkgroups: "au32",
    p2gFallbackWorkgroups: "au32",
    // Przesunięcie z rozklejania skupisk (mpmDeclump, pack2x16float) na cząstkę MPM; nakłada je
    // solveMpmXpbdCollisions przed CCD.
    mpmShift: `u32[] == ${ENGINE.MPM_MAX_PARTICLES}`,
    // Pozycja cząstki MPM (x, y) na początku podkroku (mpmG2p) — początek toru CCD w solveMpmXpbdCollisions.
    // f32, nie vec2f: pole o większym wyrównaniu trafia na początek bufora, a Physics podpina keys i values
    // do sortowania pod stałymi offsetami.
    mpmStart: `f32[] == ${ENGINE.MPM_MAX_PARTICLES * 2}`,
  },

  // Aktywne kafle 8×8 siatki MPM: pierwsze 12 bajtów to argumenty dispatchWorkgroupsIndirect (x, 1, 1),
  // potem 512 B bitmaski odwiedzonych kafli i lista aktywnych indeksów dla mpmGridSolve.
  MpmGridTiles: {
    dispatchX: "au32",
    dispatchY: "u32",
    dispatchZ: "u32",
    _pad: "u32",
    seen: `au32[] == ${ENGINE.MPM_GRID_TILE_WORDS}`,
    tiles: `u32[] == ${ENGINE.MPM_GRID_TILES}`,
  },

  XpbdAccumulators: {
    forces: `AtomicVec2i[] == ${ENGINE.MAX_PARTICLES}`,
    deltas: `AtomicVec2i[] == ${ENGINE.MAX_PARTICLES}`,
    thermal: `au32[] == ${ENGINE.MAX_PARTICLES}`,
    // Suma pozycji (fixed-point) i liczba dynamicznych cząstek per grupa kolizji — środki brył dla
    // resolvePenetrations (wspólny kierunek wyjścia bryły z bryły). Liczone raz na substep.
    groupSum: "AtomicVec2i[] == 256",
    groupCount: "au32[] == 256",
    // Półki (Collider.oneWay), pod których wierzchem była na początku substepu jakaś cząstka bryły
    // w ich zasięgu (bit g · MAX_COLLIDERS + indeks kolidera). Półka łapie bryłę dopiero, gdy cała
    // jest nad nią — w układzie półki, więc i pochyłej. Liczone raz na substep, razem z groupSum.
    shelfBelow: `au32[] == ${(256 * ENGINE.MAX_COLLIDERS) / 32}`,
    // Ruch brył pod polem „spin": Σ m (fixed-point GROUP_MOTION_SCALE), Σ m·pozycja i Σ m·prędkość
    // per grupa kolizji, tylko dla obiektów z włączoną strefą spin. accumulateGroupMotion przed
    // applyZonesXpbd, co substep od nowa.
    groupMotionMass: "au32[] == 256",
    groupMotionPos: "AtomicVec2i[] == 256",
    groupMotionVel: "AtomicVec2i[] == 256",
    // Bitmapa par grup kolizji (min·256+max), w których jakaś cząstka jednej dynamicznej bryły
    // siedzi w drugiej. Kontakt dwustronny takiej pary milknie w obie strony (inaczej trzyma
    // bryłę w środku pustej jak worek), rozplątuje ją resolvePenetrations. Co substep od nowa.
    tangled: "au32[] == 2048",
    // Komórki siatki krawędzi (bit cx + cy·params.collisionGridWidth) z żywą krawędzią brzegową, której
    // koniec jest ruchomy — buildConstraintGrid, po środku odcinka, raz na substep. Nieruchoma
    // cząstka (teren) rozplątuje się tylko z ruchomą bryłą, więc resolvePenetrations przegląda dla
    // niej tylko takie komórki (tysiące cząstek terenu skanowały po 5×5 komórek krawędzi terenu).
    dynamicCells: `au32[] == ${ENGINE.COLLISION_GRID_SIZE / 32}`,
    // Komórki siatki (ten sam układ bitów co dynamicCells) z czymś nieruchomym: cząstką isStatic
    // (buildGridSnap, siatka cząstek) albo krawędzią brzegową o obu końcach isStatic (buildConstraintGrid,
    // po środku odcinka). Co substep od nowa. Duch (collisionGhost) zderza się i rozplątuje tylko
    // z nieruchomym, więc solveMeshCollisions i resolvePenetrations przeglądają dla niego tylko te
    // komórki — kopie postaci w jednym miejscu (np. gałęzie symulacji) nie skanują siebie nawzajem.
    staticCells: `au32[] == ${ENGINE.COLLISION_GRID_SIZE / 32}`,
    // Solver Jacobiego: przesunięcia od więzów w bieżącej iteracji (fixed-point
    // JACOBI_SCALE) i ich liczba per cząstka — applyJacobi uśrednia, nakłada i zeruje — oraz pozycja
    // sprzed poprzedniej iteracji (f32 przez bitcast, x i y) dla Czebyszewa.
    jacobiDelta: `AtomicVec2i[] == ${ENGINE.MAX_PARTICLES}`,
    jacobiCount: `au32[] == ${ENGINE.MAX_PARTICLES}`,
    jacobiPrev: `u32[] == ${2 * ENGINE.MAX_PARTICLES}`,
    // Raport kontaktów grupy z JEDNEGO podkroku — ten sam układ co groupContacts (20 słów na grupę), ta sama
    // bramka (contactReport), ale czyszczony z resztą akumulatorów na początku podkroku. Czyta go kod gry
    // w zaczepie Physics.onSubstep (koniec podkroku): kontroler postaci na GPU widzi świeży kontakt,
    // a nie sumę z całego kroku.
    substepContacts: "au32[] == 5120",
    // --- Trwałe (czyszczenie akumulatorów na początku substepu omija SIEDEM ostatnich pól) ---
    // Raport kontaktów grupy kolizji (Physics.setGroupContactReport, bit w contactReport) — zbierany
    // przez cały krok (Physics czyści go na początku kroku, nie substepu); gra czyta go z lustrem.
    // Po 20 słów na grupę (CONTACT_* w shaderach): Σ n.x, Σ n.y (i32 · CONTACT_NORMAL_SCALE) i liczba
    // kontaktów podporowych (normalna od powierzchni do ciała, n.y > CONTACT_SUPPORT_NY), liczby
    // kontaktów z lewej (n.x > 0.5), z prawej (n.x < −0.5) i od sufitu (n.y < −0.5), podpór z sypkiego
    // MPM, flagi (teren, bryła, kolider, MPM sypkie/płyn/gaz), Σ n.x, Σ n.y i liczba WSZYSTKICH
    // kontaktów (każdy kierunek, z sypkim MPM — np. odbicie od ściany czy sufitu), liczba kontaktów
    // z płynem MPM, Σ n.x, Σ n.y od płynu do ciała (zanurzenie: pełne = normalne się znoszą), Σ v.x,
    // Σ v.y płynu (i32 · CONTACT_VELOCITY_SCALE — prąd wokół ciała), liczba kontaktów z sypkim MPM,
    // Σ n.x, Σ n.y od sypkiego do ciała (zasypanie: żwir dookoła = normalne się znoszą) i Σ gęstości
    // sypkiego (· CONTACT_DENSITY_SCALE — lekkie trociny czy ciężki żwir).
    groupContacts: "au32[] == 5120",
    contactReport: "u32[] == 8",
    // Napęd w kontakcie per grupa kolizji (Physics.setGroupTraction), po 8 słów (f32 przez
    // bitcast): prędkość poślizgu wzdłuż stycznej (wu/s, + = w prawo po podłodze), przyczepność μ,
    // najmniejsza normalna.y podłoża, flaga (1 = włączony), limit przyspieszenia stopy (wu/s²,
    // 0 = bez), najmniejsza normalna.y zbocza z samym tarciem stopy (≥ minNy = brak), hamowanie
    // przy nadmiernej prędkości w zadanym kierunku (wu/s², 0 = jak limit przyspieszenia), 1 wolne.
    // Kontakt cząstki takiej grupy z podłożem ściąga względną prędkość styczną do zadanej zamiast
    // do zera — chód postaci jako tarcie stopy.
    groupTraction: "u32[] == 2048",
    // Grupy-duchy (bit g): kolidują tylko z nieruchomymi (teren), nie z ruchomymi bryłami ani
    // z MPM — np. przedmiot niesiony przez postać. Pisze CPU (Physics.setGroupGhost).
    collisionGhost: "u32[] == 8",
    // Grupy przelatujące przez półki (bit g): Collider.oneWay ich nie łapie — np. postać schodzi
    // z półki w dół. Pisze CPU (Physics.setGroupDropThrough), czyta solveColliders.
    dropThrough: "u32[] == 8",
    // Pary grup kolizji, które się nie zderzają (bit min·256+max): pisze CPU
    // (Physics.setGroupsCollide), czytają solveMeshCollisions i resolvePenetrations.
    collisionFilter: "u32[] == 2048",
    // Odsprzężenie grupy kolizji od MPM (Physics.setGroupMpmCoupling), po 2 słowa (f32 przez bitcast):
    // od płynu (z gazem) i od sypkiego. 0 = pełna reakcja (domyślnie), 1 = bryła nie czuje tej fazy —
    // MPM dalej widzi ją jako ścianę (wypiera, chlapie), ale siła nie wraca do bryły. Postać pływa
    // według gry zamiast zawyżonego wyporu siatki, a na żwirze dalej stoi.
    groupMpmCoupling: "u32[] == 512",
    // Grupy kolizji (do 4 × u8), z których brył cząstka właśnie wychodzi — zapisuje
    // resolvePenetrations w iteracji kolizji, czyta solveMeshCollisions (pomija te pary).
    // MUSI zostać ostatnim polem: resolvePenetrations pamięta wyjście z bryły między substepami.
    // (groupContacts, contactReport, groupTraction, collisionGhost, dropThrough, collisionFilter
    // i groupMpmCoupling tuż przed nim — XPBD_ACC_PERSISTENT_OFFSET w Physics.)
    inside: `u32[] == ${ENGINE.MAX_PARTICLES}`,
  },

  // Mały, niezależny od queries ring fizycznych impactów dla audio. GPU zapisuje
  // semantyczny sygnał (pozycja/energia/materiał), nigdy parametry syntezatora.
  AudioImpact: {
    pos: "vec2f",
    energy: "f32",
    material: "u32",
    groupId: "u32",
  },

  // Uniform renderera. Był ręcznie pisanym structem w render.wgsl obok ręcznie
  // liczonych offsetów po stronie CPU — czyli dokładnie ta para, która potrafi się
  // rozjechać po cichu (autoSort przestawia pola).
  RenderParams: {
    viewProj: "mat4x4f",
    viewport: "vec2f",
    overlayMode: "u32",
    minVal: "f32",
    maxVal: "f32",
    debugFlags: "u32",
  },

  AudioSignals: {
    enabled: "u32",
    cursor: "au32",
    impacts: "AudioImpact[] == 32",
  },

  // Zerwane więzy (materiałowo, w solveConstraints) od ostatniego odczytu: GPU dopisuje indeks pod
  // atomowym kursorem (nadmiar ponad pojemność przepada), Physics kopiuje i czyści co klatkę, gdy
  // gra włączy zdarzenia (Physics.constraintBreakEvents, takeConstraintBreaks).
  ConstraintBreaks: {
    cursor: "au32",
    ids: "u32[] == 256",
  },

  // Ścianka siatki umarła (markDeadFaces): trójkąt w chwili śmierci (wierzchołki a, b, c), przesunięcie
  // jego środka w tym podkroku (d — prędkość × h) i materiał (SolidType). Physics sypie na nim MPM
  // (Physics.fractureGrains) — ilość z pola przy spawnie (restArea), bo tyle bryły ubyło.
  // group — grupa kolizji: tylko w takich grupach Physics szuka potem kawałków (fragmentGroups).
  FaceDeath: {
    ax: "f32",
    ay: "f32",
    bx: "f32",
    by: "f32",
    cx: "f32",
    cy: "f32",
    dx: "f32",
    dy: "f32",
    material: "u32",
    group: "u32",
    // MeshFace.restArea — tyle pola sypie się ziarnami (0 — pole trójkąta a, b, c; < 0 — ścianka w cudzej
    // bryle, nic się nie sypie).
    restArea: "f32",
    // Wysyp ścianki: MpmType + 1 wspólny dla większości jej wierzchołków (ENGINE.PARTICLE_SPILL_SHIFT), 0 — gruz
    // wg materiału.
    spill: "u32",
    // Najgorętszy wierzchołek (°C): ziarna wychodzą w tej temperaturze; ponad XpbdMaterial.ignitionTemp — ścianka
    // spłonęła i sypie paliwem (Physics.faceGrains).
    temp: "f32",
  },
  // Pierścień jak ConstraintBreaks; nadmiar przepada (kursor liczy dalej — Physics zlicza utracone).
  FaceDeaths: {
    cursor: "au32",
    events: "FaceDeath[] == 1024",
  },

  // Raport obiektów (Physics.objectReports): stan każdej bryły (objectId) z końca kroku, liczony
  // redukcją na GPU zamiast kopiowania pozycji wszystkich cząstek na CPU. Tylko ruchome cząstki
  // (teren i kotwice statyczne nie wchodzą). Sumy fixed-point jak w xpbd_acc (stałe OBJECT_REPORT_*
  // w constants.wgsl i Physics.ts). Czyści go krok, który go liczy.
  ObjectReport: {
    count: "au32",
    // Kotwica: ruchoma cząstka obiektu o najniższym indeksie, jako atomicMax z (0xFFFFFFFF − indeks),
    // 0 = brak. Sumy położeń liczą się względem niej — mała liczba, więc bez przepełnienia i32
    // i z dobrą precyzją także dla wielkich, ciężkich brył.
    anchor: "au32",
    // Σ m · OBJECT_REPORT_MASS_SCALE oraz Σ m·(pos − kotwica) i Σ m·prędkość (pos − prevPos
    // ostatniego podkroku / dt) · OBJECT_REPORT_SCALE, i32 przez bitcast: środek masy i jego prędkość.
    mass: "au32",
    sum: "AtomicVec2i",
    vel: "AtomicVec2i",
    // Środek masy i jego prędkość (wu/s) złożone z sum powyżej (reportObjectFinish) oraz położenie
    // kotwicy — kąt kotwicy wokół środka to obrót bryły względem spawnu.
    center: "vec2f",
    velocity: "vec2f",
    anchorPos: "vec2f",
    // Prostokąt otaczający: atomicMax z (OBJECT_REPORT_BOX_OFFSET ∓ x) · OBJECT_REPORT_SCALE, 0 = pusto.
    low: "AtomicVec2i",
    high: "AtomicVec2i",
    // Krawędzie brzegowe (isBoundary, niezerwane): liczba, największe długość / originalRest
    // i Σ cross(a, b) ze znakiem strony bryły (solidSide) — 2 × pole, ujemne dla wywiniętej bryły.
    edges: "au32",
    stretch: "au32",
    area: "au32",
    // Żywe ścianki siatki i ile z nich jest odwróconych (o więcej niż ~3°, OBJECT_REPORT_INVERTED) —
    // przekręcona, zmięta albo przebita bryła.
    faces: "au32",
    inverted: "au32",
  },
  ObjectReports: {
    objects: "ObjectReport[] == 256",
  },
});

export const schema = $.export();

// Parametry MPM, reakcji i spalania z mniam (strojone w grze w skali 0.5, komórka MPM 0.25 — opisy przy polach
// w mniam/src/tuning.ts: water, fire): spalanie tlenem z powietrza (mpmAmbientAir) zamiast cząstek tlenu,
// duszenie dymem i parą, gaszenie wodą. Wsiąkanie (mpmSeepage*) zależy od geometrii świata — zostaje wyłączone.
export const SimulationParamsDefaults = {
  substeps: 4,
  // Jacobi zbiega wolniej od Gaussa-Seidla na iterację — 16 z Czebyszewem trzyma kształt jak 8 po kolorach.
  constraintIterations: 16,
  collisionIterations: 1,
  globalDamping: 0.99999,
  mpmDamping: 0.99995,
  mpmGasDamping: 0.985,
  mpmDrag: 10,
  mpmPorousDrag: 20,
  mpmGasJitter: 1.25,
  mpmAmbientTemp: 20,
  mpmAmbientCooling: 0.3,
  mpmIsolatedLifetime: 4,
  mpmIsolatedPacking: 0.01,
  mpmEvaporationRate: 0.003,
  mpmEvaporationTemp: 70,
  mpmEvaporationThin: 4,
  mpmBrineEvaporationRate: 0,
  mpmDissolveRate: 0.05,
  mpmBrineGrains: 1,
  mpmAcidRate: 0.5,
  mpmAcidGrains: 3,
  mpmStickSkin: 0.15,
  mpmStickNeighbors: 0.2,
  mpmStickSpeed: 1.5,
  mpmGrainSpacing: 0.085,
  mpmFluidRadius: 0,
  mpmSeepageRate: 0,
  mpmSeepageTop: 0,
  mpmFluidDiffusion: 0,
  jMin: 0.1,
  jMax: 2,
  jRelaxationRate: 2,
  mpmXpbdStiffness: 50,
  mpmXpbdMaxForce: 150,
  mpmXpbdGasResponse: 0.2,
  mpmXpbdFluidResponse: 0.1,
  mpmXpbdSolidResponse: 2,
  mpmWallDrag: 6,
  mpmEdgeSkin: 0.5,
  mpmSparseFluid: 0.3,
  mpmFluidJitter: 0,
  mpmFluidJitterVertical: 0,
  mpmDeclumpSpacing: 0.5,
  mpmAmbientAir: 1.6,
  mpmBurnRate: 10,
  mpmOilBurnRate: 2.5,
  mpmSplinterBurnRate: 1,
  mpmSmotherDensity: 0.14,
  mpmBoilHeat: 2257,
  mpmQuenchWater: 0.15,
  mpmMethaneSteamMax: 0.68,
  mpmSmokeFade: 0.1,
  mpmFlameCooling: 3000,
  mpmAirField: 0,
  mpmAirChoke: 0.25,
  mpmAirDrag: 2,
  enableReactions: 1,
  enableDistanceConstraints: 1,
  enableBendingConstraints: 1,
  enableAreaConstraints: 1,
  enableAnchorConstraints: 1,
  enableAngleConstraints: 1,
  worldBounds: [-25.6, -51.2, 25.6, 51.2] as [number, number, number, number],
  // Stała siatka sprzed 0.3.0: 64 × 64 komórki po 1.6 wu na [-51.2, 51.2]² — tyle Physics daje też
  // światu mieszczącemu się w tym kwadracie (Physics.collisionGrid).
  collisionGridCellSize: 1.6,
  collisionGridOrigin: [-51.2, -51.2] as [number, number],
  collisionGridWidth: 64,
  collisionGridHeight: 64,
  isPaused: 0,
  focusObjectId: 0,
  focusTimeScale: 1,
  focusFrozen: 0,
  phase: 0,
  dt: 0,
  depenetrationSpeed: 2.5,
  maxParticleRadius: 0.5,
  contactFriction: 1,
  jacobiRelaxation: 1,
  chebyshevRho: 0.95,
  chebyshevDelay: 1,
} satisfies typeof schema.SimulationParams.infer;

export const SimulationStateDefaults = {
  worldBounds: [0, 0, 0, 0] as [number, number, number, number],
  domainOffset: [0, 0] as [number, number],
  erasePos: [0, 0] as [number, number],
  eraseActive: 0,
  eraseRadiusSq: 0,
  mpm_dx: 0,
  mpm_invDx: 0,
  mpmGridRes: ENGINE.MPM_GRID_RES,
  mpmGridCellSize: ENGINE.MPM_DOMAIN / ENGINE.MPM_GRID_RES,
  phase: 0,
  constraintOffset: 0,
  constraintCount: 0,
  mpmParticleCount: 0,
  collectSpatialStats: 0,
  dt: 0,
  tick: 0,
  maxZoneTear: 0,
  mpmFlags: 0,
} satisfies typeof schema.SimulationState.infer;
