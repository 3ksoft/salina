// Stałe pojemności silnika — świadomie BEZ importów.
//
// Czyta je zarówno schema (budowa scope arktype, build-time), jak i runtimeowa tabela
// buforów w packages/engine/src/physics.layout.ts. Gdyby siedziały w schema.ts, ta druga
// ciągnęłaby ze sobą cały scope arktype — czyli dokładnie to, czego artefakt ma unikać.

export const ENGINE = {
  MAX_PARTICLES: 8192 * 4,
  MAX_CONSTRAINTS: 8192 * 8,
  MPM_MAX_PARTICLES: 16384,
  // Pojemność siatki MPM (bufory). Faktyczną rozdzielczość wybiera Physics.mpmCellSize:
  // domyślne 0.5 wu = 256² na domenie MPM_DOMAIN (jak dawniej), 0.25 = 512² (drobniejsza woda
  // dla gier w mniejszej skali). Grid solve i czyszczenie idą tylko po używanej części.
  MPM_GRID_RES: 512,
  MPM_GRID_SIZE: 512 * 512,
  // Kafle 8×8 węzłów siatki MPM (1 kafel = 1 workgroup 64 wątków w mpmGridSolve, dispatch indirect).
  MPM_GRID_TILES: (512 / 8) * (512 / 8),
  MPM_GRID_TILE_WORDS: ((512 / 8) * (512 / 8)) / 32,
  MPM_DOMAIN: 128,
  MAX_SOLVER_ITERATIONS: 32,
  TOPOLOGY_EDGE_SLOTS: 131072,
  PARTICLE_FLAG_MESH: 1,
  // Sonda kontaktu w Particle.flags: bity 1–7 = kanał raportu kontaktów (grupa 1..127, Physics.reserveContactGroups;
  // 0 — bez sondy). Kontakt takiej cząstki liczy się do raportu jej grupy kolizji ORAZ do raportu kanału — np. osobno
  // podeszwa, dłoń, głowa postaci, która cała jest jedną grupą. Lustro w constants.wgsl (PARTICLE_CONTACT_*).
  PARTICLE_CONTACT_SHIFT: 1,
  PARTICLE_CONTACT_MASK: 0x7f << 1,
  // UV tekstury bryły w Particle.flags: bity 8–15 = u, 16–23 = v (0..255 na PARTICLE_UV_RANGE
  // wu od rogu bboxa mesha), bit 24 = UV ważne. Flags przeżywa GPU vertex-split, więc odłamek
  // zachowuje teksturę. Renderer (render.solid.wgsl) rozpakowuje to samo — zmiana tu = tam.
  PARTICLE_FLAG_UV: 1 << 24,
  PARTICLE_UV_RANGE: 32,
  // Wysyp w Particle.flags: bity 25–29 = wartość MpmType + 1 (0 — wg materiału bryły, Physics.fractureMaterials).
  // Cząstka z wysypem sypie przy śmierci ścianki (większość jej wierzchołków) i przy degradeXpbd* ten MPM
  // zamiast gruzu materiału — zawartość przedmiotu: sok w kartonie, woda w szklanej kuli. Lustro
  // w markDeadFaces.wgsl.
  PARTICLE_SPILL_SHIFT: 25,
  PARTICLE_SPILL_MASK: 0x1f << 25,
  /** Trójkąty z tych cząstek rysujemy przed kompozycją płynu MPM. */
  PARTICLE_FLAG_BEHIND_FLUID: 1 << 30,
  /** Węzły konstrukcyjne bez własnego gruzu. Przy pęknięciu nie wnoszą pola do wysypu MPM. */
  PARTICLE_FLAG_NO_DEBRIS: 0x80000000,
  // Pojemność siatki kolizji XPBD (collision_grid, constraint_grid) w komórkach. Faktyczny prostokąt
  // liczy Physics z worldBounds (params.collisionGrid*), np. pas 1100 × 120 wu przy komórce 1.6 to
  // ~690 × 75 ≈ 52k komórek. Czyszczenie, skan i radix idą tylko po używanej części.
  COLLISION_GRID_SIZE: 64 * 1024,
  WORKGROUPS: 512,
  // Sloty sensorów (Physics.setSensors rzuca powyżej).
  MAX_SENSORS: 64,
  // Sloty koliderów (Physics.setColliders rzuca powyżej).
  MAX_COLLIDERS: 256,
  // Sloty przeniesień — pomp (Physics.setTransfers rzuca powyżej).
  MAX_TRANSFERS: 256,
  // Materiały MPM: po jednym na wartość MpmType (Simulation.materials, liczniki absorberów).
  MPM_MATERIALS: 19,
  // Liczniki tally (Absorber.tally, Transfer.tally, AbsorbSensor.tally = 1..ABSORB_TALLIES),
  // każdy z osobną liczbą na materiał MPM (Spatials.absorbed).
  ABSORB_TALLIES: 64,
  // Porty pola powietrza (Physics.air.setPort): bajt portu w węźle, 0 = bez portu, więc 1..255.
  AIR_PORTS: 256,
  // Źródła gazów pola powietrza (Physics.air.setSources rzuca powyżej): oddech postaci, kaganki.
  AIR_SOURCES: 64,
};

// MOBILE LIMITS
// export const ENGINE = {
//   MAX_PARTICLES: 2048,
//   MAX_CONSTRAINTS: 2048 * 8,
//   MPM_MAX_PARTICLES: 2048,
//   MPM_GRID_RES: 128,
//   MPM_GRID_SIZE: 128 * 128,
//   MPM_DOMAIN: 128,
//   MAX_SOLVER_ITERATIONS: 32,
//   TOPOLOGY_EDGE_SLOTS: 2048 * 8,
//   PARTICLE_FLAG_MESH: 1,
//   COLLISION_GRID_SIZE: 64 * 64,
//   WORKGROUPS: 128,
// };
