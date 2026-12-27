import * as S from "../util";
import { ENGINE } from "../util";
import { RadixSort } from "../util/RadixSort";
import radixSortCode from "../shaders/radixSort.wgsl?raw";
import type { AnyComputeHandle, Sandometer, SandometerOptions, SandometerReport } from "@sandblaster/core";
import { createPhysicsRuntime, type GpuResources, type PhysicsRuntime } from "../physics.runtime";
import type { PhysicsProgramName } from "../physics.layout";
import { Air } from "./air";
import { collisionGridFor, type CollisionGrid } from "./collisionGrid";
import { ObjectReportSnapshot } from "./reports";
import { AudioImpacts, decodeBurns, ingestBreaks } from "./events";
import { restoreMpm, restoreXpbd, snapshotMpm, snapshotXpbd } from "./snapshots";
import { readBuffer, readRecords, readStaged, readWords, ReadbackRing, type ReadbackSlot } from "./readback";
import {
  CONTACTS_BYTES, CONTACTS_OFFSET, GroupMasks, XPBD_ACC_PERSISTENT_OFFSET,
  type GroupMpmCoupling, type GroupTraction,
} from "./groupMasks";
import { assignSolidSides, counterClockwise, packMeshUvs, withConstraintDefaults, withRestArea } from "./mesh";
import {
  createDefaultSimulation, emptyCollider, emptyTransfer,
  MPM_TYPE_BY_ID, SOLID_TYPE_BY_ID, particleSpill,
} from "./simulation";

export { AirField, type AirGrid } from "./airField";
export { Air, type AirConfig } from "./air";
export { collisionGridFor, type CollisionGrid } from "./collisionGrid";
export { ObjectReportSnapshot, CONTACT_WORDS, CONTACT_FLAGS, decodeGroupContacts, type GroupContacts } from "./reports";
export { particleSpill, withContactChannel, withParticleSpill } from "./simulation";
export type { GroupMpmCoupling, GroupTraction } from "./groupMasks";

export type { PhysicsInitOptions, PhysicsAudioImpact, CombustionEvent, P2gWorkgroupStats, XpbdSnapshot, MpmSnapshot } from "../util";

/** Pierścień spalań (Spatials.burns) — ostatnie pole Spatials, patrz schema. */
const BURNS_OFFSET = S.LAYOUT.Spatials.burns.offset;
/** Flagi „żywa” ścianek w MeshTopology (markDeadFaces). */
const FACE_ALIVE_OFFSET = S.LAYOUT.MeshTopology.faceAlive.offset;
/** Liczniki P2G w SpatialSortWorkspace (total, shared, fallback) — diagnostyka z collectSpatialStats. */
const P2G_STATS = S.layoutSpan(S.LAYOUT.SpatialSortWorkspace.p2gTotalWorkgroups, S.LAYOUT.SpatialSortWorkspace.p2gFallbackWorkgroups);
/** Bajt params.focusFrozen w buforze Simulation. */
const FOCUS_FROZEN_OFFSET = S.LAYOUT.Simulation.params.offset + S.LAYOUT.SimulationParams.focusFrozen.offset;

/** Sensor do Physics.setSensors: liczników po materiale (AbsorbSensor.counts) autor nie podaje. */
export type SensorSpec = Exclude<S.Sensor, S.AbsorbSensor> | (Omit<S.AbsorbSensor, "counts"> & { counts?: number[] });

/** Bit w SimulationState.phase: przebieg kotwic solvera Jacobiego (JACOBI_ANCHOR_PASS w constants.wgsl). */
const JACOBI_ANCHOR_PASS = 0x40000000;
/** Bit w SimulationState.mpmFlags: bez sił zwrotnych, ciepła, kwasu i raportu kontaktu MPM→XPBD (MPM_FLAG_NO_XPBD_FEEDBACK w constants.wgsl). */
const MPM_FLAG_NO_XPBD_FEEDBACK = 1;
/** Dzielnik dispatchy — @workgroup_size shaderów fizyki. */
const WORKGROUP = 64;

/**
 * Tryb symulacji MPM — ile kosztuje na GPU i jak sprzęga się ze światem XPBD:
 * - `"full"` (domyślny): pełne MPM (siatka, reakcje chemiczne, declump, dwustronne siły MPM↔XPBD).
 * - `"effect"`: MPM jako wizualny efekt z własną fizyką (siatka, ciśnienie, odbicie od brył XPBD), ale bez
 *   reakcji chemicznych, declumpu i bez sił zwrotnych na bryły XPBD.
 * - `"ballistic"`: ultralekki efekt bez siatki i sortowania MPM — grawitacja/strefy, tłumienie, adwekcja,
 *   CCD i odbicie od krawędzi XPBD oraz koliderów (bez sił zwrotnych na XPBD).
 */
export type MpmMode = "full" | "effect" | "ballistic";

/** Profil jakości/wydajności fizyki — gra może nałożyć gotowy preset (`PHYSICS_PROFILES`) albo własny zestaw
 * przez `physics.applyProfile(...)`. Zrywanie więzów i pękanie brył XPBD działają w każdym profilu. */
export interface PhysicsProfile {
  substeps?: number;
  collisionIterations?: number;
  constraintIterations?: number;
  mpmMode?: MpmMode;
  /** Co ile podkroków XPBD liczyć MPM (1 = każdy, 2 = co drugi z proporcjonalnie większym dt). */
  mpmEveryN?: number;
  /** Miękki limit aktywnych cząstek MPM (0..MPM_MAX_PARTICLES); po zapełnieniu nadpisuje najstarsze. */
  mpmMaxParticles?: number;
  /** Opcjonalny rozmiar komórki siatki MPM (wu). */
  mpmCellSize?: number;
  /** Czy pękające ścianki sypią ziarna MPM (samo pękanie brył działa niezależnie). */
  fractureGrains?: boolean;
}

export type PhysicsProfileName = "desktop" | "balanced" | "mobile" | "mobileLite";

type CoreProfile = Readonly<Required<Omit<PhysicsProfile, "mpmCellSize" | "fractureGrains">>>;

/** Gotowe profile fizyki — wszystkie zachowują pełne XPBD oraz zrywanie więzów/pękanie brył. */
export const PHYSICS_PROFILES: Record<PhysicsProfileName, CoreProfile> = {
  /** Pełna fizyka i reakcje MPM (212/212 testów silnika). */
  desktop: {
    substeps: 4,
    collisionIterations: 2,
    constraintIterations: 8,
    mpmMode: "full",
    mpmEveryN: 1,
    mpmMaxParticles: S.ENGINE.MPM_MAX_PARTICLES,
  },
  /** Słabsze iGPU (Vega / Intel): 3 podkroki, pełne MPM, 0 regresji pękania. */
  balanced: {
    substeps: 3,
    collisionIterations: 1,
    constraintIterations: 8,
    mpmMode: "full",
    mpmEveryN: 1,
    mpmMaxParticles: 4096,
  },
  /** Mobilne GPU: pełne XPBD z pękaniem, MPM jako wizualny efekt (co 2. podkrok, bez sił zwrotnych). */
  mobile: {
    substeps: 3,
    collisionIterations: 1,
    constraintIterations: 8,
    mpmMode: "effect",
    mpmEveryN: 2,
    mpmMaxParticles: 1500,
  },
  /** Najlżejszy profil (np. Adreno 610): 2 podkroki XPBD z pękaniem, MPM balistyczne bez siatki. */
  mobileLite: {
    substeps: 2,
    collisionIterations: 1,
    constraintIterations: 8,
    mpmMode: "ballistic",
    mpmEveryN: 1,
    mpmMaxParticles: 1000,
  },
};

/** Bity klucza sortowania, gdy kluczami są indeksy z [0, n) albo 0xffffffff (pusty slot): radix
 * sortuje tylko tyle młodszych bitów (po 4 na przebieg), a pusty slot i tak ląduje na końcu. */
const keyBitsFor = (n: number) => Math.ceil(Math.log2(n + 1));

/** Końce więzu (indeksy cząstek), bez pustych. */
function constraintEnds(c: S.Constraint): number[] {
  if (c.kind === "none") return [];
  if (c.kind === "distance_constraint") return [c.idxA, c.idxB];
  if (c.kind === "bending_constraint" || c.kind === "area_constraint" || c.kind === "angle_constraint") {
    return [c.idxA, c.idxB, c.idxC];
  }
  return [c.idxA];
}

/** Rekordy schematu jako jeden blok bajtów (jeden writeBuffer zamiast wielu małych — Adreno je gubił). */
function packRecords<T>(list: readonly T[], size: number, write: (v: T, view: DataView, at: number) => void): ArrayBuffer {
  const raw = new ArrayBuffer(list.length * size);
  const view = new DataView(raw);
  list.forEach((v, i) => write(v, view, i * size));
  return raw;
}

/** Pierścienie odczytów co krok (patrz encodeReadbacks). */
interface StepRings {
  audio: ReadbackRing;
  sensors: ReadbackRing;
  breaks: ReadbackRing;
  burns: ReadbackRing;
  faces: ReadbackRing;
  objects: ReadbackRing;
}

/** Pola konfiguracji CPU (mpmCellSize, fractureGrains, objectReports…) — opisy i wartości domyślne przy
 * PhysicsConfig w schema/api.ts; ustawia je konstruktor i resetConfig. */
export interface Physics extends S.PhysicsConfig {}

export class Physics {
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

  /** Stany solvera więzów, po jednym na iterację podkroku (phase = k — do ω Czebyszewa). Bufor 0 jest też
   * stanem wszystkich pozostałych przebiegów. */
  private iterationStateBuffers: GPUBuffer[] = [];
  /** Stany przebiegu kotwic, po jednym na iterację (phase = k | JACOBI_ANCHOR_PASS). */
  private anchorStateBuffers: GPUBuffer[] = [];
  /** Stan przebiegów MPM, gdy mpmMode != "full" lub mpmEveryN > 1 (własne dt i mpmFlags). */
  private mpmStateBuffer!: GPUBuffer;

