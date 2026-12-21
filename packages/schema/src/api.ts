import { binary, scope } from "@schema-pop/schema";
import { $materials } from "./materials";

type Vec4 = [number, number, number, number];
/** Domyślna wartość wektora 4 (świeża tablica przy każdym użyciu). */
const vec4 = (a: number, b: number, c: number, d: number) => (): Vec4 => [a, b, c, d];
/** Domyślna pusta lista (świeża przy każdym użyciu). */
const list = <T>(): T[] => [];
const emptyGroups = () => ({ filter: [], ghost: [], drop: [], report: [], traction: [], coupling: [] });

// Typy publicznego API fizyki po stronie CPU (argumenty, odczyty, zdarzenia, zapisy stanu, konfiguracja) —
// scope poza pipeline'em GPU (cli.ts go nie widzi, jak tools.ts). Opisane w ArkType, żeby ten sam opis
// służył walidacji, wartościom domyślnym i eksportowi do C# (host fizyki w Godocie). Szerokości liczb (f32, u32) są tu
// dokumentacją kontraktu: w JS to zwykłe number.
export const $api = scope({
  ...binary.import(),
  ...$materials.import(),

  Vec2: ["f32", "f32"],
  Vec4: ["f32", "f32", "f32", "f32"],

  PhysicsInitOptions: {
    "enableQueries?": "boolean",
    "enableAudioSignals?": "boolean",
  },

  // Uderzenie do dźwięku (Physics.audioImpacts).
  PhysicsAudioImpact: {
    pos: "Vec2",
    energy: "f32",
    material: "u32",
    groupId: "u32",
  },

  // Paliwo MPM, które spłonęło do końca (Physics.combustionEvents): pozycja, masa, materiał paliwa.
  CombustionEvent: {
    pos: "Vec2",
    mass: "f32",
    material: "MpmType",
  },

  // Liczniki P2G (diagnostyka z collectSpatialStats).
  P2gWorkgroupStats: {
    total: "u32",
    shared: "u32",
    fallback: "u32",
  },

  // Napęd w kontakcie grupy — opis pól przy Physics.setGroupTraction.
  GroupTraction: {
    speed: "f32",
    grip: "f32",
    "minNy?": "f32",
    "accel?": "f32",
    "slopeNy?": "f32",
    "brake?": "f32",
  },

  // Ile reakcji MPM wraca do bryły grupy — opis przy Physics.setGroupMpmCoupling.
  GroupMpmCoupling: {
    "fluid?": "f32",
    "granular?": "f32",
  },

  // Tabele grup w zapisie gry (XpbdSnapshot.groups): bity i słowa z trwałych pól xpbd_acc.
  GroupMasksSnapshot: {
    filter: ["u32[]", "=", list],
    ghost: ["u32[]", "=", list],
    drop: ["u32[]", "=", list],
    report: ["u32[]", "=", list],
    traction: ["f32[]", "=", list],
    coupling: ["f32[]", "=", list],
  },

  // Stan XPBD do zapisu gry (exportXpbd / importXpbd): cząstki, więzy i ścianki pod tymi samymi indeksami
  // (host trzyma indeksy), tabele grup i flagi CPU. Rekordy po nazwach pól, nie bajty — import uzupełnia
  // brakujące pola domyślnymi ze schematu, a rekord nie do odczytania (np. usunięty rodzaj więzu) zamienia
  // w pusty slot, więc zapis przeżywa zmiany układu buforów.
  XpbdSnapshot: {
    version: "1 = 1",
    particles: ["Record<string, unknown>[]", "=", list],
    constraints: ["Record<string, unknown>[]", "=", list],
    faces: ["Record<string, unknown>[]", "=", list],
    groups: ["GroupMasksSnapshot", "=", emptyGroups],
    breakable: "boolean = false",
    nextObjectId: "u32 = 1",
    maxParticleRadius: "f32 = 0.5",
    // Zrywalne więzy usunięte przez kompaktowanie, po objectId ([0] — wszystkie; BreakSensor.removed). Pusta: zero.
    removedBreakables: ["u32[]", "=", list],
  },

  // Żywe cząstki MPM do zapisu (exportMpm / importMpm) — indeksów MPM nikt nie trzyma, wczytanie je upakowuje
  // od zera.
  MpmSnapshot: {
    version: "1 = 1",
    particles: ["Record<string, unknown>[]", "=", list],
  },

  // Średnia normalna kontaktów i ich liczba.
  ContactNormal: { nx: "f32", ny: "f32", count: "u32" },

  // Kontakty grupy w jednym kroku: podpora (średnia normalna od powierzchni do ciała z n.y > CONTACT_SUPPORT_NY
  // i liczba takich kontaktów), boki, sufit, podpora z sypkiego MPM, flagi (CONTACT_FLAGS), średnia normalna
  // wszystkich kontaktów (każdy kierunek — ściana, sufit, róg) i płyn MPM wokół ciała: liczba kontaktów,
  // średnia ich normalnych (NIE jednostkowa: |n| ≈ 1, gdy woda dotyka z jednej strony, ≈ 0, gdy otacza
  // ciało — zanurzenie) i średnia prędkość płynu (prąd); to samo bez prędkości dla sypkiego MPM (zasypanie).
  GroupContacts: {
    support: "ContactNormal",
    left: "u32",
    right: "u32",
    ceiling: "u32",
    mpmSupport: "u32",
    flags: "u32",
    all: "ContactNormal",
    fluid: { count: "u32", nx: "f32", ny: "f32", vx: "f32", vy: "f32" },
    granular: { count: "u32", nx: "f32", ny: "f32", density: "f32" },
  },

  // Siatka kolizji XPBD (collision_grid, constraint_grid): komórka (cx, cy) obejmuje
  // origin + [cx, cx + 1)·cellSize × [cy, cy + 1)·cellSize, klucz cx + cy·width. Patrz Physics.collisionGrid.
  // clamped — prostokąt z worldBounds nie zmieścił się w ENGINE.COLLISION_GRID_SIZE i został przycięty.
  CollisionGrid: {
    origin: "Vec2",
    cellSize: "f32",
    width: "u32",
    height: "u32",
    clamped: "boolean",
  },

  // Siatka pola powietrza: węzeł (i, j) leży w origin + (i, j)·dx, indeks w buforach to j·res + i. Przebieg
  // idzie po prostokącie [x0, x0 + w) × [y0, y0 + h), który pokrywa worldBounds.
  AirGrid: {
    res: "u32",
    dx: "f32",
    origin: "Vec2",
    x0: "u32",
    y0: "u32",
    w: "u32",
    h: "u32",
  },

  // Konfiguracja Physics po stronie CPU — pola instancji (physics.mpmCellSize…), wartości domyślne stąd
  // (Physics.resetConfig). Parametry kroku liczone na GPU są w SimulationParams (schema.ts).
  PhysicsConfig: {
    // Bok komórki siatki MPM (wu). Woda trzyma kształt z dokładnością do ~komórki: rozpływa się na odległość
    // jednej od ścian, a kropla mniejsza niż dwie komórki leci jak galareta. 0.25 jak w mniam (skala 0.5; przy
    // 0.5 woda trzymała się ~komórkę od ścian, a staw szerokości 3 wu stał jak poduszka). Rozdzielczość =
    // MPM_DOMAIN / mpmCellSize, najwyżej ENGINE.MPM_GRID_RES (wtedy domena maleje). Wolno zmieniać w biegu —
    // grid i klucze sortowania liczą się od nowa w każdym substepie. Cząstek na komórkę powinno być ~4–12
    // (woda w mniam: co 0.07 przy 0.25 — ~12).
    mpmCellSize: "f32 = 0.25",
    // Odstęp ziaren MPM (wu) z rozpadu XPBD (degradeXpbd*, skan sierot). 0 — 1 cząstka XPBD → 1 MPM z jej masą
    // i promieniem (drobna cząstka siatki daje ziarno rzadsze niż komórka: MPM zachowuje się wtedy jak gaz).
    // Inaczej cząstka rozpada się na kratkę k×k ziaren co ten odstęp, wypełniającą jej pole (masa / gęstość
    // XPBD); ziarno ma masę gęstość MPM × odstęp² i promień (kontakt z bryłami) 1.4 × odstęp. 0.085 — trociny
    // w mniam (promień 0.12) przy komórce 0.25.
    degradeGrainSpacing: "f32 = 0.085",
    // Pękająca siatka sypie MPM tam, gdzie umarła jej ścianka (markDeadFaces → pierścień FaceDeaths): ziarna
    // losowo w trójkącie z chwili śmierci, tyle, ile mieściło jego pole przy spawnie (MeshFace.restArea /
    // degradeGrainSpacing²), z jego prędkością. Skan sierot usuwa wtedy osierocone wierzchołki bez MPM — ich
    // masa już się wysypała ze ścianek. false — dawniej: sierota → MPM w jej miejscu. Nadmiar ponad pojemność
    // pierścienia w kroku przepada (Physics.faceDeathOverflow).
    fractureGrains: "boolean = true",
    // Jaka część pola martwej ścianki wysypuje się ziarnami (theminer: przy 1 sypało się trochę za dużo).
    fractureGrainFill: "f32 = 0.92",
    // Materiał ziaren z bryły (pęknięte ścianki i degradeXpbd* z toMpm) wg jej materiału — nadpisuje domyślne:
    // lód → woda, skała, szkło i ceramika → żwir, drewno i papier → drzazgi, sól → sól, reszta (też tkanina) →
    // złom (np. galareta → olej, plastik → drzazgi). Cząstka z wysypem (ENGINE.PARTICLE_SPILL_SHIFT,
    // withParticleSpill) sypie swoim MPM zamiast tego.
    fractureMaterials: ["Partial<Record<SolidType, MpmType>>", "=", () => ({})],
    // Rozdzieranie przecięciem (tearCrossedConstraints, raz na podkrok po kolizjach): więz łamliwej ruchomej
    // bryły przecięty brzegiem innej bryły pęka — ruchoma na nieruchomej zawsze, z dwóch ruchomych miększa
    // (complianceScale). Bryła, która weszła w drugą albo nadziała się na teren, przerywa ją zamiast w niej tkwić.
    tearOnCrossing: "boolean = true",
    // Odcięty kawałek statycznej siatki staje się ruchomy (reszta, największy kawałek, zostaje): ze statycznego
    // złoża wycina się bloki, które potem spadają.
    releaseStaticFragments: "boolean = true",
    // E₀ normalizacji energii impactów (1−exp(−ΣE/E₀)): suma m·v² dająca ~0.63 głośności. Kalibracja (z bramką
    // prędkości 4.0, 2026-07-21): kamień d≈6 z pół planszy ≈0.4, metal saturuje ~1.0, styropian ~0.06.
    audioEnergyReference: "f32 = 8000",
    // Podłoga głośności (po normalizacji): ciche sygnały spoczynkowego jitteru odpadają. Kalibracja: szum stosu
    // desek ≤0.03, najcichszy realny impact (styropian) ~0.04.
    audioMinEnergy: "f32 = 0.02",
    // Zdarzenia zerwania więzów: krok kopiuje i czyści pierścień constraintBreaks (solveConstraints dopisuje tam
    // indeks każdego materiałowo zerwanego więzu), a indeksy trafiają do kolejki (takeConstraintBreaks)
    // z opóźnieniem readbacku 1–3 klatek. Kopia CPU zerwanego więzu dostaje broken = true — późniejszy zapis
    // z CPU go nie „wskrzesi". Kompaktowanie przepina kolejkę, a odczyty w locie z poprzedniego układu idą do kosza.
    constraintBreakEvents: "boolean = false",
    // Zdarzenia spalania: krok kopiuje i czyści pierścień Spatials.burns (mpmG2p dopisuje tam każde paliwo, które
    // spłonęło do końca), a zdarzenia trafiają do kolejki (takeCombustionEvents) z opóźnieniem readbacku 1–3
    // klatek. Pierścień mieści 256 zdarzeń na krok; nadmiar przepada (Physics.combustionOverflow).
    combustionEvents: "boolean = false",
    // Raport obiektów: na końcu kroku redukcja na GPU liczy stan każdej bryły (ObjectReportSnapshot) i kopiuje go
    // na CPU razem z raportem kontaktów — kilkanaście KB zamiast pozycji wszystkich cząstek. Opóźnienie readbacku
    // 1–3 kroków; bez wolnego slotu krok go pomija.
    objectReports: "boolean = false",
    // Diagnostyka sortowania przestrzennego (readSpatialStats, readMpmActiveCells) — kosztuje przebiegi na krok.
    collectSpatialStats: "boolean = false",
    // Diagnostyczny przełącznik A/B siatki XPBD. Counting jest właściwą ścieżką dla małej domeny.
    xpbdGridStrategy: "'counting' | 'radix' = 'counting'",
    // DEBUG: wyłącza całą maszynerię topologii/fracture (buildMeshTopology + attach z CAS, structural degree,
    // peelDangling per substep, markDeadFaces/union/vertex-split). Solver więzów i kolizje działają normalnie.
    // Bisekcja Adreno — CAS/atomiki topologii to osobny podejrzany, działający nawet przy breakThreshold=0.
    disableFractureMachinery: "boolean = false",
  },

  // Konfiguracja pola powietrza (Physics.air); wartości domyślne z api.AirConfig.assert({}).
  AirConfig: {
    enabled: "boolean = false",
    // Iteracje red-black SOR na krok (każda to dwa dispatche). Solver startuje od poprzedniego kroku, więc
    // ustalony przepływ trzyma się przy kilkunastu; po zmianie (przekop, drzwi) dochodzi w kilka klatek.
    iterations: "u32 = 24",
    // Nadrelaksacja SOR, 1..2. Najszybsza dla drogi N węzłów to 2 / (1 + sin(π/N)): 1.97 to ~200–400 węzłów
    // (chodniki 50–100 wu przy komórce 0.25); w małej scenie zbiega niewiele wolniej.
    omega: "f32 = 1.97",
    // Ile przewodności zabiera ciecz, względem węzła pełnego wody (upakowanie 1): k × (1 − to × upakowanie).
    // Powyżej 1 węzeł zamyka się, zanim się zapełni — woda w poprzek chodnika jest korkiem.
    fluidBlocking: "f32 = 1.25",
    // Ile przewodności zabiera szkielet ziaren (grain_solid węzła, ~0.6 przy ubitym żwirze): k × (1 − to × grain_solid).
    grainBlocking: "f32 = 1.5",
    // Stężenia (air_gas), na kanał: dyfuzja (wu²/s) i dryf w pionie (wu/s, > 0 opada). Kanał 0 — zużyte
    // powietrze, cięższe od świeżego: zbiera się przy spągu i w dołkach; kanał 1 — metan, lżejszy: zbiera się
    // pod stropem.
    diffusion: ["Vec4", "=", vec4(0.02, 0.02, 0.02, 0.02)],
    drift: ["Vec4", "=", vec4(0.04, -0.06, 0, 0)],
    // Wypór ciepłego powietrza (wu/s na °C ponad otoczenie, kanał 3): ognisko na dnie szybu robi z niego wylot.
    buoyancy: "f32 = 0.005",
    // Skład powietrza w wyporze (°C ciepła równoważnego na jednostkę kanału): zużyte powietrze (CO₂ zamiast
    // tlenu) cięższe, metan prawie o połowę lżejszy, CO tylko trochę; kanał temperatury 1. Proporcje fizyczne —
    // przepływ potencjalny nie ma bezwładności, więc warstwa metanu rozpływa się w nim wolno; gry mogą je zawyżyć.
    lift: ["Vec4", "=", vec4(-32, 132, 9, 1)],
    // Ogień (cząstki MPM ponad progiem reakcji) grzeje powietrze w węźle w tempie fireHeat (1/s), najwyżej do
    // heatCap °C ponad otoczenie.
    fireHeat: "f32 = 2",
    heatCap: "f32 = 400",
    // Stygnięcie do otoczenia (1/s): za każdą ściankę ze skałą i wszędzie.
    wallCooling: "f32 = 0.05",
    airCooling: "f32 = 0.01",
    // Sprzężenie z MPM. Ogień bierze tlen z pola: powietrze z otoczenia (mpmAmbientAir) i tempo oleju i trocin
    // maleją liniowo do zera przy zużytym powietrzu chokeAt w węźle paliwa (ognisko w ślepym chodniku dusi się,
    // w ciągu płonie).
    chokeAt: "f32 = 0.25",
    // Gaz MPM (dym, para, metan) dochodzi do prędkości powietrza z oporem gasDrag (1/s) — leci z przeciągiem.
    gasDrag: "f32 = 2",
    // Spalone paliwo MPM i rozwiany dym (mpmSmokeFade) do pola: stężenie na kanał na jednostkę masy na pole
    // węzła (dx²). Spalanie zużywa tlen (kanał 0), dym to już spaliny.
    burnGas: ["Vec4", "=", vec4(1, 0, 0, 0)],
    // To samo dla ognia, który się dusi (zużyte powietrze chokeAt w węźle), pomiędzy liniowo — niedotleniony
    // daje więcej CO (kanał 2) zamiast spalin.
    burnStarved: ["Vec4", "=", vec4(1, 0, 0, 0)],
    smokeGas: ["Vec4", "=", vec4(0, 0, 0, 0)],
  },
});

export const api = $api.export();

export type PhysicsInitOptions = typeof api.PhysicsInitOptions.infer;
export type PhysicsAudioImpact = typeof api.PhysicsAudioImpact.infer;
export type CombustionEvent = typeof api.CombustionEvent.infer;
export type P2gWorkgroupStats = typeof api.P2gWorkgroupStats.infer;
export type GroupTraction = typeof api.GroupTraction.infer;
export type GroupMpmCoupling = typeof api.GroupMpmCoupling.infer;
export type GroupMasksSnapshot = typeof api.GroupMasksSnapshot.infer;
export type XpbdSnapshot = typeof api.XpbdSnapshot.infer;
export type MpmSnapshot = typeof api.MpmSnapshot.infer;
export type GroupContacts = typeof api.GroupContacts.infer;
export type CollisionGrid = Readonly<typeof api.CollisionGrid.infer>;
export type AirGrid = Readonly<typeof api.AirGrid.infer>;
export type AirConfig = typeof api.AirConfig.infer;
export type PhysicsConfig = typeof api.PhysicsConfig.infer;
