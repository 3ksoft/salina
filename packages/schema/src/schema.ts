import { Shader, Binding, wgsl, scope } from "@schema-pop/schema";

import { $materials } from "./materials";

export const ENGINE = {
  MAX_PARTICLES: 8192 * 2,
  MAX_CONSTRAINTS: 8192 * 8,
  MPM_MAX_PARTICLES: 16384 * 4,
  MPM_GRID_RES: 256,
  MPM_GRID_SIZE: 256 * 256,
  MPM_DOMAIN: 128,
  MAX_COLORS: 32,
  TOPOLOGY_EDGE_SLOTS: 131072,
  PARTICLE_FLAG_MESH: 1,
  COLLISION_GRID_SIZE: 64 * 64,
  WORKGROUPS: 512,
};

// MOBILE LIMITS
// export const ENGINE = {
//   MAX_PARTICLES: 2048,
//   MAX_CONSTRAINTS: 2048 * 8,
//   MPM_MAX_PARTICLES: 2048,
//   MPM_GRID_RES: 128,
//   MPM_GRID_SIZE: 128 * 128,
//   MPM_DOMAIN: 128,
//   MAX_COLORS: 32,
//   TOPOLOGY_EDGE_SLOTS: 2048 * 8,
//   PARTICLE_FLAG_MESH: 1,
//   COLLISION_GRID_SIZE: 64 * 64,
//   WORKGROUPS: 128,
// };

const util = scope({
  Binding: Binding,
  Shader: Shader,
});