  /** Tryb MPM (full / effect / ballistic) — patrz PhysicsProfile i applyProfile. */
  public mpmMode: MpmMode = "full";
  /** Co ile podkroków XPBD liczyć MPM (1 = każdy podkrok). */
  public mpmEveryN = 1;
  /** Miękki limit aktywnych cząstek MPM (0..MPM_MAX_PARTICLES). */
  public mpmMaxParticles = S.ENGINE.MPM_MAX_PARTICLES;

  private get effectiveMpmMaxParticles(): number {
    return Math.max(0, Math.min(Math.floor(this.mpmMaxParticles), S.ENGINE.MPM_MAX_PARTICLES));
  }

  /**
   * Nakłada gotowy profil (`"desktop" | "balanced" | "mobile" | "mobileLite"`) albo własny zestaw
   * ustawień gry, z opcjonalnym nadpisaniem wybranych pól (`overrides`). Zachowuje zrywanie więzów
   * i pękanie brył XPBD. Można wywołać przed lub po `init()` oraz w locie między krokami.
   */
  public applyProfile(profile: PhysicsProfileName | PhysicsProfile, overrides?: PhysicsProfile) {
    const base = typeof profile === "string" ? PHYSICS_PROFILES[profile] : profile;
    const cfg: PhysicsProfile = overrides ? { ...base, ...overrides } : base;
    let paramsChanged = false;
    if (cfg.substeps !== undefined) {
      const v = Math.max(1, Math.floor(cfg.substeps));
      if (this.params.substeps !== v) { this.params.substeps = v; paramsChanged = true; }
    }
    if (cfg.collisionIterations !== undefined) {
      const v = Math.max(1, Math.floor(cfg.collisionIterations));
      if (this.params.collisionIterations !== v) { this.params.collisionIterations = v; paramsChanged = true; }
    }
    if (cfg.constraintIterations !== undefined) {
      const v = Math.max(1, Math.min(Math.floor(cfg.constraintIterations), S.ENGINE.MAX_SOLVER_ITERATIONS));
      if (this.params.constraintIterations !== v) { this.params.constraintIterations = v; paramsChanged = true; }
    }
    if (cfg.mpmMode !== undefined) this.mpmMode = cfg.mpmMode;
    if (cfg.mpmEveryN !== undefined) this.mpmEveryN = Math.max(1, Math.floor(cfg.mpmEveryN));
    if (cfg.mpmCellSize !== undefined) this.mpmCellSize = cfg.mpmCellSize;
    if (cfg.fractureGrains !== undefined) this.fractureGrains = cfg.fractureGrains;
    if (cfg.mpmMaxParticles !== undefined) {
      const nextMax = Math.max(0, Math.min(Math.floor(cfg.mpmMaxParticles), S.ENGINE.MPM_MAX_PARTICLES));
      this.mpmMaxParticles = nextMax;
      if (nextMax < this.mpmParticleCount) {
        if (this.ready) {
          const enc = this.device.createCommandEncoder();
          enc.clearBuffer(
            this.buffers.mpmParticlesBuffer,
            nextMax * S.SIZEOF_MpmParticle,
            (this.mpmParticleCount - nextMax) * S.SIZEOF_MpmParticle,
          );
          this.device.queue.submit([enc.finish()]);
        }
        this.mpmParticleCount = nextMax;
        this.mpmWriteCursor = nextMax > 0 ? this.mpmWriteCursor % nextMax : 0;
        this.mpmFreeSlots = this.mpmFreeSlots.filter((i) => i < nextMax);
      }
    }
    if (paramsChanged) this.simulationDirty = true;
  }

  /** Bieżące ustawienia objęte profilem fizyki. */
  public getProfile(): Required<PhysicsProfile> {
    return {
      substeps: this.params.substeps,
      collisionIterations: this.params.collisionIterations,
      constraintIterations: this.params.constraintIterations,
      mpmMode: this.mpmMode,
      mpmEveryN: Math.max(1, Math.floor(this.mpmEveryN)),
      mpmMaxParticles: this.effectiveMpmMaxParticles,
      mpmCellSize: this.mpmCellSize,
      fractureGrains: this.fractureGrains,
    };
  }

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
  public onSensorsUpdated: ((sensors: S.Sensor[]) => void) | null = null;
  private sensorsCpuBuffer = new ArrayBuffer(S.SIZEOF_Sensor * ENGINE.MAX_SENSORS);
  private sensorsDataView = new DataView(this.sensorsCpuBuffer);
  // Zrywalne więzy (distance/bending/area), które usunęło kompaktowanie, po objectId właściciela (idxA);
  // [0] — wszystkie. BreakSensor.removed: liczą się jako zerwane, inaczej odczyt sensora spada po kompaktowaniu.
  private removedBreakables = new Uint32Array(256);

  // Resolver pojedynczego query w locie (lupa/inspekcja). onQueriesProcessed rozwiązuje
  // go wynikiem mpm_result/xpbd_result. Tylko jedno query naraz (chroni isQuerying/activeQueriesCount).
  private queryResolve: ((r: S.Query | null) => void) | null = null;

  /** Zwarty podział constraint_order na [0..mainConstraintCount) zwykłych dynamicznych więzów
   * i [mainConstraintCount..+anchorConstraintCount) kotwic (bez statycznych krawędzi terenu). */
  private mainConstraintCount = 0;
  private anchorConstraintCount = 0;
  /** Kolejka przebudowy constraint_order: wiele add/removeConstraint w jednym kroku robi jeden upload. */
  private constraintOrderDirty = false;
  private constraintOrderScratch = new Uint32Array(ENGINE.MAX_CONSTRAINTS);

  /** Zapytanie (lupa, telemetria) w locie — współdzieli tor odczytu, więc drugie czeka. */
  public get isQuerying(): boolean {
    return this.queryInFlight;
  }
  private queryInFlight = false;
  private queriesEnabled = true;
  private audioSignalsEnabled = false;
  public onAudioImpacts?: (impacts: S.PhysicsAudioImpact[]) => void;
  private readonly audioImpacts = new AudioImpacts();
  /** Zdarzenia spalania ponad pojemność pierścienia (combustionEvents). */
  public combustionOverflow = 0;
  /** Kawałki rozciętej siatki dostają osobne grupy kolizji (splitFragmentGroups) — inaczej przenikały się
   * nawzajem. Sprawdzane tylko w grupach, w których ścianki umarły — grupa złożona z kilku części z założenia
   * (np. chunki terenu) zostaje.
   * Ile jeszcze skanów sierot (co 15 klatek) sprawdza podział na kawałki. Po śmierci ścianek kilka: kawałki
   * połączone samym wierzchołkiem rozdziela dopiero rozszczepienie (co 16 klatek). Zrzut stoi krok, więc nie
   * robimy go stale. */
  private fragmentChecks = 0;
  /** Grupy kolizji z martwymi ściankami od ostatniego podziału (FaceDeath.group). */
  private fragmentCandidates = new Set<number>();
  public faceDeathOverflow = 0;
  private burnQueue: S.CombustionEvent[] = [];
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
  /** Stałe [0, 1, 1] (12 B) kopiowane na początek mpm_grid_tiles jako nagłówek dispatchWorkgroupsIndirect. */
  private mpmGridTilesInitBuffer!: GPUBuffer;
  /** Najnowszy odczytany raport obiektów (null przed pierwszym i po resecie). */
  public objectReport: ObjectReportSnapshot | null = null;
  public onObjectReport: ((report: ObjectReportSnapshot) => void) | null = null;
  /** Pierścienie odczytów kroku (od init). */
  private rings: StepRings | null = null;
  /** Ustawienia grup kolizji w xpbd_acc (od init). */
  private groups!: GroupMasks;
  /** Kanały sond kontaktu zarezerwowane do resetu (reserveContactGroups). */
  private contactChannels = new Set<number>();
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
  /** Rozdzielczość siatki MPM z ostatniego uploadu stanu (dispatch i czyszczenie gridu). */
  private mpmGridRes = 256;
  /** Używane komórki siatki kolizji (width × height z syncCollisionGrid): tyle czyści clear, skanuje
   * scanGridSnap i tyle bitów klucza sortuje radix. */
  private collisionGridCells = S.SimulationParamsDefaults.collisionGridWidth * S.SimulationParamsDefaults.collisionGridHeight;
  private collisionGridWarned = false;
  /** Siatki XPBD mają wpisy z poprzedniego podkroku: zerujemy raz, gdy licznik spada do zera. */
  private constraintGridDirty = false;
  private collisionGridDirty = false;

  /** Pole powietrza (wentylacja): konfiguracja (enabled, iterations… — AIR_DEFAULTS), węzły, porty, źródła
   * i odczyt. Liczy się raz na krok po podkrokach, gdy enabled. */
  public readonly air = new Air({
    gpu: () => ({ device: this.device, buffers: this.buffers, runtime: this.runtime }),
    mpmDomain: () => this.mpmDomain(),
    worldBounds: () => this.simulation.params.worldBounds,
    waterDensity: () => this.mpmDensity("water"),
    ambientTemp: () => this.simulation.params.mpmAmbientTemp,
    clearMpmGrid: (enc) => {
      enc.clearBuffer(this.buffers.mpmGridBuffer);
      this.mpmGridDirty = false;
    },
  });

  // === REAKTYWNE BUFORY ROBOCZE CPU ( scratchpady ) ===
  private simulationCpuBuffer = new ArrayBuffer(S.SIZEOF_Simulation);
  private simulationDataView = new DataView(this.simulationCpuBuffer);
  private simulationDirty = true;

  private stateCpuBuffer = new ArrayBuffer(S.SIZEOF_SimulationState);
  private stateDataView = new DataView(this.stateCpuBuffer);

  private queriesCpuBuffer = new ArrayBuffer(S.SIZEOF_Query * 4);
  private queriesDataView = new DataView(this.queriesCpuBuffer);
  private activeQueriesCount = 0;
  private queriesStagingBuffer!: GPUBuffer;

