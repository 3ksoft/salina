// Testy fizyki pod Node, na Dawnie z npm `webgpu` — bez przeglądarki i bez okna na pulpicie.
//
// Nie bun: przez N-API buna binding Dawna wywraca proces przy pierwszym createShaderModule po
// utworzeniu buforów (segfault / futex / std::system_error: Invalid argument); pod Node ten sam kod
// przechodzi. Dlatego scripts/test.ts bundluje suite bunem (TS, `?raw`, aliasy) i odpala ją nodem.
//
// Rejestruje UnitTesty w node:test: jedna Physics na plik (shadery kompilowane raz), pełny reset
// stanu przed każdym testem — jak runTests() w harness.ts.
import { after, before, test } from "node:test";
import { Physics } from "../physics/Physics";
import { resetState, type UnitTest } from "./harness";
import { applySolverEnv } from "./solverEnv";

/** Fragmenty nazw z CLI (`bun run test 5.1 MPM`), rozdzielone \n — test przechodzi, gdy pasuje którykolwiek. */
const filters = (process.env.SALINA_TEST_FILTER ?? "").split("\n").filter(Boolean);

/**
 * Instancja Dawna MUSI mieć żywą referencję przez cały przebieg: zebrana przez GC sprząta
 * natywną instancję spod działającego device'a i proces leci segfaultem w trakcie kompilacji.
 */
let gpu: GPU | undefined;

async function createDawnDevice(): Promise<GPUDevice> {
  const { create, globals } = await import("webgpu");
  Object.assign(globalThis, globals);
  gpu ??= create([]);
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) {
    throw new Error("Dawn nie oddał adaptera — brakuje libvulkan na LD_LIBRARY_PATH? (odpalaj przez `bun run test`)");
  }
  // Bez requiredLimits, jak przeglądarka (AppEngine/TestsView) — i tak nie wolno przekazywać
  // tu adapter.limits w całości, bo Dawn segfaultuje.
  // timestamp-query: ławka czasów passów (bench 8, Physics.attachSandometer). Bez niego ławka mierzy samą sumę.
  const requiredFeatures: GPUFeatureName[] = adapter.features.has("timestamp-query") ? ["timestamp-query"] : [];
  return adapter.requestDevice({ requiredFeatures });
}

export function registerSuite(tests: readonly UnitTest[]): void {
  const selected = filters.length ? tests.filter((t) => filters.some((f) => t.name.includes(f))) : tests;
  if (selected.length === 0) return;

  let device: GPUDevice;
  let physics: Physics;
  // Błąd walidacji WebGPU nie rzuca — Dawn odrzuca cały command buffer i nic w klatce się nie
  // wykonuje. Zbieramy je i oblewamy test, w którym wpadły, zamiast szukać „czemu nic się nie rusza".
  const gpuErrors: string[] = [];

  before(async () => {
    device = await createDawnDevice();
    device.addEventListener("uncapturederror", (event) => {
      gpuErrors.push((event as GPUUncapturedErrorEvent).error.message);
    });
    physics = new Physics();
    await physics.init(device);
  });

  after(() => device?.destroy());

  for (const t of selected) {
    const skip = t.needsDom ? "potrzebuje DOM (canvas) — leci tylko w /tests sandboxa" : false;
    test(t.name, { skip }, async () => {
      gpuErrors.length = 0;
      resetState(physics);
      // SALINA_ITERATIONS … — suite z innymi parametrami solvera więzów (solverEnv.ts).
      applySolverEnv(physics);
      await t.fn(physics, device);
      await device.queue.onSubmittedWorkDone();
      if (gpuErrors.length) {
        throw new Error(`błędy walidacji WebGPU (${gpuErrors.length}):\n${[...new Set(gpuErrors)].join("\n")}`);
      }
    });
  }
}