export const $ = scope({
  ...wgsl.import(),
  ...util.import(),
  ...$materials.export(),

  MpmGridNode: {
    mass: "au32",
    velX: "au32",
    velY: "au32",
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
  },

  none: {
    kind: "'none'",
  },

  AtomicVec2i: {
    x: "au32",
    y: "au32",
  },

  SdfShape: "'circle' | 'box' | 'rounded_box' | 'capsule' | 'ring' | 'ellipse'| 'rhombus'",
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
    color: "u32",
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
  },

  Constraint: "none | DistanceConstraint | BendingConstraint | AreaConstraint | AnchorConstraint",

  Absorber: {
    "...": "Sdf",
    kind: "'absorber'",
    pos: ["vec2f", "=", () => [0, 0]],
    rotation: "f32 = 0",
    filterGas: "u32",
    enabled: "boolean = true",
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
  ForceField: "'cone' | 'force' | 'gravity' | 'radial' | 'vortex'",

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
  },

  MeshFace: {
    idxA: "u32",
    idxB: "u32",
    idxC: "u32",
    objectId: "u32",
    alive: "boolean = true",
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
  },

  SimulationParams: {
    substeps: "u32",
    constraintIterations: "u32",
    collisionIterations: "u32",
    globalDamping: "f32",
    mpmDamping: "f32",
    mpmGasDamping: "f32",
    mpmDrag: "f32",
    mpmFluidDiffusion: "f32",
    jMin: "f32",
    jMax: "f32",
    jRelaxationRate: "f32",
    mpmXpbdStiffness: "f32",
    mpmXpbdMaxForce: "f32",
    mpmXpbdGasResponse: "f32",
    mpmXpbdFluidResponse: "f32",
    mpmXpbdSolidResponse: "f32",
    enableReactions: "u32",
    enableDistanceConstraints: "u32",
    enableBendingConstraints: "u32",
    enableAreaConstraints: "u32",
    enableAnchorConstraints: "u32",
    worldBounds: "f32[] == 4",
    isPaused: "u32",
    phase: "u32",
    dt: "f32",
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
  },

  Simulation: {
    absorbers: "GameObject[] == 16",
    heaters: "GameObject[] == 16",
    forces: "GameObject[] == 16",
    params: "SimulationParams",
    materials: "MpmMaterial[] == 11",
    xpbd_materials: "XpbdMaterial[] == 9",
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
  },

  XpbdAccumulators: {
    forces: `AtomicVec2i[] == ${ENGINE.MAX_PARTICLES}`,
    deltas: `AtomicVec2i[] == ${ENGINE.MAX_PARTICLES}`,
    thermal: `au32[] == ${ENGINE.MAX_PARTICLES}`,
  },

  // Mały, niezależny od queries ring fizycznych impactów dla audio. GPU zapisuje
  // semantyczny sygnał (pozycja/energia/materiał), nigdy parametry syntezatora.
  AudioImpact: {
    pos: "vec2f",
    energy: "f32",
    material: "u32",
    groupId: "u32",
  },

  AudioSignals: {
    enabled: "u32",
    cursor: "au32",
    impacts: "AudioImpact[] == 32",
  },

  Physics: {
    // Simulation is shared with the renderer and compute pipelines through storage-read.
    simulation: `Binding<0, 0, 'storage-read', Simulation>`,
    state: `Binding<0, 1, 'storage-write', SimulationState>`,
    spatials: `Binding<0, 2, 'storage-write', Spatials>`,

    particles: `Binding<1, 0, 'storage-write', Particle[] == ${ENGINE.MAX_PARTICLES} >`,
    particles_snap: `Binding<1, 1, 'storage-write', Particle[] == ${ENGINE.MAX_PARTICLES}>`,
    constraints: `Binding<1, 2, 'storage-write', Constraint[] == ${ENGINE.MAX_CONSTRAINTS}>`,
    xpbd_acc: `Binding<1, 3, 'storage-write', XpbdAccumulators>`,
    mesh_faces: `Binding<1, 4, 'storage-write', MeshFace[] == ${ENGINE.MAX_CONSTRAINTS}>`,
    mesh_topology: `Binding<1, 5, 'storage-write', MeshTopology>`,
    structural_degree: `Binding<1, 6, 'storage-write', StructuralDegrees>`,
    structural_degree_snapshot: `Binding<1, 7, 'storage-write', u32[] == ${ENGINE.MAX_PARTICLES}>`,
    xpbd_alloc: `Binding<1, 8, 'storage-write', XpbdAllocator>`,
    constraint_order: `Binding<1, 9, 'storage-read', u32[] == ${ENGINE.MAX_CONSTRAINTS}>`,

    mpm_particles: `Binding<2, 0, 'storage-write', MpmParticle[] == ${ENGINE.MPM_MAX_PARTICLES}>`,
    mpm_grid: `Binding<2, 1, 'storage-write', MpmGridNode[] == ${ENGINE.MPM_GRID_SIZE}>`,

    spatial_sort: `Binding<3, 0, 'storage-write', SpatialSortWorkspace>`,
    queries: `Binding<3, 1, 'storage-write', Query[] == 4>`,
    spawnRequest: `Binding<3, 2, 'storage-write', SpawnRequest>`,
    audioSignals: `Binding<3, 3, 'storage-write', AudioSignals>`,

    // 3:3 (audioSignals): kontakt z granicą świata (worldBounds = podłoga/ściany toya)
    // rozwiązuje integrate — bez emisji stąd zrzut na dno byłby bezgłośny.
    integrate: `Shader<string, 'integrate', '0:0,1,2;1:0,1,3;3:3', 64>`,
    countConstraintRefs: `Shader<string, 'countConstraintRefs', '1:2,3,6', 64>`,
    solveConstraints: `Shader<string, 'solveConstraints', '0:0,1,2;1:0,2,9', 64>`,
    applyZonesXpbd: `Shader<string, 'applyZonesXpbd', '0:0,1,2;1:0,3', 64>`,
    solveXpbdHeatConduction: `Shader<string, 'solveXpbdHeatConduction', '0:0,1,2;1:0,2,3', 64>`,

    solveMpmXpbdCollisions: `Shader<string, 'solveMpmXpbdCollisions', '0:0,1,2;1:0,2,3;2:0', 64>`,

    mpmErase: `Shader<string, 'mpmErase', '0:0,1,2;2:0', 64>`,
    mpmClearGrid: `Shader<string, 'mpmClearGrid', '2:1', 64>`,
    buildMpmSortKeys: `Shader<string, 'buildMpmSortKeys', '0:1;2:0;3:0', 64>`,
    finalizeMpmSortRanges: `Shader<string, 'finalizeMpmSortRanges', '0:1;3:0', 64>`,
    compactMpmActiveCells: `Shader<string, 'compactMpmActiveCells', '3:0', 256>`,
    mpmP2g: `Shader<string, 'mpmP2g', '0:0,1,2;2:0,1;3:0', 64>`,
    // Grid solve reads XPBD boundary edges and accumulates the equal-and-opposite
    // contact impulse.  Keeping contact on the MPM grid makes C/J see the same
    // boundary condition as particle velocity.
    mpmGridSolve: `Shader<string, 'mpmGridSolve', '0:0,1,2;1:0,2,3;2:1', 64>`,
    // G2P density anchoring uses the same XPBD boundary hash to avoid treating a
    // truncated wall kernel as real fluid expansion.
    mpmG2p: `Shader<string, 'mpmG2p', '0:0,1,2;1:0,2;2:0,1;3:0', 64>`,
    applyZonesMpm: `Shader<string, 'applyZonesMpm', '0:0,1,2;2:0', 64>`,
    processQueriesMpm: `Shader<string, 'processQueriesMpm', '2:0;3:1', 64>`,
    processQueriesXpbd: `Shader<string, 'processQueriesXpbd', '0:0,1,2;1:0,2;3:1', 64>`,
    clearGrid: `Shader<string, 'clearGrid', '0:2', 64>`,
    buildGridSnap: `Shader<string, 'buildGridSnap', '0:0,1,2;1:1;3:0', 64>`,
    scanGridSnap: `Shader<string, 'scanGridSnap', '0:2;3:0', 256>`,
    scatterGridSnap: `Shader<string, 'scatterGridSnap', '0:2;3:0', 64>`,
    finalizeGridSnapRadix: `Shader<string, 'finalizeGridSnapRadix', '0:2;1:8;3:0', 64>`,
    solveMeshCollisions: `Shader<string, 'solveMeshCollisions', '0:0,1,2;1:0,1,2,3;3:3', 64>`,
    clearMeshDeltas: `Shader<string, 'clearMeshDeltas', '1:0,3', 64>`,
    applyMeshDeltas: `Shader<string, 'applyMeshDeltas', '1:0,3', 64>`,
    clearConstraintGrid: `Shader<string, 'clearConstraintGrid', '0:2', 64>`,
    buildConstraintGrid: `Shader<string, 'buildConstraintGrid', '0:0,1;1:0,2;3:0', 64>`,
    finalizeConstraintGrid: `Shader<string, 'finalizeConstraintGrid', '0:2;1:8;3:0', 64>`,
    buildMeshTopology: `Shader<string, 'buildMeshTopology', '1:4,5', 64>`,
    attachMeshTopologyConstraints: `Shader<string, 'attachMeshTopologyConstraints', '1:2,5', 64>`,
    updateMeshBoundaries: `Shader<string, 'updateMeshBoundaries', '1:2,5', 64>`,
    markDeadFaces: `Shader<string, 'markDeadFaces', '1:2,4,5', 64>`,
    initFaceComponents: `Shader<string, 'initFaceComponents', '1:5', 64>`,
    unionFaceComponents: `Shader<string, 'unionFaceComponents', '1:2,5', 64>`,
    compressFaceComponents: `Shader<string, 'compressFaceComponents', '1:5', 64>`,
    initVertexSplit: `Shader<string, 'initVertexSplit', '1:5', 64>`,
    findPrimaryFaceComponents: `Shader<string, 'findPrimaryFaceComponents', '1:4,5', 64>`,
    claimVertexSplits: `Shader<string, 'claimVertexSplits', '1:0,4,5,8', 64>`,
    planVertexSplit: `Shader<string, 'planVertexSplit', '1:4,5', 64>`,
    rewriteSplitConstraints: `Shader<string, 'rewriteSplitConstraints', '1:2,4,5', 64>`,
    applyVertexSplit: `Shader<string, 'applyVertexSplit', '1:4,5', 64>`,
    clearStructuralDegree: `Shader<string, 'clearStructuralDegree', '1:6', 64>`,
    snapshotStructuralDegree: `Shader<string, 'snapshotStructuralDegree', '1:0,5,6,7', 64>`,
    peelDanglingMeshConstraints: `Shader<string, 'peelDanglingMeshConstraints', '1:2,5,6', 64>`,
  },
});