  public constructor() {
    this.params = this.simulation.params;
    Object.assign(this, S.api.PhysicsConfig.assert({}));
  }

  /** Konfiguracja CPU (PhysicsConfig) i pola powietrza z powrotem domyślna. Stanu świata nie rusza. */
  public resetConfig() {
    Object.assign(this, S.api.PhysicsConfig.assert({}));
    this.mpmMode = "full";
    this.mpmEveryN = 1;
    this.mpmMaxParticles = S.ENGINE.MPM_MAX_PARTICLES;
    this.air.resetConfig();
  }

  async init(
    device: GPUDevice,
    onProgress?: (done: number, total: number, endpoint: string) => void,
    options: S.PhysicsInitOptions = {},
  ) {
    this.device = device;
    this.queriesEnabled = options.enableQueries !== false;
    this.audioSignalsEnabled = options.enableAudioSignals === true;
    this.initStateBuffers();
    console.log("[PHYS] init: artifact runtime (compiling shaders)");
    onProgress?.(0, 1, "physics");
    // UWAGA mobile: artefakt kompiluje WSZYSTKIE programy, także processQueries*, które
    // stara ścieżka pomijała przy enableQueries:false (na części Adreno zabijały proces
    // GPU). Dispatchowane nadal nie są, ale pipeline powstaje. Jeśli to wróci, rozwiązaniem
    // jest osobny artefakt bez query zamiast warunku w runtime.
    this.runtime = await createPhysicsRuntime(device, {
      stateBuffer: this.iterationStateBuffers[0]!,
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
    const dev = this.device;
    this.rings = {
      audio: new ReadbackRing(dev, "audio_signals_staging", S.SIZEOF_AudioSignals, 2),
      sensors: new ReadbackRing(dev, "sensors_staging", S.SIZEOF_Sensor * ENGINE.MAX_SENSORS, 2),
      breaks: new ReadbackRing(dev, "constraint_breaks_staging", S.SIZEOF_ConstraintBreaks, 3),
      burns: new ReadbackRing(dev, "mpm_burns_staging", S.SIZEOF_MpmBurns, 3),
      faces: new ReadbackRing(dev, "face_deaths_staging", S.SIZEOF_FaceDeaths, 3),
      objects: new ReadbackRing(dev, "object_report_staging", S.SIZEOF_ObjectReports + CONTACTS_BYTES, 3),
    };
    this.groups = new GroupMasks(dev, this.buffers.xpbdAccBuffer);
    this.mpmGridTilesInitBuffer = dev.createBuffer({
      label: "mpm_grid_tiles_init",
      size: 12,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    dev.queue.writeBuffer(this.mpmGridTilesInitBuffer, 0, new Uint32Array([0, 1, 1]));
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
    this.rings?.audio.invalidate();
    this.audioImpacts.reset();
  }

  private initStateBuffers() {
    const make = (label: string) =>
      this.device.createBuffer({ label, size: S.SIZEOF_SimulationState, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    for (let i = 0; i < ENGINE.MAX_SOLVER_ITERATIONS; i++) {
      this.iterationStateBuffers.push(make(`simulation_state_iteration_${i}`));
      this.anchorStateBuffers.push(make(`simulation_state_anchors_${i}`));
    }
    this.mpmStateBuffer = make("simulation_state_mpm");
  }

  /** Kopia CPU więzu `idx` na GPU. */
  private writeConstraint(idx: number) {
    const raw = packRecords([this.constraints[idx]!], S.SIZEOF_Constraint, S.serializeConstraint);
    this.device.queue.writeBuffer(this.buffers.constraintsBuffer, idx * S.SIZEOF_Constraint, raw);
  }

  /** Kopia CPU cząstki `idx` na GPU. */
  private writeParticle(idx: number) {
    const raw = packRecords([this.particles[idx]!], S.SIZEOF_Particle, S.serializeParticle);
    this.device.queue.writeBuffer(this.buffers.particlesBuffer, idx * S.SIZEOF_Particle, raw);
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
    this.writeConstraint(idx);
  }

  /** DEBUG/testy: łamie constraint (broken=true, CPU+GPU) — deterministyczne wyzwalanie
   * toru fracture/vertex-split bez polegania na dynamice sceny (fracture-check.ts). */
  public debugBreakConstraint(idx: number) {
    if (!this.ready) return;
    const c = this.constraints[idx];
    if (!c || c.kind === "none" || !("broken" in c)) return;
    this.notifyXpbdWrite();
    c.broken = true;
    this.writeConstraint(idx);
  }

  /** Zwalnia slot constraintu (kind=none) na CPU i GPU; constraint_order przebuduje się przed krokiem.
   * Slot NIE jest kompaktowany ani reużywany — wystarcza dla krótkotrwałych anchorów
   * (grab), których przybywa wolno względem MAX_CONSTRAINTS; reset() czyści wszystko. */
  public removeConstraint(idx: number) {
    if (!this.ready) return;
    const c = this.constraints[idx];
    if (!c || c.kind === "none") return;
    this.notifyXpbdWrite();
    this.constraints[idx] = { kind: "none" } as S.Constraint;
    this.writeConstraint(idx);
    this.constraintOrderDirty = true;
    this.simulationDirty = true;
  }

  /** Czy więz ma choć jedną ruchomą cząstkę — statyczne krawędzie terenu służą tylko do kolizji i solver
   * więzów nic z nimi nie robi. */
  private constraintIsDynamic(c: S.Constraint): boolean {
    return constraintEnds(c).some((idx) => {
      const p = this.particles[idx];
      return !!p && !p.isStatic && p.mass > 0;
    });
  }

  /** Zwarty constraint_order: [zwykłe dynamiczne więzy, kotwice]. Pomija więzy czysto statyczne (np. krawędzie
   * terenu) — solver i tak zwraca w nich od razu. */
  private uploadConstraintOrder() {
    const order = this.constraintOrderScratch;
    let mainCount = 0;
    let anchorCount = 0;
    const len = this.constraints.length;
    for (let i = 0; i < len; i++) {
      const c = this.constraints[i];
      if (!c || c.kind === "none" || !this.constraintIsDynamic(c)) continue;
      if (c.kind === "anchor_constraint") anchorCount++;
      else order[mainCount++] = i;
    }
    if (anchorCount > 0) {
      let cur = mainCount;
      for (let i = 0; i < len; i++) {
        const c = this.constraints[i];
        if (c && c.kind === "anchor_constraint" && this.constraintIsDynamic(c)) order[cur++] = i;
      }
    }
    this.mainConstraintCount = mainCount;
    this.anchorConstraintCount = anchorCount;
    const total = mainCount + anchorCount;
    if (total > 0) this.device.queue.writeBuffer(this.buffers.constraintOrderBuffer, 0, order.subarray(0, total));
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

    this.uploadStepInputs(stepSubDt, isPaused);
    const probe = this.sandometer;
    const measure = probe !== null && !this.sandometerReading;
    if (measure) probe.beginFrame();
    // Z sondą każdy przebieg we własnym passie — inaczej widać tylko zbiorcze bloki dispatchy.
    const enc = probe ? dev.createCommandEncoder() : this.batchCompute(dev.createCommandEncoder());
    this.prepareStepBuffers(enc);
    const vertexSplitScheduled = !isPaused && this.encodeSimulation(enc, stepSubsteps, stepSubDt);
    const readbacks = this.encodeReadbacks(enc, isPaused);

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
    this.consumeReadbacks(readbacks, vertexSplitScheduled, isPaused);
  }

  private uploadStepInputs(stepSubDt: number, isPaused: boolean) {
    const dev = this.device;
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
  }

  private prepareStepBuffers(enc: GPUCommandEncoder) {
    if (this.collectSpatialStats) {
      enc.clearBuffer(this.buffers.spatialSortBuffer, P2G_STATS.offset, P2G_STATS.size);
    }

    if (this.meshTopologyDirty && !this.disableFractureMachinery) {
      enc.clearBuffer(this.buffers.meshTopologyBuffer);
      this.runCompute(enc, "buildMeshTopology");
      this.runCompute(enc, "attachMeshTopologyConstraints");
      this.runCompute(enc, "updateMeshBoundaries");
      this.faceComponentPhase = 0;
      this.meshTopologyDirty = false;
    }
  }

  /** Zwraca true, gdy po wysłaniu komend trzeba zsynchronizować alokator XPBD. */
  private encodeSimulation(enc: GPUCommandEncoder, substeps: number, subDt: number): boolean {
    this.frameCount++;
    this.uploadStatesAndParams(subDt, substeps);
    // Raport kontaktów grup zbiera cały krok (wszystkie substepy) — czyścimy go raz, tu.
    enc.clearBuffer(this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, CONTACTS_BYTES);
    // Strefy spin (silnik koła) potrzebują środka masy obiektu — przebieg tylko, gdy jakaś działa.
    const spinZones = this.simulation.forces.some((f) => f.kind === "force" && f.enabled && f.affectXpbd && f.field === "spin");
    const focus = this.activeFocus;
    const mpmEveryN = Math.max(1, Math.floor(this.mpmEveryN));
    const mpmState = this.mpmMode !== "full" || mpmEveryN > 1 ? this.mpmStateBuffer : undefined;
    let worldSubsteps = 0;
    let mpmTick = 0;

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
      else enc.copyBufferToBuffer(this.focusFrozenBuffers!.on, 0, this.buffers.simulationBuffer, FOCUS_FROZEN_OFFSET, 4);

      // xpbd_acc.forces MUSI być wyczyszczone PRZED solveMpmXpbdCollisions — inaczej reakcja
      // MPM→XPBD (zapisywana w solveMpmXpbdCollisions) jest kasowana zanim integrate ją przeczyta,
      // przez co XPBD wcinał się w MPM bez żadnego oporu. Teraz solveMpmXpbdCollisions i
      // applyZonesXpbd akumulują do świeżego bufora, a integrate czyta ich sumę (i zeruje).
      // Czyścimy na samym początku substepu, bo buildConstraintGrid pisze już dynamicCells.
      // Bez trwałych pól na końcu (groupTraction, collisionGhost, dropThrough, collisionFilter
      // i groupMpmCoupling z CPU, inside — resolvePenetrations pamięta między substepami, z których brył cząstka
      // właśnie wychodzi).
      enc.clearBuffer(this.buffers.xpbdAccBuffer, 0, XPBD_ACC_PERSISTENT_OFFSET);
      this.encodeConstraintGrid(enc);
      if (world && mpmTick++ % mpmEveryN === 0) this.encodeMpmStep(enc, mpmState);
      this.encodeIntegration(enc, spinZones, world);
      const fracture = world && !this.disableFractureMachinery;
      this.encodeConstraints(enc, fracture);
      this.encodeCollisions(enc);
      // Po kolizjach: więz łamliwej bryły przecięty cudzym brzegiem pęka (tearOnCrossing).
      if (fracture && this.tearOnCrossing && this.hasBreakableMeshConstraints) this.runCompute(enc, "tearCrossedConstraints");
      if (!world) enc.copyBufferToBuffer(this.focusFrozenBuffers!.off, 0, this.buffers.simulationBuffer, FOCUS_FROZEN_OFFSET, 4);
      // Kod gry na GPU (kontroler postaci): koniec podkroku, po kolizjach — xpbd_acc.substepContacts
      // ma kontakty właśnie tego podkroku, a zmiany prędkości (prevPos) i napędu stopy działają od
      // następnego integrate.
      if (this.onSubstep) this.onSubstep(enc, { substep: s, substeps, world, dt: subDt });
    }

    // Pole powietrza raz na krok: przewodność z siatki MPM ostatniego podkroku, potem SOR.
    if (this.air.enabled && worldSubsteps > 0) this.air.encode(enc, worldSubsteps * subDt);
    return this.encodeFracture(enc);
  }

  private encodeConstraintGrid(enc: GPUCommandEncoder) {
    if (this.constraintCount === 0) {
      if (this.constraintGridDirty) {
        this.runCompute(enc, "clearConstraintGrid");
        this.constraintGridDirty = false;
      }
      return;
    }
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
    this.constraintGridDirty = true;
  }

  private encodeMpmStep(enc: GPUCommandEncoder, stateBuf?: GPUBuffer) {
    if (this.mpmMode === "ballistic") {
      if (this.mpmGridDirty) {
        enc.clearBuffer(this.buffers.mpmGridBuffer);
        this.mpmGridDirty = false;
      }
      if (this.mpmParticleCount > 0) {
        this.runComputeWithState(enc, "applyZonesMpm", stateBuf);
        this.runComputeWithState(enc, "mpmBallistic", stateBuf);
        this.runComputeWithState(enc, "solveMpmXpbdCollisionsLite", stateBuf);
      }
      return;
    }

    const needsMpmGrid = this.mpmParticleCount > 0 || this.air.enabled || this.simulation.transferCount > 0 || this.collectSpatialStats;
    if (needsMpmGrid) {
      this.runComputeWithState(enc, "buildMpmSortKeys", stateBuf);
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
      // Zerujemy licznik kafli i 512 B bitmaski seen, potem wpisujemy (0, 1, 1) dla dispatchWorkgroupsIndirect.
      enc.clearBuffer(this.buffers.mpmGridTilesBuffer, 0, S.LAYOUT.MpmGridTiles.tiles.offset);
      enc.copyBufferToBuffer(this.mpmGridTilesInitBuffer, 0, this.buffers.mpmGridTilesBuffer, 0, 12);
      this.runComputeWithState(enc, "finalizeMpmSortRanges", stateBuf);
      // Lista niepustych komórek służy tylko diagnostyce (readMpmActiveCells) — żaden przebieg
      // jej nie czyta, a jedna grupa robocza skanująca całą siatkę kosztowała ~0.5 ms na substep.
      if (this.collectSpatialStats) this.runComputeWithState(enc, "compactMpmActiveCells", stateBuf);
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

      this.runComputeWithState(enc, "mpmP2g", stateBuf);
      this.runComputeIndirect(enc, "mpmGridSolve", this.runtime.engine.resource("mpm_grid_tiles"), stateBuf);
      this.runComputeWithState(enc, "mpmG2p", stateBuf);
      if (this.mpmMode === "full") {
        this.runComputeWithState(enc, "mpmReactions", stateBuf);
        if (this.simulation.params.mpmDeclumpSpacing > 0) this.runComputeWithState(enc, "mpmDeclump", stateBuf);
        this.runComputeWithState(enc, "solveMpmXpbdCollisions", stateBuf);
      } else {
        this.runComputeWithState(enc, "solveMpmXpbdCollisionsLite", stateBuf);
      }
      // Pompy: budżet, zatkany wylot (siatka po P2G tego podkroku) i mapa komórek wlotów.
      if (this.simulation.transferCount > 0) this.runComputeWithState(enc, "prepareTransfers", stateBuf);
      this.runComputeWithState(enc, "applyZonesMpm", stateBuf);
      this.mpmGridDirty = true;
    } else if (this.mpmGridDirty) {
      // Po zakończeniu pracy wyzeruj siatkę raz, w tym trwałe pola wyłączonego powietrza.
      enc.clearBuffer(this.buffers.mpmGridBuffer);
      this.mpmGridDirty = false;
    }
  }

  private encodeIntegration(enc: GPUCommandEncoder, spinZones: boolean, world: boolean) {
    if (this.particleCount === 0) return;
    // Środek masy i prędkość brył pod polem spin (applyZonesXpbd czyta je w tym substepie).
    if (spinZones) this.runCompute(enc, "accumulateGroupMotion");
    // applyZonesXpbd MUSI być PRZED integrate — akumuluje siły do xpbd_acc, które integrate
    // czyta (i zeruje przez atomicExchange). Wcześniej było po integrate → siła zawsze
    // czyszczona zanim integrate ją zobaczył (grawitacja/force zones nie działały).
    this.runCompute(enc, "applyZonesXpbd");
    // Wszystkie żywe więzy XPBD rozprowadzają ciepło do tego samego akumulatora co kontakt
    // MPM↔XPBD. integrate stosuje sumę zmian temperatury jednocześnie, bez race condition.
    if (world && this.constraintCount > 0) this.runCompute(enc, "solveXpbdHeatConduction");
    this.runCompute(enc, "integrate");
  }

  private clearConstraintDeltas(enc: GPUCommandEncoder) {
    const forcesBytes = S.SIZEOF_AtomicVec2i * S.ENGINE.MAX_PARTICLES;
    const deltasBytes = S.SIZEOF_AtomicVec2i * S.ENGINE.MAX_PARTICLES;
    enc.clearBuffer(this.buffers.xpbdAccBuffer, forcesBytes, deltasBytes);
  }

  private encodeConstraints(enc: GPUCommandEncoder, fracture: boolean) {
    if (this.particleCount === 0 || this.constraintCount === 0) return;
    // Stopień wierzchołka (ile żywych więzów dotyka cząstki) → xpbd_acc.deltas, ZANIM solve
    // zacznie. Pozwala solveConstraints wyciąć danglery (degree<=1). deltas jest wolne w fazie
    // constraintów; kolizyjna pętla poniżej i tak czyści je u siebie przed swoim użyciem.
    this.clearConstraintDeltas(enc);
    // countConstraintRefs MUSI zostać (reset λ per substep) — reszta to fracture.
    if (fracture) this.runCompute(enc, "clearStructuralDegree");
    this.runCompute(enc, "countConstraintRefs");
    if (fracture) {
      this.runCompute(enc, "snapshotStructuralDegree");
      this.runCompute(enc, "peelDanglingMeshConstraints");
    }

    // Jeden pass dla wszystkich iteracji: kolejny dispatch widzi zapisy poprzedniego,
    // a osobny pass na iterację kosztuje bariery.
    this.encodeSolverPass(enc);
    if (this.hasBreakableMeshConstraints && fracture) {
      this.runCompute(enc, "markDeadFaces");
      this.runCompute(enc, "updateMeshBoundaries");
    }
  }

  private encodeCollisions(enc: GPUCommandEncoder) {
    if (this.particleCount === 0) {
      if (this.collisionGridDirty) {
        this.runCompute(enc, "clearGrid");
        this.collisionGridDirty = false;
      }
      return;
    }
    for (let it = 0; it < this.params.collisionIterations; it++) {
      if (this.constraintCount > 0 || this.queriesEnabled) {
        enc.copyBufferToBuffer(
          this.buffers.particlesBuffer,
          0,
          this.buffers.particlesSnapBuffer,
          0,
          Math.max(1, this.particleCount) * S.SIZEOF_Particle,
        );

        this.clearConstraintDeltas(enc);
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
        this.collisionGridDirty = true;
        if (this.constraintCount > 0) {
          // Raz na substep: skan krawędzi per cząstka jest drogi, a maska wyjścia z brył i limit
          // prędkości wyjścia i tak działają na cały substep (kolejne iteracje czytają maskę).
          if (it === 0) {
            this.runCompute(enc, "accumulateGroupCentroids");
            this.runCompute(enc, "resolvePenetrations");
          }
          this.runCompute(enc, "solveMeshCollisions");
          this.runCompute(enc, "applyMeshDeltas");
        }
      }
      if (this.simulation.colliderCount > 0) this.runCompute(enc, "solveColliders");
    }
  }

  private encodeFracture(enc: GPUCommandEncoder): boolean {
    let vertexSplitScheduled = false;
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
    return vertexSplitScheduled;
  }

  private encodeReadbacks(enc: GPUCommandEncoder, isPaused: boolean) {
    const rings = this.rings!;
    const b = this.buffers;
    // Raport obiektów z finalnych pozycji kroku; kontakty kopiujemy razem (zbierały cały krok).
    const objects = this.objectReports && !isPaused ? rings.objects.acquire() : undefined;
    if (objects) {
      enc.clearBuffer(b.objectReportBuffer);
      this.encodeObjectReport(enc);
      enc.copyBufferToBuffer(b.objectReportBuffer, 0, objects.buffer, 0, S.SIZEOF_ObjectReports);
      enc.copyBufferToBuffer(b.xpbdAccBuffer, CONTACTS_OFFSET, objects.buffer, S.SIZEOF_ObjectReports, CONTACTS_BYTES);
    }

    // Sensory liczą się po całym kroku (finalne pozycje); odczyt co trzecią klatkę, jak audio.
    const sensorCount = this.sensors.length;
    if (!isPaused && sensorCount > 0) this.runCompute(enc, "processSensors");
    const sensors = !isPaused && sensorCount > 0 && this.frameCount % 3 === 0 ? rings.sensors.acquire() : undefined;
    if (sensors) enc.copyBufferToBuffer(b.sensorsBuffer, 0, sensors.buffer, 0, sensorCount * S.SIZEOF_Sensor);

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
      this.queryInFlight = true;
    }

    const audio = this.audioSignalsEnabled && !isPaused && this.frameCount % 3 === 0 ? rings.audio.acquire() : undefined;
    if (audio) {
      enc.copyBufferToBuffer(b.audioSignalsBuffer, 0, audio.buffer, 0, S.SIZEOF_AudioSignals);
      // AudioSignals jest auto-sortowane: cursor jest ostatnim u32. Copy jest przed clear,
      // więc staging dostaje pełny batch, a kolejne klatki rezerwują sloty od zera.
      enc.clearBuffer(b.audioSignalsBuffer, S.SIZEOF_AudioSignals - 4, 4);
    }

    // Zerwane więzy z tego kroku: kopia przed wyczyszczeniem (kolejna klatka liczy od zera). Bez
    // wolnego slotu pierścień zbiera dalej i trafi do następnej kopii.
    const breaks = this.constraintBreakEvents && !isPaused ? rings.breaks.acquire() : undefined;
    if (breaks) {
      enc.copyBufferToBuffer(b.constraintBreaksBuffer, 0, breaks.buffer, 0, S.SIZEOF_ConstraintBreaks);
      enc.clearBuffer(b.constraintBreaksBuffer, 0, S.SIZEOF_ConstraintBreaks);
    }

    // Spalania z tego kroku — jak zerwane więzy. Ten sam pierścień niesie odparowaną solankę: kiedy z cząstki
    // solanki zostaje więcej niż jedno ziarno (mpmBrineGrains), czytamy go też bez combustionEvents.
    const readBurns = (this.combustionEvents || this.simulation.params.mpmBrineGrains > 1) && !isPaused;
    const burns = readBurns ? rings.burns.acquire() : undefined;
    if (burns) {
      enc.copyBufferToBuffer(b.spatialsBuffer, BURNS_OFFSET, burns.buffer, 0, S.SIZEOF_MpmBurns);
      enc.clearBuffer(b.spatialsBuffer, BURNS_OFFSET, S.SIZEOF_MpmBurns);
    }

    // Martwe ścianki z tego kroku — jak zerwane więzy. Bez wolnego slotu pierścień zbiera dalej.
    let faces: ReadbackSlot | undefined;
    if (this.hasBreakableMeshConstraints && !this.disableFractureMachinery && !isPaused) {
      faces = this.fractureGrains ? rings.faces.acquire() : undefined;
      if (faces) enc.copyBufferToBuffer(b.faceDeathsBuffer, 0, faces.buffer, 0, S.SIZEOF_FaceDeaths);
      // Bez fractureGrains pierścień tylko czyścimy — po włączeniu nie wysypie starych ścianek.
      if (faces || !this.fractureGrains) enc.clearBuffer(b.faceDeathsBuffer, 0, S.SIZEOF_FaceDeaths);
    }
    return { faces, audio, breaks, burns, objects, sensors, sensorCount };
  }

  /** Po submit: odczyty z pierścieni (asynchronicznie), sync alokatora, skan sierot i zapytania. */
  private consumeReadbacks(
    readbacks: ReturnType<Physics["encodeReadbacks"]>,
    vertexSplitScheduled: boolean,
    isPaused: boolean,
  ) {
    const rings = this.rings!;
    const { faces, audio, breaks, burns, objects, sensors, sensorCount } = readbacks;
    if (faces) void rings.faces.take(faces).then((raw) => raw && this.ingestFaceDeaths(raw));
    if (audio) void rings.audio.take(audio).then((raw) => {
      if (!raw) return;
      const impacts = this.audioImpacts.decode(raw, this.frameCount, this);
      if (impacts.length > 0) this.onAudioImpacts?.(impacts);
    });
    if (breaks) void rings.breaks.take(breaks).then((raw) => raw && this.breakQueue.push(...ingestBreaks(raw, this.constraints)));
    if (burns) {
      void rings.burns.take(burns).then((raw) => {
        if (!raw) return;
        const events = this.ingestBurns(raw);
        if (this.combustionEvents) this.burnQueue.push(...events);
      });
    }
    if (objects) {
      const frame = this.frameCount;
      void rings.objects.take(objects).then((raw) => {
        // Starszy krok niż już podany (mapAsync kończą się w kolejności, ale strzeżemy się i tak).
        if (!raw || (this.objectReport && frame <= this.objectReport.frame)) return;
        this.objectReport = new ObjectReportSnapshot(frame, new Uint32Array(raw));
        this.onObjectReport?.(this.objectReport);
      });
    }
    if (sensors) {
      void rings.sensors.take(sensors, sensorCount * S.SIZEOF_Sensor).then((raw) => raw && this.ingestSensors(raw, sensorCount));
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
    const b = this.buffers;
    const words = await readStaged(this.device, S.SIZEOF_ObjectReports + CONTACTS_BYTES, "object_report_readback",
      (raw, staging) => {
        const enc = this.batchCompute(raw);
        enc.clearBuffer(b.objectReportBuffer);
        this.encodeObjectReport(enc);
        enc.copyBufferToBuffer(b.objectReportBuffer, 0, staging, 0, S.SIZEOF_ObjectReports);
        enc.copyBufferToBuffer(b.xpbdAccBuffer, CONTACTS_OFFSET, staging, S.SIZEOF_ObjectReports, CONTACTS_BYTES);
      },
      (raw) => new Uint32Array(raw.slice(0)));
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
  public readConstraintBreaks(): Promise<number[]> {
    const source = this.buffers.constraintBreaksBuffer;
    const size = S.SIZEOF_ConstraintBreaks;
    return readStaged(this.device, size, "constraint_breaks_readback", (enc, staging) => {
      enc.copyBufferToBuffer(source, 0, staging, 0, size);
      enc.clearBuffer(source, 0, size);
    }, (raw) => ingestBreaks(raw.slice(0), this.constraints));
  }

  private ingestBurns(raw: ArrayBuffer): S.CombustionEvent[] {
    const { events, brine, overflow } = decodeBurns(raw);
    this.combustionOverflow += overflow;
    if (brine.length > 0) this.brineGrains(brine);
    return events;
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
    const cap = this.effectiveMpmMaxParticles;
    if (out.length > 0 && cap > 0 && (this.mpmMode !== "full" || this.mpmParticleCount + out.length <= cap)) this.spawnMpm(out);
  }

  /** Ziarna MPM na trójkątach martwych ścianek z kopii pierścienia (fractureGrains). */
  private ingestFaceDeaths(raw: ArrayBuffer) {
    const snap = S.deserializeFaceDeaths(new DataView(raw), 0);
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
    const cap = this.effectiveMpmMaxParticles;
    if (grains.length > 0 && cap > 0 && (this.mpmMode !== "full" || this.mpmParticleCount + grains.length <= cap)) this.spawnMpm(grains);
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
  public takeCombustionEvents(): S.CombustionEvent[] {
    if (this.burnQueue.length === 0) return [];
    const out = this.burnQueue;
    this.burnQueue = [];
    return out;
  }

  /** Testy i narzędzia: od razu kopiuje, czyści i zwraca pierścień spalań (bez kolejki klatek). */
  public readCombustionEvents(): Promise<S.CombustionEvent[]> {
    const source = this.buffers.spatialsBuffer;
    const size = S.SIZEOF_MpmBurns;
    return readStaged(this.device, size, "mpm_burns_readback", (enc, staging) => {
      enc.copyBufferToBuffer(source, BURNS_OFFSET, staging, 0, size);
      enc.clearBuffer(source, BURNS_OFFSET, size);
    }, (raw) => this.ingestBurns(raw.slice(0)));
  }

  /** Pola diagnostyki sortowania (tylko z collectSpatialStats) jako słowa. */
  private readSpatialStats(span: S.LayoutSpan, label: string): Promise<Uint32Array> {
    return readWords(this.device, this.buffers.spatialSortBuffer, span.offset, span.size / Uint32Array.BYTES_PER_ELEMENT, label);
  }

  /** Opcjonalna diagnostyka ostatniego step(). Nie włącza liczników automatycznie,
   * żeby normalna symulacja nie płaciła za dodatkowe atomiki. */
  public async readP2gWorkgroupStats(): Promise<S.P2gWorkgroupStats> {
    if (!this.ready || !this.collectSpatialStats) return { total: 0, shared: 0, fallback: 0 };
    const v = await this.readSpatialStats(P2G_STATS, "p2g_workgroup_stats_readback");
    return { total: v[0]!, shared: v[1]!, fallback: v[2]! };
  }

  /** Liczba niepustych komórek bazowych po ostatnim sortowaniu MPM (tylko z collectSpatialStats). */
  public async readMpmActiveCellCount(): Promise<number> {
    if (!this.ready || !this.collectSpatialStats) return 0;
    return (await this.readSpatialStats(S.LAYOUT.SpatialSortWorkspace.mpmActiveCellCount, "mpm_active_cell_count_readback"))[0]!;
  }

  /** DEBUG/benchmark: uporządkowana lista niepustych komórek bazowych MPM (tylko z collectSpatialStats). */
  public async readMpmActiveCells(): Promise<number[]> {
    if (!this.ready || !this.collectSpatialStats) return [];
    const [count, cells] = await Promise.all([
      this.readMpmActiveCellCount(),
      this.readSpatialStats(S.LAYOUT.SpatialSortWorkspace.mpmActiveCells, "mpm_active_cells_readback"),
    ]);
    return Array.from(cells.subarray(0, Math.min(count, cells.length)));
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

  private uploadStatesAndParams(subDt: number, substeps: number) {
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
      mpmFlags: 0,
    };

    if (this.constraintOrderDirty) {
      this.constraintOrderDirty = false;
      this.uploadConstraintOrder();
    }
    // Bufor stanu k to iteracja k podkroku (phase = k, do ω Czebyszewa); constraint_order
    // podzielony na [dynamiczne bez kotwic, kotwice].
    for (let k = 0; k < this.jacobiIterations; k++) {
      state.phase = k;
      state.constraintOffset = 0;
      state.constraintCount = this.mainConstraintCount;
      S.serializeSimulationState(state, this.stateDataView, 0);
      dev.queue.writeBuffer(this.iterationStateBuffers[k]!, 0, this.stateCpuBuffer);
      state.phase = k | JACOBI_ANCHOR_PASS;
      state.constraintOffset = this.mainConstraintCount;
      state.constraintCount = this.anchorConstraintCount;
      S.serializeSimulationState(state, this.stateDataView, 0);
      dev.queue.writeBuffer(this.anchorStateBuffers[k]!, 0, this.stateCpuBuffer);
    }

    const mpmEveryN = Math.max(1, Math.floor(this.mpmEveryN));
    if (this.mpmMode !== "full" || mpmEveryN > 1) {
      const mpmRuns = Math.ceil(substeps / mpmEveryN);
      state.dt = (subDt * substeps) / mpmRuns;
      state.phase = 0;
      state.constraintOffset = 0;
      state.constraintCount = this.mainConstraintCount;
      state.mpmFlags = this.mpmMode === "full" ? 0 : MPM_FLAG_NO_XPBD_FEEDBACK;
      S.serializeSimulationState(state, this.stateDataView, 0);
      dev.queue.writeBuffer(this.mpmStateBuffer, 0, this.stateCpuBuffer);
    }
  }

  /** Iteracje Jacobiego w podkroku (po jednym buforze stanu na iterację; co najmniej jeden — bufor 0
   * to też stan pozostałych przebiegów). */
  private get jacobiIterations(): number {
    return Math.max(1, Math.min(this.params.constraintIterations, S.ENGINE.MAX_SOLVER_ITERATIONS));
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
      this.queryInFlight = false;
      this.onQueriesProcessed(results);
    } catch (err) {
      console.error("Błąd odczytu staging buffer:", err);
      if (staging.mapState === "mapped") staging.unmap();
      this.queryInFlight = false;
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
    if (!this.queriesEnabled || !this.ready || this.queryInFlight || this.activeQueriesCount > 0) {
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

  /** Solver więzów (Jacobi) zakodowany w jednym passie compute: na iterację zwykłe więzy jednym
   * dispatchem + applyJacobi per cząstka, potem tak samo kotwice. */
  private encodeSolverPass(enc: GPUCommandEncoder) {
    const program = this.runtime.programs.solveConstraints;
    const apply = this.runtime.programs.applyJacobi;
    if (!program || !apply) return;
    const mainCount = this.mainConstraintCount;
    const anchorCount = this.anchorConstraintCount;
    const particles = Math.max(1, Math.ceil(this.particleCount / WORKGROUP));
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        for (let it = 0; it < this.params.constraintIterations; it++) {
          const k = Math.min(it, this.jacobiIterations - 1);
          if (mainCount > 0) {
            const st = this.iterationStateBuffers[k]!;
            pass.run(program, { workgroups: [Math.ceil(mainCount / WORKGROUP)] }, { resources: { state_raw: st } });
            pass.run(apply, { workgroups: [particles] }, { resources: { state_raw: st } });
          }
          if (anchorCount > 0) {
            const st = this.anchorStateBuffers[k]!;
            pass.run(program, { workgroups: [Math.ceil(anchorCount / WORKGROUP)] }, { resources: { state_raw: st } });
            pass.run(apply, { workgroups: [particles] }, { resources: { state_raw: st } });
          }
        }
      },
      { label: "pass_solveConstraints" },
    );
  }

  private runCompute(enc: GPUCommandEncoder, entry: PhysicsProgramName) {
    this.runComputeWithState(enc, entry);
  }

  /** Dispatche zebrane przez enkoder z batchCompute, jeszcze niezakodowane. */
  private pendingRuns: {
    program: AnyComputeHandle;
    entry: string;
    workgroups?: number;
    indirectBuffer?: ReturnType<PhysicsRuntime["engine"]["resource"]>;
    state?: GPUBuffer;
  }[] = [];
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
          const dispatch = r.indirectBuffer
            ? { indirectBuffer: r.indirectBuffer }
            : { workgroups: [r.workgroups!] as [number] };
          pass.run(r.program, dispatch, r.state ? { resources: { state_raw: r.state } } : undefined);
        }
      },
      { label: `pass_${runs.map((r) => r.entry).join("+")}` },
    );
  }

  private runComputeIndirect(
    enc: GPUCommandEncoder,
    entry: PhysicsProgramName,
    indirectBuffer: ReturnType<PhysicsRuntime["engine"]["resource"]>,
    stateBuffer?: GPUBuffer,
  ) {
    const program = this.runtime.programs[entry];
    if (!program) return;
    if (this.batchedEncoders.has(enc)) {
      this.pendingRuns.push({ program, entry, indirectBuffer, ...(stateBuffer ? { state: stateBuffer } : {}) });
      return;
    }
    this.runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        pass.run(
          program,
          { indirectBuffer },
          stateBuffer ? { resources: { state_raw: stateBuffer } } : undefined,
        );
      },
      { label: `pass_${entry}` },
    );
  }

  private runComputeWithState(
    enc: GPUCommandEncoder,
    entry: PhysicsProgramName,
    stateBuffer?: GPUBuffer,
    workgroupsOverride?: number,
  ) {
    const program = this.runtime.programs[entry];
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
        // Sandblaster cachuje bind groupy po tożsamości bufora stanu, więc podmiana nic nie alokuje.
        pass.run(
          program,
          { workgroups: [workgroups] },
          stateBuffer ? { resources: { state_raw: stateBuffer } } : undefined,
        );
      },
      { label: `pass_${entry}` },
    );
  }

  private dispatchWorkgroupsFor(entry: PhysicsProgramName): number {
    const groups = (items: number) => Math.max(1, Math.ceil(items / WORKGROUP));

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
      case "solveMpmXpbdCollisionsLite":
      case "mpmDeclump":
      case "mpmErase":
      case "buildMpmSortKeys":
      case "finalizeMpmSortRanges":
      case "mpmP2g":
      case "mpmG2p":
      case "mpmReactions":
      case "mpmBallistic":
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
        return Math.max(1, this.sensors.length);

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
    if (!this.queriesEnabled || this.queryInFlight) return;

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
      if (copy.kind === "break_sensor") copy.removed = this.removedBreakables[copy.objectId] ?? 0;
      return copy;
    });
    this.rings?.sensors.invalidate();
    if (!this.ready) return;
    new Uint8Array(this.sensorsCpuBuffer).fill(0);
    for (let i = 0; i < this.sensors.length; i++) {
      S.serializeSensor(this.sensors[i]!, this.sensorsDataView, i * S.SIZEOF_Sensor);
    }
    // Cały bufor, nie tylko aktywne sloty: reszta ma być tagiem none.
    this.device.queue.writeBuffer(this.buffers.sensorsBuffer, 0, this.sensorsCpuBuffer);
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
    // Pola dopisane później (vel) dostają wartości domyślne: serializer czyta każde pole, a literał gry może go nie mieć.
    for (let i = 0; i < slots.length; i++) slots[i] = i < list.length ? { ...emptyCollider(), ...list[i]! } : emptyCollider();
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

  /** Sensory zerwań dostają liczby usuniętych więzów po kompaktowaniu (odczyty zostają); pisze tylko zmienione sloty. */
  private refreshBreakSensors() {
    for (let i = 0; i < this.sensors.length; i++) {
      const s = this.sensors[i]!;
      if (s.kind !== "break_sensor") continue;
      const removed = this.removedBreakables[s.objectId] ?? 0;
      if (s.removed === removed) continue;
      s.removed = removed;
      if (!this.ready) continue;
      const offset = i * S.SIZEOF_Sensor;
      S.serializeSensor(s, this.sensorsDataView, offset);
      this.device.queue.writeBuffer(this.buffers.sensorsBuffer, offset, this.sensorsCpuBuffer, offset, S.SIZEOF_Sensor);
    }
  }

  public resetSensors() {
    this.sensors = [];
    this.rings?.sensors.invalidate();
    if (!this.ready) return;
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.sensorsBuffer);
    this.device.queue.submit([enc.finish()]);
  }

  /** Odczyt sensorów do TYCH SAMYCH obiektów w this.sensors, potem onSensorsUpdated. */
  private ingestSensors(raw: ArrayBuffer, count: number) {
    // Zestaw wymieniony w locie (unieważnia też pierścień): odczyt jest o poprzednich sensorach.
    if (count !== this.sensors.length) return;
    const view = new DataView(raw);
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
    else {
      this.groups.reset(objectId);
      if (this.removedBreakables[objectId]) {
        this.removedBreakables[objectId] = 0;
        this.refreshBreakSensors();
      }
    }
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
    this.device.queue.writeBuffer(
      this.buffers.particlesBuffer,
      this.particleCount * S.SIZEOF_Particle,
      packRecords(activeParticles, S.SIZEOF_Particle, S.serializeParticle),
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
    // JEDEN bulk writeBuffer dla całego batcha. Setki małych writeBuffer w jednej klatce
    // powodowały na Adreno zacięcie przy spawnie i "rozklejone" meshe (sloty gubione przez driver).
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      this.constraintCount * S.SIZEOF_Constraint,
      packRecords(activeConstraints, S.SIZEOF_Constraint, S.serializeConstraint),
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
      this.device.queue.writeBuffer(
        this.buffers.meshFacesBuffer,
        this.meshFaceCount * S.SIZEOF_MeshFace,
        packRecords(activeFaces, S.SIZEOF_MeshFace, S.serializeMeshFace),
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
    this.device.queue.writeBuffer(
      this.buffers.constraintsBuffer,
      this.constraintCount * S.SIZEOF_Constraint,
      packRecords(activeConstraints, S.SIZEOF_Constraint, S.serializeConstraint),
    );

    this.constraints.push(...activeConstraints);
    this.constraintCount += activeConstraints.length;
    this.constraintOrderDirty = true;
    this.simulationDirty = true;
    this.syncXpbdAllocatorCounts();
  }

  /**
   * Włącza/wyłącza kolizje (kontakt punkt–odcinek i rozplątywanie) między dwiema grupami kolizji,
   * bez dotykania cząstek — np. przedmiot niesiony przez postać nie zderza się z nią. Grupa
   * domyślnie = objectId bryły.
   */
  public setGroupsCollide(groupA: number, groupB: number, collide: boolean) {
    if (this.ready) this.groups.setCollide(groupA, groupB, collide);
  }

  public groupsCollide(groupA: number, groupB: number): boolean {
    return !this.ready || this.groups.collides(groupA, groupB);
  }

  /**
   * Grupa-duch koliduje tylko z nieruchomymi cząstkami/krawędziami (teren) — przechodzi przez
   * ruchome bryły i płyn MPM, nie pchając ich (np. przedmiot niesiony przez postać). Rozplątywanie
   * też pomija takie pary. Niezależne od setGroupsCollide.
   */
  public setGroupGhost(group: number, ghost: boolean) {
    if (this.ready) this.groups.setGhost(group, ghost);
  }

  /**
   * Grupa przelatuje przez półki (Collider.oneWay) w obie strony — np. postać schodzi z półki
   * w dół. Półka i tak nie łapie bryły, której spód jest już pod jej wierzchem, więc wystarczy
   * włączyć to na chwilę, aż bryła zacznie spadać. Zwykłe kolidery i krawędzie bez zmian.
   */
  public setGroupDropThrough(group: number, drop: boolean) {
    if (this.ready) this.groups.setDropThrough(group, drop);
  }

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
   * Gra czyta to z raportem obiektów (ObjectReportSnapshot.contacts) albo readContactReport, zamiast zgadywać
   * kontakt sondami geometrii. Tylko dla włączonych grup — atomiki dla każdej bryły byłyby drogie.
   */
  public setGroupContactReport(group: number, on: boolean) {
    if (this.ready) this.groups.setContactReport(group, on);
  }

  /** Odczyt raportu kontaktów ostatniego kroku (wszystkie grupy; decodeGroupContacts) — do testów
   * i gier bez własnego lustra. */
  public readContactReport(): Promise<Uint32Array> {
    return readWords(this.device, this.buffers.xpbdAccBuffer, CONTACTS_OFFSET, CONTACTS_BYTES / 4, "contact_report_readback");
  }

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
  public setGroupTraction(group: number, traction: GroupTraction | null) {
    if (this.ready) this.groups.setTraction(group, traction);
  }

  /**
   * Ile reakcji MPM wraca do bryły grupy, osobno od płynu (z gazem) i od sypkiego: 1 = pełna
   * (domyślnie), 0 = żadna. MPM dalej widzi bryłę jako ścianę — wypiera je, chlapie, sypkie się
   * o nią opiera — ale siła nie wraca. Siatka MPM trzyma płyn komórkę od krawędzi ciała, więc wypór
   * jest zawyżony (bryła wypiera wodę z większego obrysu), a pod ciałem leżącym na dnie wody nie ma
   * wcale — słup wody dociska je do dna. Postać gry może z płynem nie wymieniać sił (pływanie liczy
   * sama), a na sypkim dalej stać. null przywraca pełną reakcję.
   */
  public setGroupMpmCoupling(group: number, coupling: GroupMpmCoupling | null) {
    if (this.ready) this.groups.setMpmCoupling(group, coupling);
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
    this.writeParticle(index);
  }

  public setParticleRopeEndpointAttached(index: number, attached: boolean) {
    if (!this.ready) return;
    const particle = this.particles[index];
    if (!particle) return;
    this.notifyXpbdWrite();
    particle.topoIndex = [particle.topoIndex[0], attached ? 1 : 0];
    this.writeParticle(index);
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

    const maxParticles = this.effectiveMpmMaxParticles;
    if (maxParticles === 0) return;
    // Gdy batch jest większy od całego limitu, zachowujemy jego najnowszą część.
    const batch =
      activeMpm.length > maxParticles
        ? activeMpm.slice(activeMpm.length - maxParticles)
        : activeMpm;

    const staging = new ArrayBuffer(batch.length * S.SIZEOF_MpmParticle);
    const view = new DataView(staging);
    for (let i = 0; i < batch.length; i++) {
      S.serializeMpmParticle(batch[i], view, i * S.SIZEOF_MpmParticle);
    }
    const slots = this.takeMpmSlots(batch.length, maxParticles);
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
   * limicie bez znanych martwych nadpisuje po kolei (najstarsze). */
  private takeMpmSlots(n: number, maxParticles: number): number[] {
    const slots: number[] = [];
    while (slots.length < n && this.mpmFreeSlots.length > 0) {
      const s = this.mpmFreeSlots.pop()!;
      if (s < maxParticles) slots.push(s);
    }
    while (slots.length < n && this.mpmParticleCount < maxParticles) slots.push(this.mpmParticleCount++);
    if (this.mpmWriteCursor >= maxParticles) this.mpmWriteCursor = 0;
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
        // Ścianki umarły albo wierzchołki się rozszczepiły — siatka mogła się rozpaść na kawałki.
        const regroup = this.fragmentChecks > 0;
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
      const cap = this.effectiveMpmMaxParticles;
      if (this.mpmMode === "full" && cap > 0 && this.mpmParticleCount + spawned.length > cap) return false;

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

      // Zrywalne więzy, które odchodzą, liczą się odtąd dla sensorów zerwań jako zerwane.
      for (let i = 0; i < gpuConstraints.length; i++) {
        const c = gpuConstraints[i]!;
        if (constraintRemap[i]! >= 0) continue;
        if (c.kind !== "distance_constraint" && c.kind !== "bending_constraint" && c.kind !== "area_constraint") continue;
        this.removedBreakables[0]++;
        const id = gpuParticles[c.idxA]?.objectId ?? 0;
        if (id > 0) this.removedBreakables[id]++;
      }
      this.refreshBreakSensors();

      this.replaceXpbdBuffers(particles, constraints, meshFaces);

      this.particles = particles;
      this.particleCount = particles.length;
      this.constraints = constraints;
      this.constraintCount = constraints.length;
      this.uploadConstraintOrder();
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
      // Indeksy sprzed kompaktowania nic już nie znaczą: odczyty alokatora i zerwań w locie idą do
      // kosza, a host dostaje mapę stary → nowy, żeby przepiąć trzymane indeksy.
      this.newXpbdLayout();
      // Zdarzenia zerwań: kolejka na nowe indeksy, pierścień na GPU (stare indeksy) od zera.
      this.breakQueue = this.breakQueue.map((i) => constraintRemap[i] ?? -1).filter((i) => i >= 0);
      this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
      for (const [from, to] of fragments) this.groups.copy(from, to);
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
   * i zwraca pary [stara, nowa] grupa — ustawienia grupy przechodzą potem na nową (GroupMasks.copy). Cząstki bez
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

  /** Nowy układ indeksów XPBD (reset, kompaktowanie, import): odczyty alokatora i zerwań w locie opisują
   * poprzedni i idą do kosza. */
  private newXpbdLayout() {
    this.xpbdLayoutEpoch++;
    this.rings?.breaks.invalidate();
  }

  /** Bufory cząstek, więzów i ścianek W MIEJSCU (renderer trzyma na nich bind-groupy): wyczyszczone
   * i zapisane od indeksu 0 podanymi listami. */
  private replaceXpbdBuffers(particles: readonly S.Particle[], constraints: readonly S.Constraint[], faces: readonly S.MeshFace[]) {
    const b = this.buffers;
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(b.particlesBuffer);
    enc.clearBuffer(b.constraintsBuffer);
    enc.clearBuffer(b.meshFacesBuffer);
    this.device.queue.submit([enc.finish()]);
    const q = this.device.queue;
    if (particles.length > 0) q.writeBuffer(b.particlesBuffer, 0, packRecords(particles, S.SIZEOF_Particle, S.serializeParticle));
    if (constraints.length > 0) q.writeBuffer(b.constraintsBuffer, 0, packRecords(constraints, S.SIZEOF_Constraint, S.serializeConstraint));
    if (faces.length > 0) q.writeBuffer(b.meshFacesBuffer, 0, packRecords(faces, S.SIZEOF_MeshFace, S.serializeMeshFace));
  }

  public async readParticlesBack(count = this.particleCount): Promise<S.Particle[]> {
    return readRecords(this.device, this.buffers.particlesBuffer, count, S.SIZEOF_Particle,
      "particles_staging_readback", S.deserializeParticle);
  }

  /** Snapshot stopnia structural distance (skan sierot); bity 31=line/rope, 30=anchor. */
  private async readStructuralDegreesBack(count = this.particleCount): Promise<Uint32Array> {
    return readWords(this.device, this.buffers.structuralDegreeSnapshotBuffer, 0, count, "structural_degree_staging");
  }

  /** Flagi „żywa" ścian z topologii (markDeadFaces). Bez maszynerii pękania topologia się nie
   * buduje (bufor wyzerowany przy resecie i imporcie) i ściany nie umierają — wszystkie żywe. */
  private async readMeshFaceAliveBack(count = this.meshFaceCount): Promise<Uint32Array> {
    if (count === 0) return new Uint32Array();
    if (this.disableFractureMachinery) return new Uint32Array(count).fill(1);
    return readWords(this.device, this.buffers.meshTopologyBuffer, FACE_ALIVE_OFFSET, count, "mesh_face_alive_staging");
  }

  public async readXpbdAllocatorBack(): Promise<S.XpbdAllocator> {
    return readBuffer(this.device, this.buffers.xpbdAllocBuffer, 0, S.SIZEOF_XpbdAllocator,
      "xpbd_allocator_staging", raw => S.deserializeXpbdAllocator(new DataView(raw), 0));
  }

  /** Odczyt licznika po rozszczepieniu. Rozszczepienie zaplanowane w trakcie odczytu (nie widzi go) — kolejny
   * odczyt zaraz po nim; dawniej przepadało i CPU dowiadywało się o jego cząstkach dopiero przy skanie sierot. */
  private syncGpuAllocatedParticleCount() {
    if (this.splitAllocatorReadbackPending) return;
    this.splitAllocatorReadbackPending = true;
    const layoutEpoch = this.xpbdLayoutEpoch;
    const seq = this.splitSeq;
    void this.readXpbdAllocatorBack()
      .then(async (alloc) => {
        // Inna epoka (reset, kompaktowanie, import): układ przepisany z CPU, liczniki CPU już prawdziwe.
        if (this.applyAllocatorReadback(alloc, layoutEpoch)) await this.readSplitParticlesBack(layoutEpoch);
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
   * Kopie z rozszczepienia wierzchołków do kopii CPU (`particles`): GPU dopisuje je za licznikiem, CPU zna je dopiero
   * z odczytu alokatora. Bez tego tablica zostawała krótsza niż `particleCount`, następny spawn dopisywał się w niej
   * za nisko, a `writeParticle` (np. setParticleCollisionGroup) wysyłał na GPU cudzą cząstkę. Wołane przed
   * podniesieniem `splitSeqKnown`, więc spawn z force: false czeka i na ten odczyt.
   */
  private async readSplitParticlesBack(layoutEpoch: number) {
    const start = this.particles.length;
    const count = this.particleCount - start;
    if (count <= 0) return;
    const copies = await readBuffer(this.device, this.buffers.particlesBuffer, start * S.SIZEOF_Particle,
      count * S.SIZEOF_Particle, "split_particles_readback", (raw) => {
        const view = new DataView(raw);
        return Array.from({ length: count }, (_, k) => S.deserializeParticle(view, k * S.SIZEOF_Particle));
      });
    // Reset albo kompaktowanie w trakcie odczytu przepisały tablicę; spawn z force w tym oknie już ją wydłużył.
    if (layoutEpoch !== this.xpbdLayoutEpoch || this.particles.length !== start) return;
    this.particles.push(...copies);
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
    return readRecords(this.device, this.buffers.meshFacesBuffer, count, S.SIZEOF_MeshFace,
      "mesh_faces_staging", S.deserializeMeshFace);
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
    return readRecords(this.device, this.buffers.constraintsBuffer, count, S.SIZEOF_Constraint,
      "constraints_staging_readback", S.deserializeConstraint);
  }

  public async readMpmParticlesBack(): Promise<S.MpmParticle[]> {
    // Liczba z chwili zlecenia kopii: spawnMpm w trakcie mapAsync (emiter w grze) podnosi
    // mpmParticleCount ponad rozmiar stagingu.
    const count = this.mpmParticleCount;
    if (count === 0) return [];
    const serial = this.mpmSpawnSerial;
    return readBuffer(this.device, this.buffers.mpmParticlesBuffer, 0, count * S.SIZEOF_MpmParticle,
      "mpm_staging_readback", raw => {
        const view = new DataView(raw);
        const list: S.MpmParticle[] = [];
        const free: number[] = [];
        for (let i = 0; i < count; i++) {
          const q = S.deserializeMpmParticle(view, i * S.SIZEOF_MpmParticle);
          list.push(q);
          if (q.mass <= 0 && this.mpmSlotSerial[i]! <= serial) free.push(i);
        }
        if (serial >= this.mpmFreeSerial) {
          this.mpmFreeSlots = free;
          this.mpmFreeSerial = serial;
        }
        return list;
      });
  }

  // ---------------------------------------------------------------------------------------------
  // Zapis i wczytanie stanu (save/load gry)
  // ---------------------------------------------------------------------------------------------

  /**
   * Stan XPBD z GPU (jak kompaktowanie: krok wstrzymany na czas odczytu). null, gdy trwa
   * kompaktowanie albo inny eksport. Host nie powinien w tym czasie pisać do XPBD (spawn, więzy).
   */
  public async exportXpbd(): Promise<S.XpbdSnapshot | null> {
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
      return snapshotXpbd(particles, constraints, faces, faceAlive, {
        groups: this.groups.snapshot(),
        breakable: this.hasBreakableMeshConstraints,
        nextObjectId: this.nextObjectId,
        removedBreakables: this.removedBreakables.some((n) => n > 0) ? Array.from(this.removedBreakables) : [],
        maxParticleRadius: this.simulation.params.maxParticleRadius,
      });
    } finally {
      this.endXpbdConversion(conversion);
    }
  }

  /**
   * Wczytuje stan XPBD z exportXpbd: zastępuje wszystkie cząstki, więzy i ścianki (te same indeksy),
   * tabele grup i flagi. Pochodne (kolory więzów, topologia, siatki) liczone od nowa. Strefy, kolidery,
   * sensory i MPM zostają — to osobny stan (ECS hosta, importMpm).
   */
  public importXpbd(snap: S.XpbdSnapshot) {
    if (!this.ready) throw new Error("importXpbd: physics not ready");
    if (this.xpbdConversionInProgress) throw new Error("importXpbd: compaction or export in progress");
    const { particles, constraints, faces } = restoreXpbd(snap);
    const n = particles.length;

    // Raport obiektów w locie opisuje świat sprzed wczytania.
    this.rings?.objects.invalidate();
    this.objectReport = null;

    // Pochodne bufory od zera. xpbdAcc w całości — trwałe maski wgrywa groups.restore, a pamięć
    // `inside` (indeksowana cząstkami) nie może przejść ze starego świata.
    const b = this.buffers;
    const enc = this.device.createCommandEncoder();
    for (const buf of [b.meshTopologyBuffer, b.structuralDegreeBuffer, b.structuralDegreeSnapshotBuffer, b.particlesSnapBuffer, b.xpbdAccBuffer]) {
      enc.clearBuffer(buf);
    }
    this.device.queue.submit([enc.finish()]);
    this.replaceXpbdBuffers(particles, constraints, faces);
    this.groups.restore(snap.groups);

    this.particles = particles;
    this.particleCount = n;
    this.constraints = constraints;
    this.constraintCount = constraints.length;
    this.uploadConstraintOrder();
    this.meshFaces = faces;
    this.meshFaceCount = faces.length;
    this.meshTopologyDirty = true;
    this.faceComponentPhase = 0;
    this.splitAllocatorReadbackPending = false;
    this.splitSeqKnown = this.splitSeq;
    this.hasBreakableMeshConstraints = !!snap.breakable;
    this.nextObjectId = snap.nextObjectId ?? 1;
    this.removedBreakables.fill(0);
    (snap.removedBreakables ?? []).slice(0, 256).forEach((n, id) => (this.removedBreakables[id] = n));
    this.refreshBreakSensors();
    const maxR = particles.reduce((m, q) => (q.mass > 0 ? Math.max(m, q.radius) : m), 0);
    this.simulation.params.maxParticleRadius = Math.max(snap.maxParticleRadius ?? 0, maxR, S.SimulationParamsDefaults.maxParticleRadius);
    this.simulation.xpbd_particles = n;
    this.simulationDirty = true;
    this.syncXpbdAllocatorCounts();
    // Odczyty w locie (alokator, zerwania, sieroty) opisują stary świat.
    this.newXpbdLayout();
    this.xpbdCpuWrites++;
    this.orphanScanEpoch++;
    this.breakQueue = [];
    this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
  }

  /** Żywe cząstki MPM (masa > 0) do zapisu. */
  public async exportMpm(): Promise<S.MpmSnapshot> {
    return snapshotMpm(await this.readMpmParticlesBack());
  }

  /** Zastępuje wszystkie cząstki MPM zapisanymi (upakowane od slotu 0). */
  public importMpm(snap: S.MpmSnapshot) {
    if (!this.ready) throw new Error("importMpm: physics not ready");
    const enc = this.device.createCommandEncoder();
    enc.clearBuffer(this.buffers.mpmParticlesBuffer);
    this.device.queue.submit([enc.finish()]);
    this.clearMpmSlots();
    this.spawnMpm(restoreMpm(snap));
  }

  public reset() {
    const none = { kind: "none" } as S.none;
    // Odczyty alokatora i zerwań w locie opisują świat sprzed resetu — nie mogą przywrócić jego liczników.
    this.newXpbdLayout();
    // Kompaktowanie starego świata w locie odrzuci swój zrzut (epoka), ale nie może wstrzymywać kroków nowego.
    this.xpbdConversionToken++;
    this.xpbdConversionInProgress = false;
    this.breakQueue = [];
    this.device.queue.writeBuffer(this.buffers.constraintBreaksBuffer, 0, new Uint8Array(S.SIZEOF_ConstraintBreaks));
    this.rings?.burns.invalidate();
    this.burnQueue = [];
    this.rings?.faces.invalidate();
    this.fragmentChecks = 0;
    this.fragmentCandidates = new Set();
    this.device.queue.writeBuffer(this.buffers.faceDeathsBuffer, 0, new Uint8Array(S.SIZEOF_FaceDeaths));
    this.rings?.objects.invalidate();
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
    this.removedBreakables.fill(0);
    this.sensors = [];
    this.rings?.sensors.invalidate();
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
    this.groups.clearCpu();
    this.contactChannels.clear();
    this.simulation.xpbd_particles = 0;
    this.mainConstraintCount = 0;
    this.anchorConstraintCount = 0;
    this.constraintOrderDirty = false;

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
    this.air.clear();
    this.syncXpbdAllocatorCounts();
    this.simulationDirty = true;
  }
}
