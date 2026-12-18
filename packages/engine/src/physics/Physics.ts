import * as S from "../util";
import {
  ENGINE,
  DEFAULT_SOLID_MATERIALS,
  DEFAULT_FLUID_MATERIALS,
  DEFAULT_GAS_MATERIALS,
} from "../util";

import { RadixSort } from "../util/RadixSort";
import radixSortCode from "../shaders/radixSort.wgsl?raw";
import type { AnyComputeHandle, Sandometer, SandometerOptions, SandometerReport } from "@sandblaster/core";
import { createPhysicsRuntime, type GpuResources, type PhysicsRuntime } from "../physics.runtime";
import type { PhysicsProgramName } from "../physics.layout";

export interface PhysicsInitOptions {
  enableQueries?: boolean;
  enableAudioSignals?: boolean;
}

export interface PhysicsAudioImpact {
  pos: [number, number];
  energy: number;
  material: number;
  groupId: number;
}

/** Paliwo MPM, które spłonęło do końca (Physics.combustionEvents): pozycja, masa, materiał paliwa. */
export interface CombustionEvent {
  pos: [number, number];
  mass: number;
  material: S.MpmType;
}

/** Nazwa materiału MPM po numerze (MpmBurn.material) — dekoder enumu z kodeka. */
const MPM_TYPE_BY_ID: S.MpmType[] = Array.from({ length: S.SIMULATION_MATERIALS_LEN }, (_, v) =>
  S.deserializeMpmType(new DataView(Uint8Array.of(v).buffer), 0),
);
/** Nazwa materiału XPBD po numerze (FaceDeath.material). */
const SOLID_TYPE_BY_ID: S.SolidType[] = Array.from({ length: S.SIMULATION_XPBD_MATERIALS_LEN }, (_, v) =>
  S.deserializeSolidType(new DataView(Uint8Array.of(v).buffer), 0),
);
/** Wysyp cząstki (ENGINE.PARTICLE_SPILL_SHIFT): MPM, którym sypie zamiast gruzu swojego materiału, albo undefined. */
export function particleSpill(flags: number): S.MpmType | undefined {
  const v = (flags & S.ENGINE.PARTICLE_SPILL_MASK) >>> S.ENGINE.PARTICLE_SPILL_SHIFT;
  return v > 0 ? MPM_TYPE_BY_ID[v - 1] : undefined;
}

/** Flagi cząstki z sondą kontaktu w kanale `channel` (1..127, Physics.reserveContactGroups; 0 — bez sondy):
 * kontakt cząstki liczy się do raportu jej grupy i do raportu kanału (ENGINE.PARTICLE_CONTACT_SHIFT). */
export function withContactChannel(flags: number, channel: number): number {
  if (!Number.isInteger(channel) || channel < 0 || channel > 127) throw new Error(`withContactChannel: kanał ${channel} poza 0..127`);
  return ((flags & ~S.ENGINE.PARTICLE_CONTACT_MASK) | (channel << S.ENGINE.PARTICLE_CONTACT_SHIFT)) >>> 0;
}

/** Flagi cząstki z wysypem `spill` (undefined — gruz wg materiału, Physics.fractureMaterials). */
export function withParticleSpill(flags: number, spill: S.MpmType | undefined): number {
  let v = 0;
  if (spill) {
    const view = new DataView(new ArrayBuffer(1));
    S.serializeMpmType(spill, view, 0);
    v = view.getUint8(0) + 1;
  }
  return ((flags & ~S.ENGINE.PARTICLE_SPILL_MASK) | (v << S.ENGINE.PARTICLE_SPILL_SHIFT)) >>> 0;
}

/** Pierścień spalań (Spatials.burns) — ostatnie pole Spatials, patrz schema. */
const BURNS_OFFSET = S.SIZEOF_Spatials - S.SIZEOF_MpmBurns;

export interface P2gWorkgroupStats {
  total: number;
  shared: number;
  fallback: number;
}

type AudioReadbackSlot = { buffer: GPUBuffer; pending: boolean };

/** Sensor do Physics.setSensors: liczników po materiale (AbsorbSensor.counts) autor nie podaje. */
export type SensorSpec = Exclude<S.Sensor, S.AbsorbSensor> | (Omit<S.AbsorbSensor, "counts"> & { counts?: number[] });

const emptyCollider = (): S.Collider => ({
  shape: "box",
  size: [0, 0, 0, 0],
  pos: [0, 0],
  rotation: 0,
  enabled: false,
  oneWay: false,
  passMpm: false,
  passMask: 0,
  passXpbd: false,
  attachA: 0,
  attachB: 0,
  friction: 0.5,
  surfaceSpeed: 0,
  onlyGroup: 0,
});

/** Port pola powietrza bez działania (domyślne pól jak w schemacie). */
const emptyAirPort = (): S.AirPort => ({ fixed: false, pressure: 0, source: 0, maxPressure: 20, pair: 0 });

const emptyTransfer = (): S.Transfer => ({
  shape: "box",
  size: [0, 0, 0, 0],
  pos: [0, 0],
  rotation: 0,
  enabled: false,
  outlet: [0, 0],
  outletRadius: 0,
  outletVel: [0, 0],
  filterMaterials: 0,
  rate: 0,
  maxPacking: 0,
  tally: 0,
});

/** Bajt params.focusFrozen w serializacji Simulation. Codec nie wystawia offsetów pól, więc
 * szukamy go sondą: serializujemy domyślną symulację z charakterystyczną wartością w tym polu. */
function focusFrozenOffset(): number {
  const probe = 0x5eedf0c5;
  const sim = createDefaultSimulation();
  sim.params.focusFrozen = probe;
  const view = new DataView(new ArrayBuffer(S.SIZEOF_Simulation));
  S.serializeSimulation(sim, view, 0);
  for (let o = 0; o + 4 <= view.byteLength; o += 4) if (view.getUint32(o, true) === probe) return o;
  throw new Error("Physics: params.focusFrozen not found in Simulation layout");
}

const createDefaultSimulation = (): S.Simulation => {
  const emptyArray = (length: number): (typeof S.none)[] => Array(length).fill({ kind: "none" });

  const mpmMaterials = { ...DEFAULT_FLUID_MATERIALS, ...DEFAULT_GAS_MATERIALS };

  // Kopie: parametry i materiały zmienia się w biegu (gra, sandbox, testy), a bez kopii zmiana
  // nadpisywała po cichu domyślne (wspólne obiekty) — kolejny świat startował z cudzymi.
  return S.Simulation.assert({
    absorbers: emptyArray(S.SIMULATION_ABSORBERS_LEN),
    heaters: emptyArray(S.SIMULATION_HEATERS_LEN),
    forces: emptyArray(S.SIMULATION_FORCES_LEN),
    colliders: Array.from({ length: S.SIMULATION_COLLIDERS_LEN }, emptyCollider),
    colliderCount: 0,
    transfers: Array.from({ length: S.SIMULATION_TRANSFERS_LEN }, emptyTransfer),
    transferCount: 0,
    params: { ...S.SimulationParamsDefaults, worldBounds: [...S.SimulationParamsDefaults.worldBounds] },
    materials: MPM_TYPE_BY_ID.map((name) => ({ ...mpmMaterials[name] })),
    xpbd_materials: SOLID_TYPE_BY_ID.map((name) => ({ ...DEFAULT_SOLID_MATERIALS[name] })),
    xpbd_particles: 0,
  });
};

/** UV tekstury bryły względem rogu bboxa (patrz ENGINE.PARTICLE_FLAG_UV). Stała skala w
 * świecie — wzór ma tę samą gęstość na każdej bryle i jedzie razem z nią. */
/** Bit w SimulationState.phase: przebieg kotwic solvera Jacobiego (JACOBI_ANCHOR_PASS w constants.wgsl). */
const JACOBI_ANCHOR_PASS = 0x40000000;
/** Koniec liczników diagnostyki w SpatialSortWorkspace (za nimi tylko mpmShift — przesunięcia z mpmDeclump). */
const SPATIAL_SORT_STATS_END = S.SIZEOF_SpatialSortWorkspace - S.ENGINE.MPM_MAX_PARTICLES * Uint32Array.BYTES_PER_ELEMENT;
/** Początek trwałych pól XpbdAccumulators (groupContacts, contactReport, groupTraction, collisionGhost,
 * dropThrough, collisionFilter, groupMpmCoupling, inside) — ostatnich w strukturze. */
const XPBD_ACC_PERSISTENT_OFFSET =
  S.SIZEOF_XpbdAccumulators -
  (S.XPBD_ACCUMULATORS_GROUPCONTACTS_LEN +
    S.XPBD_ACCUMULATORS_CONTACTREPORT_LEN +
    S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN +
    S.XPBD_ACCUMULATORS_COLLISIONGHOST_LEN +
    S.XPBD_ACCUMULATORS_DROPTHROUGH_LEN +
    S.XPBD_ACCUMULATORS_COLLISIONFILTER_LEN +
    S.XPBD_ACCUMULATORS_GROUPMPMCOUPLING_LEN +
    S.XPBD_ACCUMULATORS_INSIDE_LEN) *
    Uint32Array.BYTES_PER_ELEMENT;
/** groupContacts otwiera trwałe pola (czyszczony co krok), za nim contactReport, groupTraction,
 * collisionGhost, dropThrough i collisionFilter. */
const CONTACTS_OFFSET = XPBD_ACC_PERSISTENT_OFFSET;
const CONTACTS_BYTES = S.XPBD_ACCUMULATORS_GROUPCONTACTS_LEN * Uint32Array.BYTES_PER_ELEMENT;
const REPORT_OFFSET = CONTACTS_OFFSET + CONTACTS_BYTES;
const TRACTION_OFFSET = REPORT_OFFSET + S.XPBD_ACCUMULATORS_CONTACTREPORT_LEN * Uint32Array.BYTES_PER_ELEMENT;
/** Słowa raportu kontaktów na grupę (256 grup) — patrz GroupContacts / decodeGroupContacts. */
export const CONTACT_WORDS = S.XPBD_ACCUMULATORS_GROUPCONTACTS_LEN / 256;
/** Skala fixed-point sum normalnych w raporcie kontaktów (CONTACT_NORMAL_SCALE w shaderach). */
const CONTACT_NORMAL_SCALE = 1024;
/** Skala fixed-point sum prędkości płynu w raporcie kontaktów (CONTACT_VELOCITY_SCALE w shaderach). */
const CONTACT_VELOCITY_SCALE = 256;
/** Skala fixed-point sumy gęstości sypkiego w raporcie kontaktów (CONTACT_DENSITY_SCALE w shaderach). */
const CONTACT_DENSITY_SCALE = 64;
/** Flagi raportu kontaktów (słowo 7): z czym grupa się stykała w kroku. */
export const CONTACT_FLAGS = { static: 1, dynamic: 2, collider: 4, mpmSolid: 8, mpmFluid: 16, mpmGas: 32 } as const;

/** Kontakty grupy w jednym kroku: podpora (średnia normalna od powierzchni do ciała z n.y >
 * CONTACT_SUPPORT_NY i liczba takich kontaktów), boki, sufit, podpora z sypkiego MPM, flagi,
 * średnia normalna wszystkich kontaktów (każdy kierunek — ściana, sufit, róg) i płyn MPM wokół
 * ciała: liczba kontaktów, średnia ich normalnych (NIE jednostkowa: |n| ≈ 1, gdy woda dotyka z jednej
 * strony, ≈ 0, gdy otacza ciało — zanurzenie) i średnia prędkość płynu (prąd); to samo bez prędkości
 * dla sypkiego MPM (zasypanie). */
/**
 * Stan XPBD do zapisu gry (exportXpbd / importXpbd): cząstki, więzy i ścianki pod tymi samymi
 * indeksami (host trzyma indeksy), tabele grup i flagi CPU. Rekordy po nazwach pól, nie bajty —
 * import uzupełnia brakujące pola domyślnymi ze schematu, a rekord nie do odczytania (np. usunięty
 * rodzaj więzu) zamienia w pusty slot, więc zapis przeżywa zmiany układu buforów.
 */
export interface XpbdSnapshot {
  version: 1;
  particles: Record<string, unknown>[];
  constraints: Record<string, unknown>[];
  faces: Record<string, unknown>[];
  groups: {
    filter: number[];
    ghost: number[];
    drop: number[];
    report: number[];
    traction: number[];
    coupling: number[];
  };
  breakable: boolean;
  nextObjectId: number;
  maxParticleRadius: number;
}

/** Żywe cząstki MPM do zapisu (exportMpm / importMpm) — indeksy MPM nikt nie trzyma, wczytanie je
 * upakowuje od zera. */
export interface MpmSnapshot {
  version: 1;
  particles: Record<string, unknown>[];
}

/** Pola bez wartości domyślnej w schemacie — zapas, gdy w starym zapisie ich brak. */
const PARTICLE_FALLBACK = { kind: "particle", friction: 0.5, radius: 0.05, material: "rock", objectId: 0, collisionGroupId: 0 };
const CONSTRAINT_FALLBACK = { idxA: 0, idxB: 0, idxC: 0, color: 0 };
const FACE_FALLBACK = { idxA: 0, idxB: 0, idxC: 0, objectId: 0 };
const MPM_FALLBACK = { kind: "mpm_particle", material: "water" };

/** Rekord z zapisu → struktura schematu (brakujące pola domyślne), null gdy się nie da. */
function restoreRecord<T>(type: { assert(v: unknown): T }, record: unknown, fallback: object): T | null {
  try {
    return type.assert({ ...fallback, ...(record as object) });
  } catch {
    return null;
  }
}

export interface GroupContacts {
  support: { nx: number; ny: number; count: number };
  left: number;
  right: number;
  ceiling: number;
  mpmSupport: number;
  flags: number;
  all: { nx: number; ny: number; count: number };
  fluid: { count: number; nx: number; ny: number; vx: number; vy: number };
  granular: { count: number; nx: number; ny: number; density: number };
}

/** Średnia normalna z sum fixed-point (zero sum → domyślna pion). */
const meanNormal = (sx: number, sy: number, count: number) => {
  const x = (sx | 0) / CONTACT_NORMAL_SCALE;
  const y = (sy | 0) / CONTACT_NORMAL_SCALE;
  const l = Math.hypot(x, y);
  return { nx: l > 1e-6 ? x / l : 0, ny: l > 1e-6 ? y / l : 1, count };
};

/** Rozkodowuje raport kontaktów grupy ze słów xpbd_acc.groupContacts (np. kopii z lustra). */
export function decodeGroupContacts(words: Uint32Array, group: number): GroupContacts {
  const k = group * CONTACT_WORDS;
  return {
    support: meanNormal(words[k] ?? 0, words[k + 1] ?? 0, words[k + 2] ?? 0),
    left: words[k + 3] ?? 0,
    right: words[k + 4] ?? 0,
    ceiling: words[k + 5] ?? 0,
    mpmSupport: words[k + 6] ?? 0,
    flags: words[k + 7] ?? 0,
    all: meanNormal(words[k + 8] ?? 0, words[k + 9] ?? 0, words[k + 10] ?? 0),
    fluid: meanFluid(words, k + 11),
    granular: meanGranular(words, k + 16),
  };
}

// Raport obiektów — te same stałe co OBJECT_REPORT_* w constants.wgsl.
const OBJECT_REPORT_SCALE = 1024;
const OBJECT_REPORT_MASS_SCALE = 65536;
const OBJECT_REPORT_BOX_OFFSET = 10000;
const OBJECT_REPORT_STRETCH_SCALE = 4096;
const OBJECT_REPORT_AREA_SCALE = 4096;
const OBJECT_REPORTS = S.SIZEOF_ObjectReports / S.SIZEOF_ObjectReport;

/** Siatka kolizji XPBD (collision_grid, constraint_grid): komórka (cx, cy) obejmuje
 * origin + [cx, cx + 1)·cellSize × [cy, cy + 1)·cellSize, klucz cx + cy·width. Patrz Physics.collisionGrid. */
export interface CollisionGrid {
  readonly origin: readonly [number, number];
  readonly cellSize: number;
  readonly width: number;
  readonly height: number;
  /** Prostokąt z worldBounds nie zmieścił się w ENGINE.COLLISION_GRID_SIZE i został przycięty. */
  readonly clamped: boolean;
}

/** Najmniejszy prostokąt siatki kolizji: kwadrat, który pokrywała stała siatka 64 × 64 po 1.6 wu sprzed 0.3.0. */
const COLLISION_GRID_MIN_HALF = 51.2;

/**
 * Siatka kolizji dla worldBounds: prostokąt worldBounds rozszerzony do co najmniej [-51.2, 51.2]².
 * Rozszerzenie zamiast samego worldBounds, bo świat mieszczący się w tym kwadracie (domyślne
 * [-25.6, -51.2, 25.6, 51.2] i prawie wszystkie gry) dostaje wtedy dokładnie dawną siatkę: te same
 * komórki, ta sama kolejność kontaktów, ten sam wynik. Ciaśniejsza siatka dla małego świata nic by nie
 * dała (64² komórek czyści się za grosze), a cząstki tuż za worldBounds (teren pod podłogą, kolce za
 * ścianą) straciłyby własne komórki i zbiły się w skrajnych.
 * Za duży prostokąt przycina najpierw dłuższą oś (pas zostaje pasem — krótka oś to zwykle cała
 * wysokość gry), wycentrowaną na środku świata; cząstki poza siatką lądują w skrajnych komórkach.
 */
export function collisionGridFor(
  worldBounds: readonly number[],
  cellSize: number = S.SimulationParamsDefaults.collisionGridCellSize,
  capacity: number = S.ENGINE.COLLISION_GRID_SIZE,
): CollisionGrid {
  const cs = Number.isFinite(cellSize) && cellSize > 0 ? cellSize : S.SimulationParamsDefaults.collisionGridCellSize;
  const axis = (lo: number | undefined, hi: number | undefined) => {
    const a = Math.min(lo ?? 0, -COLLISION_GRID_MIN_HALF);
    const b = Math.max(hi ?? 0, COLLISION_GRID_MIN_HALF);
    // 1e-6: 102.4 / 1.6 w double to 63.99…9 albo 64.00…1 — ma wyjść równe 64.
    const cells = Math.ceil((b - a) / cs - 1e-6);
    const center = Number.isFinite(a + b) ? (a + b) / 2 : 0;
    return { a, cells: Number.isFinite(cells) ? Math.max(1, cells) : Infinity, center };
  };
  const x = axis(worldBounds[0], worldBounds[2]);
  const y = axis(worldBounds[1], worldBounds[3]);
  let width = x.cells;
  let height = y.cells;
  const clamped = width * height > capacity;
  if (clamped) {
    const side = Math.floor(Math.sqrt(capacity));
    if (Math.min(width, height) > side) {
      width = side;
      height = side;
    } else if (width >= height) {
      width = Math.floor(capacity / height);
    } else {
      height = Math.floor(capacity / width);
    }
  }
  const origin = (ax: { a: number; cells: number; center: number }, cells: number) =>
    cells === ax.cells ? ax.a : ax.center - (cells * cs) / 2;
  return { origin: [origin(x, width), origin(y, height)], cellSize: cs, width, height, clamped };
}

/** Siatka pola powietrza: węzeł (i, j) leży w origin + (i, j)·dx, indeks w buforach to j·res + i. Przebieg
 * idzie po prostokącie [x0, x0 + w) × [y0, y0 + h), który pokrywa worldBounds. */
export interface AirGrid {
  readonly res: number;
  readonly dx: number;
  readonly origin: readonly [number, number];
  readonly x0: number;
  readonly y0: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Odczyt pola powietrza (Physics.readAirField): przewodność k po MPM, ciśnienie φ i stężenia air_gas, wiersze
 * y0..y0 + h − 1 prostokąta przebiegu, każdy pełnej szerokości res. Prędkość liczy się z k i φ tak jak w solverze.
 */
export class AirField {
  constructor(
    readonly grid: AirGrid,
    /** φ węzłów wierszy y0..y0 + h − 1 (indeks (j − y0)·res + i); puste, gdy odczyt bez przepływu. */
    readonly phi: Float32Array,
    /** Przewodność węzłów po MPM (air_k), te same wiersze. */
    readonly k: Float32Array,
    /** Stężenia (air_gas), cztery kanały na węzeł, te same wiersze; puste, gdy odczyt bez gazów. */
    readonly gas: Float32Array = new Float32Array(0),
    /** Wypór (Physics.air.buoyancy, lift) — prędkość liczy go ze składu i temperatury, gdy odczyt ma gazy. */
    readonly buoyancy = 0,
    readonly lift: readonly number[] = [0, 0, 0, 1],
  ) {}

  /** Kanał ch stężenia w węźle (0 — zużyte powietrze). */
  gasAt(i: number, j: number, ch = 0): number {
    return this.inside(i, j) && this.gas.length > 0 ? this.gas[this.index(i, j) * 4 + ch]! : 0;
  }

  /** „Temperatura wyporu” węzła: dot(lift, air_gas) jak w airSolve. */
  liftAt(i: number, j: number): number {
    let sum = 0;
    for (let ch = 0; ch < 4; ch++) sum += (this.lift[ch] ?? 0) * this.gasAt(i, j, ch);
    return sum;
  }

  /** Kanał ch stężenia w punkcie świata: dwuliniowo po otwartych węzłach (k > 0) — ściana nie rozcieńcza odczytu
   * przy niej. Punkt w ścianie: 0. */
  sample(x: number, y: number, ch = 0): number {
    const g = this.grid;
    const fx = (x - g.origin[0]) / g.dx;
    const fy = (y - g.origin[1]) / g.dx;
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const tx = fx - i;
    const ty = fy - j;
    let sum = 0;
    let weight = 0;
    for (const [di, dj, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]] as const) {
      if (this.kAt(i + di, j + dj) <= 0 || w <= 0) continue;
      sum += w * this.gasAt(i + di, j + dj, ch);
      weight += w;
    }
    return weight > 0 ? sum / weight : 0;
  }

  /** Czy węzeł leży w prostokącie przebiegu. */
  inside(i: number, j: number): boolean {
    const g = this.grid;
    return i >= g.x0 && i < g.x0 + g.w && j >= g.y0 && j < g.y0 + g.h;
  }

  private index(i: number, j: number): number {
    return (j - this.grid.y0) * this.grid.res + i;
  }

  phiAt(i: number, j: number): number {
    return this.inside(i, j) && this.phi.length > 0 ? this.phi[this.index(i, j)]! : 0;
  }

  kAt(i: number, j: number): number {
    return this.inside(i, j) ? this.k[this.index(i, j)]! : 0;
  }

  /** Prędkość przez ściankę między węzłem (i, j) a sąsiadem w prawo (axis 0) albo w górę (axis 1), wu/s,
   * dodatnia w stronę sąsiada: −k_f·(∇φ − b), k_f — średnia harmoniczna, b — wypór z temperatury na ściance (tylko
   * pionowej i tylko z gazami w odczycie), jak w airSolve. */
  faceVelocity(i: number, j: number, axis: 0 | 1): number {
    const ni = axis === 0 ? i + 1 : i;
    const nj = axis === 1 ? j + 1 : j;
    const ka = this.kAt(i, j);
    const kb = this.kAt(ni, nj);
    if (ka <= 0 || kb <= 0) return 0;
    const kf = (2 * ka * kb) / (ka + kb);
    const lift = axis === 1 ? (this.buoyancy * (this.liftAt(i, j) + this.liftAt(ni, nj))) / 2 : 0;
    return -kf * ((this.phiAt(ni, nj) - this.phiAt(i, j)) / this.grid.dx - lift);
  }

  /** Prędkość powietrza w węźle: średnia ścianek po obu stronach w każdej osi. */
  velocity(i: number, j: number): [number, number] {
    return [
      (this.faceVelocity(i - 1, j, 0) + this.faceVelocity(i, j, 0)) / 2,
      (this.faceVelocity(i, j - 1, 1) + this.faceVelocity(i, j, 1)) / 2,
    ];
  }

  /** Węzeł najbliższy punktowi świata. */
  node(x: number, y: number): [number, number] {
    const g = this.grid;
    return [Math.round((x - g.origin[0]) / g.dx), Math.round((y - g.origin[1]) / g.dx)];
  }

  /** Wydatek (wu²/s) przez pionowy odcinek x = const od y0 do y1 (świat), dodatni w prawo — suma
   * prędkości ścianek × dx. Odcinek w poziomie (y = const, od x0 do x1) z axis 1, dodatni w górę. */
  flux(axis: 0 | 1, at: number, from: number, to: number): number {
    const g = this.grid;
    const line = Math.floor(((axis === 0 ? at - g.origin[0] : at - g.origin[1]) / g.dx));
    const lo = Math.round((Math.min(from, to) - (axis === 0 ? g.origin[1] : g.origin[0])) / g.dx);
    const hi = Math.round((Math.max(from, to) - (axis === 0 ? g.origin[1] : g.origin[0])) / g.dx);
    let sum = 0;
    for (let s = lo; s <= hi; s++) sum += axis === 0 ? this.faceVelocity(line, s, 0) : this.faceVelocity(s, line, 1);
    return sum * g.dx;
  }
}

/**
 * Raport obiektów z jednego kroku (Physics.objectReports): stan każdej bryły (objectId) z redukcji
 * na GPU — środek masy, prędkość, prostokąt, rozciągnięcie brzegu, pole, odwrócone ścianki — i raport
 * kontaktów grup z tego samego kroku. Tylko ruchome cząstki; obiekt bez nich ma count 0.
 */
export class ObjectReportSnapshot {
  private readonly view: DataView;
  private readonly contactWords: Uint32Array;
  private readonly decoded: (S.ObjectReport | undefined)[] = [];

  constructor(
    /** physics.frameCount kroku, z którego jest raport. */
    readonly frame: number,
    words: Uint32Array,
  ) {
    this.view = new DataView(words.buffer, words.byteOffset, S.SIZEOF_ObjectReports);
    this.contactWords = words.subarray(S.SIZEOF_ObjectReports / 4);
  }

  private get(objectId: number): S.ObjectReport | null {
    if (!(objectId > 0 && objectId < OBJECT_REPORTS)) return null;
    return (this.decoded[objectId] ??= S.deserializeObjectReport(this.view, objectId * S.SIZEOF_ObjectReport));
  }

  /** Ruchome cząstki obiektu (0 = nie ma go w świecie albo jest cały statyczny). */
  count(objectId: number): number {
    return this.get(objectId)?.count ?? 0;
  }

  /** Masa ruchomych cząstek. */
  mass(objectId: number): number {
    return (this.get(objectId)?.mass ?? 0) / OBJECT_REPORT_MASS_SCALE;
  }

  /** Środek masy (0, 0 dla pustego obiektu). */
  centroid(objectId: number): [number, number] {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.center[0]!, r.center[1]!] : [0, 0];
  }

  /** Prędkość środka masy (wu/s) z ostatniego podkroku. */
  velocity(objectId: number): [number, number] {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.velocity[0]!, r.velocity[1]!] : [0, 0];
  }

  /** Położenie kotwicy: ruchomej cząstki obiektu o najniższym indeksie. Jej kąt wokół środka
   * (względem kąta ze spawnu) to obrót bryły. Null dla pustego obiektu. */
  anchor(objectId: number): [number, number] | null {
    const r = this.get(objectId);
    return r && r.count > 0 ? [r.anchorPos[0]!, r.anchorPos[1]!] : null;
  }

  /** Prostokąt otaczający z promieniami cząstek: [minX, minY, maxX, maxY] albo null. */
  bounds(objectId: number): [number, number, number, number] | null {
    const r = this.get(objectId);
    if (!r || r.count === 0) return null;
    const d = (v: number) => v / OBJECT_REPORT_SCALE;
    return [
      OBJECT_REPORT_BOX_OFFSET - d(r.low.x),
      OBJECT_REPORT_BOX_OFFSET - d(r.low.y),
      d(r.high.x) - OBJECT_REPORT_BOX_OFFSET,
      d(r.high.y) - OBJECT_REPORT_BOX_OFFSET,
    ];
  }

  /** Niezerwane krawędzie brzegowe. */
  boundaryEdges(objectId: number): number {
    return this.get(objectId)?.edges ?? 0;
  }

  /** Największe rozciągnięcie krawędzi brzegowej (długość / originalRest; 0 = brak brzegu). */
  stretch(objectId: number): number {
    return (this.get(objectId)?.stretch ?? 0) / OBJECT_REPORT_STRETCH_SCALE;
  }

  /** Pole bryły z obwodu, ze znakiem strony bryły — ujemne, gdy wywinięta na lewą stronę. */
  area(objectId: number): number {
    return ((this.get(objectId)?.area ?? 0) | 0) / (2 * OBJECT_REPORT_AREA_SCALE);
  }

  /** Żywe ścianki siatki. */
  faces(objectId: number): number {
    return this.get(objectId)?.faces ?? 0;
  }

  /** Ścianki odwrócone o więcej niż ~3° (OBJECT_REPORT_INVERTED) — przekręcona, zmięta albo
   * przebita bryła. Zdegenerowane przy spawnie (trzy cząstki na prostej) nie liczą się od drgnięcia. */
  invertedFaces(objectId: number): number {
    return this.get(objectId)?.inverted ?? 0;
  }

  /** Raport kontaktów grupy z tego samego kroku (Physics.setGroupContactReport). */
  contacts(group: number): GroupContacts {
    return decodeGroupContacts(this.contactWords, group);
  }
}

/** Sypkie w raporcie (słowa 16–19): liczba kontaktów, średnia ich normalnych i średnia gęstość
 * (bez kontaktów zera). */
function meanGranular(words: Uint32Array, k: number): GroupContacts["granular"] {
  const count = words[k] ?? 0;
  if (count === 0) return { count: 0, nx: 0, ny: 0, density: 0 };
  return {
    count,
    nx: ((words[k + 1] ?? 0) | 0) / (CONTACT_NORMAL_SCALE * count),
    ny: ((words[k + 2] ?? 0) | 0) / (CONTACT_NORMAL_SCALE * count),
    density: (words[k + 3] ?? 0) / (CONTACT_DENSITY_SCALE * count),
  };
}

