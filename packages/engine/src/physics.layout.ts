// Tabela zasobów fizyki — kształt silnika bez ani jednego importu arktype.
//
// Czyta ją i build (definition.ts, żeby zlinkować artefakt) i runtime (Physics.ts,
// żeby wiedzieć jak nazywają się bufory i w jakiej kolejności dispatchować programy).
// Rozdział jest po to, żeby runtime nie ciągnął @schema-pop ani scope arktype —
// artefakt niesie już wszystko, co fizyczne.
import { ENGINE } from "../../schema/src/engine";

/**
 * Bufory fizyki. `group` odpowiada podziałowi z oryginalnego schematu:
 *   0 — stan globalny symulacji, 1 — XPBD, 2 — MPM, 3 — usługi (sort/query/spawn/audio).
 *
 * `representation: "packed"` to bufory, które shadery czytają jako słowa `array<u32, N>`: przez akcesory
 * pól Sandblastera (`simulation_params_dt()`) albo całe, generowanym `unpack_*`. Reszta jest widziana
 * jako natywny struct.
 *
 * `simulation`, `spatials`, `xpbd_acc`, `mesh_topology` i `spatial_sort` są packed, bo mają pola od 32 KiB
 * w górę, a Adreno 610 źle adresuje pola structa `storage` powyżej tej granicy (sandblaster/docs/device-quirks.md).
 */
export const PHYSICS_BUFFERS = {
  simulation: { group: 0, type: "Simulation", access: "read-only-storage", representation: "packed" },
  state_raw: { group: 0, type: "SimulationState", representation: "packed" },
  spatials: { group: 0, type: "Spatials", representation: "packed" },

  particles: { group: 1, type: "Particle", count: ENGINE.MAX_PARTICLES, representation: "packed" },
  particles_snap: { group: 1, type: "Particle", count: ENGINE.MAX_PARTICLES, representation: "packed" },
  constraints: { group: 1, type: "Constraint", count: ENGINE.MAX_CONSTRAINTS },
  xpbd_acc: { group: 1, type: "XpbdAccumulators", representation: "packed" },
  mesh_faces: { group: 1, type: "MeshFace", count: ENGINE.MAX_CONSTRAINTS, representation: "packed" },
  mesh_topology: { group: 1, type: "MeshTopology", representation: "packed" },
  structural_degree: { group: 1, type: "StructuralDegrees" },
  structural_degree_snapshot: { group: 1, type: "u32", count: ENGINE.MAX_PARTICLES },
  xpbd_alloc: { group: 1, type: "XpbdAllocator" },
  constraint_order: {
    group: 1,
    type: "u32",
    count: ENGINE.MAX_CONSTRAINTS,
    access: "read-only-storage",
  },

  mpm_particles: {
    group: 2,
    type: "MpmParticle",
    count: ENGINE.MPM_MAX_PARTICLES,
    representation: "packed",
  },
  mpm_grid: { group: 2, type: "MpmGridNode", count: ENGINE.MPM_GRID_SIZE },
  // Pole powietrza na węzłach siatki MPM (ten sam indeks). air_cells pisze gra (Physics.air.setCells):
  // bity 0–7 przewodność (0..255 → 0..1), 8–15 port. air_k to przewodność po MPM (airPrepare),
  // air_phi to ciśnienie — trwałe między krokami, solver startuje od poprzedniego.
  air_cells: { group: 2, type: "u32", count: ENGINE.MPM_GRID_SIZE },
  air_k: { group: 2, type: "f32", count: ENGINE.MPM_GRID_SIZE },
  air_phi: { group: 2, type: "f32", count: ENGINE.MPM_GRID_SIZE },
  // Stężenia na węzłach (airGas): x — zużyte powietrze (0 świeże, 1 bez tlenu), y–w na później (metan, CO,
  // temperatura). air_gas_tmp to wynik kroku, Physics kopiuje go z powrotem do air_gas.
  air_gas: { group: 2, type: "vec4f", count: ENGINE.MPM_GRID_SIZE },
  air_gas_tmp: { group: 2, type: "vec4f", count: ENGINE.MPM_GRID_SIZE },
  air_ports: { group: 2, type: "AirPorts", access: "read-only-storage" },
  // Physics podmienia go per dispatch (kolor szachownicy) — jak state_raw.
  air_pass: { group: 2, type: "AirPass", access: "read-only-storage" },

  spatial_sort: { group: 3, type: "SpatialSortWorkspace", representation: "packed" },
  mpm_grid_tiles: { group: 3, type: "MpmGridTiles", representation: "packed" },
  queries: { group: 3, type: "Query", count: 4 },
  spawnRequest: { group: 3, type: "SpawnRequest" },
  audioSignals: { group: 3, type: "AudioSignals" },
  sensors: { group: 3, type: "Sensor", count: ENGINE.MAX_SENSORS },
  constraintBreaks: { group: 3, type: "ConstraintBreaks" },
  // Martwe ścianki siatek (markDeadFaces) — Physics sypie w ich miejscu MPM (fractureGrains).
  faceDeaths: { group: 3, type: "FaceDeaths" },
  // Raport obiektów (Physics.objectReports) — redukcja per objectId, kopiowana na CPU zamiast pozycji.
  object_report: { group: 3, type: "ObjectReports" },
} as const satisfies Record<string, PhysicsBufferSpec>;

