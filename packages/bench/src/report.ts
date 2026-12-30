import type { PhysicsProfile, PhysicsProfileName } from "../../engine/src/physics/Physics";
import type { DeviceCapabilities, DeviceLostInfo, QuirkProbeResult, ShaderCompileError } from "./probes";
import type { ScenarioId, SizeTier } from "./scenes";

export type BenchProfileKey = PhysicsProfileName | "legacy";

export interface BenchPassStat {
  label: string;
  msPerStep: number;
  callsPerStep: number;
  share: number;
}

/** Weryfikacja poprawności wyniku na GPU (łapie ciche błędy sterownika bez uncapturederror: NaN, zamrożenie, ucieczka). */
export interface BenchSanityCheck {
  ok: boolean;
  nanXpbd: number;
  nanMpm: number;
  outOfBounds: number;
  liveXpbd: number;
  liveMpm: number;
  brokenConstraints: number;
  centroidShift: number;
  issues: string[];
}

export interface BenchCaseResult {
  id: string;
  scenario: ScenarioId;
  size: SizeTier;
  title: string;
  hint: string;
  status: "ok" | "slow" | "corrupt" | "error";
  error?: string;
  counts: {
    particles: number;
    constraints: number;
    faces: number;
    mpm: number;
  };
  stepsMeasured: number;
  stepWallMs: number;
  stepP50Ms: number;
  stepP95Ms: number;
  renderMs: number;
  estFps: number;
  gpuMs: number | null;
  gpuSpanMs: number | null;
  gpuResolutionUs: number | null;
  topPasses: BenchPassStat[];
  sanity: BenchSanityCheck | null;
  gpuErrors: string[];
}

export interface BenchDiagnostics {
  deviceLost: DeviceLostInfo | null;
  shaderErrors: ShaderCompileError[];
  uncapturedGpuErrors: string[];
  jsErrors: string[];
  events: string[];
}

export interface BenchReport {
  tool: "salina-bench";
  version: "0.3.0";
  engineCommit: string;
  reportId: string;
  timestamp: string;
  profileKey: BenchProfileKey | null;
  profile: Required<PhysicsProfile> | null;
  capabilities: DeviceCapabilities;
  quirks: QuirkProbeResult[];
  salinaInit: {
    ok: boolean;
    initMs: number | null;
    error: string | null;
  };
  diagnostics: BenchDiagnostics;
  recommendedProfile: PhysicsProfileName | null;
  summary: {
    casesRun: number;
    casesCorrupt: number;
    casesErrored: number;
    avgEstFps: number;
    geoMeanFps: number;
    worstCaseId: string | null;
    worstStepMs: number;
    totalGpuErrors: number;
    totalJsErrors: number;
    deviceLost: boolean;
    quirksDetected: string[];
  };
  results: BenchCaseResult[];
}

export function recommendProfile(results: readonly BenchCaseResult[]): PhysicsProfileName | null {
  const ok = results.filter((r) => r.status === "ok" || r.status === "slow");
  if (ok.length === 0) return null;
  const realistic = ok.filter((r) => r.size !== "L");
  const pool = realistic.length > 0 ? realistic : ok;
  const mixed = pool.filter((r) => r.scenario === "mixed");
  const ref = mixed.length > 0 ? mixed : pool;
  const worst = Math.max(...ref.map((r) => r.stepWallMs));
  const avg = ref.reduce((s, r) => s + r.stepWallMs, 0) / ref.length;
  if (avg <= 12 && worst <= 18) return "desktop";
  if (avg <= 22 && worst <= 32) return "balanced";
  if (avg <= 42 && worst <= 65) return "mobile";
  return "mobileLite";
}

