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
import { $ } from "../../schema/src/schema";
import {
  PHYSICS_BUFFERS,
  PHYSICS_PROGRAMS,
  PHYSICS_SCHEMA_OPTIONS,
  type PhysicsBufferName,
  type PhysicsBufferSpec,
  type PhysicsProgramName,
} from "./physics.layout";

export * from "./physics.layout";

/** Nazwy include'ów utrzymywanych ręcznie; typy i pack/unpack dokłada linker Sandblastera. */
export const PHYSICS_INCLUDE_NAMES = [
  "constants",
  "helpers",
  "grid",
  "xpbdHelpers",
  "reactions",
  "sdf",
] as const;
export type PhysicsIncludeName = (typeof PHYSICS_INCLUDE_NAMES)[number];


/**
 * Które ręczne include'y wchodzą do którego programu.
 *
 * Dokładnie ta sama reguła, którą miał `shaders/physics.ts`: `helpers.wgsl` odwołuje się
 * do bindingów `simulation`/`state_raw`, a `xpbdHelpers.wgsl` dodatkowo do `particles` —
 * wrzucenie ich do programu, który tych buforów nie ma, to niezadeklarowany identyfikator.
 * `grid.wgsl` (siatka kolizji z params.collisionGrid*) czyta samo `simulation`.
 */
export function includesFor(
  resources: readonly PhysicsBufferName[],
  program?: PhysicsProgramName,
): PhysicsIncludeName[] {
  const has = (name: PhysicsBufferName) => resources.includes(name);
  const usesSimulation = has("simulation") || has("state_raw");
  return [
    "constants",
    ...(usesSimulation ? (["helpers"] as const) : []),
    ...(program === "mpmReactions" ? (["reactions"] as const) : []),
    ...(has("simulation") ? (["grid"] as const) : []),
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
 * Dlatego skanujemy tekst i deklarujemy to, co faktycznie woła.
 * Nazwy generowane przez Sandblaster są przewidywalne (`Typ`, `Typ_wariant`,
 * `unpack_typ`, `get_typ_tag`, `SIZEOF_Typ`), więc wystarczy szukać nazwy typu w
 * wersji PascalCase i snake_case. Nadmiar jest nieszkodliwy — braki łapie Dawn.
 */
export function referencedTypes(text: string, candidates: readonly string[]): string[] {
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

/** Płaskie bufory z atomikami: w programie, który ich nie pisze, wiążemy je read-only (zwykłe u32 zamiast atomicLoad). */
const FLAT_ATOMIC_BUFFERS = new Set<PhysicsBufferName>(["spatials", "xpbd_acc", "mesh_topology", "spatial_sort", "mpm_grid_tiles"]);

function writesFlatBuffer(code: string, name: PhysicsBufferName): boolean {
  return new RegExp(`\\b${name}_(set_[a-zA-Z0-9_]+|[a-zA-Z0-9_]+_(add|sub|min|max|and|or|xor|exchange|word))\\s*\\(`).test(code);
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
    schema: PHYSICS_SCHEMA_OPTIONS,
    compactGroups: true,
    limits: {
      maxStructMemberOffset: 32768,
      maxStorageBuffersPerShaderStage: 8,
      maxComputeInvocationsPerWorkgroup: 128,
      denseBindGroups: true,
    },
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
      const usedIncludes = includesFor(names, label as PhysicsProgramName);
      const programText = [source, ...usedIncludes.map((include) => includes[include])].join("\n");
      const supportTypes = referencedTypes(programText, schemaTypeNames);
      return [
        label,
        engine.compute({
          label,
          resources: Object.fromEntries(
            names.map((name) => {
              const spec: PhysicsBufferSpec = PHYSICS_BUFFERS[name];
              const access = spec.access
                ?? (FLAT_ATOMIC_BUFFERS.has(name) && !writesFlatBuffer(programText, name)
                  ? "read-only-storage"
                  : "storage");
              return [
                name,
                {
                  resource: buffers[name],
                  group: spec.group,
                  buffer: { type: access },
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
