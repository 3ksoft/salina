// Podsumowanie zebranych raportów urządzeń (packages/bench/reports/*.json albo devices.jsonl)
// jako gotowa tabela Markdown do porównań GPU i aktualizacji sandblaster/docs/device-quirks.md.
// Użycie: bun packages/bench/scripts/summarize.ts [ścieżka_katalogu_lub_jsonl]
import fs from "node:fs";
import path from "node:path";
import { type BenchReport, deviceLabel, gpuShortName } from "../src/report";

const target = process.argv[2] ?? path.join(import.meta.dirname, "../reports");

function loadReports(p: string): BenchReport[] {
  if (!fs.existsSync(p)) return [];
  const stat = fs.statSync(p);
  if (stat.isFile()) {
    return fs
      .readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as BenchReport);
  }
  const files = fs
    .readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((f) => JSON.parse(fs.readFileSync(path.join(p, f), "utf8")) as BenchReport);
}

const reports = loadReports(target);
if (reports.length === 0) {
  console.log(`Brak raportów w ${target}.`);
  process.exit(0);
}

console.log(`# Salina WebGPU Device Database (${reports.length} reports)\n`);
console.log(`| Device / OS | GPU | WebGPU | Quirks | Health | Salina | Profile | GeoMean FPS | Mixed M |`);
console.log(`|---|---|---|---|---|---|---|---:|---:|`);
for (const r of reports) {
  const c = r.capabilities;
  const webgpu = c.coreAdapter ? `core (${c.coreAdapter.features.length}f)` : c.compatibilityAdapter ? "compat-only" : "none";
  const quirks = r.summary.quirksDetected.length > 0 ? r.summary.quirksDetected.join(", ") : "none";
  const health = r.summary.deviceLost
    ? "DEVICE_LOST"
    : r.summary.casesCorrupt > 0 || r.summary.totalGpuErrors > 0 || r.summary.casesErrored > 0
      ? `corrupt:${r.summary.casesCorrupt} err:${r.summary.totalGpuErrors + r.summary.casesErrored}`
      : "clean";
  const salina = r.salinaInit.ok ? `OK (${r.salinaInit.initMs?.toFixed(0)}ms)` : `FAIL`;
  const mixedM = r.results.find((x) => x.id === "mixed-m" || x.id === "mixed-s");
  const mixedStr = mixedM ? `${mixedM.stepWallMs.toFixed(1)} ms (${mixedM.estFps.toFixed(0)} fps)` : "—";
  const fpsStr = r.summary.casesRun > 0 ? `${r.summary.geoMeanFps.toFixed(1)}` : "—";
  console.log(`| ${deviceLabel(c)} | ${gpuShortName(c)} | ${webgpu} | ${quirks} | ${health} | ${salina} | ${r.profileKey ?? "—"} | ${fpsStr} | ${mixedStr} |`);
}