/** Płyn w raporcie (słowa 11–15): liczba kontaktów, średnia normalnych i prędkości (bez kontaktów zera). */
function meanFluid(words: Uint32Array, k: number): GroupContacts["fluid"] {
  const count = words[k] ?? 0;
  if (count === 0) return { count: 0, nx: 0, ny: 0, vx: 0, vy: 0 };
  const sum = (w: number, scale: number) => ((words[w] ?? 0) | 0) / (scale * count);
  return {
    count,
    nx: sum(k + 1, CONTACT_NORMAL_SCALE),
    ny: sum(k + 2, CONTACT_NORMAL_SCALE),
    vx: sum(k + 3, CONTACT_VELOCITY_SCALE),
    vy: sum(k + 4, CONTACT_VELOCITY_SCALE),
  };
}
/** Słowa napędu na grupę (256 grup): prędkość, μ, minNy, flaga, accel, slopeNy, brake, 1 wolne. */
const TRACTION_WORDS = S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN / 256;

/** Bity klucza sortowania, gdy kluczami są indeksy z [0, n) albo 0xffffffff (pusty slot): radix
 * sortuje tylko tyle młodszych bitów (po 4 na przebieg), a pusty slot i tak ląduje na końcu. */
const keyBitsFor = (n: number) => Math.ceil(Math.log2(n + 1));
const GHOST_OFFSET = TRACTION_OFFSET + S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN * Uint32Array.BYTES_PER_ELEMENT;
const DROP_OFFSET = GHOST_OFFSET + S.XPBD_ACCUMULATORS_COLLISIONGHOST_LEN * Uint32Array.BYTES_PER_ELEMENT;
const FILTER_OFFSET = DROP_OFFSET + S.XPBD_ACCUMULATORS_DROPTHROUGH_LEN * Uint32Array.BYTES_PER_ELEMENT;
const COUPLING_OFFSET = FILTER_OFFSET + S.XPBD_ACCUMULATORS_COLLISIONFILTER_LEN * Uint32Array.BYTES_PER_ELEMENT;

function packMeshUvs(particles: S.Particle[]) {
  let minX = Infinity;
  let minY = Infinity;
  for (const p of particles) {
    minX = Math.min(minX, p.pos[0]);
    minY = Math.min(minY, p.pos[1]);
  }
  const quant = (d: number) =>
    Math.max(0, Math.min(255, Math.round((d / S.ENGINE.PARTICLE_UV_RANGE) * 255)));
  for (const p of particles) {
    const u = quant(p.pos[0] - minX);
    const v = quant(p.pos[1] - minY);
    p.flags = (p.flags & ~0x1ffff00) | (u << 8) | (v << 16) | S.ENGINE.PARTICLE_FLAG_UV;
  }
}

/** Ścianka nawinięta przeciwnie do ruchu wskazówek zegara (y w górę) przy podanych położeniach:
 * loadery oddają nawinięcie dowolne, a raport obiektów (reportObjectFaces) uznaje ściankę za
 * odwróconą po znaku jej pola — więc przy spawnie i imporcie każda dostaje to samo nawinięcie. */
