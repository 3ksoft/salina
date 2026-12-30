// Rozszerzenia fizyki po stronie gry: własny silnik Sandblastera gry na buforach saliny — tak jak theminer
// adoptuje obraz i pola renderera do swojego widoku. Gra adoptuje potrzebne bufory fizyki, deklaruje swoje
// (wejście, strojenie, stan) i pisze programy WGSL z typowanymi akcesorami pól (np. particles_pos(i),
// particles_set_prevPos(i, v) — nazwa pola bez zmian); Physics.onSubstep woła je w każdym podkroku. Typowy
// użytek: kontroler postaci na GPU — bez opóźnienia odczytu na CPU.
//
// Gry importują to z @salina/runtime/extension — osobne wejście, bo ciągnie arktype i schemat; runtime gry
// (runtime/index.ts) ich nie ładuje.
// Kontraktem jest schemat saliny: zmiana pola, którego używa kod gry, wychodzi przy kompilacji jej shadera.
import { type AnyBufferResource, Sandblaster } from "@sandblaster/core";
import type { Type } from "arktype";
import { $ } from "../../../schema/src/schema";
import {
  PHYSICS_BUFFERS,
  PHYSICS_SCHEMA_OPTIONS,
  type PhysicsBufferName,
  type PhysicsBufferSpec,
} from "../physics.layout";
import type { Physics } from "./Physics";
import { BUFFER_FIELDS } from "../physics.runtime";
import constantsWgsl from "../shaders/includes/constants.wgsl?raw";

export { PHYSICS_BUFFERS, PHYSICS_SCHEMA_OPTIONS, type PhysicsBufferName };

/**
 * Stałe WGSL saliny (constants.wgsl: CONTACT_*, MPM_FP_SCALE, …) — include do programów gry, które czytają
 * akumulatory fizyki tak samo jak shadery silnika.
 */
export const PHYSICS_CONSTANTS_WGSL: string = constantsWgsl;

/** Słowa napędu stopy na grupę w xpbd_acc.groupTraction (Physics.setGroupTraction): speed, grip, minNy, on,
 * accel, slopeNy, brake, wolne — f32 przez bitcast. */
export const TRACTION_WORDS = 8;

/** Wpis zasobu programu Sandblastera dla bufora fizyki: grupa i dostęp jak w programach saliny. */
export type PhysicsResourceUse = {
  resource: AnyBufferResource;
  group: number;
  buffer: { type: "storage" | "read-only-storage" };
};

/** Silnik na scope schematu saliny (typy fizyki pod ich nazwami i prymitywy WGSL), z jej ustawieniami layoutu. */
const createEngine = () => Sandblaster.create($, { schema: PHYSICS_SCHEMA_OPTIONS, compactGroups: true });
export type PhysicsExtensionEngine = ReturnType<typeof createEngine>;

export interface PhysicsExtension<N extends PhysicsBufferName> {
  /**
   * Silnik gry na scope saliny, z jej ustawieniami layoutu. Gra dokłada swoje bufory i programy, potem
   * compile({ device }). Własne typy gry — anonimowe: `engine.type({ moveX: "f32", ... })`.
   */
  readonly engine: PhysicsExtensionEngine;
  /** Adoptowane bufory fizyki (GPUBuffery saliny zadeklarowane w silniku gry). */
  readonly buffers: Readonly<Record<N, AnyBufferResource>>;
  /** Bufor fizyki jako zasób programu (`resources: { particles: ext.use("particles") }`). */
  use(name: N, access?: "storage" | "read-only-storage"): PhysicsResourceUse;
  /**
   * Typy schematu saliny do `types` i `codecs` programu gry, gdy jej WGSL woła je wprost, np. więzy:
   * `get_constraint_tag(constraints[i])`, `unpack_constraint_as_distance_constraint(raw)` —
   * `types: ext.types("Constraint", "DistanceConstraint")`. Sandblaster eksportuje do shadera tylko typy
   * osiągalne z zasobów, a warianty unii i kodeki trzeba wskazać (jak definition.ts saliny).
   */
  // biome-ignore lint/suspicious/noExplicitAny: typy schematu różnych kształtów — tak je przyjmuje compute({ types, codecs })
  types(...names: string[]): Type<any, any>[];
}

/**
 * Silnik Sandblastera gry na buforach fizyki; `names` — bufory, których dotykają programy gry.
 *
 * Silnik stoi na TYM SAMYM scope co salina i z tymi samymi ustawieniami analizatora (PHYSICS_SCHEMA_OPTIONS),
 * więc typy fizyki leżą w bajtach dokładnie tak, jak pisze je silnik. Nie wolno ich przenosić do innego scope
 * (np. `scope({ ...$.import(), ... })`): zaimportowany alias jest anonimowy, a pola anonimowego typu
 * analizator układa alfabetycznie — `xpbd_acc.groupTraction` wylądowałby gdzie indziej niż w salinie.
 * Po resecie fizyki bufory zostają te same.
 */
export function createPhysicsExtension<const N extends PhysicsBufferName>(
  physics: Physics,
  names: readonly N[],
): PhysicsExtension<N> {
  const engine = createEngine();
  const buffers = {} as Record<N, AnyBufferResource>;
  for (const name of names) {
    const spec: PhysicsBufferSpec = PHYSICS_BUFFERS[name];
    buffers[name] = engine.buffer(engine.type(spec.type as never), {
      label: name,
      ...(spec.count !== undefined ? { count: spec.count } : {}),
      ...(spec.representation !== undefined ? { representation: spec.representation } : {}),
      buffer: physics.buffers[BUFFER_FIELDS[name]],
    });
  }
  return {
    engine,
    buffers,
    use(name, access) {
      const spec: PhysicsBufferSpec = PHYSICS_BUFFERS[name];
      return { resource: buffers[name], group: spec.group, buffer: { type: access ?? spec.access ?? "storage" } };
    },
    types(...typeNames) {
      return typeNames.map((t) => engine.type(t as never) as unknown as Type<any, any>);
    },
  };
}