export const schema = $.export();

export const SimulationParamsDefaults = {
  substeps: 4,
  constraintIterations: 8,
  collisionIterations: 1,
  globalDamping: 0.99999,
  mpmDamping: 0.99995,
  mpmGasDamping: 0.995,
  mpmDrag: 10,
  mpmFluidDiffusion: 0,
  jMin: 0.1,
  jMax: 2,
  jRelaxationRate: 2,
  mpmXpbdStiffness: 50,
  mpmXpbdMaxForce: 150,
  mpmXpbdGasResponse: 0.2,
  mpmXpbdFluidResponse: 1,
  mpmXpbdSolidResponse: 2,
  enableReactions: 1,
  enableDistanceConstraints: 1,
  enableBendingConstraints: 1,
  enableAreaConstraints: 1,
  enableAnchorConstraints: 1,
  worldBounds: [-25.6, -51.2, 25.6, 51.2],
  isPaused: 0,
  phase: 0,
  dt: 0,
};

export const SimulationStateDefaults = {
  worldBounds: [0, 0, 0, 0],
  domainOffset: [0, 0],
  erasePos: [0, 0],
  eraseActive: 0,
  eraseRadiusSq: 0,
  mpm_dx: 0,
  mpm_invDx: 0,
  mpmGridRes: ENGINE.MPM_GRID_RES,
  mpmGridCellSize: ENGINE.MPM_DOMAIN / ENGINE.MPM_GRID_RES,
  phase: 0,
  constraintOffset: 0,
  constraintCount: 0,
  dt: 0,
};
