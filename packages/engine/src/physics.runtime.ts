// Runtimeowa strona silnika fizyki: artefakt Sandblastera → gotowe zasoby i programy.
//
// Nie ma tu ani arktype, ani @schema-pop, ani jednej linii WGSL. Wszystko, co fizyczne
// (plany layoutu, manifesty bindingów, zlinkowany WGSL, stan pipeline'ów), niesie
// artefakt zbudowany przez scripts/build-artifact.ts.
import { Sandblaster, type AnyComputeHandle } from "@sandblaster/core";
import { physicsArtifact } from "./physics.artifact.generated";
import {
  PHYSICS_BUFFERS,
  PHYSICS_PROGRAM_NAMES,
  type PhysicsBufferName,
  type PhysicsProgramName,
} from "./physics.layout";

/**
 * Nazwy pól, pod którymi reszta silnika (i renderer) widzi surowe GPUBuffery.
 *
 * Etykieta w artefakcie jest snake_case (tak nazywa się binding w WGSL), a konsumenci
 * po stronie CPU używali od zawsze camelCase z sufiksem `Buffer`. Trzymamy tę mapę
 * jawnie zamiast przeliczać nazwy: `state_raw` nie jest `stateRawBuffer`, tylko
 * `stateBuffer`, i takich wyjątków nie da się wygenerować.
 */
export const BUFFER_FIELDS = {
  simulation: "simulationBuffer",
  state_raw: "stateBuffer",
  spatials: "spatialsBuffer",
  particles: "particlesBuffer",
  particles_snap: "particlesSnapBuffer",
  constraints: "constraintsBuffer",
  xpbd_acc: "xpbdAccBuffer",
  mesh_faces: "meshFacesBuffer",
  mesh_topology: "meshTopologyBuffer",
  structural_degree: "structuralDegreeBuffer",
  structural_degree_snapshot: "structuralDegreeSnapshotBuffer",
  xpbd_alloc: "xpbdAllocBuffer",
  constraint_order: "constraintOrderBuffer",
  mpm_particles: "mpmParticlesBuffer",
  mpm_grid: "mpmGridBuffer",
  air_cells: "airCellsBuffer",
  air_k: "airKBuffer",
  air_phi: "airPhiBuffer",
  air_gas: "airGasBuffer",
  air_gas_tmp: "airGasTmpBuffer",
  air_ports: "airPortsBuffer",
  air_pass: "airPassBuffer",
  spatial_sort: "spatialSortBuffer",
  mpm_grid_tiles: "mpmGridTilesBuffer",
  queries: "queriesBuffer",
  spawnRequest: "spawnRequestBuffer",
  audioSignals: "audioSignalsBuffer",
  sensors: "sensorsBuffer",
  constraintBreaks: "constraintBreaksBuffer",
  faceDeaths: "faceDeathsBuffer",
  object_report: "objectReportBuffer",
} as const satisfies Record<PhysicsBufferName, `${string}Buffer`>;

export type GpuResources = Record<(typeof BUFFER_FIELDS)[PhysicsBufferName], GPUBuffer>;

export interface PhysicsRuntime {
  readonly engine: Sandblaster<{}>;
  readonly buffers: GpuResources;
  readonly programs: Record<PhysicsProgramName, AnyComputeHandle>;
  /** Diagnostyka z kompilacji — kto się nie skompilował i dlaczego. */
  readonly failed: readonly string[];
}

export interface CreatePhysicsRuntimeOptions {
  /**
   * Bufor `state_raw` przychodzi z zewnątrz: solver XPBD trzyma po jednym stanie
   * symulacji na kolor grafu więzów i przełącza je per dispatch. Artefakt nie może
   * takiej tablicy nieść, bo to decyzja runtime'u, nie layoutu.
   */
  readonly stateBuffer: GPUBuffer;
}

export async function createPhysicsRuntime(
  device: GPUDevice,
  options: CreatePhysicsRuntimeOptions,
): Promise<PhysicsRuntime> {
  const engine = Sandblaster.fromArtifact(physicsArtifact, {
    buffers: {
      // Bufory fizyki są kopiowane ręcznie (readback zapytań, audio, statystyk, alokatora
      // i diagnostyki simulation), a nie przez `readback()` Sandblastera.
      ...Object.fromEntries(
        Object.keys(PHYSICS_BUFFERS)
          .filter((name) => name !== "state_raw")
          .map((name) => [
            name,
            {
              usage: name === "mpm_grid_tiles"
                ? GPUBufferUsage.COPY_SRC | GPUBufferUsage.INDIRECT
                : GPUBufferUsage.COPY_SRC,
            },
          ]),
      ),
      state_raw: { buffer: options.stateBuffer },
    },
  });

  const result = await engine.compile({ device });
  const failed = result.programs.filter((program) => program.status === "failed");
  for (const program of failed) {
    const details = (program.errors ?? [])
      .map((error) => `${error.lineNum}:${error.linePos} ${error.message}`)
      .join("\n");
    console.error(`[PHYS] ${program.label} [${program.phase}]:\n${details}`);
  }
  if (failed.length > 0) {
    throw new Error(
      `Kompilacja fizyki nieudana: ${failed.map((program) => program.label).join(", ")}`,
    );
  }

  const buffers = {} as GpuResources;
  for (const [label, field] of Object.entries(BUFFER_FIELDS)) {
    buffers[field] = engine.resource(label).gpu;
  }

  const programs = {} as Record<PhysicsProgramName, AnyComputeHandle>;
  for (const name of PHYSICS_PROGRAM_NAMES) programs[name] = engine.computeProgram(name);

  return { engine, buffers, programs, failed: failed.map((program) => program.label) };
}