/**
 * Ustawienia analizatora schematu dla buforów fizyki — te same co codegen w packages/schema/src/cli.ts.
 * Każdy silnik Sandblastera, który deklaruje bufory fizyki (salina przy budowie artefaktu, gra w
 * createPhysicsExtension), MUSI ich użyć: inne ustawienia to inne offsety pól w tych samych bajtach.
 */
export const PHYSICS_SCHEMA_OPTIONS = { schemaName: "gpu", layout: "std430", autoSort: true, autoPack: false } as const;

export interface PhysicsBufferSpec {
  readonly group: number;
  readonly type: string;
  readonly count?: number;
  readonly representation?: "native" | "packed";
  readonly access?: "storage" | "read-only-storage";
}

export type PhysicsBufferName = keyof typeof PHYSICS_BUFFERS;

/**
 * Program → bufory, których używa. Kolejność w obrębie grupy wyznacza numery bindingów,
 * więc trzymamy ją rosnąco wg grupy (tak jak czyta się to w shaderze).
 */
export const PHYSICS_PROGRAMS = {
  integrate: ["simulation", "state_raw", "spatials", "particles", "particles_snap", "xpbd_acc", "audioSignals"],
  countConstraintRefs: ["simulation", "state_raw", "particles", "constraints", "xpbd_acc", "structural_degree"],
  solveConstraints: ["simulation", "state_raw", "spatials", "particles", "constraints", "constraint_order", "xpbd_acc", "constraintBreaks"],
  applyJacobi: ["simulation", "state_raw", "particles", "xpbd_acc"],
  applyZonesXpbd: ["simulation", "state_raw", "spatials", "particles", "xpbd_acc"],
  solveXpbdHeatConduction: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc"],
  solveMpmXpbdCollisions: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "mpm_particles", "spatial_sort"],
  solveMpmXpbdCollisionsLite: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "mpm_particles", "spatial_sort"],
  mpmDeclump: ["simulation", "state_raw", "spatials", "particles", "constraints", "mpm_particles", "spatial_sort"],
  mpmErase: ["simulation", "state_raw", "spatials", "mpm_particles"],
  mpmClearGrid: ["mpm_grid"],
  buildMpmSortKeys: ["state_raw", "mpm_particles", "spatial_sort"],
  finalizeMpmSortRanges: ["state_raw", "spatial_sort", "mpm_grid_tiles"],
  compactMpmActiveCells: ["state_raw", "spatial_sort"],
  mpmP2g: ["simulation", "state_raw", "spatials", "mpm_particles", "mpm_grid", "spatial_sort"],
  mpmGridSolve: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "mpm_grid", "mpm_grid_tiles"],
  mpmG2p: ["simulation", "state_raw", "spatials", "particles", "constraints", "mpm_particles", "mpm_grid", "spatial_sort"],
  mpmReactions: ["simulation", "state_raw", "spatials", "mpm_particles", "mpm_grid", "spatial_sort"],
  mpmBallistic: ["simulation", "state_raw", "mpm_particles", "spatial_sort"],
  prepareTransfers: ["simulation", "state_raw", "spatials", "mpm_grid"],
  airPrepare: ["mpm_grid", "air_cells", "air_k", "air_phi", "air_ports", "air_pass", "air_gas"],
  airSolve: ["air_cells", "air_k", "air_phi", "air_ports", "air_pass", "air_gas"],
  airGas: ["mpm_grid", "air_cells", "air_k", "air_phi", "air_ports", "air_pass", "air_gas", "air_gas_tmp"],
  applyZonesMpm: ["simulation", "state_raw", "spatials", "mpm_particles"],
  processQueriesMpm: ["mpm_particles", "queries"],
  processQueriesXpbd: ["simulation", "state_raw", "spatials", "particles", "constraints", "queries"],
  processSensors: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_alloc", "mpm_particles", "sensors"],
  clearGrid: ["spatials"],
  // xpbd_acc — maska staticCells (komórki z nieruchomą cząstką) dla duchów.
  buildGridSnap: ["simulation", "state_raw", "spatials", "particles_snap", "spatial_sort", "xpbd_acc"],
  // simulation — skan idzie tylko po używanej części siatki (params.collisionGrid*); state_raw dla helpers.
  scanGridSnap: ["simulation", "state_raw", "spatials", "spatial_sort"],
  scatterGridSnap: ["spatials", "spatial_sort"],
  finalizeGridSnapRadix: ["spatials", "xpbd_alloc", "spatial_sort"],
  accumulateGroupCentroids: ["simulation", "state_raw", "particles", "particles_snap", "xpbd_acc"],
  accumulateGroupMotion: ["simulation", "state_raw", "particles", "xpbd_acc"],
  resolvePenetrations: ["simulation", "state_raw", "spatials", "particles", "particles_snap", "constraints", "xpbd_acc"],
  solveMeshCollisions: ["simulation", "state_raw", "spatials", "particles", "particles_snap", "constraints", "xpbd_acc", "audioSignals"],
  solveColliders: ["simulation", "state_raw", "particles", "xpbd_acc"],
  clearMeshDeltas: ["particles", "xpbd_acc"],
  applyMeshDeltas: ["particles", "xpbd_acc"],
  clearConstraintGrid: ["spatials"],
  buildConstraintGrid: ["simulation", "state_raw", "particles", "constraints", "xpbd_acc", "spatial_sort"],
  finalizeConstraintGrid: ["spatials", "xpbd_alloc", "spatial_sort"],
  buildMeshTopology: ["mesh_faces", "mesh_topology"],
  attachMeshTopologyConstraints: ["constraints", "mesh_topology"],
  updateMeshBoundaries: ["particles", "constraints", "mesh_faces", "mesh_topology"],
  markDeadFaces: ["simulation", "state_raw", "particles", "constraints", "mesh_faces", "mesh_topology", "faceDeaths", "xpbd_acc"],
  tearCrossedConstraints: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "constraintBreaks"],
  initFaceComponents: ["mesh_topology"],
  unionFaceComponents: ["constraints", "mesh_topology"],
  compressFaceComponents: ["mesh_topology"],
  initVertexSplit: ["mesh_topology"],
  findPrimaryFaceComponents: ["mesh_faces", "mesh_topology"],
  claimVertexSplits: ["particles", "mesh_faces", "mesh_topology", "xpbd_alloc"],
  planVertexSplit: ["mesh_faces", "mesh_topology"],
  rewriteSplitConstraints: ["particles", "constraints", "mesh_faces", "mesh_topology"],
  applyVertexSplit: ["mesh_faces", "mesh_topology"],
  clearStructuralDegree: ["structural_degree"],
  snapshotStructuralDegree: ["particles", "mesh_topology", "structural_degree", "structural_degree_snapshot"],
  peelDanglingMeshConstraints: ["constraints", "mesh_topology", "structural_degree"],
  reportObjectAnchors: ["particles", "object_report"],
  reportObjectParticles: ["simulation", "state_raw", "particles", "object_report"],
  reportObjectFinish: ["particles", "object_report"],
  reportObjectEdges: ["simulation", "state_raw", "particles", "constraints", "object_report"],
  reportObjectFaces: ["particles", "mesh_faces", "object_report"],
} as const satisfies Record<string, readonly PhysicsBufferName[]>;

export type PhysicsProgramName = keyof typeof PHYSICS_PROGRAMS;
export const PHYSICS_PROGRAM_NAMES = Object.keys(PHYSICS_PROGRAMS) as PhysicsProgramName[];
