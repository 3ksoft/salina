// Definicja silnika fizyki na Sandblasterze — jedyne miejsce, w którym żyje
// wiedza „który bufor, w której grupie, dla którego programu".
//
// Zastępuje trzy rzeczy naraz, które wcześniej były rozsypane po repo:
//   * `Binding<grupa, slot, dostęp, Typ>` / `Shader<..., '0:0,1;1:2', 64>` w schemacie
//     (generyki arktype, które schema-pop wyciął w 0.2.0),
//   * wygenerowany `util/buffers.ts` (layouty bind groupów, pipeline'y, deskryptory),
//   * ręczne sklejanie WGSL w `shaders/physics.ts` / `shaders/shaderCodeMap.ts`.
//
// Numery bindingów NIE są tu deklarowane. Sandblaster nadaje je z kolejności
// deklaracji w obrębie grupy i sam emituje `@group(g) @binding(b) var<storage, …>`,
// więc shader widzi tylko nazwę zasobu. Dzięki temu dodanie bufora w środku grupy
// nie wymaga przenumerowania niczego ręcznie — to była najczęstsza przyczyna
// desynchronizacji między `bindings.wgsl` a `buffers.ts`.
import { Sandblaster, parseComputeShader, type AnyBufferResource } from "@sandblaster/core";
import { $, ENGINE } from "../../schema/src/schema";

/** Nazwy include'ów utrzymywanych ręcznie (schema.wgsl i codec.wgsl generuje Sandblaster). */
export const PHYSICS_INCLUDE_NAMES = [
  "constants",
  "helpers",
  "xpbdHelpers",
  "reactions",
  "sdf",
] as const;
export type PhysicsIncludeName = (typeof PHYSICS_INCLUDE_NAMES)[number];

/**
 * Bufory fizyki. `group` odpowiada podziałowi z oryginalnego schematu:
 *   0 — stan globalny symulacji, 1 — XPBD, 2 — MPM, 3 — usługi (sort/query/spawn/audio).
 *
 * `representation: "packed"` to bufory, które shadery czytają jako słowa `array<u32, N>`
 * i rozpakowują generowanym `unpack_*` — reszta jest widziana jako natywny struct.
 * To odwzorowanie stanu sprzed migracji, nie nowa decyzja.
 */
export const PHYSICS_BUFFERS = {
  simulation: { group: 0, type: "Simulation", access: "read-only-storage" },
  state_raw: { group: 0, type: "SimulationState", representation: "packed" },
  spatials: { group: 0, type: "Spatials" },

  particles: { group: 1, type: "Particle", count: ENGINE.MAX_PARTICLES, representation: "packed" },
  particles_snap: { group: 1, type: "Particle", count: ENGINE.MAX_PARTICLES, representation: "packed" },
  constraints: { group: 1, type: "Constraint", count: ENGINE.MAX_CONSTRAINTS },
  xpbd_acc: { group: 1, type: "XpbdAccumulators" },
  mesh_faces: { group: 1, type: "MeshFace", count: ENGINE.MAX_CONSTRAINTS, representation: "packed" },
  mesh_topology: { group: 1, type: "MeshTopology" },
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

  spatial_sort: { group: 3, type: "SpatialSortWorkspace" },
  queries: { group: 3, type: "Query", count: 4 },
  spawnRequest: { group: 3, type: "SpawnRequest" },
  audioSignals: { group: 3, type: "AudioSignals" },
} as const satisfies Record<string, PhysicsBufferSpec>;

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
  countConstraintRefs: ["constraints", "xpbd_acc", "structural_degree"],
  solveConstraints: ["simulation", "state_raw", "spatials", "particles", "constraints", "constraint_order"],
  applyZonesXpbd: ["simulation", "state_raw", "spatials", "particles", "xpbd_acc"],
  solveXpbdHeatConduction: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc"],
  solveMpmXpbdCollisions: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "mpm_particles"],
  mpmErase: ["simulation", "state_raw", "spatials", "mpm_particles"],
  mpmClearGrid: ["mpm_grid"],
  buildMpmSortKeys: ["state_raw", "mpm_particles", "spatial_sort"],
  finalizeMpmSortRanges: ["state_raw", "spatial_sort"],
  compactMpmActiveCells: ["spatial_sort"],
  mpmP2g: ["simulation", "state_raw", "spatials", "mpm_particles", "mpm_grid", "spatial_sort"],
  mpmGridSolve: ["simulation", "state_raw", "spatials", "particles", "constraints", "xpbd_acc", "mpm_grid"],
  mpmG2p: ["simulation", "state_raw", "spatials", "particles", "constraints", "mpm_particles", "mpm_grid", "spatial_sort"],
  applyZonesMpm: ["simulation", "state_raw", "spatials", "mpm_particles"],
  processQueriesMpm: ["mpm_particles", "queries"],
  processQueriesXpbd: ["simulation", "state_raw", "spatials", "particles", "constraints", "queries"],
  clearGrid: ["spatials"],
  buildGridSnap: ["simulation", "state_raw", "spatials", "particles_snap", "spatial_sort"],
  scanGridSnap: ["spatials", "spatial_sort"],
  scatterGridSnap: ["spatials", "spatial_sort"],
  finalizeGridSnapRadix: ["spatials", "xpbd_alloc", "spatial_sort"],
  solveMeshCollisions: ["simulation", "state_raw", "spatials", "particles", "particles_snap", "constraints", "xpbd_acc", "audioSignals"],
  clearMeshDeltas: ["particles", "xpbd_acc"],
  applyMeshDeltas: ["particles", "xpbd_acc"],
  clearConstraintGrid: ["spatials"],
  buildConstraintGrid: ["simulation", "state_raw", "particles", "constraints", "spatial_sort"],
  finalizeConstraintGrid: ["spatials", "xpbd_alloc", "spatial_sort"],
  buildMeshTopology: ["mesh_faces", "mesh_topology"],
  attachMeshTopologyConstraints: ["constraints", "mesh_topology"],
  updateMeshBoundaries: ["constraints", "mesh_topology"],
  markDeadFaces: ["constraints", "mesh_faces", "mesh_topology"],
  initFaceComponents: ["mesh_topology"],
  unionFaceComponents: ["constraints", "mesh_topology"],
  compressFaceComponents: ["mesh_topology"],
  initVertexSplit: ["mesh_topology"],
  findPrimaryFaceComponents: ["mesh_faces", "mesh_topology"],
  claimVertexSplits: ["particles", "mesh_faces", "mesh_topology", "xpbd_alloc"],
  planVertexSplit: ["mesh_faces", "mesh_topology"],
  rewriteSplitConstraints: ["constraints", "mesh_faces", "mesh_topology"],
  applyVertexSplit: ["mesh_faces", "mesh_topology"],
  clearStructuralDegree: ["structural_degree"],
  snapshotStructuralDegree: ["particles", "mesh_topology", "structural_degree", "structural_degree_snapshot"],
  peelDanglingMeshConstraints: ["constraints", "mesh_topology", "structural_degree"],
} as const satisfies Record<string, readonly PhysicsBufferName[]>;

