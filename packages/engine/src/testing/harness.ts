// Spójny harness testów jednostkowych fizyki. Jedna architektura:
//   - test = { name, fn(p: Physics) } gdzie fn RZUCA błąd przy failu (asercje niżej),
//   - jedna Physics na przebieg, pełny reset stanu (resetState) przed każdym testem,
//   - uruchamiane z CLI bez przeglądarki (`bun run test` → Node + Dawn, patrz testing/node.ts)
//     albo w przeglądarce (route /tests sandboxa, ta sama ścieżka WebGPU co AppEngine).

import { Physics } from "../physics/Physics";
import * as S from "../util";

export interface TestOutcome {
  name: string;
  passed: boolean;
  error?: string;
  durationMs?: number;
}

export interface UnitTest {
  name: string;
  fn: (p: Physics, device: GPUDevice) => Promise<void> | void;
  /** Test potrzebuje DOM (canvas, Image) — pod Node (`bun run test`) jest pomijany, leci tylko w /tests. */
  needsDom?: boolean;
}

export const test = (name: string, fn: UnitTest["fn"], opts: Pick<UnitTest, "needsDom"> = {}): UnitTest => ({
  name,
  fn,
  ...opts,
});

export interface TestProgress {
  name: string;
  index: number;
  total: number;
  status: "running" | "passed" | "failed";
  outcome?: TestOutcome;
}

export interface RunTestsOptions {
  targetName?: string;
  onProgress?: (progress: TestProgress) => void;
}

// === Asercje (rzucają Error z czytelnym komunikatem) ===

export function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

export const approx = (a: number, b: number, tol = 1e-3): boolean => Math.abs(a - b) <= tol;

export function assertApprox(actual: number, expected: number, tol: number, what: string): void {
  if (!approx(actual, expected, tol)) {
    throw new Error(`${what}: oczekiwano ~${expected} (±${tol}), było ${actual}`);
  }
}

/** vec2 w tolerancji. */
export function assertPos(
  actual: readonly [number, number] | number[],
  expected: readonly [number, number],
  tol: number,
  what: string,
): void {
  const dx = actual[0]! - expected[0];
  const dy = actual[1]! - expected[1];
  const d = Math.hypot(dx, dy);
  if (d > tol) {
    throw new Error(
      `${what}: oczekiwano ~[${expected[0]}, ${expected[1]}] (±${tol}), było [${actual[0]?.toFixed(4)}, ${actual[1]?.toFixed(4)}] (Δ=${d.toFixed(4)})`,
    );
  }
}

/** Brak NaN/Inf w pozycjach. */
export function assertFinite(positions: { pos: number[] }[], what: string): void {
  for (let i = 0; i < positions.length; i++) {
    const [x, y] = positions[i]!.pos;
    if (!Number.isFinite(x!) || !Number.isFinite(y!)) {
      throw new Error(`${what}: cząstka ${i} ma nie-skończoną pozycję [${x}, ${y}] (NaN/eksplozja)`);
    }
  }
}

// === Runner ===

/** Pełny reset stanu do izolacji między testami (particles + strefy + params). */
export function resetState(p: Physics): void {
  p.reset();
  p.collectSpatialStats = false;
  const none = { kind: "none" } as unknown as S.GameObject;
  p.simulation.absorbers.fill(none);
  p.simulation.heaters.fill(none);
  p.simulation.forces.fill(none);
  Object.assign(p.simulation.params, S.SimulationParamsDefaults);
  p.simulation.params.worldBounds = [...S.SimulationParamsDefaults.worldBounds];
  // Komórka MPM, rozpad XPBD i materiały też: test, który je zmienia (sandboxProfile, skala gry),
  // nie może ich zostawić następnym.
  p.mpmCellSize = Physics.DEFAULT_MPM_CELL_SIZE;
  p.degradeGrainSpacing = Physics.DEFAULT_DEGRADE_GRAIN_SPACING;
  Object.assign(p.air, structuredClone(Physics.DEFAULT_AIR));
  p.resetMaterials();
  // Przełączniki pękania na instancji Physics (reset ich nie rusza) — test, który je zmienia, nie może ich zostawić.
  p.fractureGrains = true;
  p.fractureGrainFill = 0.92;
  p.fractureMaterials = {};
  p.tearOnCrossing = true;
  p.markSimulationDirty();
}

export async function runTests(
  device: GPUDevice,
  tests: UnitTest[],
  targetOrOptions?: string | RunTestsOptions,
): Promise<TestOutcome[]> {
  const opts: RunTestsOptions =
    typeof targetOrOptions === "string" ? { targetName: targetOrOptions } : (targetOrOptions ?? {});
  const { targetName, onProgress } = opts;
  const toRun = targetName ? tests.filter((t) => t.name === targetName) : tests;
  const out: TestOutcome[] = [];
  // JEDNA instancja Physics (shadery kompilowane raz); pełny reset stanu przed każdym testem.
  const p = new Physics();
  await p.init(device);
  for (let i = 0; i < toRun.length; i++) {
    const t = toRun[i]!;
    console.log("[TEST] >>> " + t.name);
    onProgress?.({ name: t.name, index: i, total: toRun.length, status: "running" });
    const start = performance.now();
    try {
      resetState(p);
      await t.fn(p, device);
      const outcome = { name: t.name, passed: true, durationMs: performance.now() - start };
      out.push(outcome);
      onProgress?.({ name: t.name, index: i, total: toRun.length, status: "passed", outcome });
      console.log("[TEST] <<< PASS " + t.name);
    } catch (e: any) {
      const outcome = {
        name: t.name,
        passed: false,
        error: e?.message ?? String(e),
        durationMs: performance.now() - start,
      };
      out.push(outcome);
      onProgress?.({ name: t.name, index: i, total: toRun.length, status: "failed", outcome });
      console.log("[TEST] <<< FAIL " + t.name + " :: " + (e?.message ?? String(e)));
    }
  }
  return out;
}

export function formatResults(results: TestOutcome[]): string {
  const lines = results.map((r) => `[${r.passed ? "PASS" : "FAIL"}] ${r.name}${r.error ? `\n       ${r.error}` : ""}`);
  const passed = results.filter((r) => r.passed).length;
  return `${lines.join("\n")}\n\n${passed}/${results.length} passed`;
}
