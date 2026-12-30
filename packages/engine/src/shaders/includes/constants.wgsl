const MPM_FP_SCALE: f32 = 1048576.0;
// Skale fixed-point dla akumulatorów XPBD (xpbd_acc.thermal i xpbd_acc.forces): zwykłe atomicAdd
// bez pętli CAS (Safari iOS nie kompiluje CAS, a na Adreno 610 CAS w solveMpmXpbdCollisions
// wpadał w kontencję > 1 s).
// thermal: krok 1/4096 K (0.00024 K), zakres i32 ±524k K (~524 jednoczesne kontakty po 1000 K bez zawinięcia); clamp ±1000 K przy odczycie.
const XPBD_THERMAL_FP_SCALE: f32 = 4096.0;
// forces: krok 1/1024 (~0.001), zakres i32 ±2.09M (1024× większy zapas niż MPM_FP_SCALE). Lustro w XpbdWorld.cs.
const XPBD_FORCE_FP_SCALE: f32 = 1024.0;
// Pola MpmGridNode sumowane w P2G są w stałym przecinku (atomicAdd na i32 przez bitcast): suma nie zależy od
// kolejności wątków, więc krok MPM jest deterministyczny. Masy, pędy i sumy wag: ±8192 na węzeł, krok 3.8e-6.
const MPM_GRID_FP_SCALE: f32 = 262144.0;
// Energia cieplna węzła Σ w·m·c·(T − MPM_HEAT_REF_TEMP): ±131072 na węzeł (lawa 1500°C przy komórce 1 wu
// to ~25k), krok 6.1e-5. Odniesienie 20°C trzyma typowe sceny blisko zera.
const MPM_HEAT_FP_SCALE: f32 = 16384.0;
const MPM_HEAT_REF_TEMP: f32 = 20.0;
const NO_IDX: u32 = 0xFFFFFFFFu;
// Drucker–Prager sypkich: granica plastyczności porównuje normę Frobeniusa dewiatora
// naprężeń z tarciem·dociskiem. Dla czystego ścinania τ norma = √2·τ, więc Coulomb τ ≤ μ·p
// to ‖s‖ ≤ √2·μ·p.
const MPM_DP_NORM: f32 = 1.41421356;
// Płaszczyzna ściany świata dla MPM leży tyle komórek ZA ścianą świata (patrz mpm_wall_bounds).
const MPM_WALL_OUTSET_CELLS: f32 = 1.5;
// Najmniejsza grubość krawędzi XPBD dla MPM (w komórkach; 0.15 wu przy komórce 0.5): cienki brzeg
// (kontur terenu, lina) musi być grubszy niż szum pozycji cząstek. Te same liczby w grid solve,
// kotwicy gęstości w G2P i CCD cząstek — inaczej woda widzi ścianę w trzech różnych miejscach.
const MPM_EDGE_MIN_RADIUS_CELLS: f32 = 0.3;
// Półka (Collider.oneWay) łapie cząstkę, która na początku podkroku była nad nią cała, z tym
// zapasem (wu) na ugięcie leżącej — tyle najwyżej wypycha jednym ruchem.
const ONE_WAY_SLOP: f32 = 0.02;
// Skala fixed-point sum pozycji w xpbd_acc.groupSum (accumulateGroupCentroids).
const GROUP_CENTROID_SCALE: f32 = 1024.0;
// Skala fixed-point przesunięć od więzów w xpbd_acc.jacobiDelta (solver Jacobiego): rozdzielczość
// 1e-6 wu, suma do ~2000 wu na cząstkę i iterację.
const JACOBI_SCALE: f32 = 1e6;
// Bit w state.phase: przebieg kotwic solvera Jacobiego (ta sama wartość w Physics.ts). Kotwice nie są
// uśredniane z innymi więzami cząstki — dłoń z kilkunastoma szprychami dostawała ułamek kotwicy.
const JACOBI_ANCHOR_PASS: u32 = 0x40000000u;
// Skala fixed-point sum masy, m·pozycji i m·prędkości w xpbd_acc.groupMotion* (accumulateGroupMotion).
// i32 mieści |Σ m·x| < 5e5 — wystarcza na kilkadziesiąt lekkich cząstek koła; ciężka, wielka bryła
// pod polem spin by się przepełniła.
const GROUP_MOTION_SCALE: f32 = 4096.0;
// Raport obiektów (object_report, reportObject*.wgsl). Te same liczby w Physics.ts (OBJECT_REPORT_*).
// Sumy m·(x − kotwica) i m·v w skali SCALE: i32 mieści |Σ| do ~2·10⁶ masa·wu (albo masa·wu/s)
// na obiekt. Masa w skali MASS_SCALE: u32 mieści Σm < 65536 na obiekt. Prostokąt: (OFFSET ∓ x) · SCALE jako u32.
const OBJECT_REPORT_SCALE: f32 = 1024.0;
const OBJECT_REPORT_MASS_SCALE: f32 = 65536.0;
const OBJECT_REPORT_BOX_OFFSET: f32 = 10000.0;
// Rozciągnięcie krawędzi (długość / spoczynkowa) i 2 × pole: fixed-point.
const OBJECT_REPORT_STRETCH_SCALE: f32 = 4096.0;
const OBJECT_REPORT_AREA_SCALE: f32 = 4096.0;
// Ścianka odwrócona: sinus kąta odwrócenia powyżej tego (≈ 3°), patrz reportObjectFaces.
const OBJECT_REPORT_INVERTED: f32 = 0.05;
// Raport kontaktów grup (xpbd_acc.groupContacts, Physics.setGroupContactReport, 8 słów na grupę):
// skala sum normalnych, próg podpory (normalna od powierzchni do ciała, n.y powyżej ≈ 80° od pionu)
// i flagi słowa 7 (z czym grupa się stykała w kroku).
const CONTACT_WORDS: u32 = 20u;
const CONTACT_NORMAL_SCALE: f32 = 1024.0;
const CONTACT_SUPPORT_NY: f32 = 0.17;
// Fixed-point sum prędkości płynu w raporcie kontaktów (wu/s · skala, i32).
const CONTACT_VELOCITY_SCALE: f32 = 256.0;
// Fixed-point sumy gęstości sypkiego w raporcie kontaktów.
const CONTACT_DENSITY_SCALE: f32 = 64.0;
const CONTACT_STATIC: u32 = 1u;
const CONTACT_DYNAMIC: u32 = 2u;
const CONTACT_COLLIDER: u32 = 4u;
const CONTACT_MPM_SOLID: u32 = 8u;
const CONTACT_MPM_FLUID: u32 = 16u;
const CONTACT_MPM_GAS: u32 = 32u;
// Sonda kontaktu (lustro ENGINE.PARTICLE_CONTACT_SHIFT / MASK, schema/src/engine.ts): bity 1–7 Particle.flags to kanał
// raportu kontaktów (grupa 1..127), do którego kontakt cząstki trafia oprócz raportu jej grupy kolizji; 0 — bez sondy.
const PARTICLE_CONTACT_SHIFT: u32 = 1u;
const PARTICLE_CONTACT_BITS: u32 = 127u;
fn contactChannel(flags: u32) -> u32 { return (flags >> PARTICLE_CONTACT_SHIFT) & PARTICLE_CONTACT_BITS; }

// Zasięg szukania brzegu nieruchomej bryły dla MPM w jej środku (solveMpmXpbdCollisions). Skan ±2
// komórek siatki krawędzi (1.6 wu) widzi środki odcinków do 3.2 wu — głębiej MPM zostaje w środku.
const MPM_SOLID_SEARCH: f32 = 3.0;

// Upakowanie sypkiego MPM (mpmG2p): poniżej LO ziarno leci balistycznie, powyżej HI bierze prędkość
// z siatki jak kupka, pomiędzy — mieszanka.
const SPARSE_GRAIN_LO: f32 = 0.15;
const SPARSE_GRAIN_HI: f32 = 0.4;

// Bity w SimulationState.mpmFlags:
// 1 — MPM jako efekt wizualny (bez reakcji siłowej, cieplnej, korozji i raportu kontaktów na bryły XPBD).
const MPM_FLAG_NO_XPBD_FEEDBACK: u32 = 1u;