export type PhysicsProgramName = keyof typeof PHYSICS_PROGRAMS;
export const PHYSICS_PROGRAM_NAMES = Object.keys(PHYSICS_PROGRAMS) as PhysicsProgramName[];

/**
 * Które ręczne include'y wchodzą do którego programu.
 *
 * Dokładnie ta sama reguła, którą miał `shaders/physics.ts`: `helpers.wgsl` odwołuje się
 * do bindingów `simulation`/`state_raw`, a `xpbdHelpers.wgsl` dodatkowo do `particles` —
 * wrzucenie ich do programu, który tych buforów nie ma, to niezadeklarowany identyfikator.
 */
export function includesFor(resources: readonly PhysicsBufferName[]): PhysicsIncludeName[] {
  const has = (name: PhysicsBufferName) => resources.includes(name);
  const usesSimulation = has("simulation") || has("state_raw");
  return [
    "constants",
    ...(usesSimulation ? (["helpers", "reactions"] as const) : []),
    ...(usesSimulation && has("particles") ? (["xpbdHelpers"] as const) : []),
    "sdf",
  ];
}

/** Builtin, po którym dany entry point indeksuje pracę — odczytany z sygnatury w .wgsl. */
function entryBuiltin(
  source: string,
  entryPoint: string,
): "global_invocation_id" | "local_invocation_id" {
  const signature = new RegExp("fn\\s+" + entryPoint + "\\s*\\(([\\s\\S]*?)\\)\\s*\\{").exec(source);
  if (!signature) throw new Error(`Nie znalazłem sygnatury entry pointa ${entryPoint}.`);
  const builtin = /@builtin\(\s*(\w+)\s*\)/.exec(signature[1]!)?.[1];
  if (builtin !== "global_invocation_id" && builtin !== "local_invocation_id") {
    throw new Error(`${entryPoint}: nieobsługiwany builtin entry pointa: ${builtin ?? "brak"}.`);
  }
  return builtin;
}

/**
 * Typy schematu, do których odwołuje się dany kawałek WGSL.
 *
 * Sandblaster eksportuje chirurgicznie: do shadera trafiają tylko typy osiągalne z
 * zasobów, których program używa. Ręcznie pisane shadery salinowe tego nie respektują —
 * `sdf.wgsl` porównuje `shape == SdfShape_circle`, a `SdfShape` siedzi wewnątrz
 * `GameObject`, więc program biorący same `particles` nigdy by tam nie dotarł.
 *
 * Stary build rozwiązywał to hurtem: wklejał całe schema.wgsl i codec.wgsl do każdego
 * z 44 shaderów. Zamiast tego skanujemy tekst i deklarujemy to, co faktycznie woła.
 * Nazwy generowane przez schema-pop są przewidywalne (`Typ`, `Typ_wariant`,
 * `unpack_typ`, `get_typ_tag`, `SIZEOF_Typ`), więc wystarczy szukać nazwy typu w
 * wersji PascalCase i snake_case. Nadmiar jest nieszkodliwy — braki łapie Dawn.
 */
