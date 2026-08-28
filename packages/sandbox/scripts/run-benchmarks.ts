// Headless-ish runner benchmarków constraintów. Wymaga działającego dev-servera.
// Użycie:
//   bun packages/sandbox/scripts/run-benchmarks.ts --suite constraint-basic --limit 1
// Env: SHOT_URL (domyślnie http://localhost:3000), CHROMIUM_BIN.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { STABILITY_THRESHOLDS } from "../src/benchmarks/thresholds";

type BenchmarkArtifacts = {
  suiteDirName: string;
  report: unknown;
  runs: {
    dirName: string;
    frames: unknown[];
    summary: unknown;
    videoBase64: string;
    lastFrameBase64: string;
  }[];
  error?: string;
};

type NumericMetric =
  | "maxDistanceError"
  | "maxDistanceStrain"
  | "maxStretchStrain"
  | "maxCompressionStrain"
  | "maxAreaRatioError"
  | "maxBreakUtilization"
  | "nearBreakConstraints"
  | "maxVelocity"
  | "brokenConstraints"
  | "mpmMaxSpeed"
  | "mpmKineticEnergy"
  | "mpmMinJ"
  | "mpmMaxJ"
  | "mpmMaxJDeviation"
  | "mpmAreaRatio"
  | "mpmMaxAreaRatioDeviation"
  | "mpmCoreAreaRatio"
  | "mpmMaxCoreAreaRatioDeviation"
  | "mpmVolumeRatio"
  | "mpmMaxVolumeRatioDeviation"
  | "mpmCentroidDrift"
  | "mpmCentroidDeltaX"
  | "mpmCentroidDeltaY";

type BenchmarkRunResult = {
  completed?: boolean;
  stable?: boolean;
  stopReason?: string;
  config?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  terminalMetrics?: Record<string, unknown>;
  error?: string;
};

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]!;
  if (!arg.startsWith("--")) continue;
  const key = arg.slice(2);
  const value = process.argv[i + 1]?.startsWith("--") ? "1" : (process.argv[++i] ?? "1");
  args.set(key, value);
}

const suite = args.get("suite") ?? "constraint-basic";
const limit = args.get("limit");
const offset = args.get("offset") ?? "0";
const base = process.env.SHOT_URL ?? "http://localhost:3000";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
// Duże MPM-suite (np. 400x600) potrafią liczyć >20 min — 5-min domyślka ubijała stronę przed zapisem.
const resultTimeoutMs = Number(process.env.BENCH_TIMEOUT_MS ?? 1_800_000);
const url = `${base}/benchmarks?suite=${encodeURIComponent(suite)}&offset=${encodeURIComponent(offset)}${limit ? `&limit=${encodeURIComponent(limit)}` : ""}`;

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFile(file, JSON.stringify(value, null, 2));
}

