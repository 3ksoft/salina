import { binary, scope } from "@schema-pop/schema";

export const $materials = scope({
  ...binary.import(),

  MaterialPhase: "'fluid' | 'solid' | 'gas'",
  SolidType: "'rock' | 'metal' | 'wood' | 'plastic' | 'glass' | 'ice' | 'rubber' | 'styrofoam' | 'jello' | 'salt' | 'ceramic' | 'fabric' | 'paper' | 'flesh' | 'food'",
  FluidType: "'gravel' | 'junk' | 'splinter'| 'oil' | 'lava' | 'water' | 'brine' | 'saltgrain' | 'gunpowder' | 'scrap' | 'crumbs' | 'acid' | 'foam' | 'glass_shard'",
  GasType: " 'methane'| 'co' | 'steam' | 'oxygen' | 'nitrogen'",
  MpmType: "GasType | FluidType",

  XpbdMaterial: {
    density: "f32 = 1",
    complianceScale: "f32 = 0.5",
    breakScale: "f32 = 0.5",
    compressionBreakScale: "f32 = 3",
    areaBreakScale: "f32 = 2",
    damageRate: "f32 = 8",
    damageRecoveryRate: "f32 = 0.5",
    fracturePropagationRate: "f32 = 4",
    friction: "f32 = 0.5",
    conductivity: "f32 = 0.5",
    specificHeat: "f32 = 1",
    yieldThreshold: "f32 = 0.5",
    plasticityRate: "f32 = 0.5",
    damagePropagation: "f32 = 0.5",
    // Zapłon (°C): ścianka, której wierzchołek jest co najmniej tak gorący, płonie (markDeadFaces) — umiera jak
    // pęknięta, a jej ziarna wychodzą gorącym paliwem (Physics.faceGrains: trociny, złom). 0 — niepalny.
    ignitionTemp: "f32 = 0",
    // Szansa spłonięcia gorącej ścianki na sekundę. Sąsiednie ścianki dzielą wierzchołki, więc bez losowania
    // ogień przechodził przez bryłę o rząd ścianek na podkrok.
    burnRate: "f32 = 1",
    // Kwas (MPM acid) żre bryłę: cząstka bryły w kontakcie z kwasem rdzewieje (Particle.salinity) w tempie
    // acidRate pełnej korozji na sekundę na cząstkę kwasu przy krawędzi; przeżarta (255) traci wszystkie więzy
    // i odpada jak gruz, który kwas rozpuszcza dalej (mpmAcidRate). Kwas przy tym zobojętnia się w solankę.
    // 0 — kwasoodporny.
    acidRate: "f32 = 0",
  },

  MpmMaterial: {
    phase: "MaterialPhase",
    blend: "f32 = 0.9",
    bulkModulus: "f32 = 1000",
    gamma: "f32 = 8",
    negativePressureScale: "f32 = 0.4",
    pressureMultMax: "f32 = 8",
    density: "f32 = 1",
    conductivity: "f32 = 1.5",
    specificHeat: "f32 = 0.5",
    viscosity: "f32 = 0",
    latentHeat: "f32 = 0",
    shearModulus: "f32 = 0",
    yieldStrength: "f32 = 0",
    plasticFlow: "f32 = 0",
    friction: "f32 = 0",
    gasExpansion: "f32 = 0",
    // Najwyższa prędkość cząstki (wu/s), skracana w G2P przed adwekcją. Rozpędzona kropla (strumień,
    // wybuch, spadek z wysoka) leciała balistycznie bez ograniczeń i przy dłuższym podkroku
    // przeskakiwała komórki siatki. 0 = bez limitu.
    maxSpeed: "f32 = 0",
    // Porowatość sypkiego (0–1): ułamek objętości kupki zajęty porami. Ciecz w porach dostaje tylko
    // tyle miejsca (kotwica gęstości w G2P), a przez szkielet ziaren przesiąka (mpmPorousDrag). 0 = brak.
    porosity: "f32 = 0",
    // Lepkie: przy nieruchomym brzegu i przy związanych sąsiadach wiąże się i staje (MpmParticle.stuck,
    // mpmStickSkin, mpmStickNeighbors) — pianka montażowa.
    sticky: "boolean = false",
  },
});

export const materials = $materials.export();

export const DEFAULT_SOLID_MATERIALS: Record<
  typeof materials.SolidType.infer,
  typeof materials.XpbdMaterial.infer