function referencedTypes(text: string, candidates: readonly string[]): string[] {
  return candidates.filter((name) => {
    const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const upper = snake.toUpperCase();
    return (
      new RegExp(`\\b${name}\\b`).test(text) ||
      new RegExp(`\\b${name}_`).test(text) ||
      new RegExp(`\\b(un)?pack_[a-z0-9_]*${snake}\\b`).test(text) ||
      new RegExp(`\\bget_${snake}_tag\\b`).test(text) ||
      // stałe długości tablic: XpbdWorkspace.structuralDegreeSnapshot →
      // XPBD_WORKSPACE_STRUCTURALDEGREESNAPSHOT_LEN
      new RegExp(`\\b${upper}_[A-Z0-9_]+_LEN\\b`).test(text)
    );
  });
}

export interface PhysicsDefinitionSources {
  /** Treść `<program>.wgsl` — pełny plik z `@compute @workgroup_size(N) fn <program>(…)`. */
  readonly sources: Record<PhysicsProgramName, string>;
  /** Treść ręcznych include'ów z `shaders/includes/`. */
  readonly includes: Record<PhysicsIncludeName, string>;
}

/**
 * Zbuduj silnik fizyki. Wołane przez skrypt budujący artefakt (build time) — runtime
 * bierze gotowy artefakt przez `Sandblaster.fromArtifact()` i nie dotyka arktype.
 */
export function definePhysics({ sources, includes }: PhysicsDefinitionSources) {
  // Te same ustawienia analizatora co codegen w packages/schema/src/cli.ts. Rozjazd tutaj
  // znaczy, że plan layoutu w artefakcie liczy inne offsety niż wygenerowany codec.ts —
  // czyli dokładnie ta klasa desynchronizacji, którą ta migracja ma zlikwidować.
  const engine = Sandblaster.create($, {
    schema: { schemaName: "gpu", layout: "std430", autoSort: true, autoPack: false },
  });
  const schemaTypeNames = Object.keys($.export()).filter((name) => /^[A-Z]/.test(name));

  // Tabela jest deklarowana `as const`, więc Object.entries oddaje unię literałów, w której
  // opcjonalne pola (count/representation) nie istnieją na każdym wariancie. Czytamy ją przez
  // wspólny interfejs — literały zostają do sprawdzenia `satisfies` przy deklaracji.
  const specs = Object.entries(PHYSICS_BUFFERS) as [PhysicsBufferName, PhysicsBufferSpec][];

  const buffers = {} as Record<PhysicsBufferName, AnyBufferResource>;
  for (const [name, spec] of specs) {
    buffers[name] = engine.buffer(engine.type(spec.type as never), {
      label: name,
      ...(spec.count !== undefined ? { count: spec.count } : {}),
      ...(spec.representation !== undefined ? { representation: spec.representation } : {}),
    });
  }

  const programs = Object.fromEntries(
    Object.entries(PHYSICS_PROGRAMS).map(([label, used]) => {
      const names = used as readonly PhysicsBufferName[];
      const source = sources[label as PhysicsProgramName];
      const parsed = parseComputeShader(source, label);
      // Sandblaster generuje sygnaturę entry pointa z `params`, więc builtin trzeba
      // odczytać z oryginalnego pliku — dwa shadery (compactMpmActiveCells, scanGridSnap)
      // dispatchują po `local_invocation_id`, reszta po globalnym.
      const builtin = entryBuiltin(source, label);
      const usedIncludes = includesFor(names);
      const supportTypes = referencedTypes(
        [source, ...usedIncludes.map((include) => includes[include])].join("\n"),
        schemaTypeNames,
      );
      return [
        label,
        engine.compute({
          label,
          resources: Object.fromEntries(
            names.map((name) => {
              const spec: PhysicsBufferSpec = PHYSICS_BUFFERS[name];
              return [
                name,
                {
                  resource: buffers[name],
                  group: spec.group,
                  buffer: { type: spec.access ?? "storage" },
                },
              ];
            }),
          ),
          types: supportTypes.map((name) => engine.type(name as never)),
          codecs: supportTypes.map((name) => engine.type(name as never)),
          includes: [
            ...usedIncludes.map((include) => includes[include]),
            parsed.include,
          ],
          compute: {
            entryPoint: parsed.entryPoint,
            workgroupSize: parsed.workgroupSize,
            params: engine.type({ id: builtin }),
            code: parsed.code,
          },
        }),
      ];
    }),
  );

  return { engine, buffers, programs } as const;
}