function counterClockwise<F extends { idxA: number; idxB: number; idxC: number }>(
  face: F,
  pos: (i: number) => readonly number[] | undefined,
): F {
  const a = pos(face.idxA);
  const b = pos(face.idxB);
  const c = pos(face.idxC);
  if (!a || !b || !c) return face;
  const cross = (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
  if (cross >= 0) return face;
  const flipped = { ...face, idxB: face.idxC, idxC: face.idxB };
  // MeshFace.brokenEdges (bity AB, BC, CA): po zamianie B↔C dawne AB to CA, a dawne CA to AB.
  const mask = (face as { brokenEdges?: number }).brokenEdges;
  if (mask) Object.assign(flipped, { brokenEdges: (mask & 2) | ((mask & 1) << 2) | ((mask & 4) >> 2) });
  return flipped;
}

/** MeshFace.restArea z położeń, gdy loader go nie podał (0): pole, z którego Physics.fractureGrains sypie MPM. */
function withRestArea(face: S.MeshFace, pos: (i: number) => readonly number[] | undefined): S.MeshFace {
  if (face.restArea > 0) return face;
  const a = pos(face.idxA);
  const b = pos(face.idxB);
  const c = pos(face.idxC);
  if (!a || !b || !c) return face;
  const restArea = Math.abs((b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!)) / 2;
  return { ...face, restArea };
}

/** Strona bryły (solidSide) krawędzi brzegowych z trójkątów meshu: krawędź jednego żywego
 * trójkąta ma bryłę po stronie jego trzeciego wierzchołka. Z geometrii spawnu, więc kierunek
 * A→B i nawinięcie trójkątów są dowolne; strony podanej przez loader nie ruszamy. Więzy mają
 * indeksy już przesunięte o `offset`, cząstki i trójkąty — lokalne. */
function assignSolidSides(
  particles: S.Particle[],
  constraints: S.Constraint[],
  faces: S.MeshFace[],
  offset: number,
) {
  if (faces.length === 0) return;
  const key = (a: number, b: number) => (a < b ? a * 65536 + b : b * 65536 + a);
  // Krawędź → trzeci wierzchołek jej trójkąta; −1 = dwa trójkąty (krawędź wewnętrzna).
  const third = new Map<number, number>();
  const add = (a: number, b: number, c: number) => {
    const k = key(a, b);
    third.set(k, third.has(k) ? -1 : c);
  };
  for (const f of faces) {
    if (f.alive === false) continue;
    add(f.idxA, f.idxB, f.idxC);
    add(f.idxB, f.idxC, f.idxA);
    add(f.idxC, f.idxA, f.idxB);
  }
  for (const c of constraints) {
    if (c.kind !== "distance_constraint" || !c.isBoundary || c.isRope || c.solidSide) continue;
    const a = c.idxA - offset;
    const b = c.idxB - offset;
    const t = third.get(key(a, b));
    if (t === undefined || t < 0) continue;
    const pa = particles[a]!.pos;
    const pb = particles[b]!.pos;
    const pc = particles[t]!.pos;
    const cross = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
    c.solidSide = cross > 0 ? 1 : 2;
  }
}

/** Pola dodane do więzów później niż literały w grach (np. DistanceConstraint.damping) — brakujące dostają
 * domyślną wartość, zanim serializer zapisze je jako NaN. Zmienia obiekt w miejscu i go zwraca. */
function withConstraintDefaults(c: S.Constraint): S.Constraint {
  if (c.kind === "distance_constraint") c.damping ??= 0;
  return c;
}

export class Physics {
  /** Domyślne mpmCellSize i degradeGrainSpacing (opisy przy polach). */
  static readonly DEFAULT_MPM_CELL_SIZE = 0.25;
  static readonly DEFAULT_DEGRADE_GRAIN_SPACING = 0.085;
  /** Domyślne pola powietrza (Physics.air). */
  static readonly DEFAULT_AIR = {
    enabled: false,
    /** Iteracje red-black SOR na krok (każda to dwa dispatche). Solver startuje od poprzedniego kroku,
     * więc ustalony przepływ trzyma się przy kilkunastu; po zmianie (przekop, drzwi) dochodzi w kilka klatek. */
    iterations: 24,
    /** Nadrelaksacja SOR, 1..2. Najszybsza dla drogi N węzłów to 2 / (1 + sin(π/N)): 1.97 to ~200–400
     * węzłów (chodniki 50–100 wu przy komórce 0.25); w małej scenie zbiega niewiele wolniej. */
    omega: 1.97,
    /** Ile przewodności zabiera ciecz, względem węzła pełnego wody (upakowanie 1): k × (1 − to × upakowanie).
     * Powyżej 1 węzeł zamyka się, zanim się zapełni — woda w poprzek chodnika jest korkiem. */
    fluidBlocking: 1.25,
    /** Ile przewodności zabiera szkielet ziaren (grain_solid węzła, ~0.6 przy ubitym żwirze): k × (1 − to × grain_solid). */
    grainBlocking: 1.5,
    /** Stężenia (air_gas), na kanał: dyfuzja (wu²/s) i dryf w pionie (wu/s, > 0 opada). Kanał 0 — zużyte
     * powietrze, cięższe od świeżego: zbiera się przy spągu i w dołkach; kanał 1 — metan, lżejszy: zbiera się pod
     * stropem. */
    diffusion: [0.02, 0.02, 0.02, 0.02] as [number, number, number, number],
    drift: [0.04, -0.06, 0, 0] as [number, number, number, number],
    /** Wypór ciepłego powietrza (wu/s na °C ponad otoczenie, kanał 3): ognisko na dnie szybu robi z niego wylot. */
    buoyancy: 0.005,
    /** Skład powietrza w wyporze (°C ciepła równoważnego na jednostkę kanału): zużyte powietrze (CO₂ zamiast tlenu)
     * cięższe, metan prawie o połowę lżejszy, CO tylko trochę; kanał temperatury 1. Proporcje fizyczne — przepływ
     * potencjalny nie ma bezwładności, więc warstwa metanu rozpływa się w nim wolno; gry mogą je zawyżyć. */
    lift: [-32, 132, 9, 1] as [number, number, number, number],
    /** Ogień (cząstki MPM ponad progiem reakcji) grzeje powietrze w węźle w tempie fireHeat (1/s), najwyżej do
     * heatCap °C ponad otoczenie. */
    fireHeat: 2,
    heatCap: 400,
    /** Stygnięcie do otoczenia (1/s): za każdą ściankę ze skałą i wszędzie. */
    wallCooling: 0.05,
    airCooling: 0.01,
    /** Sprzężenie z MPM. Ogień bierze tlen z pola: powietrze z otoczenia (mpmAmbientAir) i tempo oleju i trocin maleją
     * liniowo do zera przy zużytym powietrzu chokeAt w węźle paliwa (ognisko w ślepym chodniku dusi się, w ciągu
     * płonie). */
    chokeAt: 0.25,
    /** Gaz MPM (dym, para, metan) dochodzi do prędkości powietrza z oporem gasDrag (1/s) — leci z przeciągiem. */
    gasDrag: 2,
    /** Spalone paliwo MPM i rozwiany dym (mpmSmokeFade) do pola: stężenie na kanał na jednostkę masy na pole węzła
     * (dx²). Spalanie zużywa tlen (kanał 0), dym to już spaliny. */
    burnGas: [1, 0, 0, 0] as [number, number, number, number],
    /** To samo dla ognia, który się dusi (zużyte powietrze chokeAt w węźle), pomiędzy liniowo — niedotleniony daje
     * więcej CO (kanał 2) zamiast spalin. */
    burnStarved: [1, 0, 0, 0] as [number, number, number, number],
    smokeGas: [0, 0, 0, 0] as [number, number, number, number],
  };
  private device!: GPUDevice;

  // Struktura symulacji opisywana przez schemę
  public simulation = createDefaultSimulation();
  public ready = false;

  /** Tablice materiałów MPM i XPBD z powrotem domyślne (świeże kopie). */
  public resetMaterials() {
    const fresh = createDefaultSimulation();
    this.simulation.materials = fresh.materials;
    this.simulation.xpbd_materials = fresh.xpbd_materials;
    this.markSimulationDirty();
  }

  // Silnik zbudowany z artefaktu (bufory, bind groupy, pipeline'y) — patrz physics.runtime.ts
  private runtime!: PhysicsRuntime;

  // Surowe GPUBuffery pod starymi nazwami; czyta je też Renderer.
  public buffers!: GpuResources;

  // Bufory stanu i Bind Groupy dla kolorowania grafu XPBD
  private simulationStateBuffers: GPUBuffer[] = [];
  /** Jacobi: stany przebiegu kotwic, po jednym na iterację (phase = k | JACOBI_ANCHOR_PASS). */
  private jacobiAnchorStateBuffers: GPUBuffer[] = [];


  // Lekkie tablice stanu na CPU
  public particles: S.Particle[] = [];
  public particleCount = 0;

  public constraints: S.Constraint[] = [];
  public constraintCount = 0;
  public meshFaces: S.MeshFace[] = [];
  public meshFaceCount = 0;
  private meshTopologyDirty = true;
  private hasBreakableMeshConstraints = false;
  private faceComponentPhase = 0;
  private splitAllocatorReadbackPending = false;
  /** Rozszczepienia wierzchołków: zaplanowane i znane CPU (odczyt licznika po nim wrócił). Różne — licznik cząstek
   * CPU może być za mały (spawnMeshObject z force: false odmawia). */
  private splitSeq = 0;
  private splitSeqKnown = 0;

  /** Licznik cząstek CPU zgadza się z GPU — spawn nie trafi w cząstki wydzielone przez rozszczepienie. */
  public get xpbdSpawnSafe(): boolean {
    return this.splitSeqKnown >= this.splitSeq;
  }

  public mpmParticleCount = 0;
  private mpmGridDirty = false;
  private mpmWriteCursor = 0;
  /** Martwe sloty MPM (mass 0) z ostatniego odczytu: spawnMpm bierze je pierwsze, żeby nie nadpisywać
   * żywych cząstek. Numer spawnu każdego slotu odsiewa te zajęte już po kopii, która trwa w mapAsync. */
  private mpmFreeSlots: number[] = [];
  private mpmSpawnSerial = 0;
  private mpmFreeSerial = 0;
  private mpmSlotSerial = new Uint32Array(S.ENGINE.MPM_MAX_PARTICLES);
  public meshTriangleCount = 0;
  public zoneCount = 0;
  // Licznik wykonanych kroków symulacji (nie inkrementuje gdy pauza). Do schedulingu
  // (SchedulerSystem: enable/disable-on-frame) i wyświetlania w panelu.
  public frameCount = 0;
  private nextObjectId = 1;

  public lastTelemetry: S.TelemetryResult | null = null;

  // Sensory (processSensors.wgsl): pełny zestaw pisze setSensors, odczyty (state/count/
  // triggered) wracają co trzecią klatkę i lądują w TYCH SAMYCH obiektach, po czym woła się
  // onSensorsUpdated. Jeden slot callbacku, jak w audio — konsument czyści go przy odmontowaniu.
  public sensors: S.Sensor[] = [];
  public sensorCount = 0;
  public onSensorsUpdated: ((sensors: S.Sensor[]) => void) | null = null;
  private sensorsCpuBuffer = new ArrayBuffer(S.SIZEOF_Sensor * ENGINE.MAX_SENSORS);
  private sensorsDataView = new DataView(this.sensorsCpuBuffer);
  private sensorReadbackSlots: AudioReadbackSlot[] = [];
  private sensorReadbackEpoch = 0;

  // Resolver pojedynczego query w locie (lupa/inspekcja). onQueriesProcessed rozwiązuje
  // go wynikiem mpm_result/xpbd_result. Tylko jedno query naraz (chroni isQuerying/activeQueriesCount).
  private queryResolve: ((r: S.Query | null) => void) | null = null;

  // Kolorowanie grafu więzów
  private particleColors = Array.from({ length: ENGINE.MAX_PARTICLES }, () => new Set<number>());
  private colorCounts = new Int32Array(ENGINE.MAX_COLORS);
  private constraintColorOffsets = new Uint32Array(ENGINE.MAX_COLORS);
  /** Jacobi: zwarty podział constraint_order na [0..jacobiMainCount) zwykłych dynamicznych więzów
   * i [jacobiMainCount..jacobiMainCount+jacobiAnchorCount) kotwic (bez statycznych krawędzi terenu). */
  private jacobiMainCount = 0;
  private jacobiAnchorCount = 0;
  private constraintOrderJacobi = false;
  /** Kolejka przebudowy constraint_order: wiele add/removeConstraint w jednym kroku robi jeden upload. */
  private constraintOrderDirty = false;
  private constraintOrderScratch = new Uint32Array(ENGINE.MAX_CONSTRAINTS);
  private constraintColorCounts = new Uint32Array(ENGINE.MAX_COLORS);
  public maxColor = 0;
  private colorOverflowWarned = false;

  public isQuerying = false;
  public queriesEnabled = true;
  public audioSignalsEnabled = false;
  public onAudioImpacts?: (impacts: PhysicsAudioImpact[]) => void;
  /** E₀ normalizacji energii impactów (1−exp(−ΣE/E₀)): suma m·v² dająca ~0.63 głośności.
   * Kalibracja (z bramką prędkości 4.0, 2026-07-21): kamień d≈6 z pół planszy ≈0.4,
   * metal saturuje ~1.0, styropian ~0.06. Host może nadpisać (toy: tuning.ts). */
  public audioEnergyReference = 8000;
  /** Podłoga głośności (po normalizacji): ciche sygnały spoczynkowego jitteru odpadają.
   * Kalibracja: szum stosu desek ≤0.03, najcichszy realny impact (styropian) ~0.04. */
  public audioMinEnergy = 0.02;
  private audioReadbackSlots: AudioReadbackSlot[] = [];
  private audioReadbackEpoch = 0;
  private audioGroupCooldown = new Map<number, number>();
  /**
   * Zdarzenia zerwania więzów: gdy włączone, krok kopiuje i czyści pierścień constraintBreaks
   * (solveConstraints dopisuje tam indeks każdego materiałowo zerwanego więzu), a indeksy trafiają
   * do kolejki (takeConstraintBreaks) z opóźnieniem readbacku 1–3 klatek. Kopia CPU zerwanego
   * więzu dostaje broken = true — późniejszy zapis z CPU go nie „wskrzesi". Kompaktowanie
   * przepina kolejkę, a odczyty w locie z poprzedniego układu idą do kosza.
   */
  public constraintBreakEvents = false;
  private breakReadbackSlots: AudioReadbackSlot[] = [];
  /**
   * Zdarzenia spalania: gdy włączone, krok kopiuje i czyści pierścień Spatials.burns (mpmG2p
   * dopisuje tam każde paliwo, które spłonęło do końca), a zdarzenia trafiają do kolejki
   * (takeCombustionEvents) z opóźnieniem readbacku 1–3 klatek. Pierścień mieści 256 zdarzeń na
   * krok; nadmiar przepada, a `combustionOverflow` liczy, ile ich było ponad pojemność.
   */
  public combustionEvents = false;
  public combustionOverflow = 0;
  /**
   * Pękająca siatka sypie MPM tam, gdzie umarła jej ścianka (markDeadFaces → pierścień FaceDeaths):
   * ziarna losowo w trójkącie z chwili śmierci, tyle, ile mieściło jego pole przy spawnie (MeshFace.restArea / degradeGrainSpacing²),
   * z jego prędkością. Skan sierot usuwa wtedy osierocone wierzchołki bez MPM — ich masa już się
   * wysypała ze ścianek. Wcześniej sieroty (promień cząstki, bez kolizji z własną bryłą) wpadały
   * w bryłę i dopiero tam zamieniały się w ziarna. false — dawniej: sierota → MPM w jej miejscu.
   * Nadmiar ponad pojemność pierścienia w kroku przepada (faceDeathOverflow).
   */
  public fractureGrains = true;
  /** Jaka część pola martwej ścianki wysypuje się ziarnami (theminer: przy 1 sypało się trochę za dużo). */
  public fractureGrainFill = 0.92;
  /**
   * Materiał ziaren z bryły (pęknięte ścianki i degradeXpbd* z toMpm) wg jej materiału — nadpisuje domyślne: lód →
   * woda, skała, szkło i ceramika → żwir, drewno i papier → drzazgi, sól → sól, reszta (też tkanina) → złom
   * (np. galareta → olej, plastik → drzazgi). Cząstka z wysypem (ENGINE.PARTICLE_SPILL_SHIFT, withParticleSpill) sypie swoim MPM zamiast tego.
   */
  public fractureMaterials: Partial<Record<S.SolidType, S.MpmType>> = {};
  /** Kawałki rozciętej siatki dostają osobne grupy kolizji (splitFragmentGroups) — inaczej przenikały się
   * nawzajem. Sprawdzane przy kolejnych skanach sierot po śmierci ścianek (fragmentChecks), tylko w grupach,
   * w których ścianki umarły — grupa złożona z kilku części z założenia (np. chunki terenu) zostaje. */
  public fragmentGroups = true;
  /**
   * Rozdzieranie przecięciem (tearCrossedConstraints, raz na podkrok po kolizjach): więz łamliwej ruchomej bryły
   * przecięty brzegiem innej bryły pęka — ruchoma na nieruchomej zawsze, z dwóch ruchomych miększa
   * (complianceScale). Bryła, która weszła w drugą albo nadziała się na teren, przerywa ją zamiast w niej tkwić.
   */
  public tearOnCrossing = true;
  /** Odcięty kawałek statycznej siatki staje się ruchomy (reszta, największy kawałek, zostaje): ze statycznego
   * złoża wycina się bloki, które potem spadają. */
  public releaseStaticFragments = true;
  /** Ile jeszcze skanów sierot (co 15 klatek) sprawdza podział na kawałki. Po śmierci ścianek kilka: kawałki
   * połączone samym wierzchołkiem rozdziela dopiero rozszczepienie (co 16 klatek). Zrzut stoi krok, więc nie
   * robimy go stale. */
  private fragmentChecks = 0;
  /** Grupy kolizji z martwymi ściankami od ostatniego podziału (FaceDeath.group). */
  private fragmentCandidates = new Set<number>();
  public faceDeathOverflow = 0;
  private faceReadbackSlots: AudioReadbackSlot[] = [];
  private faceEpoch = 0;
  private burnReadbackSlots: AudioReadbackSlot[] = [];
  private burnQueue: CombustionEvent[] = [];
  private burnEpoch = 0;
  /**
   * Raport obiektów: gdy włączony, na końcu kroku redukcja na GPU liczy stan każdej bryły
   * (ObjectReportSnapshot) i kopiuje go na CPU razem z raportem kontaktów — kilkanaście KB zamiast
   * pozycji wszystkich cząstek. Opóźnienie readbacku 1–3 kroków; bez wolnego slotu krok go pomija.
   */
  public objectReports = false;
  /**
   * Skupienie czasu: obiekt `objectId` żyje w pełnym czasie kroku, reszta świata w `timeScale`
   * (0..1]. Wszystkie podkroki mają ten sam dt, więc podatności więzów i limity kolizji obiektu się
   * nie zmieniają — świat robi po prostu mniej podkroków (co 1/timeScale), a w pozostałych stoi
   * z masą odwrotną 0 (bez MPM, ciepła i pękania). Jego prevPos zostaje z ostatniego podkroku
   * świata (prędkość na następny), ale kontakt widzi go jako nieruchomy (contactPrevPos): całe
   * przesunięcie gruzu przypada na podkrok świata, więc niesie obiekt raz, a nie K razy.
   * null albo timeScale ≥ 1 — zwykły krok.
   */
  public focus: { objectId: number; timeScale: number } | null = null;
  private focusWorldAcc = 0;
  /** Źródła kopii pola params.focusFrozen (1 i 0) — przełącznik między podkrokami. */
  private focusFrozenBuffers: { on: GPUBuffer; off: GPUBuffer } | null = null;
  /** Bajt params.focusFrozen w buforze Simulation. */
  private readonly focusFrozenOffset = focusFrozenOffset();
  /** Najnowszy odczytany raport obiektów (null przed pierwszym i po resecie). */
  public objectReport: ObjectReportSnapshot | null = null;
  public onObjectReport: ((report: ObjectReportSnapshot) => void) | null = null;
  private objectReportSlots: AudioReadbackSlot[] = [];
  private objectReportEpoch = 0;
  private breakQueue: number[] = [];
  private xpbdConversionInProgress = false;
  /** Żeton bieżącej konwersji (kompaktowanie, eksport): reset go unieważnia i zdejmuje flagę, a zaległa konwersja
   * starego świata nie zdejmie już flagi nowej. Dawniej flaga z kompaktowania w locie przeżywała reset i step()
   * nowego świata nic nie liczył, dopóki odczyty starego nie wróciły (test 5.71 po 5.70). */
  private xpbdConversionToken = 0;

  private beginXpbdConversion(): number {
    this.xpbdConversionInProgress = true;
    return ++this.xpbdConversionToken;
  }

  private endXpbdConversion(token: number) {
    if (token === this.xpbdConversionToken) this.xpbdConversionInProgress = false;
  }
  private orphanScanPending = false;
  private physicsPaused = false;
  private orphanScanEpoch = 0;
  // Epoka układu slotów XPBD: rośnie, gdy indeksy cząstek/więzów przestają znaczyć to, co
  // znaczyły (reset, kompaktowanie). Asynchroniczny odczyt alokatora z poprzedniej epoki
  // opisuje nieistniejący już stan i jest odrzucany.
  private xpbdLayoutEpoch = 0;
  // Licznik zapisów CPU do buforów XPBD (spawn, więzy, kotwice, grupy kolizji, zapisy hosta).
  // Kompaktowanie robi snapshot GPU i wgrywa go z powrotem — zapis CPU zrobiony w trakcie
  // jego readbacku by przepadł, więc kompaktowanie się wtedy wycofuje.
  private xpbdCpuWrites = 0;
  /** Po kompaktowaniu XPBD (konwersja cząstek do MPM): stary indeks → nowy albo −1 (usunięty),
   * osobno dla cząstek i więzów. Kto trzyma indeksy (gra, edytor), musi je tu przemapować. */
  public onXpbdCompacted: ((particleRemap: Int32Array, constraintRemap: Int32Array) => void) | null = null;
  /**
   * Zaczep na kod gry w GPU (np. kontroler postaci, patrz createPhysicsExtension w @salina/runtime/extension):
   * wołany na końcu KAŻDEGO podkroku, po kolizjach, z enkoderem kroku — gra koduje tu swoje przebiegi na
   * buforach fizyki. Czyta xpbd_acc.substepContacts (kontakty tego podkroku), a pisze trwałe stany:
   * prędkość przez prevPos, napęd stopy (groupTraction), dropThrough — siły w xpbd_acc.forces zeruje
   * początek następnego podkroku. `world` — czy świat w tym podkroku też się ruszał (Physics.focus).
   */
  public onSubstep: ((enc: GPUCommandEncoder, info: { substep: number; substeps: number; world: boolean; dt: number }) => void) | null = null;

  // Parametry symulacji (referencja do wewnętrznych parametrów simulation)
  public params!: S.SimulationParams;
  public radixSort!: RadixSort;
  private constraintRadixSort!: RadixSort;
  private mpmRadixSort!: RadixSort;
  public collectSpatialStats = false;
  /** Diagnostyczny przełącznik A/B. Counting jest właściwą ścieżką dla małej domeny gridu XPBD. */
  public xpbdGridStrategy: "counting" | "radix" = "counting";
  /** Bok komórki siatki MPM (wu). Woda trzyma kształt z dokładnością do ~komórki: rozpływa się
   * na odległość jednej od ścian, a kropla mniejsza niż dwie komórki leci jak galareta. 0.25 jak
   * w mniam (skala 0.5; przy 0.5 woda trzymała się ~komórkę od ścian, a staw szerokości 3 wu stał
   * jak poduszka). Rozdzielczość = MPM_DOMAIN / mpmCellSize,
   * najwyżej ENGINE.MPM_GRID_RES (wtedy domena maleje). Wolno zmieniać w biegu — grid i klucze
   * sortowania liczą się od nowa w każdym substepie. Cząstek na komórkę powinno być ~4–12 (woda
   * w mniam: co 0.07 przy 0.25 — ~12). */
  public mpmCellSize = Physics.DEFAULT_MPM_CELL_SIZE;
  /** Odstęp ziaren MPM (wu) z rozpadu XPBD (degradeXpbd*, skan sierot). 0 — 1 cząstka XPBD → 1 MPM z jej masą
   * i promieniem (drobna cząstka siatki daje ziarno rzadsze niż komórka: MPM zachowuje się wtedy jak gaz).
   * Inaczej cząstka rozpada się na kratkę k×k ziaren co ten odstęp, wypełniającą jej pole (masa / gęstość
   * XPBD); ziarno ma masę gęstość MPM × odstęp² i promień (kontakt z bryłami) 1.4 × odstęp. 0.085 — trociny
   * w mniam (promień 0.12) przy komórce 0.25. */
  public degradeGrainSpacing = Physics.DEFAULT_DEGRADE_GRAIN_SPACING;
  /** Rozdzielczość siatki MPM z ostatniego uploadu stanu (dispatch i czyszczenie gridu). */
  private mpmGridRes = 256;
  /** Używane komórki siatki kolizji (width × height z syncCollisionGrid): tyle czyści clear, skanuje
   * scanGridSnap i tyle bitów klucza sortuje radix. */
  private collisionGridCells = S.SimulationParamsDefaults.collisionGridWidth * S.SimulationParamsDefaults.collisionGridHeight;
  private collisionGridWarned = false;

  /**
   * Pole powietrza (wentylacja), przepływ potencjalny na węzłach siatki MPM — patrz S.AirPort. Gra
   * opisuje węzły przez setAirCells (przewodność, port) i porty przez setAirPort; prędkość czyta
   * readAirField. Liczy się raz na krok po podkrokach, gdy enabled. Domyślne: Physics.DEFAULT_AIR.
   */
  public air = structuredClone(Physics.DEFAULT_AIR);
  /** Porty pola powietrza na CPU (indeks = bajt portu w węźle; 0 nieużywany). */
  private airPorts: S.AirPort[] = Array.from({ length: ENGINE.AIR_PORTS }, () => emptyAirPort());
  /** Źródła gazów (setAirSources) — idą z AirPass co krok. */
  private airSources: S.AirSource[] = [];
  /** AirPass koloru 1 (kolor 0 to bufor air_pass z artefaktu). */
  private airPassOdd: GPUBuffer | null = null;
  private airPassCpu = new ArrayBuffer(S.SIZEOF_AirPass);

  // === REAKTYWNE BUFORY ROBOCZE CPU ( scratchpady ) ===
  private simulationCpuBuffer = new ArrayBuffer(S.SIZEOF_Simulation);
  private simulationDataView = new DataView(this.simulationCpuBuffer);
  private simulationDirty = true;

  private stateCpuBuffer = new ArrayBuffer(S.SIZEOF_SimulationState);
  private stateDataView = new DataView(this.stateCpuBuffer);

  private queriesCpuBuffer = new ArrayBuffer(S.SIZEOF_Query * 4);
  private queriesDataView = new DataView(this.queriesCpuBuffer);
  private activeQueriesCount = 0;
  public queriesStagingBuffer!: GPUBuffer;

  public constructor() {
    this.params = this.simulation.params;
  }

  async init(
    device: GPUDevice,
    onProgress?: (done: number, total: number, endpoint: string) => void,
    options: PhysicsInitOptions = {},
  ) {
    this.device = device;
    this.queriesEnabled = options.enableQueries !== false;
    this.audioSignalsEnabled = options.enableAudioSignals === true;
    console.log("[PHYS] init: coloringBuffers");
    this.initColoringBuffers();
    console.log("[PHYS] init: artifact runtime (compiling shaders)");
    onProgress?.(0, 1, "physics");
    // UWAGA mobile: artefakt kompiluje WSZYSTKIE programy, także processQueries*, które
    // stara ścieżka pomijała przy enableQueries:false (na części Adreno zabijały proces
    // GPU). Dispatchowane nadal nie są, ale pipeline powstaje. Jeśli to wróci, rozwiązaniem
    // jest osobny artefakt bez query zamiast warunku w runtime.
    this.runtime = await createPhysicsRuntime(device, {
      stateBuffer: this.simulationStateBuffers[0]!,
    });
    this.buffers = this.runtime.buffers;
    onProgress?.(1, 1, "done");
    console.log("[PHYS] init: buffers");
    this.initBuffers();
    if (radixSortCode) {
      this.radixSort = new RadixSort(this.device, S.ENGINE.MAX_PARTICLES, "radix_sort_particles");
      await this.radixSort.init(radixSortCode);
      this.constraintRadixSort = new RadixSort(this.device, S.ENGINE.MAX_CONSTRAINTS, "radix_sort_constraints");
      await this.constraintRadixSort.init(radixSortCode);
      this.mpmRadixSort = new RadixSort(this.device, S.ENGINE.MPM_MAX_PARTICLES, "radix_sort_mpm");
      await this.mpmRadixSort.init(radixSortCode);
      // Sort przez Sandblastera: bez sondy ten sam strumień komend, z sondą — osobny, zmierzony pass.
      const engine = this.runtime.engine;
      for (const sorter of [this.radixSort, this.constraintRadixSort, this.mpmRadixSort]) {
        sorter.encodePass = (enc, label, body) => engine.encodeComputePass(enc, (pass) => body(pass.gpu), { label });
      }
    }
    console.log("[PHYS] init: pipelines DONE");

    this.ready = true;
  }

  private initBuffers() {
    this.syncCollisionGrid();
    S.serializeSimulation(this.simulation, this.simulationDataView, 0);
    this.device.queue.writeBuffer(this.buffers.simulationBuffer, 0, this.simulationCpuBuffer);

    this.queriesStagingBuffer = this.device.createBuffer({
      label: "queries_staging",
      size: 4 * S.SIZEOF_Query,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this.audioReadbackSlots = Array.from({ length: 2 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `audio_signals_staging_${i}`,
        size: S.SIZEOF_AudioSignals,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.sensorReadbackSlots = Array.from({ length: 2 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `sensors_staging_${i}`,
        size: S.SIZEOF_Sensor * ENGINE.MAX_SENSORS,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.breakReadbackSlots = Array.from({ length: 3 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `constraint_breaks_staging_${i}`,
        size: S.SIZEOF_ConstraintBreaks,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.burnReadbackSlots = Array.from({ length: 3 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `mpm_burns_staging_${i}`,
        size: S.SIZEOF_MpmBurns,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.faceReadbackSlots = Array.from({ length: 3 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `face_deaths_staging_${i}`,
        size: S.SIZEOF_FaceDeaths,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.objectReportSlots = Array.from({ length: 3 }, (_, i) => ({
      buffer: this.device.createBuffer({
        label: `object_report_staging_${i}`,
        size: S.SIZEOF_ObjectReports + CONTACTS_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
    }));
    this.writeInitialAudioSignals();
  }

  private writeInitialAudioSignals() {
    const raw = new ArrayBuffer(S.SIZEOF_AudioSignals);
    S.serializeAudioSignals(
      {
        impacts: Array.from({ length: 32 }, () => ({
          pos: [0, 0],
          energy: 0,
          material: 0,
          groupId: 0,
        })),
        enabled: this.audioSignalsEnabled ? 1 : 0,
        cursor: 0,
      },
      new DataView(raw),
      0,
    );
    this.device.queue.writeBuffer(this.buffers.audioSignalsBuffer, 0, raw);
    this.audioReadbackEpoch++;
    this.audioGroupCooldown.clear();
  }

  private initColoringBuffers() {
    const dev = this.device;
    const size = S.SIZEOF_SimulationState;

    for (let i = 0; i < ENGINE.MAX_COLORS; i++) {
      const buf = dev.createBuffer({
        label: `simulation_state_color_${i}`,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.simulationStateBuffers.push(buf);
      this.jacobiAnchorStateBuffers.push(
        dev.createBuffer({ label: `simulation_state_jacobi_anchors_${i}`, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
      );
    }
  }

  private assignColor(a: number, b: number, c = -1): number {
    let color = 0;
    const setA = this.particleColors[a];
    const setB = b >= 0 ? this.particleColors[b] : undefined;
    const setC = c >= 0 ? this.particleColors[c] : undefined;
    while (setA?.has(color) || setB?.has(color) || setC?.has(color)) color++;
    if (color >= ENGINE.MAX_COLORS) {
      // Jacobi (domyślny) kolorów nie używa. Gauss-Seidel liczy ostatni kolor z wyścigami na
      // wspólnych cząstkach — gorsza zbieżność, ale bez wyjątku przy gęstych węzłach (chwyt, kotwice).
      color = ENGINE.MAX_COLORS - 1;
      if (!this.colorOverflowWarned && !this.params.jacobi) {
        this.colorOverflowWarned = true;
        console.warn(`Kolorowanie więzów przekroczyło MAX_COLORS=${ENGINE.MAX_COLORS}: Gauss-Seidel liczy nadmiar w ostatnim kolorze z wyścigami (Jacobi bez zmian).`);
      }
    }
    setA?.add(color);
    setB?.add(color);
    setC?.add(color);
    this.colorCounts[color]++;
    while (this.maxColor < ENGINE.MAX_COLORS - 1 && this.colorCounts[this.maxColor + 1] > 0)
      this.maxColor++;
    return color;
  }

  public removeConstraintColor(idx: number) {
    const c = this.constraints[idx];
    if (c.kind == "none") return;
    if (!c || c.idxA < 0) return;
    const color = c.color;
    this.particleColors[c.idxA]?.delete(color);
    if (
      c.kind === "distance_constraint" ||
      c.kind === "bending_constraint" ||
      c.kind === "area_constraint" ||
      c.kind === "angle_constraint"
    ) {
      if (c.idxB >= 0) this.particleColors[c.idxB]?.delete(color);
    }
    if (c.kind === "bending_constraint" || c.kind === "area_constraint" || c.kind === "angle_constraint") {
      if (c.idxC >= 0) this.particleColors[c.idxC]?.delete(color);
    }
    this.colorCounts[color]--;
    while (this.maxColor > 0 && this.colorCounts[this.maxColor] === 0) this.maxColor--;
  }

  /** Host pisze bezpośrednio do buforów cząstek/więzów (np. prędkość początkowa po spawnie,
   * zmiana długości liny) — zgłasza to, żeby trwające kompaktowanie nie nadpisało zapisu
   * snapshotem sprzed niego. Metody Physics zgłaszają swoje zapisy same. */
  public notifyXpbdWrite() {
    this.xpbdCpuWrites++;
  }

  /** Zgłasza, że zmieniło się isStatic cząstek — solver więzów przebuduje constraint_order przed kolejnym krokiem. */
  public markConstraintOrderDirty() {
    this.constraintOrderDirty = true;
    this.simulationDirty = true;
  }

  /** Aktualizuje cel kotwicy (anchor constraint) — grab palcem/myszą. Pisze pojedynczy slot. */
  /** Nowy cel kotwicy; `vel` — prędkość celu (wu/s): tłumienie kotwicy (damping) hamuje tylko ruch
   * względem niej. Bez `vel` zostaje poprzednia. */
  public setAnchorPos(idx: number, pos: [number, number], vel?: [number, number]) {
    if (!this.ready) return;
    const c = this.constraints[idx];
    if (!c || c.kind !== "anchor_constraint") return;
    this.notifyXpbdWrite();
    c.pos = [pos[0], pos[1]];
    if (vel) c.vel = [vel[0], vel[1]];
    const staging = new ArrayBuffer(S.SIZEOF_Constraint);
    S.serializeConstraint(c, new DataView(staging), 0);
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      idx * S.SIZEOF_Constraint,
      staging,
    );
  }

  /** DEBUG/testy: łamie constraint (broken=true, CPU+GPU) — deterministyczne wyzwalanie
   * toru fracture/vertex-split bez polegania na dynamice sceny (fracture-check.ts). */
  public debugBreakConstraint(idx: number) {
    if (!this.ready) return;
    const c = this.constraints[idx];
    if (!c || c.kind === "none" || !("broken" in c)) return;
    this.notifyXpbdWrite();
    c.broken = true;
    const staging = new ArrayBuffer(S.SIZEOF_Constraint);
    S.serializeConstraint(c, new DataView(staging), 0);
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      idx * S.SIZEOF_Constraint,
      staging,
    );
  }

  /** Zwalnia slot constraintu (kind=none): kolor, CPU, GPU i indeks kolorów.
   * Slot NIE jest kompaktowany ani reużywany — wystarcza dla krótkotrwałych anchorów
   * (grab), których przybywa wolno względem MAX_CONSTRAINTS; reset() czyści wszystko. */
  public removeConstraint(idx: number) {
    if (!this.ready) return;
    const c = this.constraints[idx];
    if (!c || c.kind === "none") return;
    this.notifyXpbdWrite();
    this.removeConstraintColor(idx);
    const none = { kind: "none" } as S.Constraint;
    this.constraints[idx] = none;
    const staging = new ArrayBuffer(S.SIZEOF_Constraint);
    S.serializeConstraint(none, new DataView(staging), 0);
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      idx * S.SIZEOF_Constraint,
      staging,
    );
    this.constraintOrderDirty = true;
    this.simulationDirty = true;
  }

  /** Czy więz ma choć jedną ruchomą cząstkę — statyczne krawędzie terenu służą tylko do kolizji i solver
   * więzów nic z nimi nie robi. */
  private constraintIsDynamic(c: S.Constraint): boolean {
    const dyn = (idx: number) => {
      const p = this.particles[idx];
      return !!p && !p.isStatic && p.mass > 0;
    };
    if (c.kind === "distance_constraint") return dyn(c.idxA) || dyn(c.idxB);
    if (c.kind === "bending_constraint" || c.kind === "area_constraint" || c.kind === "angle_constraint") {
      return dyn(c.idxA) || dyn(c.idxB) || dyn(c.idxC);
    }
    if (c.kind === "anchor_constraint") return dyn(c.idxA);
    return true;
  }

  /** Buduje zwarty indeks constraintów per graph color (Gauss-Seidel) albo [dynamiczne, kotwice] (Jacobi).
   * Pomija więzy czysto statyczne (np. krawędzie terenu) — solver i tak zwraca w nich od razu. */
  private uploadConstraintColorOrder() {
    const jacobi = this.params.jacobi !== 0;
    this.constraintOrderJacobi = jacobi;
    if (jacobi) {
      const order = this.constraintOrderScratch;
      let mainCount = 0;
      let anchorCount = 0;
      const len = this.constraints.length;
      for (let i = 0; i < len; i++) {
        const c = this.constraints[i];
        if (!c || c.kind === "none") continue;
        if (!this.constraintIsDynamic(c)) continue;
        if (c.kind === "anchor_constraint") {
          anchorCount++;
        } else {
          order[mainCount++] = i;
        }
      }
      if (anchorCount > 0) {
        let cur = mainCount;
        for (let i = 0; i < len; i++) {
          const c = this.constraints[i];
          if (c && c.kind === "anchor_constraint" && this.constraintIsDynamic(c)) order[cur++] = i;
        }
      }
      this.jacobiMainCount = mainCount;
      this.jacobiAnchorCount = anchorCount;
      const total = mainCount + anchorCount;
      if (total > 0) {
        this.device.queue.writeBuffer(this.buffers.constraintOrderBuffer, 0, order.subarray(0, total));
      }
      return;
    }

    const buckets = Array.from({ length: ENGINE.MAX_COLORS }, () => [] as number[]);
    for (let i = 0; i < this.constraints.length; i++) {
      const constraint = this.constraints[i];
      if (!constraint || constraint.kind === "none") continue;
      if (!this.constraintIsDynamic(constraint)) continue;
      const color = constraint.color;
      if (color >= 0 && color < ENGINE.MAX_COLORS) buckets[color]!.push(i);
    }

    const order = new Uint32Array(this.constraintCount);
    let cursor = 0;
    for (let color = 0; color < ENGINE.MAX_COLORS; color++) {
      const bucket = buckets[color]!;
      this.constraintColorOffsets[color] = cursor;
      this.constraintColorCounts[color] = bucket.length;
      order.set(bucket, cursor);
      cursor += bucket.length;
    }
    if (cursor > 0) {
      this.device.queue.writeBuffer(this.buffers.constraintOrderBuffer, 0, order.subarray(0, cursor));
    }
  }

  // === GŁÓWNA PĘTLA DISPATCHY OBLICZENIOWYCH ===

  /**
   * Oznacza że `simulation` (strefy, materiały, params) zostało zmienione na CPU
   * i wymaga ponownej serializacji + uploadu do GPU przy najbliższym `step()`.
   * Konsumenci (np. ZoneSystem w sandboxie) mutują `physics.simulation.*` bezpośrednio,
   * po czym wołają tę metodę.
   */
  /** Sonda czasów passów GPU (Sandometer) na kroku fizyki — patrz attachSandometer. */
  private sandometer: Sandometer | null = null;
  private sandometerReading = false;
  /** Raport sondy z jednego kroku fizyki (wszystkie podkroki). Przychodzi asynchronicznie, po zakończeniu kroku na GPU. */
  public onSandometerReport: ((report: SandometerReport) => void) | null = null;

  /**
   * Pomiar czasów GPU kroku fizyki, pass po passie. Wymaga urządzenia z `timestamp-query` — bez niego null.
   *
   * Z sondą krok NIE skleja kolejnych dispatchy w jeden pass (batchCompute): każdy przebieg dostaje własny
   * pass i własny czas. To zmienia harmonogram (więcej begin/end, barier między passami), więc suma wychodzi
   * nieco wyżej niż w zwykłym kroku — ale proporcje między przebiegami są te same. Solver więzów zostaje
   * jednym passem (wszystkie iteracje × kolory). Mierzony jest co któryś krok: sonda ma jeden bufor odczytu,
   * a kroki w trakcie odczytu idą bez pomiaru.
   */
  public attachSandometer(options: SandometerOptions = {}): Sandometer | null {
    this.sandometer = this.runtime.engine.attachSandometer({ capacity: 1024, label: "physics", ...options });
    this.sandometerReading = false;
    return this.sandometer;
  }

  public detachSandometer() {
    this.runtime.engine.detachSandometer();
    this.sandometer = null;
    this.sandometerReading = false;
  }

  public markSimulationDirty() {
    this.simulationDirty = true;
  }

  /**
   * Siatka kolizji XPBD dla bieżących worldBounds i params.collisionGridCellSize (collisionGridFor):
   * gra ustawia tylko worldBounds, a pas 1000 × 60 wu dostaje siatkę 625 × 64 komórek zamiast
   * kwadratu ±51.2 ze skrajnymi kolumnami pełnymi wszystkiego, co dalej.
   */
  public get collisionGrid(): CollisionGrid {
    return collisionGridFor(this.simulation.params.worldBounds, this.simulation.params.collisionGridCellSize);
  }

  /** Przepisuje siatkę kolizji do params (shadery: grid.wgsl); true, gdy coś się zmieniło. */
  private syncCollisionGrid(): boolean {
    const grid = this.collisionGrid;
    if (grid.clamped && !this.collisionGridWarned) {
      this.collisionGridWarned = true;
      const wb = this.simulation.params.worldBounds;
      console.warn(
        `[PHYS] siatka kolizji: worldBounds [${wb.join(", ")}] przy komórce ${grid.cellSize} nie mieści się w ` +
          `${S.ENGINE.COLLISION_GRID_SIZE} komórkach — przycięta do ${grid.width} × ${grid.height} ` +
          `od (${grid.origin[0].toFixed(1)}, ${grid.origin[1].toFixed(1)}); dalej wszystko ląduje w skrajnych komórkach.`,
      );
    }
    this.collisionGridCells = grid.width * grid.height;
    const p = this.simulation.params;
    if (
      p.collisionGridCellSize === grid.cellSize &&
      p.collisionGridOrigin[0] === grid.origin[0] &&
      p.collisionGridOrigin[1] === grid.origin[1] &&
      p.collisionGridWidth === grid.width &&
      p.collisionGridHeight === grid.height
    ) {
      return false;
    }
    p.collisionGridCellSize = grid.cellSize;
    p.collisionGridOrigin = [grid.origin[0], grid.origin[1]];
    p.collisionGridWidth = grid.width;
    p.collisionGridHeight = grid.height;
    return true;
  }

  public async waitForGpu(): Promise<void> {
    await this.device.queue.onSubmittedWorkDone();
  }

  public step(dt: number, isPaused: boolean) {
    if (!this.ready) return;

    if (isPaused !== this.physicsPaused) {
      this.physicsPaused = isPaused;
      // Unieważnia automatyczny readback rozpoczęty przed wciśnięciem pauzy.
      // Sam mapAsync może się dokończyć, ale nie wolno mu już mutować topologii.
      this.orphanScanEpoch++;
    }
    if (this.xpbdConversionInProgress) return;

    const dev = this.device;
    const stepSubsteps = Math.max(1, this.params.substeps);
    const stepSubDt = dt / stepSubsteps;

    if (!isPaused && this.simulation.params.dt !== stepSubDt) {
      this.simulation.params.dt = stepSubDt;
      this.simulationDirty = true;
    }

    // Ziarna z przemian w shaderze (solanka → sól) mają rozmiar jak z rozpadu XPBD (mpmGrainSpacing).
    const grain = this.degradeGrainSpacing > 0 ? this.degradeGrainSpacing : this.mpmCellSize / 3;
    if (this.simulation.params.mpmGrainSpacing !== grain) {
      this.simulation.params.mpmGrainSpacing = grain;
      this.simulationDirty = true;
    }

    if (this.syncCollisionGrid()) this.simulationDirty = true;

    // Sprzężenie MPM z polem powietrza (mpmAir*) idzie z Physics.air.
    const p = this.simulation.params;
    const airField = this.air.enabled ? 1 : 0;
    if (p.mpmAirField !== airField || p.mpmAirChoke !== this.air.chokeAt || p.mpmAirDrag !== this.air.gasDrag) {
      p.mpmAirField = airField;
      p.mpmAirChoke = this.air.chokeAt;
      p.mpmAirDrag = this.air.gasDrag;
      this.simulationDirty = true;
    }

    if (!isPaused) this.syncFocus();
    if (this.simulationDirty) {
      S.serializeSimulation(this.simulation, this.simulationDataView, 0);
      dev.queue.writeBuffer(this.buffers.simulationBuffer, 0, this.simulationCpuBuffer);
      this.simulationDirty = false;
    }

    if (this.queriesEnabled && this.activeQueriesCount > 0) {
      // writeBuffer(buffer, bufferOffset, data, dataOffset, size): 4. arg to OFFSET w źródle,
      // 5. to rozmiar. Query zapisujemy od bajtu 0 CPU-bufora, więc dataOffset=0, size=liczba slotów.
      dev.queue.writeBuffer(
        this.buffers.queriesBuffer,
        0,
        this.queriesCpuBuffer,
        0,
        this.activeQueriesCount * S.SIZEOF_Query,
      );
    }

    const probe = this.sandometer;
    const measure = probe !== null && !this.sandometerReading;
    if (measure) probe.beginFrame();
    // Z sondą każdy przebieg we własnym passie — inaczej widać tylko zbiorcze bloki dispatchy.
    const enc = probe ? dev.createCommandEncoder() : this.batchCompute(dev.createCommandEncoder());
    let vertexSplitScheduled = false;
    if (this.collectSpatialStats) {
      enc.clearBuffer(
        this.buffers.spatialSortBuffer,
        SPATIAL_SORT_STATS_END - 3 * Uint32Array.BYTES_PER_ELEMENT,
        3 * Uint32Array.BYTES_PER_ELEMENT,
      );
    }

    if (this.meshTopologyDirty && !this.disableFractureMachinery) {
      enc.clearBuffer(this.buffers.meshTopologyBuffer);
      this.runCompute(enc, "buildMeshTopology");
      this.runCompute(enc, "attachMeshTopologyConstraints");
      this.runCompute(enc, "updateMeshBoundaries");
      this.faceComponentPhase = 0;
      this.meshTopologyDirty = false;
    }

    if (!isPaused) {
      this.frameCount++;
      const substeps = stepSubsteps;
      const subDt = stepSubDt;

      this.uploadStatesAndParams(subDt, subDt);
      // Raport kontaktów grup zbiera cały krok (wszystkie substepy) — czyścimy go raz, tu.
      enc.clearBuffer(this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, CONTACTS_BYTES);
      // Strefy spin (silnik koła) potrzebują środka masy obiektu — przebieg tylko, gdy jakaś działa.
      const spinZones = this.simulation.forces.some((f) => f.kind === "force" && f.enabled && f.affectXpbd && f.field === "spin");
      const focus = this.activeFocus;
      let worldSubsteps = 0;

      for (let s = 0; s < substeps; s++) {
        // Skupienie (Physics.focus): świat robi podkrok co 1/timeScale podkroków obiektu; w pozostałych
        // rusza się tylko obiekt, a reszta stoi z masą odwrotną 0 (bez MPM, ciepła i pękania).
        let world = true;
        if (focus) {
          this.focusWorldAcc += focus.timeScale;
          world = this.focusWorldAcc >= 1 - 1e-6;
          if (world) this.focusWorldAcc -= 1;
        }
        if (world) worldSubsteps++;
        else enc.copyBufferToBuffer(this.focusFrozenBuffers!.on, 0, this.buffers.simulationBuffer, this.focusFrozenOffset, 4);
        // xpbd_acc.forces MUSI być wyczyszczone PRZED solveMpmXpbdCollisions — inaczej reakcja
        // MPM→XPBD (zapisywana w solveMpmXpbdCollisions) jest kasowana zanim integrate ją przeczyta,
        // przez co XPBD wcinał się w MPM bez żadnego oporu. Teraz solveMpmXpbdCollisions i
        // applyZonesXpbd akumulują do świeżego bufora, a integrate czyta ich sumę (i zeruje).
        // Czyścimy na samym początku substepu, bo buildConstraintGrid pisze już dynamicCells.
        // Bez trwałych pól na końcu (groupTraction, collisionGhost, dropThrough, collisionFilter
        // i groupMpmCoupling z CPU, inside — resolvePenetrations pamięta między substepami, z których brył cząstka
        // właśnie wychodzi).
        enc.clearBuffer(this.buffers.xpbdAccBuffer, 0, XPBD_ACC_PERSISTENT_OFFSET);
        // MPM↔XPBD collision skanuje spatial constraint_grid. Odbudowujemy ją co
        // substep, bo constrainty XPBD mogły przesunąć się w poprzednim przebiegu.
        this.runCompute(enc, "clearConstraintGrid");
        this.runCompute(enc, "buildConstraintGrid");
        this.constraintRadixSort.encodeSortBindings(
          enc,
          {
            buffer: this.buffers.spatialSortBuffer,
            offset: 0,
            size: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
          },
          {
            buffer: this.buffers.spatialSortBuffer,
            offset: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
            size: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
          },
          this.constraintCount,
          keyBitsFor(this.collisionGridCells),
        );
        this.runCompute(enc, "finalizeConstraintGrid");
        const needsMpmGrid = this.mpmParticleCount > 0 || this.air.enabled || this.simulation.transferCount > 0 || this.collectSpatialStats;
        if (world && needsMpmGrid) {
          this.runCompute(enc, "buildMpmSortKeys");
          this.mpmRadixSort.encodeSortBindings(
            enc,
            {
              buffer: this.buffers.spatialSortBuffer,
              offset: 0,
              size: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
            },
            {
              buffer: this.buffers.spatialSortBuffer,
              offset: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
              size: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
            },
            this.mpmParticleCount,
            keyBitsFor(this.mpmGridRes * this.mpmGridRes),
          );
          enc.clearBuffer(
            this.buffers.spatialSortBuffer,
            S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT * 2,
            (S.ENGINE.MPM_GRID_SIZE + S.ENGINE.MPM_MAX_PARTICLES + 1) *
              Uint32Array.BYTES_PER_ELEMENT,
          );
          this.runCompute(enc, "finalizeMpmSortRanges");
          // Lista niepustych komórek służy tylko diagnostyce (readMpmActiveCells) — żaden przebieg
          // jej nie czyta, a jedna grupa robocza skanująca całą siatkę kosztowała ~0.5 ms na substep.
          if (this.collectSpatialStats) this.runCompute(enc, "compactMpmActiveCells");
          // Tylko używana część gridu (rozdzielczość z mpmCellSize, bufor ma pojemność 512²). Z polem powietrza
          // shader, który zostawia trwałe pola węzła (air_*: prędkość i zużycie powietrza z airGas, liczniki
          // spalania dla airPrepare) — memset by je kasował.
          if (this.air.enabled) {
            this.runCompute(enc, "mpmClearGrid");
          } else {
            enc.clearBuffer(
              this.buffers.mpmGridBuffer,
              0,
              S.SIZEOF_MpmGridNode * this.mpmGridRes * this.mpmGridRes,
            );
          }


          this.runCompute(enc, "mpmP2g");
          this.runCompute(enc, "mpmGridSolve");
          this.runCompute(enc, "mpmG2p");
          if (this.simulation.params.mpmDeclumpSpacing > 0) this.runCompute(enc, "mpmDeclump");
          this.runCompute(enc, "solveMpmXpbdCollisions");
          // Pompy: budżet, zatkany wylot (siatka po P2G tego podkroku) i mapa komórek wlotów.
          if (this.simulation.transferCount > 0) this.runCompute(enc, "prepareTransfers");
          this.runCompute(enc, "applyZonesMpm");
          this.mpmGridDirty = true;
        } else if (world && this.mpmGridDirty) {
          // Po zakończeniu pracy wyzeruj siatkę raz, w tym trwałe pola wyłączonego powietrza.
          enc.clearBuffer(this.buffers.mpmGridBuffer);
          this.mpmGridDirty = false;
        }

        // Środek masy i prędkość brył pod polem spin (applyZonesXpbd czyta je w tym substepie).
        if (spinZones) this.runCompute(enc, "accumulateGroupMotion");
        // applyZonesXpbd MUSI być PRZED integrate — akumuluje siły do xpbd_acc, które integrate
        // czyta (i zeruje przez atomicExchange). Wcześniej było po integrate → siła zawsze
        // czyszczona zanim integrate ją zobaczył (grawitacja/force zones nie działały).
        this.runCompute(enc, "applyZonesXpbd");
        // Wszystkie żywe więzy XPBD rozprowadzają ciepło do tego samego akumulatora co kontakt
        // MPM↔XPBD. integrate stosuje sumę zmian temperatury jednocześnie, bez race condition.
        if (world) this.runCompute(enc, "solveXpbdHeatConduction");
        this.runCompute(enc, "integrate");

        // Stopień wierzchołka (ile żywych więzów dotyka cząstki) → xpbd_acc.deltas, ZANIM solve
        // zacznie. Pozwala solveConstraints wyciąć danglery (degree<=1). deltas jest wolne w fazie
        // constraintów; kolizyjna pętla poniżej i tak czyści je u siebie przed swoim użyciem.
        const forcesBytes = S.SIZEOF_AtomicVec2i * S.ENGINE.MAX_PARTICLES;
        const deltasBytes = S.SIZEOF_AtomicVec2i * S.ENGINE.MAX_PARTICLES;
        enc.clearBuffer(this.buffers.xpbdAccBuffer, forcesBytes, deltasBytes);
        // countConstraintRefs MUSI zostać (reset λ per substep) — reszta to fracture.
        const fracture = world && !this.disableFractureMachinery;
        if (fracture) this.runCompute(enc, "clearStructuralDegree");
        this.runCompute(enc, "countConstraintRefs");
        if (fracture) {
          this.runCompute(enc, "snapshotStructuralDegree");
          this.runCompute(enc, "peelDanglingMeshConstraints");
        }

        if (this.debugFlushBetweenColorDispatches > 0 && this.flushScratchBuffer === null) {
          this.flushScratchBuffer = this.device.createBuffer({
            label: "debug_flush_scratch",
            // Tryb 2 kopiuje aktywne zakresy OBU buforów — scratch na większy z nich.
            size: Math.max(S.ENGINE.MAX_CONSTRAINTS, S.ENGINE.MAX_PARTICLES) * S.SIZEOF_Constraint,
            usage: GPUBufferUsage.COPY_DST,
          });
        }
        if (this.debugFlushBetweenColorDispatches === 0 || this.params.jacobi) {
          // Wszystkie iteracje × kolory w JEDNYM passie: dispatch to osobny zakres synchronizacji,
          // więc kolejny kolor widzi zapisy poprzedniego jak przy osobnych passach, a pass na
          // dispatch (kolory × iteracje × substepy ≈ 700 na krok przy ~20 kolorach) kosztował
          // milisekundy kodowania na CPU i bariery na GPU.
          this.encodeSolverPass(enc);
        }
        for (let it = 0; it < this.params.constraintIterations && this.debugFlushBetweenColorDispatches > 0 && !this.params.jacobi; it++) {
          for (let color = 0; color <= this.maxColor; color++) {
            const count = this.constraintColorCounts[color]!;
            if (count === 0) continue;
            this.runComputeWithState(
              enc,
              "solveConstraints",
              this.simulationStateBuffers[color],
              // Dzielnik MUSI zgadzać się z @workgroup_size shadera (override: debug Adreno).
              Math.ceil(count / (this.dispatchDivisorOverrides["solveConstraints"] ?? 64)),
            );
            if (this.debugFlushBetweenColorDispatches === 1) {
              enc.copyBufferToBuffer(this.buffers.particlesBuffer, 0, this.flushScratchBuffer!, 0, 4);
            } else if (this.debugFlushBetweenColorDispatches === 2) {
              enc.copyBufferToBuffer(
                this.buffers.particlesBuffer, 0, this.flushScratchBuffer!, 0,
                Math.max(4, this.particleCount * S.SIZEOF_Particle),
              );
              enc.copyBufferToBuffer(
                this.buffers.constraintsBuffer, 0, this.flushScratchBuffer!, 0,
                Math.max(4, this.constraintCount * S.SIZEOF_Constraint),
              );
            }
          }
        }
        if (this.hasBreakableMeshConstraints && fracture) {
          this.runCompute(enc, "markDeadFaces");
          this.runCompute(enc, "updateMeshBoundaries");
        }
        for (let it = 0; it < this.params.collisionIterations; it++) {
          enc.copyBufferToBuffer(
            this.buffers.particlesBuffer,
            0,
            this.buffers.particlesSnapBuffer,
            0,
            Math.max(1, this.particleCount) * S.SIZEOF_Particle,
          );

          enc.clearBuffer(this.buffers.xpbdAccBuffer, forcesBytes, deltasBytes);
          // Tylko siatka cząstek — siatka krawędzi z początku substepu (constraint_grid) zostaje
          // dla resolvePenetrations.
          this.runCompute(enc, "clearGrid");

          this.runCompute(enc, "buildGridSnap");
          if (this.xpbdGridStrategy === "radix") {
            this.radixSort.encodeSortBindings(
              enc,
              {
                buffer: this.buffers.spatialSortBuffer,
                offset: 0,
                size: S.ENGINE.MAX_PARTICLES * Uint32Array.BYTES_PER_ELEMENT,
              },
              {
                buffer: this.buffers.spatialSortBuffer,
                offset: S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT,
                size: S.ENGINE.MAX_PARTICLES * Uint32Array.BYTES_PER_ELEMENT,
              },
              this.particleCount,
              keyBitsFor(this.collisionGridCells),
            );
            this.runCompute(enc, "finalizeGridSnapRadix");
          } else {
            this.runCompute(enc, "scanGridSnap");
            this.runCompute(enc, "scatterGridSnap");
          }
          // Raz na substep: skan krawędzi per cząstka jest drogi, a maska wyjścia z brył i limit
          // prędkości wyjścia i tak działają na cały substep (kolejne iteracje czytają maskę).
          if (it === 0) {
            this.runCompute(enc, "accumulateGroupCentroids");
            this.runCompute(enc, "resolvePenetrations");
          }
          this.runCompute(enc, "solveMeshCollisions");
          this.runCompute(enc, "applyMeshDeltas");
          if (this.simulation.colliderCount > 0) this.runCompute(enc, "solveColliders");
        }
        // Po kolizjach: więz łamliwej bryły przecięty cudzym brzegiem pęka (tearOnCrossing).
        if (fracture && this.tearOnCrossing && this.hasBreakableMeshConstraints) this.runCompute(enc, "tearCrossedConstraints");
        if (!world) enc.copyBufferToBuffer(this.focusFrozenBuffers!.off, 0, this.buffers.simulationBuffer, this.focusFrozenOffset, 4);
        // Kod gry na GPU (kontroler postaci): koniec podkroku, po kolizjach — xpbd_acc.substepContacts
        // ma kontakty właśnie tego podkroku, a zmiany prędkości (prevPos) i napędu stopy działają od
        // następnego integrate.
        if (this.onSubstep) this.onSubstep(enc, { substep: s, substeps, world, dt: subDt });
      }

      // Pole powietrza raz na krok: przewodność z siatki MPM ostatniego podkroku, potem SOR.
      if (this.air.enabled && worldSubsteps > 0) this.encodeAirPass(enc, worldSubsteps * subDt);

      // Union-find komponentów ścian rozkładamy na klatki. Reset co 16 klatek
      // pozwala komponentom się rozdzielić po kolejnym pęknięciu; pomiędzy resetami
      // jedna para union/compress stopniowo doprowadza etykiety do stanu ustalonego.
      if (this.hasBreakableMeshConstraints && this.meshFaceCount > 0 && !this.disableFractureMachinery) {
        if (this.faceComponentPhase === 0) {
          this.runCompute(enc, "initFaceComponents");
        }
        this.runCompute(enc, "unionFaceComponents");
        this.runCompute(enc, "compressFaceComponents");
        if (this.faceComponentPhase === 15) {
          // Pęknięcia z końca kroku (np. cięcie gry w onSubstep po ostatnim markDeadFaces) do pamięci ścianek
          // (MeshFace.brokenEdges), zanim rozszczepienie odepnie więzy wspólnych krawędzi od jednej ze stron.
          if (!this.disableFractureMachinery) this.runCompute(enc, "markDeadFaces");
          this.runCompute(enc, "initVertexSplit");
          this.runCompute(enc, "findPrimaryFaceComponents");
          this.runCompute(enc, "claimVertexSplits");
          this.runCompute(enc, "planVertexSplit");
          this.runCompute(enc, "rewriteSplitConstraints");
          this.runCompute(enc, "applyVertexSplit");
          this.meshTopologyDirty = true;
          vertexSplitScheduled = true;
          this.splitSeq++;
        }
        this.faceComponentPhase = (this.faceComponentPhase + 1) % 16;
      }
    }

    // Raport obiektów z finalnych pozycji kroku; kontakty kopiujemy razem (zbierały cały krok).
    let objectReadback: AudioReadbackSlot | undefined;
    if (this.objectReports && !isPaused) {
      objectReadback = this.objectReportSlots.find((slot) => !slot.pending);
      if (objectReadback) {
        objectReadback.pending = true;
        enc.clearBuffer(this.buffers.objectReportBuffer);
        this.encodeObjectReport(enc);
        enc.copyBufferToBuffer(this.buffers.objectReportBuffer, 0, objectReadback.buffer, 0, S.SIZEOF_ObjectReports);
        enc.copyBufferToBuffer(this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, objectReadback.buffer, S.SIZEOF_ObjectReports, CONTACTS_BYTES);
      }
    }

    // Sensory liczą się po całym kroku (finalne pozycje); odczyt co trzecią klatkę, jak audio.
    let sensorReadback: AudioReadbackSlot | undefined;
    if (!isPaused && this.sensorCount > 0) {
      this.runCompute(enc, "processSensors");
      if (this.frameCount % 3 === 0) {
        sensorReadback = this.sensorReadbackSlots.find((slot) => !slot.pending);
        if (sensorReadback) {
          sensorReadback.pending = true;
          enc.copyBufferToBuffer(
            this.buffers.sensorsBuffer,
            0,
            sensorReadback.buffer,
            0,
            this.sensorCount * S.SIZEOF_Sensor,
          );
        }
      }
    }

    if (this.queriesEnabled && this.activeQueriesCount > 0) {
      this.runCompute(enc, "processQueriesMpm");
      this.runCompute(enc, "processQueriesXpbd");
      enc.copyBufferToBuffer(
        this.buffers.queriesBuffer,
        0,
        this.queriesStagingBuffer,
        0,
        4 * S.SIZEOF_Query,
      );
      this.isQuerying = true;
    }

    let audioReadback: AudioReadbackSlot | undefined;
    if (this.audioSignalsEnabled && !isPaused && this.frameCount % 3 === 0) {
      audioReadback = this.audioReadbackSlots.find((slot) => !slot.pending);
      if (audioReadback) {
        audioReadback.pending = true;
        enc.copyBufferToBuffer(
          this.buffers.audioSignalsBuffer,
          0,
          audioReadback.buffer,
          0,
          S.SIZEOF_AudioSignals,
        );
        // AudioSignals jest auto-sortowane: cursor jest ostatnim u32. Copy jest przed clear,
        // więc staging dostaje pełny batch, a kolejne klatki rezerwują sloty od zera.
        enc.clearBuffer(this.buffers.audioSignalsBuffer, S.SIZEOF_AudioSignals - 4, 4);
      }
    }

    // Zerwane więzy z tego kroku: kopia przed wyczyszczeniem (kolejna klatka liczy od zera). Bez
    // wolnego slotu pierścień zbiera dalej i trafi do następnej kopii.
    let breakReadback: AudioReadbackSlot | undefined;
    if (this.constraintBreakEvents && !isPaused) {
      breakReadback = this.breakReadbackSlots.find((slot) => !slot.pending);
      if (breakReadback) {
        breakReadback.pending = true;
        enc.copyBufferToBuffer(this.buffers.constraintBreaksBuffer, 0, breakReadback.buffer, 0, S.SIZEOF_ConstraintBreaks);
        enc.clearBuffer(this.buffers.constraintBreaksBuffer, 0, S.SIZEOF_ConstraintBreaks);
      }
    }

    // Spalania z tego kroku — jak zerwane więzy. Ten sam pierścień niesie odparowaną solankę: kiedy z cząstki
    // solanki zostaje więcej niż jedno ziarno (mpmBrineGrains), czytamy go też bez combustionEvents.
    let burnReadback: AudioReadbackSlot | undefined;
    if ((this.combustionEvents || this.simulation.params.mpmBrineGrains > 1) && !isPaused) {
      burnReadback = this.burnReadbackSlots.find((slot) => !slot.pending);
      if (burnReadback) {
        burnReadback.pending = true;
        enc.copyBufferToBuffer(this.buffers.spatialsBuffer, BURNS_OFFSET, burnReadback.buffer, 0, S.SIZEOF_MpmBurns);
        enc.clearBuffer(this.buffers.spatialsBuffer, BURNS_OFFSET, S.SIZEOF_MpmBurns);
      }
    }

    // Martwe ścianki z tego kroku — jak zerwane więzy. Bez wolnego slotu pierścień zbiera dalej.
    let faceReadback: AudioReadbackSlot | undefined;
    if (this.hasBreakableMeshConstraints && !this.disableFractureMachinery && !isPaused) {
      faceReadback = this.fractureGrains ? this.faceReadbackSlots.find((slot) => !slot.pending) : undefined;
      if (faceReadback) {
        faceReadback.pending = true;
        enc.copyBufferToBuffer(this.buffers.faceDeathsBuffer, 0, faceReadback.buffer, 0, S.SIZEOF_FaceDeaths);
      }
      // Bez fractureGrains pierścień tylko czyścimy — po włączeniu nie wysypie starych ścianek.
      if (faceReadback || !this.fractureGrains) enc.clearBuffer(this.buffers.faceDeathsBuffer, 0, S.SIZEOF_FaceDeaths);
    }

    if (measure) probe.resolve(enc);
    dev.queue.submit([enc.finish()]);
    if (measure) {
      // read() zapamiętuje passy przed pierwszym await, więc następny beginFrame mu ich nie skasuje.
      this.sandometerReading = true;
      void probe.read().then(
        (report) => {
          if (this.sandometer !== probe) return;
          this.sandometerReading = false;
          this.onSandometerReport?.(report);
        },
        (err) => {
          console.error("[PHYS] sandometer:", err);
          if (this.sandometer === probe) this.sandometerReading = false;
        },
      );
    }
    if (faceReadback) void this.readFaceDeaths(faceReadback, this.faceEpoch);
    if (audioReadback) void this.readAudioImpacts(audioReadback, this.audioReadbackEpoch);
    if (breakReadback) void this.readBreaks(breakReadback, this.xpbdLayoutEpoch);
    if (burnReadback) void this.readBurns(burnReadback, this.burnEpoch);
    if (objectReadback) void this.takeObjectReport(objectReadback, this.frameCount, this.objectReportEpoch);
    if (sensorReadback) {
      void this.readSensors(sensorReadback, this.sensorReadbackEpoch, this.sensorCount);
    }
    if (vertexSplitScheduled) this.syncGpuAllocatedParticleCount();
    if (!isPaused && this.meshFaceCount > 0 && this.frameCount % 15 === 0) {
      this.scanAndConvertOrphanParticles();
    }

    if (this.queriesEnabled && this.activeQueriesCount > 0) {
      const countToRead = this.activeQueriesCount;
      this.activeQueriesCount = 0;
      this.readQueriesResultsBack(countToRead);
    }
  }

  /** Indeksy zerwanych więzów z kopii pierścienia; kopia CPU każdego dostaje broken = true. */
  private ingestBreaks(raw: ArrayBuffer): number[] {
    const snap = S.deserializeConstraintBreaks(new DataView(raw), 0);
    const count = Math.min(snap.cursor >>> 0, snap.ids.length);
    const out: number[] = [];
    for (let k = 0; k < count; k++) {
      const id = snap.ids[k]! >>> 0;
      const c = this.constraints[id];
      if (c && c.kind !== "none" && "broken" in c) c.broken = true;
      out.push(id);
    }
    return out;
  }

  private async readBreaks(slot: AudioReadbackSlot, epoch: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange().slice(0);
      slot.buffer.unmap();
      // Kompaktowanie albo reset w międzyczasie: indeksy opisują nieistniejący układ.
      if (epoch !== this.xpbdLayoutEpoch) return;
      this.breakQueue.push(...this.ingestBreaks(copy));
    } catch {
      // Urządzenie zniknęło albo bufor zniszczony przy resecie — nic do zrobienia.
    } finally {
      slot.pending = false;
    }
  }

  private async takeObjectReport(slot: AudioReadbackSlot, frame: number, epoch: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(slot.buffer.getMappedRange().slice(0));
      slot.buffer.unmap();
      // Reset w międzyczasie albo starszy krok niż już podany (mapAsync kończą się w kolejności,
      // ale strzeżemy się i tak).
      if (epoch !== this.objectReportEpoch || (this.objectReport && frame <= this.objectReport.frame)) return;
      this.objectReport = new ObjectReportSnapshot(frame, words);
      this.onObjectReport?.(this.objectReport);
    } catch {
      // Urządzenie zniknęło albo bufor zniszczony — nic do zrobienia.
    } finally {
      slot.pending = false;
    }
  }

  /** Przebiegi raportu obiektów (bufor musi być wyczyszczony): kotwice, sumy, środek, brzeg, ścianki. */
  private encodeObjectReport(enc: GPUCommandEncoder) {
    this.runCompute(enc, "reportObjectAnchors");
    this.runCompute(enc, "reportObjectParticles");
    this.runCompute(enc, "reportObjectFinish");
    this.runCompute(enc, "reportObjectEdges");
    if (this.meshFaceCount > 0) this.runCompute(enc, "reportObjectFaces");
  }

  /** Testy i narzędzia: raport obiektów z bieżącego stanu, od razu (bez czekania na krok). */
  public async readObjectReport(): Promise<ObjectReportSnapshot> {
    const size = S.SIZEOF_ObjectReports + CONTACTS_BYTES;
    const staging = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.batchCompute(this.device.createCommandEncoder());
    enc.clearBuffer(this.buffers.objectReportBuffer);
    this.encodeObjectReport(enc);
    enc.copyBufferToBuffer(this.buffers.objectReportBuffer, 0, staging, 0, S.SIZEOF_ObjectReports);
    enc.copyBufferToBuffer(this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, staging, S.SIZEOF_ObjectReports, CONTACTS_BYTES);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return new ObjectReportSnapshot(this.frameCount, words);
  }

  /** Zerwane więzy od poprzedniego wywołania (constraintBreakEvents musi być włączone). */
  public takeConstraintBreaks(): number[] {
    if (this.breakQueue.length === 0) return [];
    const out = this.breakQueue;
    this.breakQueue = [];
    return out;
  }

  /** Testy i narzędzia: od razu kopiuje, czyści i zwraca pierścień zerwań (bez kolejki klatek). */
  public async readConstraintBreaks(): Promise<number[]> {
    const staging = this.device.createBuffer({ size: S.SIZEOF_ConstraintBreaks, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.constraintBreaksBuffer, 0, staging, 0, S.SIZEOF_ConstraintBreaks);
    enc.clearBuffer(this.buffers.constraintBreaksBuffer, 0, S.SIZEOF_ConstraintBreaks);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = this.ingestBreaks(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  /** Zdarzenia z kopii pierścienia spalań; nadmiar ponad pojemność dolicza do combustionOverflow. Odparowana solanka
   * (materiał brine) nie jest spalaniem — z niej dosypuje ziarna (brineGrains) i jej nie zwraca. */
  private ingestBurns(raw: ArrayBuffer): CombustionEvent[] {
    const snap = S.deserializeMpmBurns(new DataView(raw), 0);
    const total = snap.cursor >>> 0;
    const count = Math.min(total, snap.events.length);
    this.combustionOverflow += total - count;
    const out: CombustionEvent[] = [];
    const brine: [number, number][] = [];
    for (let k = 0; k < count; k++) {
      const e = snap.events[k]!;
      const material = MPM_TYPE_BY_ID[e.material] ?? "methane";
      if (material === "brine") brine.push([e.x, e.y]);
      else out.push({ pos: [e.x, e.y], mass: e.mass, material });
    }
    if (brine.length > 0) this.brineGrains(brine);
    return out;
  }

  /** Reszta soli z odparowanej solanki: w każdym punkcie mpmBrineGrains − 1 ziaren (ułamek — losowo), tuż obok
   * (do pół odstępu ziaren), masa i promień jak przy rozpadzie (mpmGrainSpacing). Pierwsze ziarno zrobił już
   * shader z samej cząstki solanki. */
  private brineGrains(at: readonly [number, number][]) {
    const sp = this.simulation.params.mpmGrainSpacing;
    const extra = this.simulation.params.mpmBrineGrains - 1;
    const mass = this.mpmDensity("saltgrain") * sp * sp;
    const out: S.MpmParticle[] = [];
    for (const [x, y] of at) {
      const n = Math.floor(extra + Math.random());
      for (let k = 0; k < n; k++) {
        const pos: [number, number] = [x + (Math.random() - 0.5) * sp, y + (Math.random() - 0.5) * sp];
        out.push({ kind: "mpm_particle", material: "saltgrain", pos, vel: [0, 0], C0: [0, 0], C1: [0, 0], F0: [1, 0], F1: [0, 1], mass, radius: 1.4 * sp, temp: 20, J: 1, solidFraction: 1, idle: 0, stuck: false });
      }
    }
    if (out.length > 0 && this.mpmParticleCount + out.length <= S.ENGINE.MPM_MAX_PARTICLES) this.spawnMpm(out);
  }

  private async readBurns(slot: AudioReadbackSlot, epoch: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange().slice(0);
      slot.buffer.unmap();
      // Reset w międzyczasie: zdarzenia ze starego świata.
      if (epoch !== this.burnEpoch) return;
      const burns = this.ingestBurns(copy);
      if (this.combustionEvents) this.burnQueue.push(...burns);
    } catch {
      // Urządzenie zniknęło albo bufor zniszczony przy resecie — nic do zrobienia.
    } finally {
      slot.pending = false;
    }
  }

  /** Ziarna MPM na trójkątach martwych ścianek z kopii pierścienia (fractureGrains). */
  private async readFaceDeaths(slot: AudioReadbackSlot, epoch: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange().slice(0);
      slot.buffer.unmap();
      // Reset w międzyczasie: trójkąty ze starego świata.
      if (epoch !== this.faceEpoch) return;
      const snap = S.deserializeFaceDeaths(new DataView(copy), 0);
      const total = snap.cursor >>> 0;
      const count = Math.min(total, snap.events.length);
      this.faceDeathOverflow += total - count;
      if (total > 0) this.fragmentChecks = 3;
      const grains: S.MpmParticle[] = [];
      for (let k = 0; k < count; k++) {
        const e = snap.events[k]!;
        if (e.group > 0) this.fragmentCandidates.add(e.group);
        grains.push(...this.faceGrains(e));
      }
      if (grains.length > 0 && this.mpmParticleCount + grains.length <= S.ENGINE.MPM_MAX_PARTICLES) this.spawnMpm(grains);
    } catch {
      // Urządzenie zniknęło albo bufor zniszczony przy resecie — nic do zrobienia.
    } finally {
      slot.pending = false;
    }
  }

  /** Ziarna na trójkącie martwej ścianki: pole przy spawnie (restArea) × fractureGrainFill / odstęp² (zaokrąglone
   * losowo), masa i promień jak przy rozpadzie (degradeGrainSpacing). Ścianka rozciągnięta przed śmiercią sypie
   * więc tyle, ile miała, a nie tyle, ile urosła — w trójkącie zmniejszonym wokół środka do pola i rozmiaru
   * z chwili spawnu (inaczej smuga ziaren przez całą rozciągniętą ściankę). Ściśnięta (pole mniejsze niż przy
   * spawnie) sypie tylko tyle, ile mieści jej obecny trójkąt — reszta masy przepada. Wcześniej sypała
   * całe pole spawnu w zgnieciony trójkąt: galareta pod prasą (ścianki ściśnięte do ~10% pola) dostawała
   * wielokrotną gęstość MPM w środku bryły, ciśnienie rozsadzało ją, a reakcja płynu na krawędzie (mpmGridSolve,
   * do 1e5 na składową) wystrzeliwała lekkie cząstki z setkami wu/s (test 5.69). Ścianka w cudzej bryle
   * (restArea < 0 z markDeadFaces) nie sypie nic — miejsce zajęte (test 5.70). */
  private faceGrains(e: S.FaceDeath): S.MpmParticle[] {
    if (e.restArea < 0) return [];
    const sp = this.degradeGrainSpacing > 0 ? this.degradeGrainSpacing : this.mpmCellSize / 3;
    const area = Math.abs((e.bx - e.ax) * (e.cy - e.ay) - (e.by - e.ay) * (e.cx - e.ax)) / 2;
    const rest = e.restArea > 0 ? e.restArea : area;
    // Zmniejszenie: do pola przy spawnie i do boku jego rzędu (2.5·√pole — trójkąt prostokątny równoramienny ma
    // przeciwprostokątną 2·√pole) — igła zgnieciona do małego pola, ale długa, też sypałaby smugą.
    const maxEdge = Math.max(Math.hypot(e.bx - e.ax, e.by - e.ay), Math.hypot(e.cx - e.bx, e.cy - e.by), Math.hypot(e.ax - e.cx, e.ay - e.cy));
    const shrink = Math.min(1, area > rest ? Math.sqrt(rest / area) : 1, maxEdge > 0 ? (2.5 * Math.sqrt(rest)) / maxEdge : 1);
    const gx = (e.ax + e.bx + e.cx) / 3;
    const gy = (e.ay + e.by + e.cy) / 3;
    const ax = gx + (e.ax - gx) * shrink;
    const ay = gy + (e.ay - gy) * shrink;
    const bx = gx + (e.bx - gx) * shrink;
    const by = gy + (e.by - gy) * shrink;
    const cx = gx + (e.cx - gx) * shrink;
    const cy = gy + (e.cy - gy) * shrink;
    const expected = (Math.min(rest, area) * this.fractureGrainFill) / (sp * sp);
    const n = Math.floor(expected + Math.random());
    if (n === 0) return [];
    const solid = SOLID_TYPE_BY_ID[e.material] ?? "rock";
    // Spalona ścianka (najgorętszy wierzchołek ponad zapłonem materiału): ziarna gorącym paliwem — zapalają się
    // od razu i grzeją sąsiednie ścianki. Wysyp (zawartość) ma pierwszeństwo.
    const ignition = this.simulation.xpbd_materials[e.material]?.ignitionTemp ?? 0;
    const burnt = ignition > 0 && e.temp >= ignition;
    const material =
      (e.spill > 0 ? MPM_TYPE_BY_ID[e.spill - 1] : undefined) ?? (burnt ? Physics.burnProduct(solid) : undefined) ?? this.xpbdMaterialToMpm(solid);
    const mass = this.mpmDensity(material) * sp * sp;
    // Wysyp (zawartość) ma temperaturę ścianki, także poniżej 20° — gra może schłodzić wnętrze (lód) albo je
    // rozgrzać (lawa). Gruz skorupy jak dotąd najmniej 20°.
    const temp = e.spill > 0 ? e.temp : Math.max(20, e.temp);
    // Ziarno sypkie: 1. Ciecz i gaz: 0, a woda poniżej zera — lód (1). Woda z 1 przy 20° startowała w mpmG2p
    // (entalpia: cp·20 < ciepło topnienia) jako lód w ¾ i topniała dopiero od otoczenia.
    const solidFraction = this.mpmMaterial(material)?.phase === "solid" || (material === "water" && temp < 0) ? 1 : 0;
    const h = Math.max(this.params.dt, 1e-6) / Math.max(1, this.params.substeps);
    const out: S.MpmParticle[] = [];
    for (let k = 0; k < n; k++) {
      let u = Math.random();
      let v = Math.random();
      if (u + v > 1) {
        u = 1 - u;
        v = 1 - v;
      }
      out.push({
        kind: "mpm_particle",
        material,
        pos: [ax + (bx - ax) * u + (cx - ax) * v, ay + (by - ay) * u + (cy - ay) * v],
        vel: [e.dx / h, e.dy / h],
        C0: [0, 0],
        C1: [0, 0],
        F0: [1, 0],
        F1: [0, 1],
        mass,
        radius: 1.4 * sp,
        temp,
        J: 1,
        solidFraction,
        idle: 0,
        stuck: false,
      });
    }
    return out;
  }

  /** Spalania od poprzedniego wywołania (combustionEvents musi być włączone). */
  public takeCombustionEvents(): CombustionEvent[] {
    if (this.burnQueue.length === 0) return [];
    const out = this.burnQueue;
    this.burnQueue = [];
    return out;
  }

  /** Testy i narzędzia: od razu kopiuje, czyści i zwraca pierścień spalań (bez kolejki klatek). */
  public async readCombustionEvents(): Promise<CombustionEvent[]> {
    const staging = this.device.createBuffer({ size: S.SIZEOF_MpmBurns, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.spatialsBuffer, BURNS_OFFSET, staging, 0, S.SIZEOF_MpmBurns);
    enc.clearBuffer(this.buffers.spatialsBuffer, BURNS_OFFSET, S.SIZEOF_MpmBurns);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = this.ingestBurns(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  private async readAudioImpacts(slot: AudioReadbackSlot, epoch: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange().slice(0);
      slot.buffer.unmap();
      if (epoch !== this.audioReadbackEpoch) return;
      const snapshot = S.deserializeAudioSignals(new DataView(copy), 0);
      const count = Math.min(snapshot.cursor >>> 0, 32);
      if (count === 0) return;

      // GPU emituje SUROWĄ energię kinetyczną kontaktu (m·v² per cząstka). Sumujemy wkłady
      // per materiał:grupa — suma skaluje się z masą obiektu i szerokością strefy kontaktu
      // (głaz głośniej niż kamyk, styropian ledwo słyszalny) — i normalizujemy percepcyjnie
      // 1−exp(−E/E₀): miękkie nasycenie zamiast twardego clampu. E₀ = audioEnergyReference.
      const merged = new Map<string, { sum: number; best: number; impact: PhysicsAudioImpact }>();
      for (let i = 0; i < count; i++) {
        const impact = snapshot.impacts[i];
        if (!impact || impact.energy <= 0) continue;
        const key = `${impact.material}:${impact.groupId}`;
        const entry = merged.get(key);
        if (!entry) {
          merged.set(key, {
            sum: impact.energy,
            best: impact.energy,
            impact: {
              pos: [impact.pos[0], impact.pos[1]],
              energy: 0,
              material: impact.material,
              groupId: impact.groupId,
            },
          });
        } else {
          entry.sum += impact.energy;
          if (impact.energy > entry.best) {
            entry.best = impact.energy;
            entry.impact.pos = [impact.pos[0], impact.pos[1]];
          }
        }
      }
      const reference = Math.max(this.audioEnergyReference, 1e-3);
      const impacts = [...merged.values()]
        .map(({ sum, impact }) => {
          impact.energy = 1 - Math.exp(-sum / reference);
          return impact;
        })
        .sort((a, b) => b.energy - a.energy)
        .filter((impact) => {
          if (impact.energy < this.audioMinEnergy) return false;
          const until = this.audioGroupCooldown.get(impact.groupId) ?? 0;
          if (this.frameCount < until && impact.energy < 0.85) return false;
          // Ciche impacty rzadziej — resztkowe piki osiadania nie mogą pykać co 0.15 s.
          this.audioGroupCooldown.set(impact.groupId, this.frameCount + (impact.energy < 0.15 ? 36 : 9));
          return true;
        })
        .slice(0, 4);
      if (impacts.length > 0) this.onAudioImpacts?.(impacts);
    } catch (error) {
      console.warn("[PHYS] audio impact readback failed", error);
      if (slot.buffer.mapState === "mapped") slot.buffer.unmap();
    } finally {
      slot.pending = false;
    }
  }

  /** Opcjonalna diagnostyka ostatniego step(). Nie włącza liczników automatycznie,
   * żeby normalna symulacja nie płaciła za dodatkowe atomiki. */
  public async readP2gWorkgroupStats(): Promise<P2gWorkgroupStats> {
    if (!this.ready || !this.collectSpatialStats) return { total: 0, shared: 0, fallback: 0 };
    const byteLength = 3 * Uint32Array.BYTES_PER_ELEMENT;
    const staging = this.device.createBuffer({
      label: "p2g_workgroup_stats_readback",
      size: byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const encoder = this.device.createCommandEncoder({ label: "p2g_workgroup_stats_copy" });
      encoder.copyBufferToBuffer(
        this.buffers.spatialSortBuffer,
        SPATIAL_SORT_STATS_END - byteLength,
        staging,
        0,
        byteLength,
      );
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const values = new Uint32Array(staging.getMappedRange());
      return { total: values[0]!, shared: values[1]!, fallback: values[2]! };
    } finally {
      if (staging.mapState === "mapped") staging.unmap();
      staging.destroy();
    }
  }

  /** Liczba niepustych komórek bazowych po ostatnim sortowaniu MPM (tylko z collectSpatialStats). */
  public async readMpmActiveCellCount(): Promise<number> {
    if (!this.ready || !this.collectSpatialStats) return 0;
    const staging = this.device.createBuffer({
      label: "mpm_active_cell_count_readback",
      size: Uint32Array.BYTES_PER_ELEMENT,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const encoder = this.device.createCommandEncoder({ label: "mpm_active_cell_count_copy" });
      encoder.copyBufferToBuffer(
        this.buffers.spatialSortBuffer,
        SPATIAL_SORT_STATS_END - 4 * Uint32Array.BYTES_PER_ELEMENT,
        staging,
        0,
        Uint32Array.BYTES_PER_ELEMENT,
      );
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      return new Uint32Array(staging.getMappedRange())[0]!;
    } finally {
      if (staging.mapState === "mapped") staging.unmap();
      staging.destroy();
    }
  }

  /** DEBUG/benchmark: uporządkowana lista niepustych komórek bazowych MPM (tylko z collectSpatialStats). */
  public async readMpmActiveCells(): Promise<number[]> {
    if (!this.ready || !this.collectSpatialStats) return [];
    const words = S.ENGINE.MPM_MAX_PARTICLES + 1;
    const byteLength = words * Uint32Array.BYTES_PER_ELEMENT;
    const trailingStatsBytes = 3 * Uint32Array.BYTES_PER_ELEMENT;
    const staging = this.device.createBuffer({
      label: "mpm_active_cells_readback",
      size: byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const encoder = this.device.createCommandEncoder({ label: "mpm_active_cells_copy" });
      encoder.copyBufferToBuffer(
        this.buffers.spatialSortBuffer,
        SPATIAL_SORT_STATS_END - trailingStatsBytes - byteLength,
        staging,
        0,
        byteLength,
      );
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const values = new Uint32Array(staging.getMappedRange());
      const count = Math.min(values[S.ENGINE.MPM_MAX_PARTICLES]!, S.ENGINE.MPM_MAX_PARTICLES);
      return Array.from(values.subarray(0, count));
    } finally {
      if (staging.mapState === "mapped") staging.unmap();
      staging.destroy();
    }
  }

  /**
   * Domena siatki MPM z zapasem wokół świata. P2G trzyma cząstki 2 komórki od krawędzi domeny
   * (szablon B-spline), więc domena zaczynająca się dokładnie w rogu świata dawała martwy pas 1 wu
   * przy lewej i dolnej ścianie (asymetria). Zapas 4 komórki = 2 na szablon + 1.5 na odsuniętą
   * płaszczyznę ściany MPM (mpm_wall_bounds w helpers.wgsl) + luz. Świat większy niż domena minus
   * zapas centrujemy. Węzeł (i, j) leży w origin + (i, j)·dx.
   */
  private mpmDomain(): { res: number; dx: number; origin: [number, number] } {
    const wb = this.simulation.params.worldBounds;
    const dx = this.mpmCellSize;
    const res = Math.min(S.ENGINE.MPM_GRID_RES, Math.ceil(S.ENGINE.MPM_DOMAIN / dx - 1e-6));
    const domain = res * dx;
    const mpmPad = 4 * dx;
    const domainAxis = (lo: number, hi: number) =>
      hi - lo + 2 * mpmPad <= domain ? lo - mpmPad : (lo + hi - domain) / 2;
    return { res, dx, origin: [domainAxis(wb[0], wb[2]), domainAxis(wb[1], wb[3])] };
  }

  /** Siatka pola powietrza: siatka MPM i prostokąt węzłów pokrywający worldBounds (szerokość parzysta,
   * bo red-black dzieli wiersz na pary). Zależy od mpmCellSize i worldBounds. */
  public get airGrid(): AirGrid {
    const { res, dx, origin } = this.mpmDomain();
    const wb = this.simulation.params.worldBounds;
    const clampNode = (v: number) => Math.min(res - 1, Math.max(0, v));
    const x0 = clampNode(Math.floor((wb[0] - origin[0]) / dx));
    const y0 = clampNode(Math.floor((wb[1] - origin[1]) / dx));
    const x1 = clampNode(Math.ceil((wb[2] - origin[0]) / dx));
    const y1 = clampNode(Math.ceil((wb[3] - origin[1]) / dx));
    let w = x1 - x0 + 1;
    if (w % 2 === 1) w = x0 + w < res ? w + 1 : w - 1;
    return { res, dx, origin, x0, y0, w, h: y1 - y0 + 1 };
  }

  /**
   * Węzły pola powietrza w prostokącie [x0, x0 + w) × [y0, y0 + h) siatki (airGrid), wiersz po wierszu
   * od dołu: bity 0–7 przewodność (0 — ściana, 255 — wolne powietrze), 8–15 port (0 — bez portu).
   * Zostaje do następnego wywołania na tych węzłach; gra pisze cały świat na starcie, potem przekopane
   * kawałki.
   */
  public setAirCells(x0: number, y0: number, w: number, h: number, cells: Uint32Array<ArrayBuffer>) {
    const { res } = this.mpmDomain();
    if (x0 < 0 || y0 < 0 || x0 + w > res || y0 + h > res) {
      throw new Error(`setAirCells: prostokąt ${x0},${y0} ${w}×${h} poza siatką ${res}².`);
    }
    if (cells.length < w * h) throw new Error(`setAirCells: ${cells.length} węzłów na prostokąt ${w}×${h}.`);
    const bytes = Uint32Array.BYTES_PER_ELEMENT;
    if (x0 === 0 && w === res) {
      this.device.queue.writeBuffer(this.buffers.airCellsBuffer, y0 * res * bytes, cells, 0, w * h);
      return;
    }
    for (let j = 0; j < h; j++) {
      this.device.queue.writeBuffer(this.buffers.airCellsBuffer, ((y0 + j) * res + x0) * bytes, cells, j * w, w);
    }
  }

  /** Port pola powietrza o numerze id (1..ENGINE.AIR_PORTS − 1) — bajt portu w setAirCells. */
  public setAirPort(id: number, port: Partial<S.AirPort>) {
    if (!(id >= 1 && id < ENGINE.AIR_PORTS)) throw new Error(`setAirPort: port ${id} poza 1..${ENGINE.AIR_PORTS - 1}.`);
    this.airPorts[id] = { ...emptyAirPort(), ...port };
    const raw = new ArrayBuffer(S.SIZEOF_AirPort);
    S.serializeAirPort(this.airPorts[id], new DataView(raw), 0);
    this.device.queue.writeBuffer(this.buffers.airPortsBuffer, id * S.SIZEOF_AirPort, raw);
  }

  public getAirPort(id: number): S.AirPort {
    return { ...this.airPorts[id]! };
  }

  /** Węzły, porty, źródła, ciśnienie i stężenia pola powietrza do zera (bez portów cały świat to ściana). */
  public clearAir() {
    for (let id = 1; id < ENGINE.AIR_PORTS; id++) this.airPorts[id] = emptyAirPort();
    this.airSources = [];
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.airCellsBuffer);
    enc.clearBuffer(this.buffers.airKBuffer);
    enc.clearBuffer(this.buffers.airPhiBuffer);
    enc.clearBuffer(this.buffers.airPortsBuffer);
    enc.clearBuffer(this.buffers.airGasBuffer);
    enc.clearBuffer(this.buffers.airGasTmpBuffer);
    // Pole powietrza w węzłach MPM (air_*) i pozostałe pola siatki.
    enc.clearBuffer(this.buffers.mpmGridBuffer);
    this.device.queue.submit([enc.finish()]);
    this.mpmGridDirty = false;
  }

  /** Źródła gazów pola powietrza (oddech, kaganek) — zastępuje cały zestaw, do ENGINE.AIR_SOURCES. Gra woła co
   * klatkę z bieżącymi pozycjami. */
  public setAirSources(list: readonly S.AirSource[]) {
    if (list.length > ENGINE.AIR_SOURCES) {
      throw new Error(`setAirSources: ${list.length} źródeł ponad ENGINE.AIR_SOURCES=${ENGINE.AIR_SOURCES}.`);
    }
    this.airSources = list.map((s) => ({ pos: [s.pos[0], s.pos[1]], radius: s.radius, rate: [...s.rate] as S.AirSource["rate"] }));
  }

  /**
   * Odczyt pola powietrza z ostatniego kroku (wiersze prostokątu airGrid): przewodność zawsze, φ (prędkość)
   * i stężenia na życzenie — φ to 4 B, stężenia 16 B na węzeł.
   */
  public async readAirField(o: { flow?: boolean; gas?: boolean } = {}): Promise<AirField> {
    const flow = o.flow ?? true;
    const gas = o.gas ?? true;
    const grid = this.airGrid;
    const nodes = grid.res * grid.h;
    const scalar = nodes * 4;
    const offset = grid.y0 * grid.res;
    const size = scalar * (1 + (flow ? 1 : 0)) + (gas ? scalar * 4 : 0);
    const staging = this.device.createBuffer({ label: "air_field_staging", size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.airKBuffer, offset * 4, staging, 0, scalar);
    if (flow) enc.copyBufferToBuffer(this.buffers.airPhiBuffer, offset * 4, staging, scalar, scalar);
    if (gas) enc.copyBufferToBuffer(this.buffers.airGasBuffer, offset * 16, staging, scalar * (flow ? 2 : 1), scalar * 4);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = staging.getMappedRange().slice(0);
    staging.unmap();
    staging.destroy();
    return new AirField(
      grid,
      flow ? new Float32Array(raw, scalar, nodes) : new Float32Array(0),
      new Float32Array(raw, 0, nodes),
      gas ? new Float32Array(raw, scalar * (flow ? 2 : 1), nodes * 4) : new Float32Array(0),
      this.air.buoyancy,
      this.air.lift,
    );
  }

  /** Stężenia pola powietrza do zapisu gry: cztery kanały na węzeł prostokąta airGrid (wiersz po wierszu, w × h). */
  public async exportAirGas(): Promise<Float32Array> {
    const f = await this.readAirField({ flow: false, gas: true });
    const { res, x0, w, h } = f.grid;
    const out = new Float32Array(w * h * 4);
    for (let j = 0; j < h; j++) out.set(f.gas.subarray((j * res + x0) * 4, (j * res + x0 + w) * 4), j * w * 4);
    return out;
  }

  /** Stężenia z exportAirGas (ta sama siatka: mpmCellSize i worldBounds). */
  public importAirGas(data: Float32Array) {
    const { res, x0, y0, w, h } = this.airGrid;
    if (data.length !== w * h * 4) throw new Error(`importAirGas: ${data.length} liczb na prostokąt ${w}×${h}×4.`);
    const copy = new Float32Array(data);
    for (let j = 0; j < h; j++) {
      this.device.queue.writeBuffer(this.buffers.airGasBuffer, ((y0 + j) * res + x0) * 16, copy, j * w * 4, w * 4);
    }
  }

  /** Stężenia w prostokącie [x0, x0 + w) × [y0, y0 + h) węzłów siatki (airGrid), cztery kanały na węzeł, wiersz po
   * wierszu od dołu — np. wybuch zeruje metan tam, gdzie się spalił. Reszta pola bez zmian. */
  public patchAirGas(x0: number, y0: number, w: number, h: number, data: Float32Array) {
    const { res } = this.airGrid;
    if (x0 < 0 || y0 < 0 || x0 + w > res || y0 + h > res) throw new Error(`patchAirGas: prostokąt ${x0},${y0} ${w}×${h} poza siatką ${res}².`);
    if (data.length < w * h * 4) throw new Error(`patchAirGas: ${data.length} liczb na prostokąt ${w}×${h}×4.`);
    const copy = new Float32Array(data);
    for (let j = 0; j < h; j++) {
      this.device.queue.writeBuffer(this.buffers.airGasBuffer, ((y0 + j) * res + x0) * 16, copy, j * w * 4, w * 4);
    }
  }

  /** Przebieg pola powietrza: airPrepare, iterations × (kolor 0, kolor 1) airSolve, airGas i kopia stężeń z powrotem. */
  /** Skupienie w bieżącym kroku (syncFocus); null — zwykły krok. */
  private activeFocus: { objectId: number; timeScale: number } | null = null;

  /** Przed wysłaniem parametrów kroku: obiekt i skala czasu skupienia w params (na cały krok — tarcie i napęd
   * stopy obiektu skalują nimi prędkość świata) i źródła kopii przełącznika focusFrozen. */
  private syncFocus() {
    const f = this.focus;
    const id = f?.objectId ?? 0;
    const on = !!f && f.timeScale < 1 && Number.isInteger(id) && id > 0;
    this.activeFocus = on ? { objectId: id, timeScale: Math.max(0, f!.timeScale) } : null;
    if (!on) this.focusWorldAcc = 0;
    const p = this.simulation.params;
    const nextId = on ? id : 0;
    const nextScale = on ? Math.fround(this.activeFocus!.timeScale) : 1;
    if (p.focusObjectId !== nextId || p.focusTimeScale !== nextScale) {
      p.focusObjectId = nextId;
      p.focusTimeScale = nextScale;
      this.simulationDirty = true;
    }
    if (on && !this.focusFrozenBuffers) {
      const make = (label: string, value: number) => {
        const buf = this.device.createBuffer({ label, size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
        this.device.queue.writeBuffer(buf, 0, new Uint32Array([value]));
        return buf;
      };
      this.focusFrozenBuffers = { on: make("focus_frozen_on", 1), off: make("focus_frozen_off", 0) };
    }
  }

  private encodeAirPass(enc: GPUCommandEncoder, dt: number) {
    const prepare = this.runtime.programs.airPrepare;
    const solve = this.runtime.programs.airSolve;
    const gas = this.runtime.programs.airGas;
    if (!prepare || !solve || !gas) return;
    const grid = this.airGrid;
    if (grid.w < 2 || grid.h < 1) return;
    const a = this.air;
    const fluidBlocking = a.fluidBlocking / (grid.dx * grid.dx * this.mpmDensity("water"));
    this.airPassOdd ??= this.device.createBuffer({
      label: "air_pass_odd",
      size: S.SIZEOF_AirPass,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const odd = this.airPassOdd;
    const sources = Array.from({ length: ENGINE.AIR_SOURCES }, (_, i) => this.airSources[i] ?? { pos: [0, 0], radius: 0, rate: [0, 0, 0, 0] });
    const view = new DataView(this.airPassCpu);
    for (const parity of [0, 1]) {
      S.serializeAirPass(
        {
          parity,
          res: grid.res,
          x0: grid.x0,
          y0: grid.y0,
          w: grid.w,
          h: grid.h,
          omega: a.omega,
          fluidBlocking,
          grainBlocking: a.grainBlocking,
          dt,
          dx: grid.dx,
          origin: [grid.origin[0], grid.origin[1]],
          diffusion: [...a.diffusion],
          drift: [...a.drift],
          buoyancy: a.buoyancy,
          lift: [...a.lift],
          ambient: this.simulation.params.mpmAmbientTemp,
          fireHeat: a.fireHeat,
          heatCap: a.heatCap,
          wallCooling: a.wallCooling,
          airCooling: a.airCooling,
          burnGas: [...a.burnGas],
          burnStarved: [...a.burnStarved],
          chokeAt: a.chokeAt,
          smokeGas: [...a.smokeGas],
          sourceCount: this.airSources.length,
          sources: sources as S.AirPass["sources"],
        },
        view,
        0,
      );
      this.device.queue.writeBuffer(parity === 0 ? this.buffers.airPassBuffer : odd, 0, this.airPassCpu);
    }
    const even = this.buffers.airPassBuffer;
    const nodes = grid.w * grid.h;
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        pass.run(prepare, { workgroups: [Math.ceil(nodes / 64)] }, { resources: { air_pass: even } });
        const half = Math.ceil(nodes / 2 / 64);
        for (let it = 0; it < a.iterations; it++) {
          pass.run(solve, { workgroups: [half] }, { resources: { air_pass: even } });
          pass.run(solve, { workgroups: [half] }, { resources: { air_pass: odd } });
        }
        pass.run(gas, { workgroups: [Math.ceil(nodes / 64)] }, { resources: { air_pass: even } });
      },
      { label: "pass_air" },
    );
    const rows = grid.y0 * grid.res * 16;
    enc.copyBufferToBuffer(this.buffers.airGasTmpBuffer, rows, this.buffers.airGasBuffer, rows, grid.h * grid.res * 16);
  }

  private uploadStatesAndParams(subDt: number, dt: number) {
    const dev = this.device;

    // WAŻNE: integrate.wgsl clampuje pozycje do state.worldBounds — musi być zsynchronizowane
    // z params.worldBounds. Wcześniej zostawało [0,0,0,0] (degeneracja) → wszystkie cząstki
    // clampowane do [-radius,-radius]. Kopiujemy (nie mutujemy współdzielonego Defaults).
    const wb = this.simulation.params.worldBounds;
    const { res, dx, origin } = this.mpmDomain();
    this.mpmGridRes = res;
    let maxZoneTear = 0;
    for (const f of this.simulation.forces) {
      if (f.kind === "force" && f.enabled && f.affectXpbd && f.tear > maxZoneTear) maxZoneTear = f.tear;
    }
    const state: S.SimulationState = {
      ...S.SimulationStateDefaults,
      dt: subDt,
      worldBounds: [wb[0], wb[1], wb[2], wb[3]] as [number, number, number, number],
      domainOffset: [origin[0], origin[1]] as [number, number],
      mpm_dx: dx,
      mpm_invDx: 1 / dx,
      mpmGridRes: res,
      mpmGridCellSize: dx,
      mpmParticleCount: this.mpmParticleCount,
      collectSpatialStats: this.collectSpatialStats ? 1 : 0,
      tick: this.frameCount >>> 0,
      maxZoneTear,
    };

    if (this.constraintOrderDirty || Boolean(this.params.jacobi) !== this.constraintOrderJacobi) {
      this.constraintOrderDirty = false;
      this.uploadConstraintColorOrder();
    }
    if (this.params.jacobi) {
      // Jacobi: bez kolorów — bufor stanu k to iteracja k podkroku (phase = k, do ω Czebyszewa),
      // constraint_order podzielony na [dynamiczne bez kotwic, kotwice].
      for (let k = 0; k < this.jacobiIterations; k++) {
        state.phase = k;
        state.constraintOffset = 0;
        state.constraintCount = this.jacobiMainCount;
        S.serializeSimulationState(state, this.stateDataView, 0);
        dev.queue.writeBuffer(this.simulationStateBuffers[k]!, 0, this.stateCpuBuffer);
        state.phase = k | JACOBI_ANCHOR_PASS;
        state.constraintOffset = this.jacobiMainCount;
        state.constraintCount = this.jacobiAnchorCount;
        S.serializeSimulationState(state, this.stateDataView, 0);
        dev.queue.writeBuffer(this.jacobiAnchorStateBuffers[k]!, 0, this.stateCpuBuffer);
      }
      return;
    }
    for (let color = 0; color <= this.maxColor; color++) {
      state.phase = color;
      state.constraintOffset = this.constraintColorOffsets[color]!;
      state.constraintCount = this.constraintColorCounts[color]!;
      S.serializeSimulationState(state, this.stateDataView, 0);
      dev.queue.writeBuffer(this.simulationStateBuffers[color], 0, this.stateCpuBuffer);
    }
  }

  /** Więzy w constraint_order (wszystkie kolory) — zakres solvera Jacobiego. */
  private get liveConstraintCount(): number {
    let total = 0;
    for (let color = 0; color <= this.maxColor; color++) total += this.constraintColorCounts[color]!;
    return total;
  }

  /** Iteracje Jacobiego w podkroku (po jednym buforze stanu na iterację; co najmniej jeden — bufor 0
   * to też stan pozostałych przebiegów). */
  private get jacobiIterations(): number {
    return Math.max(1, Math.min(this.params.constraintIterations, S.ENGINE.MAX_COLORS));
  }

  private async readQueriesResultsBack(count: number) {
    const staging = this.queriesStagingBuffer;
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const stagingView = new DataView(staging.getMappedRange());
      const results: S.Query[] = [];

      for (let i = 0; i < count; i++) {
        results.push(S.deserializeQuery(stagingView, i * S.SIZEOF_Query));
      }

      staging.unmap();
      this.isQuerying = false;
      this.onQueriesProcessed(results);
    } catch (err) {
      console.error("Błąd odczytu staging buffer:", err);
      staging.unmap();
      this.isQuerying = false;
    }
  }

  private onQueriesProcessed(results: S.Query[]) {
    let payload: S.Query | null = null;
    for (const res of results) {
      if (res.kind === "telemetry_result") {
        this.lastTelemetry = res;
      } else if (res.kind === "mpm_result" || res.kind === "xpbd_result") {
        payload = res;
      }
    }
    // Rozwiąż oczekujące submitRadiusQuery/submitRaycastQuery wynikiem cząstkowym.
    const resolve = this.queryResolve;
    this.queryResolve = null;
    if (resolve) resolve(payload);
  }

  // Wysyła RadiusQuery (kanoniczny tag 4) — zbiera cząstki w promieniu wokół `pos`.
  // queryType "mpm" → MpmResult (liczności per materiał + próbka cząstek, do stężeń gazów),
  // "xpbd" → XpbdResult (próbka cząstek XPBD z collision grid). Zwraca wynik po odczycie z GPU
  // (kolejna klatka) albo null gdy inne query jest w locie. Tylko jedno naraz.
  public submitRadiusQuery(
    pos: [number, number],
    radius: number,
    queryType: "mpm" | "xpbd",
  ): Promise<S.Query | null> {
    if (!this.queriesEnabled || !this.ready || this.isQuerying || this.activeQueriesCount > 0) {
      return Promise.resolve(null);
    }
    S.serializeQuery(
      { kind: "radius_query", pos, radius, typesMask: 0xffffffff, queryType } as S.Query,
      this.queriesDataView,
      0,
    );
    this.activeQueriesCount = 1;
    return new Promise((resolve) => {
      this.queryResolve = resolve;
    });
  }

  /** Solver więzów (iteracje × kolory) zakodowany w jednym passie compute. Jacobi: na iterację
   * wszystkie więzy jednym dispatchem i applyJacobi per cząstka. */
  private encodeSolverPass(enc: GPUCommandEncoder) {
    const program = this.runtime.programs.solveConstraints;
    const apply = this.runtime.programs.applyJacobi;
    if (!program || !apply) return;
    // Dzielnik MUSI zgadzać się z @workgroup_size shadera (override: debug Adreno).
    const divisor = this.dispatchDivisorOverrides["solveConstraints"] ?? 64;
    const jacobi = this.params.jacobi !== 0;
    const mainCount = this.jacobiMainCount;
    const anchorCount = this.jacobiAnchorCount;
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        for (let it = 0; it < this.params.constraintIterations; it++) {
          if (jacobi) {
            const k = Math.min(it, this.jacobiIterations - 1);
            const particles = Math.max(1, Math.ceil(this.particleCount / 64));
            if (mainCount > 0) {
              const st = this.simulationStateBuffers[k]!;
              pass.run(program, { workgroups: [Math.ceil(mainCount / divisor)] }, { resources: { state_raw: st } });
              pass.run(apply, { workgroups: [particles] }, { resources: { state_raw: st } });
            }
            if (anchorCount > 0) {
              const st = this.jacobiAnchorStateBuffers[k]!;
              pass.run(program, { workgroups: [Math.ceil(anchorCount / divisor)] }, { resources: { state_raw: st } });
              pass.run(apply, { workgroups: [particles] }, { resources: { state_raw: st } });
            }
            continue;
          }
          for (let color = 0; color <= this.maxColor; color++) {
            const count = this.constraintColorCounts[color]!;
            if (count === 0) continue;
            pass.run(
              program,
              { workgroups: [Math.max(1, Math.ceil(count / divisor))] },
              { resources: { state_raw: this.simulationStateBuffers[color]! } },
            );
          }
        }
      },
      { label: "pass_solveConstraints" },
    );
  }

  private runCompute(enc: GPUCommandEncoder, entry: string) {
    this.runComputeWithState(enc, entry);
  }

  /** Dispatche zebrane przez enkoder z batchCompute, jeszcze niezakodowane. */
  private pendingRuns: { program: AnyComputeHandle; entry: string; workgroups: number; state?: GPUBuffer }[] = [];
  private batchedEncoders = new WeakMap<GPUCommandEncoder, GPUCommandEncoder>();

  /**
   * Enkoder, który skleja kolejne runCompute w JEDEN compute pass. Każda inna komenda (clear,
   * copy, cudzy pass — radix sort, solver — i finish) najpierw koduje zebrane dispatche, więc
   * kolejność jest dokładnie ta, w jakiej krok je woła. W obrębie passu kolejny dispatch widzi
   * zapisy poprzedniego jak przy osobnych passach; znika za to ~200 passów na krok — każdy to
   * begin/end w JS i osobny zakres synchronizacji w Dawnie.
   */
  private batchCompute(enc: GPUCommandEncoder): GPUCommandEncoder {
    const flush = () => this.flushRuns(enc);
    const batched = new Proxy(enc, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          flush();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    this.batchedEncoders.set(batched, enc);
    return batched;
  }

  private flushRuns(enc: GPUCommandEncoder) {
    const runs = this.pendingRuns;
    if (runs.length === 0) return;
    this.pendingRuns = [];
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        for (const r of runs) {
          pass.run(r.program, { workgroups: [r.workgroups] }, r.state ? { resources: { state_raw: r.state } } : undefined);
        }
      },
      { label: `pass_${runs.map((r) => r.entry).join("+")}` },
    );
  }

  private runComputeWithState(
    enc: GPUCommandEncoder,
    entry: string,
    stateBuffer?: GPUBuffer,
    workgroupsOverride?: number,
  ) {
    const program = this.runtime.programs[entry as PhysicsProgramName];
    if (!program) return;

    const workgroups = Math.max(
      1,
      workgroupsOverride !== undefined ? workgroupsOverride : this.dispatchWorkgroupsFor(entry),
    );
    if (this.batchedEncoders.has(enc)) {
      this.pendingRuns.push({ program, entry, workgroups, ...(stateBuffer ? { state: stateBuffer } : {}) });
      return;
    }
    // Kodujemy do CUDZEGO enkodera: reszta kroku (copyBufferToBuffer, radix sort) nadal
    // nagrywa się sama, a Sandblaster nie tworzy własnego command buffera ani nie submituje.
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        // Solver więzów przełącza bufor stanu per kolor grafu — Sandblaster cachuje bind
        // groupy po tożsamości bufora, więc cykl po kolorach nie alokuje nic nowego.
        pass.run(
          program,
          { workgroups: [workgroups] },
          stateBuffer ? { resources: { state_raw: stateBuffer } } : undefined,
        );
      },
      { label: `pass_${entry}` },
    );
  }

  /** Eksperymentalne nadpisania workgroup size per endpoint (debug Adreno: mniejszy
   * workgroup = mniejszy budżet rejestrów per SIMD). Host musi też podmienić
   * @workgroup_size w kodzie shadera PRZED init. */
  public dispatchDivisorOverrides: Record<string, number> = {};

  /** DEBUG Adreno: wymusza flush pamięci między dispatchami kolorów solvera przez
   * mikro-copy na particlesBuffer (transfer poza passem = bariera). Hipoteza: driver
   * gubi koherencję storage między dispatchami gdy working set przekracza mały cache
   * (~150 constraintów ≈ 8.4 KB) → kolejne kolory/iteracje czytają STARE pozycje →
   * under-convergence (desktop strain 0.08 vs Adreno 1.13 na identycznej scenie). */
  /** 0=off, 1=mikro-copy 4B particles (nie zadziałał na Adreno), 2=PEŁNE kopie aktywnych
   * zakresów particles+constraints po każdym dispatchu koloru — λ akumuluje się w buforze
   * CONSTRAINTÓW (per iteracja), więc stale-λ też musi dostać barierę transferową. */
  /** DEBUG: wyłącza CAŁĄ maszynerię topologii/fracture (buildMeshTopology+attach z CAS,
   * structural degree, peelDangling per substep, markDeadFaces/union/vertex-split).
   * Solver więzów i kolizje działają normalnie. Bisekcja Adreno — CAS/atomiki topologii
   * to osobny podejrzany, działający nawet przy breakThreshold=0. */
  public disableFractureMachinery = false;

  public debugFlushBetweenColorDispatches = 0;
  private flushScratchBuffer: GPUBuffer | null = null;

  private dispatchWorkgroupsFor(entry: string): number {
    const wg = this.dispatchDivisorOverrides[entry] ?? 64;
    const groups = (items: number) => Math.max(1, Math.ceil(items / wg));

    switch (entry) {
      case "countConstraintRefs":
      case "solveConstraints":
      case "solveXpbdHeatConduction":
      case "solveMeshCollisions":
      case "buildConstraintGrid":
      case "finalizeConstraintGrid":
        return groups(this.constraintCount);

      case "buildMeshTopology":
      case "markDeadFaces":
      case "initFaceComponents":
      case "compressFaceComponents":
      case "findPrimaryFaceComponents":
      case "claimVertexSplits":
      case "planVertexSplit":
      case "applyVertexSplit":
        return groups(this.meshFaceCount);

      case "attachMeshTopologyConstraints":
        return groups(this.constraintCount);

      case "updateMeshBoundaries":
      case "unionFaceComponents":
        return groups(Math.min(S.ENGINE.TOPOLOGY_EDGE_SLOTS, this.meshFaceCount * 3));

      case "initVertexSplit":
        return groups(S.ENGINE.TOPOLOGY_EDGE_SLOTS);

      case "rewriteSplitConstraints":
        return groups(this.constraintCount);

      case "clearStructuralDegree":
      case "snapshotStructuralDegree":
        return groups(this.particleCount);

      case "peelDanglingMeshConstraints":
      case "tearCrossedConstraints":
        return groups(this.constraintCount);

      case "integrate":
      case "applyZonesXpbd":
      case "buildGridSnap":
      case "scatterGridSnap":
      case "finalizeGridSnapRadix":
      case "clearMeshDeltas":
      case "applyMeshDeltas":
      case "applyJacobi":
      case "resolvePenetrations":
      case "accumulateGroupCentroids":
      case "accumulateGroupMotion":
      case "solveColliders":
      case "reportObjectAnchors":
      case "reportObjectParticles":
        return groups(this.particleCount);

      case "reportObjectFinish":
        return groups(S.SIZEOF_ObjectReports / S.SIZEOF_ObjectReport);

      case "reportObjectEdges":
        return groups(this.constraintCount);

      case "reportObjectFaces":
        return groups(this.meshFaceCount);

      case "solveMpmXpbdCollisions":
      case "mpmDeclump":
      case "mpmErase":
      case "buildMpmSortKeys":
      case "finalizeMpmSortRanges":
      case "mpmP2g":
      case "mpmG2p":
      case "applyZonesMpm":
        return groups(this.mpmParticleCount);

      case "mpmClearGrid":
      case "mpmGridSolve":
        return groups(this.mpmGridRes * this.mpmGridRes);

      // Tylko używana część siatki kolizji (reszty pojemności nikt nie czyta).
      case "clearGrid":
      case "clearConstraintGrid":
        return groups(this.collisionGridCells);

      case "processSensors":
        return Math.max(1, this.sensorCount);

      case "processQueriesMpm":
      case "processQueriesXpbd":
      case "scanGridSnap":
      case "compactMpmActiveCells":
      case "prepareTransfers":
        return 1;

      default:
        return S.ENGINE.WORKGROUPS;
    }
  }

  private syncXpbdAllocatorCounts() {
    const raw = new ArrayBuffer(S.SIZEOF_XpbdAllocator);
    S.serializeXpbdAllocator(
      {
        particleCount: this.particleCount,
        constraintCount: this.constraintCount,
        faceCount: this.meshFaceCount,
      },
      new DataView(raw),
      0,
    );
    this.device.queue.writeBuffer(this.buffers.xpbdAllocBuffer, 0, raw);
  }

  /** Rezerwuje niezerowy identyfikator mieszczący się w polu Particle.objectId (u8). */
  private allocateObjectId(): number | null {
    const used = new Uint8Array(256);
    // Kanały sond kontaktu (reserveContactGroups) — raport bryły z tym numerem zlałby się z raportem sondy.
    for (const g of this.contactChannels) used[g] = 1;
    // Grupy kolizji też: kawałek rozciętej bryły ma własną (splitFragmentGroups), a nowa bryła dostaje
    // grupę równą objectId — z tym samym numerem by się z kawałkiem nie zderzała.
    for (const particle of this.particles) {
      if (particle.mass > 0 && particle.objectId > 0 && particle.objectId <= 255) used[particle.objectId] = 1;
      if (particle.mass > 0 && particle.collisionGroupId > 0 && particle.collisionGroupId <= 255) used[particle.collisionGroupId] = 1;
    }

    for (let offset = 0; offset < 255; offset++) {
      const candidate = ((this.nextObjectId - 1 + offset) % 255) + 1;
      if (used[candidate] !== 0) continue;
      this.nextObjectId = candidate === 255 ? 1 : candidate + 1;
      return candidate;
    }
    return null;
  }

  public queryTelemetry() {
    if (!this.queriesEnabled || this.isQuerying) return;

    new Uint8Array(this.queriesCpuBuffer).fill(0);
    S.serializeQuery(
      {
        mpmParticles: 0,
        xpbdParticles: 0,
        xpbdConstraints: 0,
        totalKineticEnergy: 0,
        averageTemperature: 0,
        maxTemperature: 0,
        kind: "telemetry_result",
      } as S.Query,
      this.queriesDataView,
      0,
    );

    this.activeQueriesCount = 1;
  }

  /**
   * Zastępuje CAŁY zestaw sensorów (edytor pisze go po każdej edycji). Rzuca powyżej
   * ENGINE.MAX_SENSORS zamiast ucinać — ucięty sensor to cicho martwy trigger w grze.
   * Odczyty zaczynają od zera; index w liście = slot na GPU = index w onSensorsUpdated.
   * Liczników po materiale (AbsorbSensor.counts) autor nie podaje — to odczyt.
   */
  public setSensors(list: readonly SensorSpec[]) {
    if (list.length > ENGINE.MAX_SENSORS) {
      throw new Error(`setSensors: ${list.length} sensors exceed ENGINE.MAX_SENSORS=${ENGINE.MAX_SENSORS}.`);
    }
    this.sensors = list.map((sensor) => {
      const copy = { ...sensor } as S.Sensor;
      if (copy.kind !== "none") copy.count = 0;
      if (copy.kind === "region_sensor" || copy.kind === "break_sensor") {
        copy.state = 0;
        copy.triggered = false;
      }
      if (copy.kind === "absorb_sensor") copy.counts = new Array(ENGINE.MPM_MATERIALS).fill(0);
      return copy;
    });
    this.sensorCount = this.sensors.length;
    this.sensorReadbackEpoch++;
    if (!this.ready) return;
    new Uint8Array(this.sensorsCpuBuffer).fill(0);
    for (let i = 0; i < this.sensors.length; i++) {
      S.serializeSensor(this.sensors[i]!, this.sensorsDataView, i * S.SIZEOF_Sensor);
    }
    // Cały bufor, nie tylko aktywne sloty: reszta ma być tagiem none.
    this.device.queue.writeBuffer(this.buffers.sensorsBuffer, 0, this.sensorsCpuBuffer);
  }

  /**
   * Zmienia jeden sensor (np. przestawia go za ruchomym obiektem) bez ruszania reszty zestawu
   * i bez kasowania odczytów w drodze — processSensors i tak liczy stan od zera co krok.
   * Odczyt (state/count/triggered) zostaje z ostatniego readbacku do następnego.
   */
  public updateSensor(index: number, patch: Partial<S.RegionSensor> | Partial<S.BreakSensor> | Partial<S.AbsorbSensor>) {
    const own = this.sensors[index];
    if (!own || own.kind === "none") return;
    Object.assign(own, patch, { kind: own.kind });
    if (!this.ready) return;
    const staging = new ArrayBuffer(S.SIZEOF_Sensor);
    S.serializeSensor(own, new DataView(staging), 0);
    this.device.queue.writeBuffer(this.buffers.sensorsBuffer, index * S.SIZEOF_Sensor, staging);
  }

  /**
   * Statyczne kształty kolizji (S.Collider) zamiast konturu ze statycznych cząstek — zastępuje
   * cały zestaw. Działają na cząstki XPBD (solveColliders) i MPM (grid solve, G2P, rzutowanie
   * cząstek). Do ENGINE.MAX_COLLIDERS; zmiana = ponowny upload `simulation`.
   */
  public setColliders(list: readonly S.Collider[]) {
    if (list.length > ENGINE.MAX_COLLIDERS) {
      throw new Error(`setColliders: ${list.length} colliders exceed ENGINE.MAX_COLLIDERS=${ENGINE.MAX_COLLIDERS}.`);
    }
    const slots = this.simulation.colliders;
    for (let i = 0; i < slots.length; i++) slots[i] = i < list.length ? { ...list[i]! } : emptyCollider();
    this.simulation.colliderCount = list.length;
    this.markSimulationDirty();
  }

  /**
   * Przeniesienia — pompy (S.Transfer): cząstki MPM z wlotu GPU przestawia do wylotu — zastępuje
   * cały zestaw. Indeks w liście to slot: budżet i ułamek wydajności idą za slotem, więc pompa
   * zostaje na swoim miejscu listy (wyłączona: enabled = false). Do ENGINE.MAX_TRANSFERS; zmiana =
   * ponowny upload `simulation`.
   */
  public setTransfers(list: readonly S.Transfer[]) {
    if (list.length > ENGINE.MAX_TRANSFERS) {
      throw new Error(`setTransfers: ${list.length} transfers exceed ENGINE.MAX_TRANSFERS=${ENGINE.MAX_TRANSFERS}.`);
    }
    const slots = this.simulation.transfers;
    for (let i = 0; i < slots.length; i++) slots[i] = i < list.length ? { ...list[i]! } : emptyTransfer();
    this.simulation.transferCount = list.length;
    this.markSimulationDirty();
  }

  public resetSensors() {
    this.sensors = [];
    this.sensorCount = 0;
    this.sensorReadbackEpoch++;
    if (!this.ready) return;
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.sensorsBuffer);
    this.device.queue.submit([enc.finish()]);
  }

  private async readSensors(slot: AudioReadbackSlot, epoch: number, count: number) {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange(0, count * S.SIZEOF_Sensor).slice(0);
      slot.buffer.unmap();
      slot.pending = false;
      // Zestaw wymieniony w locie: odczyt jest o poprzednich sensorach.
      if (epoch !== this.sensorReadbackEpoch || count !== this.sensorCount) return;
      const view = new DataView(copy);
      for (let i = 0; i < count; i++) {
        const fresh = S.deserializeSensor(view, i * S.SIZEOF_Sensor);
        const own = this.sensors[i];
        if (!own || own.kind === "none" || fresh.kind === "none" || fresh.kind !== own.kind) continue;
        own.count = fresh.count;
        if (own.kind === "absorb_sensor" || fresh.kind === "absorb_sensor") {
          if (own.kind === "absorb_sensor" && fresh.kind === "absorb_sensor") own.counts = fresh.counts;
          continue;
        }
        own.state = fresh.state;
        own.triggered = fresh.triggered;
      }
      this.onSensorsUpdated?.(this.sensors);
    } catch (err) {
      slot.pending = false;
      console.error("Błąd odczytu sensorów:", err);
    }
  }

  /**
   * Bryła XPBD od bieżącego licznika cząstek CPU. false — nie powstała (limit buforów, objectId albo odmowa niżej).
   *
   * `force: false` — odmowa, gdy licznik CPU może być nieaktualny: GPU rozszczepiło wierzchołki (wydzieliło nowe
   * cząstki), a odczyt licznika jeszcze nie wrócił (1–3 klatki raz na 16, xpbdSpawnSafe). Spawn w tym oknie pisałby
   * po świeżo wydzielonych cząstkach — ścianki i więzy rozszczepionej bryły sięgałyby do nowej. Domyślnie (true)
   * jak dawniej: spawn zawsze, z tym ryzykiem; gra, która spawnuje w trakcie gry, podaje false i ponawia.
   */
  public spawnMeshObject(mesh: S.MeshObject, opts: { force?: boolean } = {}): boolean {
    if (!this.ready) return false;
    if (opts.force === false && !this.xpbdSpawnSafe) return false;

    const particleOffset = this.particleCount;
    const activeParticles: S.Particle[] = [];
    const belongsToMesh = (mesh.faces ?? []).some((face) => face.alive !== false);

    for (let i = 0; i < mesh.particles.length; i++) {
      const p = mesh.particles[i];
      if (p.mass > 0.0) {
        activeParticles.push(p);
      }
    }

    if (activeParticles.length === 0) return false;

    const activeConstraints: S.Constraint[] = [];
    for (let i = 0; i < mesh.constraints.length; i++) {
      const c = mesh.constraints[i];
      if (c.kind === "none" || c.broken) continue;

      const remapped = withConstraintDefaults({ ...c } as S.Constraint);
      if (remapped.kind !== "none") remapped.idxA += particleOffset;
      if (
        remapped.kind === "distance_constraint" ||
        remapped.kind === "bending_constraint" ||
        remapped.kind === "area_constraint" ||
        remapped.kind === "angle_constraint"
      ) {
        remapped.idxB += particleOffset;
      }
      if (
        remapped.kind === "bending_constraint" ||
        remapped.kind === "area_constraint" ||
        remapped.kind === "angle_constraint"
      ) {
        remapped.idxC += particleOffset;
      }
      activeConstraints.push(remapped);
    }

    const sourceFaces = mesh.faces ?? [];
    assignSolidSides(mesh.particles, activeConstraints, sourceFaces, particleOffset);

    // Wszystkie warunki odrzucenia sprawdzamy przed zmianą CPU, GPU i kolorów grafu.
    if (this.particleCount + activeParticles.length > S.ENGINE.MAX_PARTICLES) {
      console.warn("Cannot spawn MeshObject: particles limit exceeded.");
      return false;
    }
    if (this.constraintCount + activeConstraints.length > S.ENGINE.MAX_CONSTRAINTS) {
      console.warn("Cannot spawn MeshObject: constraints limit exceeded.");
      return false;
    }
    if (this.meshFaceCount + sourceFaces.length > S.ENGINE.MAX_CONSTRAINTS) {
      console.warn("Cannot spawn MeshObject: face limit exceeded.");
      return false;
    }

    // Respektujemy objectId nadany przez loader (wszystkie cząstki z tą samą niezerową
    // wartością) — mapy CPU↔GPU indeksowane objectId (np. kolory 1:1 z excalidraw) muszą się
    // zgadzać z tym, co loader zapisał. Fallback: własny licznik (spawny z kodu/testów bez id).
    const provided = activeParticles[0]!.objectId;
    const useProvided = provided > 0 && activeParticles.every((p) => p.objectId === provided);
    if (useProvided && (!Number.isInteger(provided) || provided > 255)) {
      console.warn(`Cannot spawn MeshObject: objectId ${provided} is outside u8 range 1..255.`);
      return false;
    }
    const objectId = useProvided ? provided : this.allocateObjectId();
    if (objectId === null) {
      console.warn("Cannot spawn MeshObject: all non-zero u8 objectIds are in use.");
      return false;
    }
    if (useProvided) this.nextObjectId = objectId === 255 ? 1 : objectId + 1;
    // Id z puli może pamiętać poprzednią bryłę — nowa zaczyna z domyślnym stanem grupy. Id od loadera
    // zostaje (dokłada się nim do istniejącej bryły, np. chunki terenu).
    else this.resetGroup(objectId);
    for (const p of activeParticles) {
      p.objectId = objectId;
      p.collisionGroupId = objectId;
      if (belongsToMesh) p.flags |= S.ENGINE.PARTICLE_FLAG_MESH;
    }
    // UV od loadera (wszystkie cząstki z PARTICLE_FLAG_UV — np. położenie w obrazku, Renderer.setObjectImages)
    // zostają; inaczej UV tekstury materiału z położeń.
    const loaderUvs = activeParticles.every((p) => (p.flags & S.ENGINE.PARTICLE_FLAG_UV) !== 0);
    if (belongsToMesh && !loaderUvs) packMeshUvs(activeParticles);

    this.notifyXpbdWrite();
    const pStaging = new ArrayBuffer(activeParticles.length * S.SIZEOF_Particle);
    const pView = new DataView(pStaging);
    for (let i = 0; i < activeParticles.length; i++) {
      S.serializeParticle(activeParticles[i], pView, i * S.SIZEOF_Particle);
    }
    this.device.queue.writeBuffer(
      this.buffers.particlesBuffer,
      this.particleCount * S.SIZEOF_Particle,
      pStaging,
    );

    this.particles.push(...activeParticles);
    const maxRadius = activeParticles.reduce((m, p) => Math.max(m, p.radius), 0);
    if (maxRadius > this.simulation.params.maxParticleRadius) {
      this.simulation.params.maxParticleRadius = maxRadius;
      this.simulationDirty = true;
    }
    this.particleCount += activeParticles.length;

    const localPos = (i: number) => mesh.particles[i]?.pos;
    const activeFaces = sourceFaces.map((source) => withRestArea(counterClockwise(source, localPos), localPos)).map((face) => ({
      ...face,
      idxA: face.idxA + particleOffset,
      idxB: face.idxB + particleOffset,
      idxC: face.idxC + particleOffset,
      objectId,
      alive: face.alive !== false,
    }));
    // Kolory przydzielamy PRZED serializacją — JEDEN bulk writeBuffer dla całego batcha.
    // Stary wzorzec (bulk bez kolorów + N pojedynczych nadpisań tych samych slotów z kolorem)
    // robił setki małych writeBuffer w jednej klatce: na Adreno powodował zacięcie przy
    // spawnie i "rozklejone" meshe (sloty gubione/przestawiane przez driver mimo poprawnych
    // liczników alloca) — desktop/iPhone maskowały problem.
    for (const c of activeConstraints) {
      if (c.kind === "none") continue;
      if (c.kind === "distance_constraint") {
        c.color = this.assignColor(c.idxA, c.idxB, -1);
      } else if (
        c.kind === "bending_constraint" ||
        c.kind === "area_constraint" ||
        c.kind === "angle_constraint"
      ) {
        c.color = this.assignColor(c.idxA, c.idxB, c.idxC);
      } else if (c.kind === "anchor_constraint") {
        c.color = this.assignColor(c.idxA, -1, -1);
      }
    }

    const cStaging = new ArrayBuffer(activeConstraints.length * S.SIZEOF_Constraint);
    const cView = new DataView(cStaging);
    for (let i = 0; i < activeConstraints.length; i++) {
      S.serializeConstraint(activeConstraints[i], cView, i * S.SIZEOF_Constraint);
    }
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      this.constraintCount * S.SIZEOF_Constraint,
      cStaging,
    );

    this.constraints.push(...activeConstraints);
    if (
      activeFaces.length > 0 &&
      activeConstraints.some(
        (c) => c.kind === "distance_constraint" && !c.isRope && c.breakThreshold > 0,
      )
    ) {
      this.hasBreakableMeshConstraints = true;
    }

    if (activeFaces.length > 0) {
      const faceStaging = new ArrayBuffer(activeFaces.length * S.SIZEOF_MeshFace);
      const faceView = new DataView(faceStaging);
      activeFaces.forEach((face, i) => S.serializeMeshFace(face, faceView, i * S.SIZEOF_MeshFace));
      this.device.queue.writeBuffer(
        this.buffers.meshFacesBuffer,
        this.meshFaceCount * S.SIZEOF_MeshFace,
        faceStaging,
      );
    }
    this.meshFaces.push(...activeFaces);
    this.meshFaceCount += activeFaces.length;
    if (activeFaces.length > 0) this.meshTopologyDirty = true;

    this.constraintCount += activeConstraints.length;
    this.constraintOrderDirty = true;
    this.simulation.xpbd_particles = this.particleCount;
    this.simulationDirty = true;
    this.syncXpbdAllocatorCounts();
    return true;
  }

  public addConstraints(constraints: S.Constraint[]) {
    if (!this.ready) return;

    const activeConstraints = constraints.filter((c) => c.kind !== "none" && !c.broken).map(withConstraintDefaults);
    if (activeConstraints.length === 0) return;

    if (this.constraintCount + activeConstraints.length > S.ENGINE.MAX_CONSTRAINTS) {
      console.warn("Cannot add constraints: constraints limit exceeded.");
      return;
    }

    this.notifyXpbdWrite();
    const cStaging = new ArrayBuffer(activeConstraints.length * S.SIZEOF_Constraint);
    const cView = new DataView(cStaging);

    for (let i = 0; i < activeConstraints.length; i++) {
      const c = activeConstraints[i]!;
      let color = 0;
      if (c.kind === "distance_constraint") {
        c.color = this.assignColor(c.idxA, c.idxB, -1);
      } else if (
        c.kind === "bending_constraint" ||
        c.kind === "area_constraint" ||
        c.kind === "angle_constraint"
      ) {
        c.color = this.assignColor(c.idxA, c.idxB, c.idxC);
      } else if (c.kind === "anchor_constraint") {
        c.color = this.assignColor(c.idxA, -1, -1);
      }
      S.serializeConstraint(c, cView, i * S.SIZEOF_Constraint);
    }

    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      this.constraintCount * S.SIZEOF_Constraint,
      cStaging,
    );

    this.constraints.push(...activeConstraints);
    this.constraintCount += activeConstraints.length;
    this.constraintOrderDirty = true;
    this.simulationDirty = true;
    this.syncXpbdAllocatorCounts();
  }

  /** Pary grup kolizji, które się nie zderzają (bit min·256+max), kopia bufora collision_filter. */
  private collisionFilter = new Uint32Array(2048);

  /**
   * Włącza/wyłącza kolizje (kontakt punkt–odcinek i rozplątywanie) między dwiema grupami kolizji,
   * bez dotykania cząstek — np. przedmiot niesiony przez postać nie zderza się z nią. Grupa
   * domyślnie = objectId bryły.
   */
  public setGroupsCollide(groupA: number, groupB: number, collide: boolean) {
    if (!this.ready || groupA === groupB) return;
    if (![groupA, groupB].every((g) => Number.isInteger(g) && g > 0 && g <= 255)) {
      console.warn(`setGroupsCollide: groups must be in 1..255, got ${groupA}, ${groupB}`);
      return;
    }
    const key = Math.min(groupA, groupB) * 256 + Math.max(groupA, groupB);
    const word = key >> 5;
    const bit = 1 << (key & 31);
    const before = this.collisionFilter[word]!;
    this.collisionFilter[word] = collide ? before & ~bit : before | bit;
    if (this.collisionFilter[word] === before) return;
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, FILTER_OFFSET + word * 4, this.collisionFilter, word, 1);
  }

  /** Grupy-duchy (bit g), kopia xpbd_acc.collisionGhost. */
  private collisionGhost = new Uint32Array(8);

  /**
   * Grupa-duch koliduje tylko z nieruchomymi cząstkami/krawędziami (teren) — przechodzi przez
   * ruchome bryły i płyn MPM, nie pchając ich (np. przedmiot niesiony przez postać). Rozplątywanie
   * też pomija takie pary. Niezależne od setGroupsCollide.
   */
  public setGroupGhost(group: number, ghost: boolean) {
    if (!this.ready || !Number.isInteger(group) || group <= 0 || group > 255) return;
    const word = group >> 5;
    const bit = 1 << (group & 31);
    const before = this.collisionGhost[word]!;
    this.collisionGhost[word] = ghost ? before | bit : before & ~bit;
    if (this.collisionGhost[word] === before) return;
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, GHOST_OFFSET + word * 4, this.collisionGhost, word, 1);
  }

  /** Grupy przelatujące przez półki (bit g), kopia xpbd_acc.dropThrough. */
  private dropThrough = new Uint32Array(8);

  /**
   * Grupa przelatuje przez półki (Collider.oneWay) w obie strony — np. postać schodzi z półki
   * w dół. Półka i tak nie łapie bryły, której spód jest już pod jej wierzchem, więc wystarczy
   * włączyć to na chwilę, aż bryła zacznie spadać. Zwykłe kolidery i krawędzie bez zmian.
   */
  public setGroupDropThrough(group: number, drop: boolean) {
    if (!this.ready || !Number.isInteger(group) || group <= 0 || group > 255) return;
    const word = group >> 5;
    const bit = 1 << (group & 31);
    const before = this.dropThrough[word]!;
    this.dropThrough[word] = drop ? before | bit : before & ~bit;
    if (this.dropThrough[word] === before) return;
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, DROP_OFFSET + word * 4, this.dropThrough, word, 1);
  }

  /** Grupy z raportem kontaktów (bit g), kopia xpbd_acc.contactReport. */
  private contactReport = new Uint32Array(8);
  /** Kanały sond kontaktu zarezerwowane do resetu (reserveContactGroups). */
  private contactChannels = new Set<number>();

  /**
   * Rezerwuje `count` kanałów sond kontaktu (grupy 1..127, których nie ma żadna cząstka jako objectId ani grupa
   * kolizji, i których nowa bryła nie dostanie do resetu) i włącza ich raport kontaktów. Kanał wpisuje się
   * cząstkom przed spawnem (withContactChannel w Particle.flags): kontakt takiej cząstki trafia do raportu jej
   * grupy i do raportu kanału — ObjectReportSnapshot.contacts(kanał), ten sam krok co pozycje. Tak postać, która
   * jest jedną grupą kolizji, wie osobno, czym dotyka ziemi podeszwa, dłoń albo głowa. null — za mało wolnych.
   */
  public reserveContactGroups(count: number): number[] | null {
    if (!this.ready) return null;
    const used = new Uint8Array(256);
    for (const p of this.particles) {
      if (p.mass <= 0) continue;
      if (p.objectId > 0 && p.objectId <= 255) used[p.objectId] = 1;
      if (p.collisionGroupId > 0 && p.collisionGroupId <= 255) used[p.collisionGroupId] = 1;
    }
    for (const g of this.contactChannels) used[g] = 1;
    // Od końca zakresu: allocateObjectId idzie od 1 w górę, więc kanały rzadziej trafią na kolejne bryły.
    const out: number[] = [];
    for (let g = 127; g >= 1 && out.length < count; g--) if (!used[g]) out.push(g);
    if (out.length < count) return null;
    for (const g of out) {
      this.contactChannels.add(g);
      this.setGroupContactReport(g, true);
    }
    return out;
  }

  /**
   * Raport kontaktów grupy: shadery kontaktu (krawędzie, kolidery, MPM) zbierają przez cały krok,
   * gdzie i czym grupa jest podparta, czy dotyka ścian z boku albo sufitu (decodeGroupContacts).
   * Gra czyta to razem z pozycjami (kopia `contactReportRange` z xpbdAccBuffer) zamiast zgadywać
   * kontakt sondami geometrii. Tylko dla włączonych grup — atomiki dla każdej bryły byłyby drogie.
   */
  public setGroupContactReport(group: number, on: boolean) {
    if (!this.ready || !Number.isInteger(group) || group <= 0 || group > 255) return;
    const word = group >> 5;
    const bit = 1 << (group & 31);
    const before = this.contactReport[word]!;
    this.contactReport[word] = on ? before | bit : before & ~bit;
    if (this.contactReport[word] === before) return;
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, REPORT_OFFSET + word * 4, this.contactReport, word, 1);
  }

  /** Bajty raportu kontaktów w xpbdAccBuffer (do skopiowania np. razem z lustrem cząstek). */
  public get contactReportRange(): { offset: number; size: number } {
    return { offset: CONTACTS_OFFSET, size: CONTACTS_BYTES };
  }

  /** Odczyt raportu kontaktów ostatniego kroku (wszystkie grupy; decodeGroupContacts) — do testów
   * i gier bez własnego lustra. */
  public async readContactReport(): Promise<Uint32Array> {
    const staging = this.device.createBuffer({ size: CONTACTS_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, staging, 0, CONTACTS_BYTES);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  /** Napęd w kontakcie per grupa (po TRACTION_WORDS × f32), kopia xpbd_acc.groupTraction. */
  private groupTraction = new Float32Array(S.XPBD_ACCUMULATORS_GROUPTRACTION_LEN);

  /**
   * Napęd w kontakcie („tarcie stopy"): cząstka grupy dotykająca podłoża (normalna.y ≥ minNy) —
   * krawędzi bryły albo kolidera — ciągnie swoją prędkość styczną WZGLĘDEM podłoża do `speed`
   * (wu/s wzdłuż stycznej (n.y, −n.x); na płaskim + = w prawo) z siłą najwyżej `grip` × nacisk.
   * Na takim podłożu zastępuje zwykłe tarcie (speed 0 = stoi na zboczu bez pełzania), reakcja idzie
   * w podłoże (idąc po bryle, pcha się ją do tyłu). Bez kontaktu nic nie robi, więc postać nie musi
   * na CPU zgadywać, czy stoi. Ściany (normalna.y < minNy) dalej mają zwykłe tarcie. null wyłącza.
   *
   * `accel` (wu/s², 0 = bez limitu): noga ma skończoną siłę — zmiana względnej prędkości stycznej
   * najwyżej accel·dt na substep. Bez niego hamowanie ogranicza tylko μ·nacisk, a przy lądowaniu
   * nacisk jest ogromny: postać spadająca na zbocze z pędem stawała w jednym podkroku.
   * `slopeNy` (< minNy): zbocze stromsze niż podłoże, ale z normalną.y ≥ slopeNy, ma samo tarcie
   * stopy (μ = grip, bez napędu) — zjeżdża się po nim hamowanym poślizgiem, a nie jak po lodzie
   * (cząstki postaci zwykle mają tarcie 0, żeby ściany nie zjadały skoków). Domyślnie = minNy (brak).
   * `brake` (wu/s², 0 = jak accel): stopa jadąca w zadanym kierunku szybciej niż `speed` hamuje
   * najwyżej tyle — zbiegając po zboczu stromszym niż brake/g, postać przyspiesza, zamiast iść
   * spacerem. Puszczona gałka (speed 0) i bieg w przeciwną stronę dalej hamują pełnym accel.
   */
  public setGroupTraction(
    group: number,
    traction: { speed: number; grip: number; minNy?: number; accel?: number; slopeNy?: number; brake?: number } | null,
  ) {
    if (!this.ready || !Number.isInteger(group) || group <= 0 || group > 255) return;
    const t = this.groupTraction;
    const k = group * TRACTION_WORDS;
    const minNy = traction?.minNy ?? 0.5;
    const next = traction
      ? [traction.speed, traction.grip, minNy, 1, traction.accel ?? 0, traction.slopeNy ?? minNy, traction.brake ?? 0, 0]
      : [0, 0, 0, 0, 0, 0, 0, 0];
    if (next.every((v, j) => t[k + j] === Math.fround(v))) return;
    t.set(next, k);
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, TRACTION_OFFSET + k * 4, t, k, TRACTION_WORDS);
  }

  /** Odsprzężenie grup od MPM (po 2 × f32: od płynu, od sypkiego), kopia xpbd_acc.groupMpmCoupling. */
  private groupMpmCoupling = new Float32Array(S.XPBD_ACCUMULATORS_GROUPMPMCOUPLING_LEN);

  /**
   * Ile reakcji MPM wraca do bryły grupy, osobno od płynu (z gazem) i od sypkiego: 1 = pełna
   * (domyślnie), 0 = żadna. MPM dalej widzi bryłę jako ścianę — wypiera je, chlapie, sypkie się
   * o nią opiera — ale siła nie wraca. Siatka MPM trzyma płyn komórkę od krawędzi ciała, więc wypór
   * jest zawyżony (bryła wypiera wodę z większego obrysu), a pod ciałem leżącym na dnie wody nie ma
   * wcale — słup wody dociska je do dna. Postać gry może z płynem nie wymieniać sił (pływanie liczy
   * sama), a na sypkim dalej stać. null przywraca pełną reakcję.
   */
  public setGroupMpmCoupling(group: number, coupling: { fluid?: number; granular?: number } | null) {
    if (!this.ready || !Number.isInteger(group) || group <= 0 || group > 255) return;
    const c = this.groupMpmCoupling;
    const k = group * 2;
    const fluid = 1 - Math.min(1, Math.max(0, coupling?.fluid ?? 1));
    const granular = 1 - Math.min(1, Math.max(0, coupling?.granular ?? 1));
    if (c[k] === Math.fround(fluid) && c[k + 1] === Math.fround(granular)) return;
    c[k] = fluid;
    c[k + 1] = granular;
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, COUPLING_OFFSET + k * 4, c, k, 2);
  }

  /**
   * Domyślny stan grupy: bez ducha, przelatywania przez półki, raportu kontaktów, napędu
   * i odsprzężenia od MPM, zderza się ze wszystkimi grupami. Maski grup są trwałe i zwolnienie bryły
   * ich nie zdejmuje — bryła z tym samym objectId z puli dziedziczyła je po poprzedniej (puszka po
   * dłoni-duchu przelatywała przez inne bryły).
   */
  private resetGroup(group: number) {
    this.setGroupGhost(group, false);
    this.setGroupDropThrough(group, false);
    this.setGroupContactReport(group, false);
    this.setGroupTraction(group, null);
    this.setGroupMpmCoupling(group, null);
    let lo = Infinity;
    let hi = -1;
    for (let other = 1; other <= 255; other++) {
      if (other === group) continue;
      const key = Math.min(group, other) * 256 + Math.max(group, other);
      const word = key >> 5;
      const bit = 1 << (key & 31);
      if ((this.collisionFilter[word]! & bit) === 0) continue;
      this.collisionFilter[word] = this.collisionFilter[word]! & ~bit;
      lo = Math.min(lo, word);
      hi = Math.max(hi, word);
    }
    if (hi >= 0) this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, FILTER_OFFSET + lo * 4, this.collisionFilter, lo, hi - lo + 1);
  }

  public groupsCollide(groupA: number, groupB: number): boolean {
    const key = Math.min(groupA, groupB) * 256 + Math.max(groupA, groupB);
    return (this.collisionFilter[key >> 5]! & (1 << (key & 31))) === 0;
  }

  public setParticleCollisionGroupId(index: number, collisionGroupId: number) {
    if (!this.ready) return;
    if (!Number.isInteger(collisionGroupId) || collisionGroupId < 0 || collisionGroupId > 255) {
      console.warn(`Cannot set collisionGroupId: ${collisionGroupId} is outside u8 range 0..255.`);
      return;
    }
    const particle = this.particles[index];
    if (!particle) return;

    this.notifyXpbdWrite();
    particle.collisionGroupId = collisionGroupId;
    const staging = new ArrayBuffer(S.SIZEOF_Particle);
    S.serializeParticle(particle, new DataView(staging), 0);
    this.device.queue.writeBuffer(this.buffers.particlesBuffer, index * S.SIZEOF_Particle, staging);
  }

  public setParticleRopeEndpointAttached(index: number, attached: boolean) {
    if (!this.ready) return;
    const particle = this.particles[index];
    if (!particle) return;

    this.notifyXpbdWrite();
    particle.topoIndex = [particle.topoIndex[0], attached ? 1 : 0];
    const staging = new ArrayBuffer(S.SIZEOF_Particle);
    S.serializeParticle(particle, new DataView(staging), 0);
    this.device.queue.writeBuffer(this.buffers.particlesBuffer, index * S.SIZEOF_Particle, staging);
  }

  public mergeParticleCollisionGroups(fromGroupId: number, toGroupId: number) {
    if (!this.ready || fromGroupId === toGroupId) return;
    if (
      !Number.isInteger(fromGroupId) ||
      fromGroupId < 0 ||
      fromGroupId > 255 ||
      !Number.isInteger(toGroupId) ||
      toGroupId < 0 ||
      toGroupId > 255
    ) {
      console.warn(`Cannot merge collision groups: ids must be in u8 range 0..255.`);
      return;
    }

    for (let i = 0; i < this.particles.length; i++) {
      const particle = this.particles[i];
      if (!particle || particle.collisionGroupId !== fromGroupId) continue;

      this.notifyXpbdWrite();
      particle.collisionGroupId = toGroupId;
      const staging = new ArrayBuffer(S.SIZEOF_Particle);
      S.serializeParticle(particle, new DataView(staging), 0);
      this.device.queue.writeBuffer(this.buffers.particlesBuffer, i * S.SIZEOF_Particle, staging);
    }
  }

  public spawnMpm(items: S.MpmParticle[]) {
    if (!this.ready) return;

    const activeMpm: S.MpmParticle[] = [];
    for (const item of items) {
      if (item.mass > 0.0) {
        activeMpm.push(item);
      }
    }

    if (activeMpm.length === 0) return;

    const maxParticles = S.ENGINE.MPM_MAX_PARTICLES;
    // Gdy batch jest większy od całego bufora, zachowujemy jego najnowszą część.
    const batch =
      activeMpm.length > maxParticles
        ? activeMpm.slice(activeMpm.length - maxParticles)
        : activeMpm;

    const staging = new ArrayBuffer(batch.length * S.SIZEOF_MpmParticle);
    const view = new DataView(staging);
    for (let i = 0; i < batch.length; i++) {
      S.serializeMpmParticle(batch[i], view, i * S.SIZEOF_MpmParticle);
    }
    const slots = this.takeMpmSlots(batch.length);
    const serial = ++this.mpmSpawnSerial;
    let run = 0;
    for (let k = 1; k <= slots.length; k++) {
      this.mpmSlotSerial[slots[k - 1]!] = serial;
      if (k < slots.length && slots[k] === slots[k - 1]! + 1) continue;
      this.device.queue.writeBuffer(
        this.buffers.mpmParticlesBuffer,
        slots[run]! * S.SIZEOF_MpmParticle,
        staging,
        run * S.SIZEOF_MpmParticle,
        (k - run) * S.SIZEOF_MpmParticle,
      );
      run = k;
    }
  }

  /** Sloty na n nowych cząstek: martwe z odczytu, potem nieużyte za końcem; dopiero przy pełnym
   * buforze bez znanych martwych nadpisuje po kolei (najstarsze). */
  private takeMpmSlots(n: number): number[] {
    const maxParticles = S.ENGINE.MPM_MAX_PARTICLES;
    const slots = this.mpmFreeSlots.splice(Math.max(0, this.mpmFreeSlots.length - n));
    while (slots.length < n && this.mpmParticleCount < maxParticles) slots.push(this.mpmParticleCount++);
    while (slots.length < n) {
      slots.push(this.mpmWriteCursor);
      this.mpmWriteCursor = (this.mpmWriteCursor + 1) % maxParticles;
    }
    return slots;
  }

  /** Bufor MPM pusty: zapomina sloty (odczyt w locie opisuje poprzedni świat). */
  private clearMpmSlots() {
    this.mpmParticleCount = 0;
    this.mpmWriteCursor = 0;
    this.mpmFreeSlots = [];
    this.mpmFreeSerial = ++this.mpmSpawnSerial;
    this.mpmSlotSerial.fill(0);
  }

  /** Gęstość materiału MPM z bieżącej tablicy (gra może ją podmienić): indeks = wartość enuma MpmType. */
  private mpmMaterial(material: S.MpmType) {
    const v = new DataView(new ArrayBuffer(1));
    S.serializeMpmType(material, v, 0);
    return this.simulation.materials[v.getUint8(0)];
  }

  private mpmDensity(material: S.MpmType): number {
    return this.mpmMaterial(material)?.density ?? 1;
  }

  /** Paliwo ze spalonej ścianki (XpbdMaterial.ignitionTemp): włókniste — trociny, tworzywa — plastikowy złom. */
  static burnProduct(material: S.SolidType): S.MpmType | undefined {
    switch (material) {
      case "wood":
      case "paper":
      case "fabric":
        return "splinter";
      case "plastic":
      case "rubber":
      case "styrofoam":
        return "scrap";
      default:
        return undefined;
    }
  }

  private xpbdMaterialToMpm(material: S.SolidType): S.MpmType {
    const own = this.fractureMaterials[material];
    if (own) return own;
    switch (material) {
      case "ice":
        return "water";
      case "glass":
        return "glass_shard";
      case "rock":
      case "ceramic":
        return "gravel";
      case "wood":
      case "paper":
        return "splinter";
      case "salt":
        return "saltgrain";
      case "plastic":
        return "scrap";
      case "jello":
      case "food":
        return "crumbs";
      default:
        return "junk";
    }
  }

  private scanAndConvertOrphanParticles() {
    if (this.physicsPaused || this.orphanScanPending || this.xpbdConversionInProgress) return;
    const scanEpoch = this.orphanScanEpoch;
    const scanStillCurrent = () => !this.physicsPaused && scanEpoch === this.orphanScanEpoch;
    const layoutEpoch = this.xpbdLayoutEpoch;
    this.orphanScanPending = true;
    void this.readXpbdAllocatorBack()
      .then((alloc) => {
        if (!scanStillCurrent() || !this.applyAllocatorReadback(alloc, layoutEpoch)) return null;
        return this.readStructuralDegreesBack(this.particleCount);
      })
      .then((degrees) => {
        if (degrees === null || !scanStillCurrent()) return;
        const degraded: number[] = [];
        for (let i = 0; i < degrees.length; i++) {
          const value = degrees[i]!;
          const isMesh = (value & 0x20000000) !== 0;
          const supportsAliveFace = (value & 0x10000000) !== 0;
          const protectedEndpoint = (value & 0xc0000000) !== 0;
          // Po rewrite cross-braces degree 2 może być tylko resztką grafu, ale usuwamy
          // ją wyłącznie wtedy, gdy particle nie wspiera żadnego żywego face. Dzięki
          // temu cienki, nadal poprawny fragment powierzchni nie znika przez sam stopień.
          if (isMesh && !supportsAliveFace && !protectedEndpoint && (value & 0xffff) <= 2) {
            degraded.push(i);
          }
        }
        // Ścianki umarły albo wierzchołki się rozszczepiły — siatka mogła się rozpaść na kawałki (fragmentGroups).
        const regroup = this.fragmentGroups && this.fragmentChecks > 0;
        if ((degraded.length > 0 || regroup) && !this.xpbdConversionInProgress && scanStillCurrent()) {
          const indices = new Set(degraded);
          if (regroup) this.fragmentChecks--;
          // Przy fractureGrains masa sierot wysypała się już z ich martwych ścianek — tylko je usuwamy.
          void this.degradeXpbdWhere((_particle, index) => indices.has(index), scanStillCurrent, !this.fractureGrains, regroup);
        }
      })
      .catch((error) => {
        // Device loss/HMR może przerwać mapAsync. Nie zostawiamy odrzuconej obietnicy,
        // która co 15 klatek zalewa konsolę i zasłania pierwotny błąd WebGPU.
        console.error("[PHYS] orphan diagnostics failed:", error);
      })
      .finally(() => {
        this.orphanScanPending = false;
      });
  }

  /**
   * Najprostszy wariant XPBD→MPM: snapshot GPU, 1 cząstka XPBD → 1 MPM (albo kratka ziaren, degradeGrainSpacing), a następnie
   * kompaktowanie pozostałego XPBD. Podczas readbacku step() jest wstrzymany, żeby snapshot
   * pozycji/constraintów był spójny. Zwraca false, jeśli brak obiektu lub pojemności MPM.
   * `toMpm: false` — obiekty po prostu znikają (np. gruz, który wypadł poza arenę), zwalniając sloty i objectId.
   */
  public async degradeXpbdObjects(objectIds: Iterable<number>, options: { toMpm?: boolean } = {}): Promise<boolean> {
    const ids = new Set(Array.from(objectIds, (id) => id & 0xff).filter((id) => id > 0));
    if (ids.size === 0) return false;
    return this.degradeXpbdWhere((particle) => ids.has(particle.objectId), undefined, options.toMpm ?? true);
  }

  public async degradeXpbdParticles(particleIndices: Iterable<number>): Promise<boolean> {
    const indices = new Set(particleIndices);
    if (indices.size === 0) return false;
    return this.degradeXpbdWhere((_particle, index) => indices.has(index));
  }

  /**
   * Małe kawałki brył (odłamki po pękaniu, cięciu, wybuchu) znikają albo idą w MPM. Kawałek to spójna składowa
   * cząstek po niezerwanych więzach (z migawki GPU, więc także po rozszczepieniach wierzchołków); `pick` dostaje
   * każdy kawałek bez cząstek statycznych — objectId (pierwszej cząstki), liczbę cząstek i środek (średnia pozycji)
   * — i mówi, czy go zabrać (np. „najwyżej 15% pierwotnej bryły i leży w koszu”). `toMpm` domyślnie false.
   * Zwraca false, gdy nic nie wybrał albo migawka się zdezaktualizowała (jak degradeXpbdObjects).
   */
  public async degradeXpbdFragments(
    pick: (fragment: { objectId: number; count: number; center: [number, number] }) => boolean,
    options: { toMpm?: boolean } = {},
  ): Promise<boolean> {
    return this.degradeXpbdWhere(() => false, undefined, options.toMpm ?? false, false, (particles, constraints) => {
      const parent = new Int32Array(particles.length).map((_, i) => i);
      const find = (i: number): number => {
        while (parent[i] !== i) {
          parent[i] = parent[parent[i]!]!;
          i = parent[i]!;
        }
        return i;
      };
      for (const c of constraints) {
        if (c.kind === "none" || !("idxB" in c) || c.broken) continue;
        const ends = "idxC" in c ? [c.idxA, c.idxB, c.idxC] : [c.idxA, c.idxB];
        for (const e of ends) {
          if (e < 0 || e >= particles.length) continue;
          const a = find(ends[0]!);
          const b = find(e);
          if (a !== b) parent[b] = a;
        }
      }
      const parts = new Map<number, { objectId: number; count: number; x: number; y: number; fixed: boolean }>();
      particles.forEach((p, i) => {
        if (p.mass <= 0) return;
        const r = find(i);
        const f = parts.get(r) ?? { objectId: p.objectId, count: 0, x: 0, y: 0, fixed: false };
        f.count++;
        f.x += p.pos[0];
        f.y += p.pos[1];
        f.fixed ||= p.isStatic;
        parts.set(r, f);
      });
      const take = new Set<number>();
      for (const [r, f] of parts) {
        if (!f.fixed && pick({ objectId: f.objectId, count: f.count, center: [f.x / f.count, f.y / f.count] })) take.add(r);
      }
      const out = new Set<number>();
      if (take.size > 0) particles.forEach((p, i) => p.mass > 0 && take.has(find(i)) && out.add(i));
      return out;
    });
  }

  private async degradeXpbdWhere(
    selected: (particle: S.Particle, index: number) => boolean,
    shouldContinue: () => boolean = () => true,
    // false — wybrane cząstki znikają bez MPM (sieroty przy fractureGrains).
    toMpm = true,
    // Kawałki rozciętych siatek w osobne grupy kolizji (splitFragmentGroups) — także bez cząstek do usunięcia.
    regroup = false,
    // Wybór z całej migawki naraz (degradeXpbdFragments: składowe po więzach) zamiast `selected` po cząstce.
    pick?: (particles: readonly S.Particle[], constraints: readonly S.Constraint[]) => ReadonlySet<number>,
  ): Promise<boolean> {
    if (!this.ready || this.xpbdConversionInProgress || !shouldContinue()) return false;

    const conversion = this.beginXpbdConversion();
    const layoutEpoch = this.xpbdLayoutEpoch;
    const cpuWrites = this.xpbdCpuWrites;
    try {
      const alloc = await this.readXpbdAllocatorBack();
      const [gpuParticles, gpuConstraints, gpuFaces, gpuFaceAlive] = await Promise.all([
        this.readParticlesBack(alloc.particleCount),
        this.readConstraintsBack(alloc.constraintCount),
        this.readMeshFacesBack(alloc.faceCount),
        this.readMeshFaceAliveBack(alloc.faceCount),
      ]);
      // Snapshot wgramy z powrotem w całości — jest spójny tylko, jeśli w trakcie readbacku nikt
      // nie pisał do XPBD z CPU (spawn, więzy, kotwice, zapisy hosta) ani nie zresetował świata.
      // Inaczej te zapisy by przepadły; skan sierot ponowi próbę za 15 klatek. Od tego miejsca
      // nie ma już awaitów, więc nic nie wejdzie między ten test a podmianę buforów.
      if (!shouldContinue() || layoutEpoch !== this.xpbdLayoutEpoch || cpuWrites !== this.xpbdCpuWrites) {
        // Podział na kawałki sprawdzimy przy następnym skanie.
        if (regroup) this.fragmentChecks++;
        return false;
      }
      const selectedIndices = new Set<number>();
      const converted: S.Particle[] = [];
      const picked = pick?.(gpuParticles, gpuConstraints);
      gpuParticles.forEach((particle, index) => {
        if (particle.mass > 0 && (picked ? picked.has(index) : selected(particle, index))) {
          selectedIndices.add(index);
          converted.push(particle);
        }
      });
      if (converted.length === 0 && !regroup) return false;

      const dt = Math.max(this.params.dt, 1e-6);
      const sp = this.degradeGrainSpacing;
      const spawned: S.MpmParticle[] = [];
      for (const p of toMpm ? converted : []) {
        if ((p.flags & S.ENGINE.PARTICLE_FLAG_NO_DEBRIS) !== 0) continue;
        const material = particleSpill(p.flags) ?? this.xpbdMaterialToMpm(p.material);
        const grain = (x: number, y: number, mass: number, radius: number): S.MpmParticle => ({
          kind: "mpm_particle",
          material,
          pos: [x, y],
          vel: [(p.pos[0] - p.prevPos[0]) / dt, (p.pos[1] - p.prevPos[1]) / dt],
          C0: [0, 0],
          C1: [0, 0],
          F0: [1, 0],
          F1: [0, 1],
          mass,
          radius,
          temp: p.temp,
          J: 1,
          solidFraction: 1,
          idle: 0,
          stuck: false,
        });
        if (sp <= 0) {
          spawned.push(grain(p.pos[0], p.pos[1], p.mass, p.radius));
          continue;
        }
        // Pole cząstki z masy skupionej siatki (gęstość × pole), kratka ziaren na nim, wokół jej środka.
        const area = p.mass / Math.max(S.DEFAULT_SOLID_MATERIALS[p.material].density, 1e-6);
        const k = Math.max(1, Math.round(Math.sqrt(area) / sp));
        const mass = this.mpmDensity(material) * sp * sp;
        for (let a = 0; a < k; a++) {
          for (let b = 0; b < k; b++) {
            const x = p.pos[0] + (a - (k - 1) / 2) * sp + (Math.random() - 0.5) * sp * 0.25;
            const y = p.pos[1] + (b - (k - 1) / 2) * sp + (Math.random() - 0.5) * sp * 0.25;
            spawned.push(grain(x, y, mass, 1.4 * sp));
          }
        }
      }
      if (this.mpmParticleCount + spawned.length > S.ENGINE.MPM_MAX_PARTICLES) return false;

      const remap = new Int32Array(gpuParticles.length).fill(-1);
      const particles: S.Particle[] = [];
      for (let oldIdx = 0; oldIdx < gpuParticles.length; oldIdx++) {
        const p = gpuParticles[oldIdx]!;
        if (p.mass <= 0 || selectedIndices.has(oldIdx)) continue;
        remap[oldIdx] = particles.length;
        particles.push(p);
      }

      const constraints: S.Constraint[] = [];
      const constraintRemap = new Int32Array(gpuConstraints.length).fill(-1);
      for (let oldConstraintIdx = 0; oldConstraintIdx < gpuConstraints.length; oldConstraintIdx++) {
        const source = gpuConstraints[oldConstraintIdx]!;
        if (source.kind === "none") continue;
        // Zerwany distance może być krawędzią szczeliny. Nie bierze udziału w
        // solverze XPBD, ale nadal jest geometrią boundary dla kolizji z MPM.
        const fractureBoundary =
          source.kind === "distance_constraint" && source.broken && source.isBoundary;
        if (source.broken && !fractureBoundary) continue;
        const c = { ...source } as S.Constraint;
        const anyC = c as any;
        const a = remap[anyC.idxA] ?? -1;
        const b = anyC.idxB === undefined ? -2 : (remap[anyC.idxB] ?? -1);
        const d = anyC.idxC === undefined ? -2 : (remap[anyC.idxC] ?? -1);
        if (a < 0 || b === -1 || d === -1) continue;
        anyC.idxA = a;
        if (b >= 0) anyC.idxB = b;
        if (d >= 0) anyC.idxC = d;
        constraintRemap[oldConstraintIdx] = constraints.length;
        constraints.push(c);
      }

      const meshFaces: S.MeshFace[] = [];
      for (let faceIdx = 0; faceIdx < gpuFaces.length; faceIdx++) {
        const source = gpuFaces[faceIdx]!;
        if (!source.alive || gpuFaceAlive[faceIdx] === 0) continue;
        const a = remap[source.idxA] ?? -1;
        const b = remap[source.idxB] ?? -1;
        const c = remap[source.idxC] ?? -1;
        if (a < 0 || b < 0 || c < 0) continue;
        meshFaces.push({ ...source, idxA: a, idxB: b, idxC: c });
      }
      const fragments = regroup ? this.splitFragmentGroups(particles, meshFaces) : [];
      // Sam podział bez zmian i bez usuniętych cząstek — nie ma czego przepisywać.
      if (converted.length === 0 && fragments.length === 0) return false;

      this.particleColors.forEach((set) => set.clear());
      this.colorCounts.fill(0);
      this.maxColor = 0;
      for (const c of constraints) {
        if (c.kind === "distance_constraint") c.color = this.assignColor(c.idxA, c.idxB);
        else if (
          c.kind === "area_constraint" ||
          c.kind === "bending_constraint" ||
          c.kind === "angle_constraint"
        )
          c.color = this.assignColor(c.idxA, c.idxB, c.idxC);
        else if (c.kind === "anchor_constraint") c.color = this.assignColor(c.idxA, -1, -1);
      }

      const enc = this.device.createCommandEncoder();
      enc.clearBuffer(this.buffers.particlesBuffer);
      enc.clearBuffer(this.buffers.constraintsBuffer);
      enc.clearBuffer(this.buffers.meshFacesBuffer);
      this.device.queue.submit([enc.finish()]);

      if (particles.length > 0) {
        const raw = new ArrayBuffer(particles.length * S.SIZEOF_Particle);
        const view = new DataView(raw);
        particles.forEach((p, i) => S.serializeParticle(p, view, i * S.SIZEOF_Particle));
        this.device.queue.writeBuffer(this.buffers.particlesBuffer, 0, raw);
      }
      if (constraints.length > 0) {
        const raw = new ArrayBuffer(constraints.length * S.SIZEOF_Constraint);
        const view = new DataView(raw);
        constraints.forEach((c, i) => S.serializeConstraint(c, view, i * S.SIZEOF_Constraint));
        this.device.queue.writeBuffer(this.buffers.constraintsBuffer, 0, raw);
      }
      if (meshFaces.length > 0) {
        const raw = new ArrayBuffer(meshFaces.length * S.SIZEOF_MeshFace);
        const view = new DataView(raw);
        meshFaces.forEach((face, i) => S.serializeMeshFace(face, view, i * S.SIZEOF_MeshFace));
        this.device.queue.writeBuffer(this.buffers.meshFacesBuffer, 0, raw);
      }

      this.particles = particles;
      this.particleCount = particles.length;
      this.constraints = constraints;
      this.constraintCount = constraints.length;
      this.uploadConstraintColorOrder();
      this.meshFaces = meshFaces;
      this.meshFaceCount = meshFaces.length;
      this.meshTopologyDirty = true;
      // Kompaktowanie może maszynerię pękania tylko wyłączyć. Włącza ją spawn bryły ze ściankami i
      // zrywalnymi krawędziami; zrywalny więz bez ścianek (addConstraints, np. łodyga) jej nie
      // włącza — liczona od nowa z samych więzów zrywała takie więzy i rozszczepiała obręcze (5.42).
      this.hasBreakableMeshConstraints =
        this.hasBreakableMeshConstraints &&
        constraints.some((c) => c.kind === "distance_constraint" && !c.isRope && c.breakThreshold > 0);
      this.simulation.xpbd_particles = particles.length;
      this.simulationDirty = true;
      this.syncXpbdAllocatorCounts();
      if (spawned.length > 0) this.spawnMpm(spawned);
      // Indeksy sprzed kompaktowania nic już nie znaczą: odczyty alokatora w locie idą do kosza,
      // a host dostaje mapę stary → nowy, żeby przepiąć trzymane indeksy.
      this.xpbdLayoutEpoch++;
      // Zdarzenia zerwań: kolejka na nowe indeksy, pierścień na GPU (stare indeksy) od zera.
      this.breakQueue = this.breakQueue.map((i) => constraintRemap[i] ?? -1).filter((i) => i >= 0);
      this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
      for (const [from, to] of fragments) this.copyGroup(from, to);
      try {
        this.onXpbdCompacted?.(remap, constraintRemap);
      } catch (error) {
        console.error("[PHYS] onXpbdCompacted handler failed:", error);
      }
      return true;
    } finally {
      this.endXpbdConversion(conversion);
    }
  }

  /**
   * Rozcięta siatka: kawałki jednej grupy kolizji (spójne po żywych ściankach) nie zderzałyby się ze sobą —
   * w grupie siatka pomija kontakt z sobą (topoIndex), a „wewnątrz grupy" (resolvePenetrations) liczy się po
   * numerze grupy. Największy kawałek zostaje przy swojej grupie, reszta dostaje wolne numery (ani objectId,
   * ani grupy żadnej żywej cząstki); objectId bez zmian (kolor, raport obiektu). Zmienia `particles` w miejscu
   * i zwraca pary [stara, nowa] grupa — ustawienia grupy przechodzą potem na nową (copyGroup). Cząstki bez
   * ścianek (sieroty, piasty) zostają w swojej grupie. Tylko grupy z fragmentCandidates; odcięty kawałek
   * statycznej siatki puszcza (releaseStaticFragments).
   */
  private splitFragmentGroups(particles: S.Particle[], faces: S.MeshFace[]): [number, number][] {
    const candidates = this.fragmentCandidates;
    // Ostatnie sprawdzenie po tej serii pęknięć — kolejne zbierają grupy od nowa.
    if (this.fragmentChecks === 0) this.fragmentCandidates = new Set();
    const root = Int32Array.from(particles, (_, i) => i);
    const find = (i: number): number => {
      while (root[i] !== i) {
        root[i] = root[root[i]!]!;
        i = root[i]!;
      }
      return i;
    };
    const inFace = new Uint8Array(particles.length);
    for (const f of faces) {
      inFace[f.idxA] = inFace[f.idxB] = inFace[f.idxC] = 1;
      root[find(f.idxB)] = find(f.idxA);
      root[find(f.idxC)] = find(f.idxA);
    }
    const used = new Uint8Array(256);
    const pieces = new Map<number, Map<number, number[]>>();
    particles.forEach((p, i) => {
      if (p.mass <= 0) return;
      used[p.objectId] = used[p.collisionGroupId] = 1;
      if (!inFace[i] || !candidates.has(p.collisionGroupId)) return;
      const byRoot = pieces.get(p.collisionGroupId) ?? pieces.set(p.collisionGroupId, new Map()).get(p.collisionGroupId)!;
      const r = find(i);
      (byRoot.get(r) ?? byRoot.set(r, []).get(r)!).push(i);
    });
    const out: [number, number][] = [];
    let next = 1;
    for (const [group, byRoot] of pieces) {
      if (byRoot.size < 2) continue;
      const sorted = [...byRoot.values()].sort((a, b) => b.length - a.length);
      for (const piece of sorted.slice(1)) {
        while (next <= 255 && used[next]) next++;
        if (next > 255) {
          console.warn("[PHYS] splitFragmentGroups: no free collision group for a fragment");
          return out;
        }
        used[next] = 1;
        for (const i of piece) {
          particles[i]!.collisionGroupId = next;
          if (this.releaseStaticFragments) particles[i]!.isStatic = false;
        }
        out.push([group, next]);
      }
    }
    return out;
  }

  /** Grupa `to` dostaje ustawienia grupy `from`: duch, półki, raport kontaktów, napęd, sprzężenie z MPM i to,
   * z kim się nie zderza (ze sobą nawzajem się zderzają — to kawałki jednej bryły). */
  private copyGroup(from: number, to: number) {
    const has = (bits: Uint32Array) => (bits[from >> 5]! & (1 << (from & 31))) !== 0;
    this.setGroupGhost(to, has(this.collisionGhost));
    this.setGroupDropThrough(to, has(this.dropThrough));
    this.setGroupContactReport(to, has(this.contactReport));
    this.groupTraction.copyWithin(to * TRACTION_WORDS, from * TRACTION_WORDS, (from + 1) * TRACTION_WORDS);
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, TRACTION_OFFSET + to * TRACTION_WORDS * 4, this.groupTraction, to * TRACTION_WORDS, TRACTION_WORDS);
    this.groupMpmCoupling.copyWithin(to * 2, from * 2, from * 2 + 2);
    this.device.queue.writeBuffer(this.buffers.xpbdAccBuffer, COUPLING_OFFSET + to * 8, this.groupMpmCoupling, to * 2, 2);
    for (let other = 1; other <= 255; other++) {
      if (other !== to && other !== from) this.setGroupsCollide(to, other, this.groupsCollide(from, other));
    }
    this.setGroupsCollide(to, from, true);
  }

  /** DEBUG: odczyt GPU simulation.forces[0] + params.dt/worldBounds (weryfikacja serializacji). */
  public async debugSimForce0(): Promise<any> {
    const staging = this.device.createBuffer({
      size: S.SIZEOF_Simulation,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.simulationBuffer, 0, staging, 0, S.SIZEOF_Simulation);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const sim = S.deserializeSimulation(new DataView(staging.getMappedRange().slice(0)), 0);
    staging.unmap();
    staging.destroy();
    // Porównanie: co jest w CPU-buforze uploadu (this.simulationCpuBuffer) — źródle writeBuffer.
    const cpuBuf = S.deserializeSimulation(new DataView(this.simulationCpuBuffer.slice(0)), 0);
    return {
      force0: sim.forces[0],
      dt: sim.params.dt,
      worldBounds: sim.params.worldBounds,
      cpuBufForce0kind: (cpuBuf.forces[0] as any)?.kind,
      cpuBufDt: cpuBuf.params.dt,
      gpuBufBytes: S.SIZEOF_Simulation,
    };
  }

  /** DEBUG: surowe słowa u32 particle[i] wprost z particlesBuffer (bez codec). */
  public async debugRawParticle(i: number): Promise<number[]> {
    const staging = this.device.createBuffer({
      size: S.SIZEOF_Particle,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(
      this.buffers.particlesBuffer,
      i * S.SIZEOF_Particle,
      staging,
      0,
      S.SIZEOF_Particle,
    );
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const words = Array.from(new Uint32Array(staging.getMappedRange().slice(0)));
    const f = new Float32Array(new Uint32Array(words).buffer);
    staging.unmap();
    staging.destroy();
    return [f[0]!, f[1]!, f[6]!, ...words]; // pos.x, pos.y, mass jako f32, potem 12 słów u32
  }

  public async readParticlesBack(count = this.particleCount): Promise<S.Particle[]> {
    if (count === 0) return [];
    const staging = this.device.createBuffer({
      label: "particles_staging_readback",
      size: count * S.SIZEOF_Particle,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.particlesBuffer, 0, staging, 0, count * S.SIZEOF_Particle);
    this.device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const view = new DataView(staging.getMappedRange());
    const list: S.Particle[] = [];
    for (let i = 0; i < count; i++) {
      list.push(S.deserializeParticle(view, i * S.SIZEOF_Particle));
    }
    staging.unmap();
    staging.destroy();
    return list;
  }

  /** DEBUG/diagnostyka: snapshot stopnia structural distance; bity 31=line/rope, 30=anchor. */
  public async readStructuralDegreesBack(count = this.particleCount): Promise<Uint32Array> {
    if (count === 0) return new Uint32Array();
    const bytes = count * Uint32Array.BYTES_PER_ELEMENT;
    const staging = this.device.createBuffer({
      label: "structural_degree_staging",
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.structuralDegreeSnapshotBuffer, 0, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return result;
  }

  /** Flagi „żywa" ścian z topologii (markDeadFaces). Bez maszynerii pękania topologia się nie
   * buduje (bufor wyzerowany przy resecie i imporcie) i ściany nie umierają — wszystkie żywe. */
  private async readMeshFaceAliveBack(count = this.meshFaceCount): Promise<Uint32Array> {
    if (count === 0) return new Uint32Array();
    if (this.disableFractureMachinery) return new Uint32Array(count).fill(1);
    const bytes = count * Uint32Array.BYTES_PER_ELEMENT;
    const faceAliveOffset =
      S.ENGINE.TOPOLOGY_EDGE_SLOTS * S.SIZEOF_MeshTopologyEdge +
      S.ENGINE.TOPOLOGY_EDGE_SLOTS * Uint32Array.BYTES_PER_ELEMENT;
    const staging = this.device.createBuffer({
      label: "mesh_face_alive_staging",
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.meshTopologyBuffer, faceAliveOffset, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return result;
  }

  /** DEBUG/diagnostyka: aktualna etykieta komponentu spójności każdej ściany. */
  public async readMeshFaceComponentsBack(count = this.meshFaceCount): Promise<Uint32Array> {
    if (count === 0) return new Uint32Array();
    const bytes = count * Uint32Array.BYTES_PER_ELEMENT;
    const faceComponentOffset =
      S.ENGINE.TOPOLOGY_EDGE_SLOTS * S.SIZEOF_MeshTopologyEdge +
      S.ENGINE.TOPOLOGY_EDGE_SLOTS * Uint32Array.BYTES_PER_ELEMENT +
      S.ENGINE.MAX_CONSTRAINTS * Uint32Array.BYTES_PER_ELEMENT;
    const staging = this.device.createBuffer({
      label: "mesh_face_components_staging",
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.meshTopologyBuffer, faceComponentOffset, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return result;
  }

  public async readXpbdAllocatorBack(): Promise<S.XpbdAllocator> {
    const staging = this.device.createBuffer({
      label: "xpbd_allocator_staging",
      size: S.SIZEOF_XpbdAllocator,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.xpbdAllocBuffer, 0, staging, 0, S.SIZEOF_XpbdAllocator);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const result = S.deserializeXpbdAllocator(new DataView(staging.getMappedRange()), 0);
    staging.unmap();
    staging.destroy();
    return result;
  }

  /** Odczyt licznika po rozszczepieniu. Rozszczepienie zaplanowane w trakcie odczytu (nie widzi go) — kolejny
   * odczyt zaraz po nim; dawniej przepadało i CPU dowiadywało się o jego cząstkach dopiero przy skanie sierot. */
  private syncGpuAllocatedParticleCount() {
    if (this.splitAllocatorReadbackPending) return;
    this.splitAllocatorReadbackPending = true;
    const layoutEpoch = this.xpbdLayoutEpoch;
    const seq = this.splitSeq;
    void this.readXpbdAllocatorBack()
      .then((alloc) => {
        // Inna epoka (reset, kompaktowanie, import): układ przepisany z CPU, liczniki CPU już prawdziwe.
        this.applyAllocatorReadback(alloc, layoutEpoch);
        this.splitSeqKnown = Math.max(this.splitSeqKnown, seq);
      })
      .catch((error) => {
        console.error("[PHYS] allocator readback after vertex split failed:", error);
        // Bez urządzenia nie ma na co czekać — nie blokujemy spawnów na zawsze.
        this.splitSeqKnown = Math.max(this.splitSeqKnown, seq);
      })
      .finally(() => {
        this.splitAllocatorReadbackPending = false;
        if (this.splitSeqKnown < this.splitSeq) this.syncGpuAllocatedParticleCount();
      });
  }

  /**
   * Liczniki CPU z asynchronicznego odczytu alokatora GPU (sync po vertex split, skan sierot).
   * Odczyt wraca kilka klatek później. W obrębie jednej epoki układu CPU (spawn, addConstraints)
   * i GPU (vertex split) tylko DOPISUJĄ, więc wynik starszy niż spawn z CPU jest nieaktualny,
   * a nie „prawdziwszy" — bierzemy max. Cofnięcie licznika kazałoby następnemu spawnowi pisać
   * po zajętych slotach (zduplikowane cząstki, nadpisane więzy, rozjazd constraints.length
   * z constraintCount). Odczyt sprzed resetu/kompaktowania odrzucamy w całości.
   *
   * Spawn z CPU w oknie między vertex splitem a powrotem tego odczytu pisze od licznika sprzed splitu,
   * więc może trafić w cząstki świeżo wydzielone na GPU — spawnMeshObject(…, { force: false }) w tym oknie odmawia.
   */
  private applyAllocatorReadback(alloc: S.XpbdAllocator, layoutEpoch: number): boolean {
    if (layoutEpoch !== this.xpbdLayoutEpoch) return false;
    this.particleCount = Math.min(Math.max(this.particleCount, alloc.particleCount), S.ENGINE.MAX_PARTICLES);
    this.constraintCount = Math.min(Math.max(this.constraintCount, alloc.constraintCount), S.ENGINE.MAX_CONSTRAINTS);
    this.meshFaceCount = Math.min(Math.max(this.meshFaceCount, alloc.faceCount), S.ENGINE.MAX_CONSTRAINTS);
    this.simulation.xpbd_particles = this.particleCount;
    this.simulationDirty = true;
    return true;
  }

  public async readMeshFacesBack(count = this.meshFaceCount): Promise<S.MeshFace[]> {
    if (count === 0) return [];
    const bytes = count * S.SIZEOF_MeshFace;
    const staging = this.device.createBuffer({
      label: "mesh_faces_staging",
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buffers.meshFacesBuffer, 0, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const view = new DataView(staging.getMappedRange());
    const result: S.MeshFace[] = [];
    for (let i = 0; i < count; i++) result.push(S.deserializeMeshFace(view, i * S.SIZEOF_MeshFace));
    staging.unmap();
    staging.destroy();
    return result;
  }

  /** Lustrzane odbicie bryły XPBD (wszystkie cząstki z `objectId`) względem pionowej osi x = `axisX` — np. obrót
   * postaci w widoku z boku. Odbija położenia i prędkości (pos i prevPos), a więzy przestawia tak, żeby opisywały
   * odbity kształt tymi samymi liczbami:
   *  - kąt stawu i bending (kąt A→B→C ze znakiem): zamiana A↔C — odbicie odwraca znak kąta, zamiana końców odwraca
   *    go z powrotem, więc restValue, limity i cel silnika zostają (gra dalej pisze te same cele);
   *  - kąt świata (worldAxis, kierunek B→C względem osi x): θ → π − θ, limity [−max, −min], motorRate ze znakiem −;
   *  - pole (ze znakiem) i ścianki meshu: zamiana B↔C — trójkąt zostaje CCW, a pole dodatnie (bity pękniętych krawędzi
   *    ścianki idą za nimi);
   *  - krawędź brzegowa ze stroną bryły (solidSide, oneSided): zamiana A↔B — bryła zostaje po tej samej stronie;
   *  - kotwica: cel i jego prędkość odbite.
   * Stan bierze z GPU (odczyt całych buforów), więc na czas odczytu i zapisu step() stoi jak przy kompaktowaniu; kopie
   * CPU (particles, constraints, meshFaces) dostają odbite wartości. false — bryły nie ma, trwa inna konwersja albo
   * świat zresetowano w trakcie. */
  public async mirrorXpbdObject(objectId: number, axisX: number): Promise<boolean> {
    if (!this.ready || this.xpbdConversionInProgress || objectId <= 0) return false;
    const token = this.beginXpbdConversion();
    const epoch = this.xpbdLayoutEpoch;
    try {
      const [particles, constraints, faces] = await Promise.all([
        this.readParticlesBack(this.particleCount),
        this.readConstraintsBack(this.constraintCount),
        this.readMeshFacesBack(this.meshFaceCount),
      ]);
      if (token !== this.xpbdConversionToken || epoch !== this.xpbdLayoutEpoch) return false;
      const mx = (x: number) => 2 * axisX - x;
      const owned = new Set<number>();
      particles.forEach((p, i) => {
        if (p.objectId !== objectId || p.mass <= 0) return;
        owned.add(i);
        p.pos = [mx(p.pos[0]), p.pos[1]];
        p.prevPos = [mx(p.prevPos[0]), p.prevPos[1]];
      });
      if (owned.size === 0) return false;
      const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
      const touched: number[] = [];
      constraints.forEach((c, i) => {
        if (c.kind === "none" || !owned.has(c.idxA)) return;
        touched.push(i);
        if (c.kind === "distance_constraint") {
          if (c.isBoundary && (c.oneSided || c.solidSide)) [c.idxA, c.idxB] = [c.idxB, c.idxA];
        } else if (c.kind === "bending_constraint") {
          [c.idxA, c.idxC] = [c.idxC, c.idxA];
        } else if (c.kind === "area_constraint") {
          [c.idxB, c.idxC] = [c.idxC, c.idxB];
        } else if (c.kind === "angle_constraint") {
          if (c.worldAxis) {
            c.restValue = wrap(Math.PI - c.restValue);
            c.originalRest = wrap(Math.PI - c.originalRest);
            [c.minAngle, c.maxAngle] = [-c.maxAngle, -c.minAngle];
            c.motorRate = -c.motorRate;
          } else [c.idxA, c.idxC] = [c.idxC, c.idxA];
        } else if (c.kind === "anchor_constraint") {
          c.pos = [mx(c.pos[0]), c.pos[1]];
          c.vel = [-c.vel[0], c.vel[1]];
        }
      });
      const faceTouched: number[] = [];
      faces.forEach((f, i) => {
        if (f.objectId !== objectId) return;
        faceTouched.push(i);
        [f.idxB, f.idxC] = [f.idxC, f.idxB];
        // Krawędzie AB, BC, CA → po zamianie: AC (dawna CA), CB (BC), BA (AB).
        const e = f.brokenEdges;
        f.brokenEdges = ((e >> 2) & 1) | (e & 2) | ((e & 1) << 2);
      });

      // Zapis ciągłymi odcinkami (jeden writeBuffer na odcinek — mnóstwo małych zapisów rozklejało meshe na Adreno).
      const runs = (indices: number[]) => {
        const out: [number, number][] = [];
        for (const i of indices) {
          const last = out.at(-1);
          if (last && last[0] + last[1] === i) last[1]++;
          else out.push([i, 1]);
        }
        return out;
      };
      const upload = <T>(buffer: GPUBuffer, list: T[], indices: number[], size: number, write: (item: T, view: DataView, offset: number) => void) => {
        for (const [start, count] of runs(indices)) {
          const raw = new ArrayBuffer(count * size);
          const view = new DataView(raw);
          for (let k = 0; k < count; k++) write(list[start + k]!, view, k * size);
          this.device.queue.writeBuffer(buffer, start * size, raw);
        }
      };
      this.notifyXpbdWrite();
      upload(this.buffers.particlesBuffer, particles, [...owned].sort((a, b) => a - b), S.SIZEOF_Particle, S.serializeParticle);
      upload(this.buffers.constraintsBuffer, constraints, touched, S.SIZEOF_Constraint, S.serializeConstraint);
      upload(this.buffers.meshFacesBuffer, faces, faceTouched, S.SIZEOF_MeshFace, S.serializeMeshFace);
      for (const i of owned) if (this.particles[i]) this.particles[i] = particles[i]!;
      for (const i of touched) this.constraints[i] = constraints[i]!;
      for (const i of faceTouched) if (this.meshFaces[i]) this.meshFaces[i] = faces[i]!;
      return true;
    } finally {
      this.endXpbdConversion(token);
    }
  }

  public async readConstraintsBack(count = this.constraintCount): Promise<S.Constraint[]> {
    if (count === 0) return [];
    const staging = this.device.createBuffer({
      label: "constraints_staging_readback",
      size: count * S.SIZEOF_Constraint,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(
      this.buffers.constraintsBuffer,
      0,
      staging,
      0,
      count * S.SIZEOF_Constraint,
    );
    this.device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const view = new DataView(staging.getMappedRange());
    const list: S.Constraint[] = [];
    for (let i = 0; i < count; i++) {
      list.push(S.deserializeConstraint(view, i * S.SIZEOF_Constraint));
    }
    staging.unmap();
    staging.destroy();
    return list;
  }

  public async readMpmParticlesBack(): Promise<S.MpmParticle[]> {
    // Liczba z chwili zlecenia kopii: spawnMpm w trakcie mapAsync (emiter w grze) podnosi
    // mpmParticleCount ponad rozmiar stagingu.
    const count = this.mpmParticleCount;
    if (count === 0) return [];
    const serial = this.mpmSpawnSerial;
    const staging = this.device.createBuffer({
      label: "mpm_staging_readback",
      size: count * S.SIZEOF_MpmParticle,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(
      this.buffers.mpmParticlesBuffer,
      0,
      staging,
      0,
      count * S.SIZEOF_MpmParticle,
    );
    this.device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const view = new DataView(staging.getMappedRange());
    const list: S.MpmParticle[] = [];
    const free: number[] = [];
    for (let i = 0; i < count; i++) {
      const q = S.deserializeMpmParticle(view, i * S.SIZEOF_MpmParticle);
      list.push(q);
      if (q.mass <= 0 && this.mpmSlotSerial[i]! <= serial) free.push(i);
    }
    staging.unmap();
    staging.destroy();
    if (serial >= this.mpmFreeSerial) {
      this.mpmFreeSlots = free;
      this.mpmFreeSerial = serial;
    }
    return list;
  }

  // ---------------------------------------------------------------------------------------------
  // Zapis i wczytanie stanu (save/load gry)
  // ---------------------------------------------------------------------------------------------

  /**
   * Stan XPBD z GPU (jak kompaktowanie: krok wstrzymany na czas odczytu). null, gdy trwa
   * kompaktowanie albo inny eksport. Host nie powinien w tym czasie pisać do XPBD (spawn, więzy).
   */
  public async exportXpbd(): Promise<XpbdSnapshot | null> {
    if (!this.ready || this.xpbdConversionInProgress) return null;
    const conversion = this.beginXpbdConversion();
    try {
      const alloc = await this.readXpbdAllocatorBack();
      const [particles, constraints, faces, faceAlive] = await Promise.all([
        this.readParticlesBack(alloc.particleCount),
        this.readConstraintsBack(alloc.constraintCount),
        this.readMeshFacesBack(alloc.faceCount),
        this.readMeshFaceAliveBack(alloc.faceCount),
      ]);
      return {
        version: 1,
        particles: particles as unknown as Record<string, unknown>[],
        constraints: constraints as unknown as Record<string, unknown>[],
        // Ścianka martwa w topologii (markDeadFaces) też martwa w zapisie.
        faces: faces.map((f, i) => ({ ...f, alive: f.alive && (faceAlive[i] ?? 1) !== 0 })),
        groups: {
          filter: Array.from(this.collisionFilter),
          ghost: Array.from(this.collisionGhost),
          drop: Array.from(this.dropThrough),
          report: Array.from(this.contactReport),
          traction: Array.from(this.groupTraction),
          coupling: Array.from(this.groupMpmCoupling),
        },
        breakable: this.hasBreakableMeshConstraints,
        nextObjectId: this.nextObjectId,
        maxParticleRadius: this.simulation.params.maxParticleRadius,
      };
    } finally {
      this.endXpbdConversion(conversion);
    }
  }

  /**
   * Wczytuje stan XPBD z exportXpbd: zastępuje wszystkie cząstki, więzy i ścianki (te same indeksy),
   * tabele grup i flagi. Pochodne (kolory więzów, topologia, siatki) liczone od nowa. Strefy, kolidery,
   * sensory i MPM zostają — to osobny stan (ECS hosta, importMpm).
   */
  public importXpbd(snap: XpbdSnapshot) {
    if (!this.ready) throw new Error("importXpbd: physics not ready");
    if (this.xpbdConversionInProgress) throw new Error("importXpbd: compaction or export in progress");
    const dead = (): S.Particle => S.Particle.assert({ ...PARTICLE_FALLBACK, mass: 0 }) as S.Particle;
    const particles = snap.particles.map((r) => restoreRecord<S.Particle>(S.Particle, r, PARTICLE_FALLBACK) ?? dead());
    const n = particles.length;
    const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < n;
    const constraints = snap.constraints.map((r): S.Constraint => {
      const c = restoreRecord<S.Constraint>(S.Constraint, r, CONSTRAINT_FALLBACK);
      if (!c || c.kind === "none") return { kind: "none" } as S.none;
      const ids = [c.idxA, "idxB" in c ? c.idxB : 0, "idxC" in c ? c.idxC : 0];
      return ids.every(inRange) ? c : ({ kind: "none" } as S.none);
    });
    const faces = snap.faces.map((r) => {
      const f = restoreRecord<S.MeshFace>(S.MeshFace, r, FACE_FALLBACK);
      if (!f || ![f.idxA, f.idxB, f.idxC].every(inRange)) return S.MeshFace.assert({ ...FACE_FALLBACK, alive: false }) as S.MeshFace;
      // Zapisy sprzed ujednolicenia nawinięcia i sprzed restArea — wg położeń z chwili zapisu.
      return withRestArea(counterClockwise(f, (i) => particles[i]?.pos), (i) => particles[i]?.pos);
    });
    if (n > S.ENGINE.MAX_PARTICLES || constraints.length > S.ENGINE.MAX_CONSTRAINTS || faces.length > S.ENGINE.MAX_CONSTRAINTS) {
      throw new Error("importXpbd: snapshot larger than engine buffers");
    }

    // Raport obiektów w locie opisuje świat sprzed wczytania.
    this.objectReportEpoch++;
    this.objectReport = null;

    // Kolory więzów od nowa, w kolejności indeksów (jak kompaktowanie).
    this.particleColors.forEach((set) => set.clear());
    this.colorCounts.fill(0);
    this.maxColor = 0;
    for (const c of constraints) {
      if (c.kind === "distance_constraint") c.color = this.assignColor(c.idxA, c.idxB);
      else if (c.kind === "area_constraint" || c.kind === "bending_constraint" || c.kind === "angle_constraint")
        c.color = this.assignColor(c.idxA, c.idxB, c.idxC);
      else if (c.kind === "anchor_constraint") c.color = this.assignColor(c.idxA, -1, -1);
    }

    // Bufory W MIEJSCU (renderer trzyma na nich bind-groupy). xpbdAcc w całości — trwałe maski
    // wgrywamy niżej, a pamięć `inside` (indeksowana cząstkami) nie może przejść ze starego świata.
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.particlesBuffer);
    enc.clearBuffer(this.buffers.constraintsBuffer);
    enc.clearBuffer(this.buffers.meshFacesBuffer);
    enc.clearBuffer(this.buffers.meshTopologyBuffer);
    enc.clearBuffer(this.buffers.structuralDegreeBuffer);
    enc.clearBuffer(this.buffers.structuralDegreeSnapshotBuffer);
    enc.clearBuffer(this.buffers.particlesSnapBuffer);
    enc.clearBuffer(this.buffers.xpbdAccBuffer);
    this.device.queue.submit([enc.finish()]);
    const upload = <T>(buffer: GPUBuffer, list: T[], size: number, write: (v: T, view: DataView, at: number) => void) => {
      if (list.length === 0) return;
      const raw = new ArrayBuffer(list.length * size);
      const view = new DataView(raw);
      list.forEach((v, i) => write(v, view, i * size));
      this.device.queue.writeBuffer(buffer, 0, raw);
    };
    upload(this.buffers.particlesBuffer, particles, S.SIZEOF_Particle, S.serializeParticle);
    upload(this.buffers.constraintsBuffer, constraints, S.SIZEOF_Constraint, S.serializeConstraint);
    upload(this.buffers.meshFacesBuffer, faces, S.SIZEOF_MeshFace, S.serializeMeshFace);

    const g = snap.groups;
    const fill = (dst: Uint32Array | Float32Array, src: number[] | undefined) => {
      dst.fill(0);
      if (src) dst.set(src.slice(0, dst.length));
    };
    fill(this.collisionFilter, g?.filter);
    fill(this.collisionGhost, g?.ghost);
    fill(this.dropThrough, g?.drop);
    fill(this.contactReport, g?.report);
    fill(this.groupTraction, g?.traction);
    fill(this.groupMpmCoupling, g?.coupling);
    const acc = this.buffers.xpbdAccBuffer;
    this.device.queue.writeBuffer(acc, REPORT_OFFSET, this.contactReport);
    this.device.queue.writeBuffer(acc, TRACTION_OFFSET, this.groupTraction);
    this.device.queue.writeBuffer(acc, GHOST_OFFSET, this.collisionGhost);
    this.device.queue.writeBuffer(acc, DROP_OFFSET, this.dropThrough);
    this.device.queue.writeBuffer(acc, FILTER_OFFSET, this.collisionFilter);
    this.device.queue.writeBuffer(acc, COUPLING_OFFSET, this.groupMpmCoupling);

    this.particles = particles;
    this.particleCount = n;
    this.constraints = constraints;
    this.constraintCount = constraints.length;
    this.uploadConstraintColorOrder();
    this.meshFaces = faces;
    this.meshFaceCount = faces.length;
    this.meshTopologyDirty = true;
    this.faceComponentPhase = 0;
    this.splitAllocatorReadbackPending = false;
    this.splitSeqKnown = this.splitSeq;
    this.hasBreakableMeshConstraints = !!snap.breakable;
    this.nextObjectId = snap.nextObjectId ?? 1;
    const maxR = particles.reduce((m, q) => (q.mass > 0 ? Math.max(m, q.radius) : m), 0);
    this.simulation.params.maxParticleRadius = Math.max(snap.maxParticleRadius ?? 0, maxR, S.SimulationParamsDefaults.maxParticleRadius);
    this.simulation.xpbd_particles = n;
    this.simulationDirty = true;
    this.syncXpbdAllocatorCounts();
    // Odczyty w locie (alokator, zerwania, sieroty) opisują stary świat.
    this.xpbdLayoutEpoch++;
    this.xpbdCpuWrites++;
    this.orphanScanEpoch++;
    this.breakQueue = [];
    this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
  }

  /** Żywe cząstki MPM (masa > 0) do zapisu. */
  public async exportMpm(): Promise<MpmSnapshot> {
    const list = await this.readMpmParticlesBack();
    return { version: 1, particles: list.filter((q) => q.mass > 0) as unknown as Record<string, unknown>[] };
  }

  /** Zastępuje wszystkie cząstki MPM zapisanymi (upakowane od slotu 0). */
  public importMpm(snap: MpmSnapshot) {
    if (!this.ready) throw new Error("importMpm: physics not ready");
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.mpmParticlesBuffer);
    this.device.queue.submit([enc.finish()]);
    this.clearMpmSlots();
    const list: S.MpmParticle[] = [];
    for (const r of snap.particles) {
      const q = restoreRecord<S.MpmParticle>(S.MpmParticle, r, MPM_FALLBACK);
      if (q && q.mass > 0) list.push(q);
    }
    this.spawnMpm(list);
  }

  public reset() {
    const none = { kind: "none" } as S.none;
    // Odczyty alokatora w locie opisują świat sprzed resetu — nie mogą przywrócić jego liczników.
    this.xpbdLayoutEpoch++;
    // Kompaktowanie starego świata w locie odrzuci swój zrzut (epoka), ale nie może wstrzymywać kroków nowego.
    this.xpbdConversionToken++;
    this.xpbdConversionInProgress = false;
    this.breakQueue = [];
    this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
    this.burnEpoch++;
    this.burnQueue = [];
    this.faceEpoch++;
    this.fragmentChecks = 0;
    this.fragmentCandidates = new Set();
    this.device.queue.writeBuffer(this.buffers.faceDeathsBuffer, 0, new Uint8Array(S.SIZEOF_FaceDeaths));
    this.objectReportEpoch++;
    this.objectReport = null;
    this.lastTelemetry = null;
    // Obiekt skupienia znika razem ze światem.
    this.focus = null;
    this.focusWorldAcc = 0;
    this.particleCount = 0;
    this.constraintCount = 0;
    this.meshFaceCount = 0;
    this.meshTopologyDirty = true;
    this.hasBreakableMeshConstraints = false;
    this.faceComponentPhase = 0;
    this.splitAllocatorReadbackPending = false;
    this.splitSeqKnown = this.splitSeq;
    this.physicsPaused = false;
    this.orphanScanEpoch++;
    this.meshTriangleCount = 0;
    this.clearMpmSlots();
    this.zoneCount = 0;
    this.frameCount = 0;
    this.particles = [];
    this.constraints = [];
    this.meshFaces = [];
    this.nextObjectId = 1;
    this.sensors = [];
    this.sensorCount = 0;
    this.sensorReadbackEpoch++;
    this.writeInitialAudioSignals();
    this.simulation.absorbers.fill(none);
    this.simulation.heaters.fill(none);
    this.simulation.forces.fill(none);
    this.simulation.colliders.forEach((_, i, a) => (a[i] = emptyCollider()));
    this.simulation.colliderCount = 0;
    this.simulation.transfers.forEach((_, i, a) => (a[i] = emptyTransfer()));
    this.simulation.transferCount = 0;
    this.simulation.params.maxParticleRadius = S.SimulationParamsDefaults.maxParticleRadius;
    // reset() czyści cały xpbdAccBuffer — maski na GPU też są już puste.
    this.collisionFilter.fill(0);
    this.collisionGhost.fill(0);
    this.dropThrough.fill(0);
    this.contactReport.fill(0);
    this.contactChannels.clear();
    this.groupTraction.fill(0);
    this.groupMpmCoupling.fill(0);
    this.simulation.xpbd_particles = 0;
    this.particleColors.forEach((set) => set.clear());
    this.colorCounts.fill(0);
    this.constraintColorOffsets.fill(0);
    this.jacobiMainCount = 0;
    this.jacobiAnchorCount = 0;
    this.constraintOrderDirty = false;
    this.constraintColorCounts.fill(0);
    this.maxColor = 0;

    // Czyścimy bufory W MIEJSCU (nie rekreujemy) — inaczej zewnętrzne bind-groupy (renderer)
    // trzymałyby referencje do starych, pustych buforów po reset → render czytałby zera.
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.particlesBuffer);
    enc.clearBuffer(this.buffers.constraintsBuffer);
    enc.clearBuffer(this.buffers.particlesSnapBuffer);
    enc.clearBuffer(this.buffers.xpbdAccBuffer);
    enc.clearBuffer(this.buffers.meshFacesBuffer);
    enc.clearBuffer(this.buffers.meshTopologyBuffer);
    enc.clearBuffer(this.buffers.structuralDegreeBuffer);
    enc.clearBuffer(this.buffers.structuralDegreeSnapshotBuffer);
    enc.clearBuffer(this.buffers.xpbdAllocBuffer);
    enc.clearBuffer(this.buffers.constraintOrderBuffer);
    enc.clearBuffer(this.buffers.spatialSortBuffer);
    enc.clearBuffer(this.buffers.queriesBuffer);
    enc.clearBuffer(this.buffers.sensorsBuffer);
    enc.clearBuffer(this.buffers.spawnRequestBuffer);
    enc.clearBuffer(this.buffers.mpmParticlesBuffer);
    enc.clearBuffer(this.buffers.mpmGridBuffer);
    enc.clearBuffer(this.buffers.spatialsBuffer);
    this.device.queue.submit([enc.finish()]);
    this.clearAir();
    this.syncXpbdAllocatorCounts();
    this.simulationDirty = true;
  }
}