> = {
  // ── PASS FIZYCZNY 2026-07-18 ──────────────────────────────────────────────────
  // complianceScale ∝ 1/E (moduł Younga), rock (granit, E≈50 GPa) = 1.0 jako referencja.
  // Skrajnie miękkie (rubber/jello/styrofoam: realne cs 7000–10⁷) skompresowane do
  // grywalnych wartości z ZACHOWANIEM fizycznej kolejności sztywności:
  //   metal(0.25) < glass(0.7) < rock(1.0) < ice(5) < wood(6) < plastic(20)
  //   < styrofoam(30) < rubber(120) < jello(250).
  // Widoczny zwis (hang test, strain ∝ density·cs): metal 0.036% ≈ glass 0.032%
  // < rock 0.05% < ice/wood ~0.09% < plastic 0.44% < rubber 2.4% < jello 4.6%;
  // styrofoam 0.028% (podatny, ale tak lekki, że wisi sztywno — a wgniata się pod ciężarem).
  // breakScale = realny strain niszczący / 1%: mnoży panelowe "Break strain (%)"
  // (default 1% = MESH_CONSTRAINT_DEFAULT_BREAK) do fizycznego progu pęknięcia.
  rock: {
    density: 2.7,
    complianceScale: 1.0,  // E≈50 GPa (granit) — referencja skali
    breakScale: 0.5,       // kruchy: pęka ~0.5% strain
    compressionBreakScale: 3.0,
    areaBreakScale: 2.0,
    damageRate: 8.0,
    damageRecoveryRate: 0.7,
    fracturePropagationRate: 4.0,
    friction: 0.8,
    conductivity: 1.5,
    specificHeat: 0.8,
    yieldThreshold: 0.8,
    plasticityRate: 0.0,
    damagePropagation: 0.5,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  metal: {
    density: 7.8,
    complianceScale: 0.25, // E≈200 GPa (stal) — najsztywniejszy
    breakScale: 8.0,       // ciągliwy: yield wcześnie (yieldThreshold 0.2), zerwanie ~8%
    compressionBreakScale: 2.5,
    areaBreakScale: 2.0,
    damageRate: 3.0,
    damageRecoveryRate: 1.5,
    fracturePropagationRate: 1.0,
    friction: 0.4,
    conductivity: 50.0, // Bardzo wysokie przewodnictwo
    specificHeat: 0.45,
    // Onset plastyczności = eff_break(80%)·yieldThreshold → ~8% strain: blacha wgniata się
    // przy mocnych impaktach na długo przed zerwaniem (crush przy połowie tego progu).
    yieldThreshold: 0.1,
    plasticityRate: 0.3,
    damagePropagation: 0.1,
    ignitionTemp: 0,
    burnRate: 1,
    // Kwas żre metal: przeżarta cząstka w ~1 s przy jednej cząstce kwasu, w kałuży szybciej.
    acidRate: 1,
  },
  wood: {
    density: 0.8,
    complianceScale: 6.0,  // E≈8 GPa (miks wzdłuż/w poprzek włókien)
    breakScale: 1.5,       // łamie się ~1.5%
    compressionBreakScale: 2.0,
    areaBreakScale: 1.6,
    damageRate: 7.0,
    damageRecoveryRate: 0.4,
    fracturePropagationRate: 5.0,
    friction: 0.6,
    conductivity: 0.15, // Niski transfer ciepła
    specificHeat: 1.7,
    yieldThreshold: 0.5,
    plasticityRate: 0.05,
    damagePropagation: 0.4,
    ignitionTemp: 300,
    burnRate: 0.6,
    acidRate: 0,
  },
  plastic: {
    density: 1.2,
    complianceScale: 20.0, // E≈2 GPa (twarde tworzywo) — wyraźnie sprężysty
    breakScale: 10.0,      // ciągliwy: rwie się ~10%
    compressionBreakScale: 2.0,
    areaBreakScale: 1.8,
    damageRate: 4.0,
    damageRecoveryRate: 1.0,
    fracturePropagationRate: 2.0,
    friction: 0.5,
    conductivity: 0.2,
    specificHeat: 1.3,
    // Onset plastyczności = eff_break(100%)·yieldThreshold → ~10% strain (0.4 dawało 40% —
    // wyglądało czysto sprężyście). Tworzywo trwale się wygina zanim (rzadko) pęknie.
    yieldThreshold: 0.1,
    plasticityRate: 0.3,
    damagePropagation: 0.2,
    ignitionTemp: 350,
    burnRate: 1.2,
    acidRate: 0,
  },
  glass: {
    density: 2.5,
    complianceScale: 0.7,  // E≈70 GPa — sztywniejszy od skały, ale MIĘKSZY od stali
    breakScale: 0.3,       // najkruchszy: ~0.3% strain
    compressionBreakScale: 4.0,
    areaBreakScale: 1.2,
    damageRate: 35.0,
    damageRecoveryRate: 0.0,
    fracturePropagationRate: 30.0,
    friction: 0.3,
    conductivity: 0.8,
    specificHeat: 0.84,
    yieldThreshold: 0.95,
    plasticityRate: 0.0,
    damagePropagation: 1.0, // Pęknięcie natychmiast się rozchodzi
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  ice: {
    density: 0.92,
    complianceScale: 5.0,  // E≈9 GPa
    breakScale: 0.4,       // kruchy: ~0.4%
    compressionBreakScale: 3.0,
    areaBreakScale: 1.3,
    damageRate: 18.0,
    damageRecoveryRate: 0.05,
    fracturePropagationRate: 16.0,
    friction: 0.02, // Bardzo śliskie
    conductivity: 2.2,
    specificHeat: 2.1,
    yieldThreshold: 0.9,
    plasticityRate: 0.0,
    damagePropagation: 0.8,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  rubber: {
    density: 1.1,
    complianceScale: 120.0, // realnie E≈5 MPa → cs 10000; skompresowane do grywalnego
    breakScale: 50.0,       // rozciąga się ~50% zanim pęknie
    compressionBreakScale: 1.5,
    areaBreakScale: 2.5,
    damageRate: 1.5,
    damageRecoveryRate: 3.0,
    fracturePropagationRate: 0.5,
    friction: 0.9,
    conductivity: 0.15,
    specificHeat: 1.9,
    yieldThreshold: 0.95,
    plasticityRate: 0.0, // Brak deformacji trwałej
    damagePropagation: 0.0,
    ignitionTemp: 400,
    burnRate: 0.5,
    acidRate: 0,
  },
  styrofoam: {
    density: 0.05, // Niezwykle lekkie
    complianceScale: 30.0, // realnie E≈7 MPa; tak lekki, że wisi sztywno — ale wgniata się pod ciężarem
    breakScale: 3.0,       // kruszy się ~3% (compressionBreakScale<1 → łatwiej przy ściskaniu)
    compressionBreakScale: 0.8,
    areaBreakScale: 1.2,
    damageRate: 12.0,
    damageRecoveryRate: 0.2,
    fracturePropagationRate: 8.0,
    friction: 0.6,
    conductivity: 0.03, // Izolator termiczny
    specificHeat: 1.3,
    yieldThreshold: 0.1,
    plasticityRate: 0.1,
    damagePropagation: 0.3,
    ignitionTemp: 300,
    burnRate: 3,
    acidRate: 0,
  },
  jello: {
    density: 1.0,           // Głównie woda
    complianceScale: 250.0, // najmiększy (realnie kPa); ~2× miększy od rubber
    breakScale: 25.0,       // rozrywalna galareta: ~25%, ale przy znikomym naprężeniu
    compressionBreakScale: 2.0,
    areaBreakScale: 1.5,
    damageRate: 4.0,
    damageRecoveryRate: 2.0,
    fracturePropagationRate: 1.0,
    friction: 0.5,
    conductivity: 0.5,
    specificHeat: 4.0,
    yieldThreshold: 0.95,
    plasticityRate: 0,
    damagePropagation: 0,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  flesh: {
    // Lekka, sprężysta tkanka. Niska gęstość pozwala utrzymać się przy powierzchni także w małym naczyniu.
    density: 0.26,
    complianceScale: 145,
    breakScale: 40,
    compressionBreakScale: 3,
    areaBreakScale: 2.5,
    damageRate: 3,
    damageRecoveryRate: 1.5,
    fracturePropagationRate: 0.7,
    friction: 0.55,
    conductivity: 0.5,
    specificHeat: 3.5,
    yieldThreshold: 0.6,
    plasticityRate: 0.12,
    damagePropagation: 0.1,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  food: {
    // Miękki biszkopt: pod naciskiem trwale się zgniata, a przy większym obciążeniu kruszy.
    density: 0.65,
    complianceScale: 85,
    breakScale: 12,
    compressionBreakScale: 1.5,
    areaBreakScale: 1.6,
    damageRate: 24,
    damageRecoveryRate: 0.15,
    fracturePropagationRate: 4,
    friction: 0.65,
    conductivity: 0.2,
    specificHeat: 2.6,
    yieldThreshold: 0.3,
    plasticityRate: 0.55,
    damagePropagation: 0.2,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  salt: {
    // Sól kamienna (theminer): na wzór szkła — krucha, łupie się — ale cięższa od niego (gra; prawdziwy
    // halit ma 2.17) i mniej katastrofalna: pęknięcie biegnie dalej, ale nie przez całą bryłę naraz.
    // Zdegradowana do MPM staje się sypką solą (saltgrain).
    density: 3.0,
    complianceScale: 1.4,  // E≈35 GPa — między szkłem a skałą
    breakScale: 0.4,       // krucha: ~0.4% strain
    compressionBreakScale: 4.0,
    areaBreakScale: 1.3,
    damageRate: 25.0,
    damageRecoveryRate: 0.0,
    fracturePropagationRate: 18.0,
    friction: 0.7,
    conductivity: 6.0,     // Halit dobrze przewodzi ciepło jak na kryształ
    specificHeat: 0.88,
    yieldThreshold: 0.95,
    plasticityRate: 0.0,
    damagePropagation: 0.8,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  ceramic: {
    // Ceramika i porcelana (bosho-trash: skarbonka, figurki): krucha jak szkło, ale nieprzezroczysta
    // i mniej kaskadowa — pęknięcie biegnie wolniej i rzadziej przeskakuje na sąsiednie więzy, więc
    // bryła rozpada się na kilka dużych skorup zamiast w drobny mak. Sypie się żwirem.
    density: 2.3,
    complianceScale: 0.9,  // E≈60 GPa (fajans–porcelana)
    breakScale: 0.3,       // krucha: ~0.3% strain
    compressionBreakScale: 4.0,
    areaBreakScale: 1.3,
    damageRate: 25.0,
    damageRecoveryRate: 0.0,
    fracturePropagationRate: 10.0,
    friction: 0.5,
    conductivity: 1.5,
    specificHeat: 0.85,
    yieldThreshold: 0.95,
    plasticityRate: 0.0,
    damagePropagation: 0.5,
    ignitionTemp: 0,
    burnRate: 1,
    acidRate: 0,
  },
  fabric: {
    // Tkanina i skóra (pluszaki, tornister): miękka, uderzenie jej nie łamie — ściskanie i pole prawie nie
    // niszczą (compression/area ×10), rwie się dopiero przy dużym rozciągnięciu i rozdarcie lekko się niesie.
    // Lekka (wypchany plusz). Trwale się mnie (plasticity).
    density: 0.5,
    complianceScale: 150.0, // miększa od gumy, sztywniejsza od galarety
    breakScale: 40.0,       // rwie się ~40%
    compressionBreakScale: 10.0,
    areaBreakScale: 10.0,
    damageRate: 2.0,
    damageRecoveryRate: 1.0,
    fracturePropagationRate: 1.5,
    friction: 0.8,
    conductivity: 0.05,
    specificHeat: 1.4,
    yieldThreshold: 0.3,
    plasticityRate: 0.2,
    damagePropagation: 0.15,
    ignitionTemp: 260,
    burnRate: 1.5,
    acidRate: 0,
  },
  paper: {
    // Papier i karton (pudełka, origami, lampiony): lekki, gnie się i mnie (plasticity) — ściskanie łatwo go
    // gniecie (compressionBreakScale < 1 jak styropian), rozciąganie rwie przy kilku procentach. Sypie się
    // drzazgami (palny jak drewno).
    density: 0.5,
    complianceScale: 15.0, // sztywny arkusz, ale wyraźnie mniej niż drewno
    breakScale: 3.0,       // rwie się ~3%
    compressionBreakScale: 0.7,
    areaBreakScale: 1.5,
    damageRate: 6.0,
    damageRecoveryRate: 0.2,
    fracturePropagationRate: 4.0,
    friction: 0.6,
    conductivity: 0.05,
    specificHeat: 1.3,
    yieldThreshold: 0.15,
    plasticityRate: 0.4,
    damagePropagation: 0.3,
    ignitionTemp: 230,
    burnRate: 3,
    acidRate: 0,
  },
};

export const DEFAULT_FLUID_MATERIALS: Record<
  typeof materials.FluidType.infer,
  typeof materials.MpmMaterial.infer
> = {
  gravel: {
    // Pokruszona skała (granulat)
    phase: "solid",
    sticky: false,
    porosity: 0.35,
    blend: 0.85,
    bulkModulus: 1800,
    // Z mniam: przy gamma 8 fala ciśnienia (√(bulk·gamma/gęstość) ≈ 73 wu/s) przechodziła w podkroku
    // więcej niż komórkę i zrzucona kupka wybuchała; rozpędzone ziarno w zbitej kupce to zalążek
    // takiego wybuchu — stąd limit prędkości.
    gamma: 4,
    negativePressureScale: 0,
    pressureMultMax: 8,
    density: 2.7,            // Fizyczna gęstość granitu/kwarcu
    conductivity: 1.5,
    specificHeat: 0.8,
    viscosity: 0.0,          // Ciało sypkie nie ma lepkości płynnej
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    // Sypkość z Druckera–Pragera (mpmP2g/mpmG2p): granica = kohezja + √2·friction·docisk.
    // friction = tan φ, ale na grubym gridzie (kupka ~6 komórek) numeryczny kąt wychodzi
    // niższy niż atan(μ): 0.9 daje zmierzone ~31° przy zawaleniu kolumny (granular-check),
    // ~22° po zrzucie z wysoka (rozbryzg). Moduł ścinania musi być duży względem
    // naprężeń w kupce (~ρ·g·h ≈ 350), inaczej przed płynięciem żwir trzęsie się jak galareta
    // (przy 20 odkształcenie sprężyste sięgało kilkuset %). Kohezja prawie zero — suchy żwir.
    shearModulus: 400,
    yieldStrength: 0.5,
    plasticFlow: 0.9,
    friction: 0.9,
  },
  junk: {
    // Zniszczone metale / twarde śmieci
    phase: "solid",
    sticky: false,
    porosity: 0.4,
    blend: 0.7,
    bulkModulus: 2000,
    gamma: 8,
    // Granulat o bardzo wysokim tarciu (poszarpane kawałki zahaczają o siebie), ale BEZ kleju:
    // przy rozciąganiu 0.3 i kohezji 70 zrzucony złom rozlewał się w placek i już się nie
    // usypywał (kąt ~15°), a postawiony stał ścianą pod 56°.
    negativePressureScale: 0.05,
    pressureMultMax: 10,
    density: 5.0,            // Średnia gęstość złomu stalowo-aluminiowego
    conductivity: 15.0,
    specificHeat: 0.5,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 0,
    shearModulus: 700,
    yieldStrength: 8,
    plasticFlow: 0.9,
    friction: 1.0,
  },
  splinter: {
    // Drzazgi i odpadki drewniane
    phase: "solid",
    sticky: false,
    porosity: 0.5,
    blend: 0.7,
    // Z mniam: przy 800 bez limitu kupka spadająca na wodę albo olej wybuchała — lekkie ziarna
    // wylatywały z ~40 wu/s; przy 300 z limitem 10 lądują spokojnie (własny ciężar ściska kupkę ~1%).
    bulkModulus: 300,
    gamma: 4,
    // Drzazgi zahaczają o siebie (wysokie tarcie), ale nie kleją się: przy 0.1 rozciągania
    // i kohezji 20 kupka stała kolumną pod kątem ~70°.
    negativePressureScale: 0.02,
    pressureMultMax: 5,
    density: 0.8,            // Drewno unosi się na wodzie (gęstość < 1.0)
    conductivity: 0.15,
    specificHeat: 1.8,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 180,
    yieldStrength: 3,
    // Pełniejsza projekcja plastyczna: przy 0.65 nadmiar odkształcenia zostawał w pamięci
    // sprężystej i kupka długo pełzła.
    plasticFlow: 0.9,
    friction: 0.65,
  },
  oil: {
    phase: "fluid",
    sticky: false,
    porosity: 0,
    blend: 0.9,           // Ogólna płynność (APIC). Gęstość ścinania steruje osobno `viscosity`.
    bulkModulus: 300,     // Jak woda (mniam): przy 700 rozrzucało rzadkie cząstki oleju z rozerwanych owoców.
    gamma: 6,
    negativePressureScale: 0.05,
    pressureMultMax: 4,
    density: 0.9,            // Lżejszy od wody, unosi się na powierzchni
    conductivity: 0.15,
    specificHeat: 2.0,
    viscosity: 1.5,          // Średnio-wysoka lepkość (oleista ciecz)
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0.08,
  },
  lava: {
    // Płynna skała o wysokiej lepkości
    phase: "fluid",
    sticky: false,
    porosity: 0,
    blend: 0.8,           // Najgęstsza z fluidów — najniższy blend (dalej w skali niż dawna lava)
    // Jak woda (mniam): przy 1500 spadająca kropla ściskała się przy lądowaniu i wybuchała, rozrzucając
    // lawę do ~50 wu/s.
    bulkModulus: 300,
    gamma: 7,
    negativePressureScale: 0.2,
    pressureMultMax: 8,
    density: 2.7,            // Stopiona ciężka skała
    conductivity: 1.5,
    specificHeat: 4.0,
    viscosity: 120.0,         // Bardzo wysoka lepkość (gęsty przepływ)
    latentHeat: 1.5,         // Ciepło utajone krzepnięcia (powolne stygnięcie)
    gasExpansion: 0,
    maxSpeed: 0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0.3,
    friction: 0.55,
  },
  water: {
    phase: "fluid",
    sticky: false,
    porosity: 0,
    blend: 0.98,          // Kalibracja: blend 0.999 marginalne (JDev~0.22, flipuje). 0.98 = zapas (JDev~0.11), wciąż płynne.
    // Z mniam: przy 1500 rozpędzone, rzadkie cząstki (strumień, rozbryzg) zderzały się w jednej komórce
    // i równanie stanu (gamma 7) rozrzucało je z 50–100 wu/s; przy 300 spokojnie, a ściśliwość na dnie
    // stawu wciąż poniżej 1%. Limit prędkości: rozpędzona kropla przeskakiwała komórki siatki.
    bulkModulus: 300,
    gamma: 7,
    negativePressureScale: 0.005,  // Density-based J trzyma wodę razem; negP tylko kapuje ekspansję brzegu przy rozlewaniu (małe = mało kohezji).
    pressureMultMax: 5,
    density: 1.0,            // Punkt odniesienia dla gęstości płynów
    conductivity: 0.6,
    specificHeat: 4.184,
    viscosity: 0,          // Niska lepkość (szybki przepływ)
    latentHeat: 334,         // kJ/kg, ciepło topnienia/krzepnięcia wody
    gasExpansion: 0,
    maxSpeed: 15,
    shearModulus: 600,       // aktywowane proporcjonalnie do solidFraction
    yieldStrength: 120,
    plasticFlow: 0,
    friction: 0,            // Jedyny płyn całkowicie bez tarcia — woda ślizga się swobodnie po ściankach/obstacle i meshu XPBD.
  },
  brine: {
    // Solanka (theminer): woda, tylko gęstsza (nasycona ~1.2) i trochę lepka. Bez ciepła utajonego —
    // zamarzanie i parowanie w G2P są tylko dla wody.
    phase: "fluid",
    sticky: false,
    porosity: 0,
    blend: 0.98,
    bulkModulus: 300,
    gamma: 7,
    negativePressureScale: 0.005,
    pressureMultMax: 5,
    density: 1.2,
    conductivity: 0.6,
    specificHeat: 3.3,
    viscosity: 0.2,
    latentHeat: 0,
    gasExpansion: 0,
    maxSpeed: 15,
    shearModulus: 600,
    yieldStrength: 120,
    plasticFlow: 0,
    friction: 0,
  },
  acid: {
    // Kwas (bosho-trash: bateria): ciecz jak solanka, tylko żre gruz — sypkie (gravel, junk, drzazgi, okruszki,
    // złom, sól, proch) przy kwasie znika, a kwas po mpmAcidGrains ziarnach zobojętnia się w solankę
    // (G2P, mpmAcidRate). Bryłom XPBD nic nie robi.
    phase: "fluid",
    sticky: false,
    porosity: 0,
    blend: 0.98,
    bulkModulus: 300,
    gamma: 7,
    negativePressureScale: 0.005,
    pressureMultMax: 5,
    density: 1.3,
    conductivity: 0.6,
    specificHeat: 3.5,
    viscosity: 0.1,
    latentHeat: 0,
    gasExpansion: 0,
    maxSpeed: 15,
    shearModulus: 600,
    yieldStrength: 120,
    plasticFlow: 0,
    friction: 0,
  },
  saltgrain: {
    // Sypka sól (theminer): granulat jak drzazgi, ale ciężki (kryształy halitu) i niepalny.
    // Sztywność, wykładnik i limit prędkości ze strojenia żwiru w mniam (podobna gęstość): przy
    // gamma 8 i bez limitu fala ciśnienia przechodziła w podkroku więcej niż komórkę i zrzucona
    // kupka wybuchała; rozpędzone ziarno w zbitej kupce to zalążek takiego wybuchu.
    phase: "solid",
    sticky: false,
    porosity: 0.4,
    blend: 0.7,
    bulkModulus: 1800,
    gamma: 4,
    negativePressureScale: 0.02,
    pressureMultMax: 5,
    density: 2.17,
    conductivity: 6.0,
    specificHeat: 0.88,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 180,
    yieldStrength: 3,
    plasticFlow: 0.9,
    friction: 0.65,
  },
  gunpowder: {
    // Czarny proch (bosho-trash: rakieta): drobny sypki jak sól, ale lekki (~1 g/cm³ nasypowo) i palny — ma
    // utleniacz w sobie, więc płonie bez powietrza, także zasypany, i to w ułamku sekundy (reactions.wgsl:
    // react_gunpowder). Mokry nie płonie (mpmQuenchWater).
    phase: "solid",
    sticky: false,
    porosity: 0.4,
    blend: 0.7,
    bulkModulus: 600,
    gamma: 4,
    negativePressureScale: 0.02,
    pressureMultMax: 5,
    density: 1.0,
    conductivity: 0.3,
    specificHeat: 1.0,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 180,
    yieldStrength: 1,
    plasticFlow: 0.9,
    friction: 0.6,
  },
  crumbs: {
    // Okruszki (gruz jedzenia — galareta: tort, onigiri, bento): drobne, lekkie, lekko lepkie ziarna. Palą się jak
    // trociny (przy tlenie), w dym.
    phase: "solid",
    sticky: false,
    porosity: 0.45,
    blend: 0.7,
    bulkModulus: 300,
    gamma: 4,
    negativePressureScale: 0.03,
    pressureMultMax: 5,
    density: 0.5,
    conductivity: 0.2,
    specificHeat: 2.0,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 180,
    yieldStrength: 4,
    plasticFlow: 0.9,
    friction: 0.75,
  },
  scrap: {
    // Plastikowy złom (gruz plastiku): lekkie płatki jak drzazgi — zahaczają o siebie, unoszą się na wodzie.
    // Płonie wolniej od trocin i tylko w dym (co) — kopci (reactions.wgsl).
    phase: "solid",
    sticky: false,
    porosity: 0.5,
    blend: 0.7,
    bulkModulus: 300,
    gamma: 4,
    negativePressureScale: 0.02,
    pressureMultMax: 5,
    density: 0.6,
    conductivity: 0.2,
    specificHeat: 1.5,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 180,
    yieldStrength: 3,
    plasticFlow: 0.9,
    friction: 0.7,
  },
  glass_shard: {
    // Drobne odłamki szkła, które opadają w wodzie i nie sklejają się w jednolitą masę.
    phase: "solid",
    sticky: false,
    porosity: 0.5,
    blend: 0.8,
    bulkModulus: 850,
    gamma: 4,
    negativePressureScale: 0,
    pressureMultMax: 6,
    density: 2.5,
    conductivity: 0.8,
    specificHeat: 0.84,
    viscosity: 0,
    latentHeat: 0,
    gasExpansion: 0,
    maxSpeed: 14,
    shearModulus: 220,
    yieldStrength: 0.5,
    plasticFlow: 0.9,
    friction: 0.45,
  },
  foam: {
    // Pianka montażowa (mniam: szybki beton z węża): lekka masa, która wiąże się w miejscu, gdzie trafi
    // w teren albo w już związaną piankę (sticky) — narasta od ściany. Kohezja mała: lepka w locie
    // zwijała się w sznury. Nie płonie. Zamianę związanej w teren robi gra.
    phase: "solid",
    sticky: true,
    porosity: 0.6,
    blend: 0.7,
    bulkModulus: 300,
    gamma: 4,
    negativePressureScale: 0.02,
    pressureMultMax: 5,
    density: 0.5,
    conductivity: 0.1,
    specificHeat: 1.5,
    viscosity: 0.0,
    latentHeat: 0.0,
    gasExpansion: 0,
    maxSpeed: 10,
    shearModulus: 200,
    yieldStrength: 1,
    plasticFlow: 0.9,
    friction: 0.9,
  },
};

export const DEFAULT_GAS_MATERIALS: Record<
  typeof materials.GasType.infer,
  typeof materials.MpmMaterial.infer
> = {
  methane: {
    // Gęstość i limit prędkości z mniam. Bez limitu gorące produkty wybuchu rozlatywały się po pół
    // ekranu w trzy klatki (przy 6 kula ognia ma ~2–3 wu, potem dym wznosi się chmurą) — dym i para tak samo.
    phase: "gas",
    sticky: false,
    porosity: 0,
    gasExpansion: 0.4,
    maxSpeed: 0,
    blend: 0.85,          // Kalibracja gazów: blend 0.85 najstabilniejszy
    bulkModulus: 60,      // Lekki gaz — wyższy stiffness by nie rozdmuchiwał się przy damp 0.995
    gamma: 1.3,
    negativePressureScale: 5.0,
    pressureMultMax: 2,
    // Lżejszy od powietrza: wypór g·(1 − 1/gęstość). Przy 0.55 wznosił się z 0.8 g i uciekał spod iskry (mniam).
    density: 0.85,
    conductivity: 0.03,
    specificHeat: 2.22,
    viscosity: 0.01,         // Bardzo niska oporność ruchu
    latentHeat: 0.0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0,
  },
  co: {
    // Tlenek węgla (czad) / dym — produkt spalania oleju i niepełnego spalania metanu. Ciśnienie jak
    // para: z pełnym rozprężaniem i bez podciśnienia dym wypełniał otwartą przestrzeń jak próżnię
    // i w ułamku sekundy rozlatywał się na pojedyncze cząstki po całym ekranie. Rozprężanie 0.1 (mniam):
    // chmura ciaśniejsza i gęstsza (ciemniejsza), wolniej się rozłazi.
    phase: "gas",
    sticky: false,
    porosity: 0,
    gasExpansion: 0.1,
    maxSpeed: 0,
    blend: 0.85,
    bulkModulus: 60,
    gamma: 1.4,
    negativePressureScale: 5.0,
    pressureMultMax: 2,
    density: 0.97,           // Minimalnie lżejszy od powietrza tła
    conductivity: 0.025,
    specificHeat: 1.04,
    viscosity: 0.01,
    latentHeat: 0.0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0,
  },
  steam: {
    // Para wodna. Ciśnienie jak metan: z pełnym rozprężaniem (gasExpansion 1) i bez podciśnienia
    // para wypełniała otwartą przestrzeń jak próżnię — chmura rozlatywała się w sekundę na
    // pojedyncze cząstki, za rzadkie, żeby skroplić się nawet zimne. Podciśnienie trzyma ją w kłębach;
    // gorąca dalej rozpręża się od temperatury.
    phase: "gas",
    sticky: false,
    porosity: 0,
    gasExpansion: 0.4,
    maxSpeed: 0,
    blend: 0.85,
    bulkModulus: 60,      // Jak metan — wyższy stiffness, by nie rozdmuchiwała się przy damp 0.995
    gamma: 1.33,
    negativePressureScale: 5.0,
    pressureMultMax: 2,
    density: 0.62,           // Gorąca, lekka para wodna
    conductivity: 0.02,
    specificHeat: 2.03,
    viscosity: 0.01,
    latentHeat: 2.26,        // Wysokie ciepło kondensacji z powrotem do wody
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0,
  },
  oxygen: {
    phase: "gas",
    sticky: false,
    porosity: 0,
    gasExpansion: 1,
    maxSpeed: 0,
    blend: 0.85,
    bulkModulus: 30,
    gamma: 1.4,
    negativePressureScale: 0.0,
    pressureMultMax: 2,
    density: 1.11,           // Cięższy od azotu, opada na dno komór
    conductivity: 0.026,
    specificHeat: 0.92,
    viscosity: 0.01,
    latentHeat: 0.0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0,
  },
  nitrogen: {
    // Gaz neutralny (tło/powietrze)
    phase: "gas",
    sticky: false,
    porosity: 0,
    gasExpansion: 1,
    maxSpeed: 0,
    blend: 0.85,
    bulkModulus: 30,
    gamma: 1.4,
    negativePressureScale: 0.0,
    pressureMultMax: 2,
    density: 1.0,            // Referencyjna gęstość gazu tła
    conductivity: 0.025,
    specificHeat: 1.04,
    viscosity: 0.01,
    latentHeat: 0.0,
    shearModulus: 0,
    yieldStrength: 0,
    plasticFlow: 0,
    friction: 0,
  },
};