export function gpuShortName(cap: DeviceCapabilities): string {
  const a = cap.coreAdapter ?? cap.compatibilityAdapter ?? cap.fallbackAdapter;
  if (a) {
    const label = a.description || a.device;
    if (label) return a.vendor ? `${a.vendor} · ${label}` : label;
    if (cap.webgl.renderer) {
      const m = /ANGLE\s*\([^,]+,\s*([^,()]+)/i.exec(cap.webgl.renderer);
      const glName = (m?.[1] ?? cap.webgl.renderer).trim();
      return a.architecture ? `${glName} (${a.architecture})` : glName;
    }
    const parts = [a.vendor, a.architecture].filter(Boolean);
    if (parts.length > 0) return parts.join(" · ");
  }
  if (cap.webgl.renderer) return `No WebGPU · WebGL: ${cap.webgl.renderer}`;
  return "Unknown GPU";
}

export function deviceLabel(cap: DeviceCapabilities): string {
  const ch = cap.clientHints;
  const parts: string[] = [];
  if (ch.model) parts.push(ch.model);
  if (ch.platform) parts.push(ch.platformVersion ? `${ch.platform} ${ch.platformVersion}` : ch.platform);
  if (ch.browsers.length > 0) parts.push(ch.browsers[0]!);
  return parts.length > 0 ? parts.join(" · ") : cap.userAgent.slice(0, 80);
}

export function formatMarkdown(report: BenchReport): string {
  const c = report.capabilities;
  const adapter = c.coreAdapter ?? c.compatibilityAdapter;
  const lim = adapter?.limits ?? {};
  const diag = report.diagnostics;
  const lines: string[] = [
    `## Salina WebGPU Device & Bench Report — ${gpuShortName(c)}`,
    ``,
    `- **Device / OS:** ${deviceLabel(c)} · ${c.screen} @${c.dpr}x · ${c.hardwareConcurrency} cores${c.deviceMemoryGb ? ` · ${c.deviceMemoryGb} GB RAM` : ""}`,
    `- **WebGPU:** ${c.coreAdapter ? `core (${c.coreAdapter.features.length} features)` : c.compatibilityAdapter ? "compatibility only" : "none"}${c.preferredCanvasFormat ? ` · canvas \`${c.preferredCanvasFormat}\`` : ""} · timestamps: ${c.hasTimestampQuery ? "yes" : "no"}`,
    `- **Key Limits:** storage/stage=${lim.maxStorageBuffersPerShaderStage ?? "?"} (dev=${c.deviceDefaultLimits?.maxStorageBuffersPerShaderStage ?? "?"}), vertexStorage=${lim.maxStorageBuffersInVertexStage ?? "?"}, maxWG=${lim.maxComputeInvocationsPerWorkgroup ?? "?"}, wgMem=${lim.maxComputeWorkgroupStorageSize ?? "?"}, maxBuf=${lim.maxBufferSize ? `${Math.round(lim.maxBufferSize / 1048576)} MiB` : "?"}`,
    `- **Salina Init:** ${report.salinaInit.ok ? `OK (${report.salinaInit.initMs?.toFixed(0) ?? "?"} ms)` : `FAILED — ${report.salinaInit.error ?? "unknown"}`}`,
    `- **Health:** deviceLost=${diag.deviceLost ? `YES (${diag.deviceLost.reason})` : "no"} · gpuErrors=${report.summary.totalGpuErrors} · shaderErrors=${diag.shaderErrors.length} · jsErrors=${diag.jsErrors.length} · corruptCases=${report.summary.casesCorrupt}`,
    `- **Engine commit:** \`${report.engineCommit}\``,
    `- **WebGL Renderer:** ${c.webgl.renderer ?? "n/a"}`,
    `- **UA:** \`${c.userAgent}\``,
    ``,
    `### Device Quirk Probes`,
    ``,
    `| Probe | Status | Result |`,
    `|---|---|---|`,
  ];

  for (const q of report.quirks) {
    const icon = q.status === "pass" ? "✅" : q.status === "quirk" ? "⚠️ QUIRK" : q.status === "unsupported" ? "ℹ️" : "❌ FAIL";
    lines.push(`| \`${q.id}\` | ${icon} | ${q.summary} |`);
  }

  if (report.results.length > 0 && report.profile) {
    const p = report.profile;
    lines.push(
      ``,
      `### Benchmark (\`${report.profileKey}\` — sub=${p.substeps}, col=${p.collisionIterations}, iter=${p.constraintIterations}, mpm=${p.mpmMode}${p.mpmEveryN > 1 ? `/${p.mpmEveryN}` : ""}, cap=${p.mpmMaxParticles})`,
      ``,
      `- **GeoMean FPS:** **${report.summary.geoMeanFps.toFixed(1)}** · **Recommended:** \`${report.recommendedProfile ?? "n/a"}\` · **Corrupt:** ${report.summary.casesCorrupt} · **GPU Errors:** ${report.summary.totalGpuErrors}`,
      ``,
      `| Scene | P / C / MPM | Step ms (p50 / p95) | GPU ms | Est. FPS | Sanity | Top GPU Pass |`,
      `|---|---:|---:|---:|---:|---|---|`,
    );
    for (const r of report.results) {
      if (r.status === "error") {
        lines.push(`| ${r.title} | — | ERROR | — | — | ❌ ${r.error ?? "failed"} | — |`);
        continue;
      }
      const counts = `${r.counts.particles} / ${r.counts.constraints} / ${r.counts.mpm}`;
      const step = `${r.stepWallMs.toFixed(2)} (${r.stepP50Ms.toFixed(1)} / ${r.stepP95Ms.toFixed(1)})`;
      const gpu = r.gpuMs !== null ? `${r.gpuMs.toFixed(2)}` : "—";
      const icon = r.status === "corrupt" ? "⚠️" : r.estFps >= 55 ? "🟢" : r.estFps >= 28 ? "🟡" : "🔴";
      const sanity =
        r.sanity === null
          ? "—"
          : r.sanity.ok
            ? `✅ Δ${r.sanity.centroidShift.toFixed(1)}${r.sanity.brokenConstraints > 0 ? ` · brk ${r.sanity.brokenConstraints}` : ""}`
            : `❌ ${r.sanity.issues.join("; ")}`;
      const top = r.topPasses[0]
        ? `${r.topPasses[0].label} (${r.topPasses[0].msPerStep.toFixed(2)} ms, ${Math.round(r.topPasses[0].share * 100)}%)`
        : "—";
      lines.push(`| ${r.title} | ${counts} | ${step} | ${gpu} | ${icon} **${r.estFps.toFixed(1)}** | ${sanity} | ${top} |`);
    }
  }

  if (diag.deviceLost || diag.shaderErrors.length > 0 || diag.uncapturedGpuErrors.length > 0 || diag.jsErrors.length > 0) {
    lines.push(``, `### Errors & Diagnostics`, ``);
    if (diag.deviceLost) lines.push(`- **device.lost:** \`${diag.deviceLost.reason}\` — ${diag.deviceLost.message}`);
    for (const se of diag.shaderErrors.slice(0, 6)) {
      lines.push(`- **WGSL [${se.shader}:${se.line}:${se.column}]:** ${se.message.split("\n")[0]}`);
    }
    for (const ge of diag.uncapturedGpuErrors.slice(0, 6)) lines.push(`- **GPU:** ${ge.slice(0, 200)}`);
    for (const je of diag.jsErrors.slice(0, 6)) lines.push(`- **JS:** ${je.slice(0, 200)}`);
  }

  return lines.join("\n");
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  }
}

export async function shareReport(report: BenchReport): Promise<"shared" | "copied" | "cancelled"> {
  const md = formatMarkdown(report);
  if (typeof navigator.share === "function") {
    try {
      await navigator.share({
        title: `Salina WebGPU Bench — ${gpuShortName(report.capabilities)}`,
        text: md,
      });
      return "shared";
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return "cancelled";
    }
  }
  await copyText(md);
  return "copied";
}

export function downloadJson(report: BenchReport) {
  const slug = gpuShortName(report.capabilities)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `salina-device-${slug || "gpu"}-${report.profileKey ?? "probe"}-${ts}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