async function writeBase64(file: string, base64: string): Promise<void> {
  await writeFile(file, Buffer.from(base64 || "", "base64"));
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function groupBy<T>(items: T[], getKey: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getKey(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

function metricRange(runs: BenchmarkRunResult[], metric: NumericMetric) {
  const values = runs
    .map((run) => num(run.metrics?.[metric]))
    .filter((value): value is number => value !== undefined);
  if (!values.length) return null;
  return {
    min: Math.min(...values),
    max: Math.max(...values),
    avg: values.reduce((sum, value) => sum + value, 0) / values.length,
  };
}

function bestRun(runs: BenchmarkRunResult[]): BenchmarkRunResult | null {
  const stable = runs.filter((run) => run.completed && !run.error);
  const pool = stable.length ? stable : runs;
  return [...pool].sort((a, b) => {
    const aBroken = num(a.metrics?.brokenConstraints) ?? Number.POSITIVE_INFINITY;
    const bBroken = num(b.metrics?.brokenConstraints) ?? Number.POSITIVE_INFINITY;
    if (aBroken !== bBroken) return aBroken - bBroken;
    const aDist = num(a.metrics?.maxDistanceError) ?? Number.POSITIVE_INFINITY;
    const bDist = num(b.metrics?.maxDistanceError) ?? Number.POSITIVE_INFINITY;
    if (aDist !== bDist) return aDist - bDist;
    const aArea = num(a.metrics?.maxAreaRatioError) ?? Number.POSITIVE_INFINITY;
    const bArea = num(b.metrics?.maxAreaRatioError) ?? Number.POSITIVE_INFINITY;
    return aArea - bArea;
  })[0] ?? null;
}

function solverCost(run: BenchmarkRunResult): number {
  const iterations = num(run.config?.constraintIterations) ?? 1;
  const substeps = num(run.config?.substeps) ?? 1;
  return iterations * substeps;
}

function cheapestStableRun(runs: BenchmarkRunResult[]): BenchmarkRunResult | null {
  return [...runs].sort((a, b) => {
    const costDiff = solverCost(a) - solverCost(b);
    if (costDiff !== 0) return costDiff;
    const aDist = num(a.metrics?.maxDistanceError) ?? Number.POSITIVE_INFINITY;
    const bDist = num(b.metrics?.maxDistanceError) ?? Number.POSITIVE_INFINITY;
    return aDist - bDist;
  })[0] ?? null;
}

function summarizeGroup(runs: BenchmarkRunResult[]) {
  const best = bestRun(runs);
  return {
    runs: runs.length,
    completed: runs.filter((run) => run.completed).length,
    stopReasons: Object.fromEntries(
      [...groupBy(runs, (run) => run.stopReason ?? "unknown")]
        .map(([reason, reasonRuns]) => [reason, reasonRuns.length]),
    ),
    ranges: {
      maxDistanceError: metricRange(runs, "maxDistanceError"),
      maxDistanceStrain: metricRange(runs, "maxDistanceStrain"),
      maxStretchStrain: metricRange(runs, "maxStretchStrain"),
      maxCompressionStrain: metricRange(runs, "maxCompressionStrain"),
      maxAreaRatioError: metricRange(runs, "maxAreaRatioError"),
      maxBreakUtilization: metricRange(runs, "maxBreakUtilization"),
      nearBreakConstraints: metricRange(runs, "nearBreakConstraints"),
      maxVelocity: metricRange(runs, "maxVelocity"),
      brokenConstraints: metricRange(runs, "brokenConstraints"),
      mpmMaxSpeed: metricRange(runs, "mpmMaxSpeed"),
      mpmKineticEnergy: metricRange(runs, "mpmKineticEnergy"),
      mpmMinJ: metricRange(runs, "mpmMinJ"),
      mpmMaxJ: metricRange(runs, "mpmMaxJ"),
      mpmMaxJDeviation: metricRange(runs, "mpmMaxJDeviation"),
      mpmAreaRatio: metricRange(runs, "mpmAreaRatio"),
      mpmMaxAreaRatioDeviation: metricRange(runs, "mpmMaxAreaRatioDeviation"),
      mpmCoreAreaRatio: metricRange(runs, "mpmCoreAreaRatio"),
      mpmMaxCoreAreaRatioDeviation: metricRange(runs, "mpmMaxCoreAreaRatioDeviation"),
      mpmVolumeRatio: metricRange(runs, "mpmVolumeRatio"),
      mpmMaxVolumeRatioDeviation: metricRange(runs, "mpmMaxVolumeRatioDeviation"),
      mpmCentroidDrift: metricRange(runs, "mpmCentroidDrift"),
      mpmCentroidDeltaX: metricRange(runs, "mpmCentroidDeltaX"),
      mpmCentroidDeltaY: metricRange(runs, "mpmCentroidDeltaY"),
    },
    best: best
      ? {
          config: best.config,
          metrics: best.metrics,
          stopReason: best.stopReason,
        }
      : null,
  };
}

function summarizeCalibration(report: unknown) {
  const results = ((report as any)?.results ?? []) as BenchmarkRunResult[];
  if (!Array.isArray(results) || results.length === 0) return null;
  const isMpm = results.some((run) => String(run.config?.scenario ?? "").startsWith("mpm_"));
  if (isMpm) {
    const isGas = results.some((run) => String(run.config?.scenario ?? "").includes("gas"));
    const stable = results.filter((run) => run.stable);
    return {
      kind: "mpm-stability-envelope",
      thresholds: isGas ? STABILITY_THRESHOLDS.gas : STABILITY_THRESHOLDS.fluid,
      totalRuns: results.length,
      stableRuns: stable.length,
      byMaterial: Object.fromEntries(
        [...groupBy(results, (run) => String(run.config?.material ?? "all"))]
          .map(([material, runs]) => [material, summarizeGroup(runs)]),
      ),
      byBulkModulus: Object.fromEntries(
        [...groupBy(results, (run) => String(run.config?.bulkModulus ?? "n/a"))]
          .map(([bulkModulus, runs]) => [bulkModulus, summarizeGroup(runs)]),
      ),
      stableConfigs: stable.map((run) => run.config),
    };
  }
  const stable = results.filter((run) => run.stable);
  const stableCompliances = stable
    .map((run) => num(run.config?.compliance))
    .filter((value): value is number => value !== undefined);
  const stableIterations = stable
    .map((run) => num(run.config?.constraintIterations))
    .filter((value): value is number => value !== undefined);
  const stableSubsteps = stable
    .map((run) => num(run.config?.substeps))
    .filter((value): value is number => value !== undefined);

  return {
    thresholds: STABILITY_THRESHOLDS.constraint,
    totalRuns: results.length,
    stableRuns: stable.length,
    stableWindow: stableCompliances.length
      ? {
          compliance: {
            min: Math.min(...stableCompliances),
            max: Math.max(...stableCompliances),
          },
          constraintIterations: {
            min: Math.min(...stableIterations),
            max: Math.max(...stableIterations),
          },
          substeps: {
            min: Math.min(...stableSubsteps),
            max: Math.max(...stableSubsteps),
          },
        }
      : null,
    byMaterial: Object.fromEntries(
      [...groupBy(results, (run) => String(run.config?.material ?? "all"))]
        .map(([material, runs]) => [material, summarizeGroup(runs)]),
    ),
    byCompliance: Object.fromEntries(
      [...groupBy(results, (run) => String(run.config?.compliance ?? "n/a"))]
        .map(([compliance, runs]) => [compliance, summarizeGroup(runs)]),
    ),
    bestOverall: bestRun(results),
    cheapestStable: cheapestStableRun(stable),
  };
}

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox"],
});

let failed = 0;
let page: Awaited<ReturnType<typeof browser.newPage>> | undefined;

try {
  page = await browser.newPage();
  page.setDefaultTimeout(resultTimeoutMs);
  page.on("console", (m) => {
    const text = m.text();
    if (text.startsWith("[BENCH]") || m.type() === "error") console.log(text);
  });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));

  console.log(`→ ${url}`);
  await page.goto(url, { waitUntil: "load", timeout: 30000 });
  const artifacts = (await page
    .waitForFunction(() => (window as any).__benchmarkResults !== undefined, { timeout: resultTimeoutMs })
    .then(() => page!.evaluate(() => (window as any).__benchmarkResults))) as BenchmarkArtifacts;

  if (artifacts.error) {
    console.log(`\nBENCHMARK ERROR: ${artifacts.error}`);
    failed = 1;
  } else {
    const root = path.resolve("artifacts/benchmarks", artifacts.suiteDirName);
    await mkdir(root, { recursive: true });
    await writeJson(path.join(root, "report.json"), artifacts.report);
    const calibration = summarizeCalibration(artifacts.report);
    if (calibration) {
      await writeJson(path.join(root, "calibration.json"), calibration);
    }

    for (const run of artifacts.runs) {
      const runDir = path.join(root, run.dirName);
      await mkdir(runDir, { recursive: true });
      await writeJson(path.join(runDir, "frames.json"), run.frames);
      await writeJson(path.join(runDir, "summary.json"), run.summary);
      await writeBase64(path.join(runDir, "video.webm"), run.videoBase64);
      await writeBase64(path.join(runDir, "last_frame.webp"), run.lastFrameBase64);
    }

    const results = (artifacts.report as any).results ?? [];
    const completed = results.filter((r: any) => r.completed).length;
    console.log(`\nSaved benchmark artifacts: ${root}`);
    console.log(`${completed}/${results.length} runs completed`);
    if (calibration) {
      if ((calibration as any).kind === "mpm-stability-envelope") {
        console.log(`MPM stable runs: ${(calibration as any).stableRuns}/${(calibration as any).totalRuns}`);
      } else {
        console.log(`Calibration stable window: ${JSON.stringify((calibration as any).stableWindow)}`);
      }
    }
    failed = results.some((r: any) => r.error) ? 1 : 0;
  }
} finally {
  await page?.close({ runBeforeUnload: false }).catch(() => {});
  await browser.close().catch(() => {});
}

process.exit(failed > 0 ? 1 : 0);
