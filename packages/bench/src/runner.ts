import { Physics, PHYSICS_PROFILES, type PhysicsProfile } from "../../engine/src/physics/Physics";
import { Renderer } from "../../renderer/src/core/Renderer";
import {
  type DeviceCapabilities,
  type DeviceLostInfo,
  type QuirkProbeResult,
  runDeviceProbes,
  type ShaderCompileError,
} from "./probes";
import {
  type BenchCaseResult,
  type BenchDiagnostics,
  type BenchPassStat,
  type BenchProfileKey,
  type BenchReport,
  type BenchSanityCheck,
  recommendProfile,
} from "./report";
import { autoFitCamera, type BenchCaseSpec, setupScenario } from "./scenes";

type SandometerReport = Parameters<NonNullable<Physics["onSandometerReport"]>>[0];

export const LEGACY_PROFILE: Required<Omit<PhysicsProfile, "mpmCellSize" | "fractureGrains">> = {
  substeps: 4,
  collisionIterations: 3,
  constraintIterations: 16,
  mpmMode: "full",
  mpmEveryN: 1,
  mpmMaxParticles: 16384,
};

export function profileConfigFor(key: BenchProfileKey): PhysicsProfile {
  return key === "legacy" ? LEGACY_PROFILE : PHYSICS_PROFILES[key];
}

export interface RunnerCallbacks {
  onCaseStart?: (spec: BenchCaseSpec, index: number, total: number) => void;
  onCaseProgress?: (spec: BenchCaseSpec, phase: string, counts: BenchCaseResult["counts"], pct: number) => void;
  onCaseDone?: (result: BenchCaseResult, index: number, total: number) => void;
  onDeviceLost?: (info: DeviceLostInfo) => void;
}

export interface BootResult {
  capabilities: DeviceCapabilities;
  quirks: QuirkProbeResult[];
  salinaReady: boolean;
  salinaInitMs: number | null;
  salinaError: string | null;
}

declare const __ENGINE_COMMIT__: string; // z `define` w vite.config.ts

const DT = 1 / 60;
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`GPU timeout (>${ms} ms) at ${label}`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

interface InitialSnapshot {
  xpbdCentroid: [number, number] | null;
  mpmCentroid: [number, number] | null;
}

export class BenchRunner {
  readonly canvas: HTMLCanvasElement;
  device: GPUDevice | null = null;
  physics: Physics | null = null;
  renderer: Renderer | null = null;
  capabilities!: DeviceCapabilities;
  quirks: QuirkProbeResult[] = [];
  salinaInitMs: number | null = null;
  salinaError: string | null = null;

  private readonly tBoot = performance.now();
  private hasTimestampQuery = false;
  private caseErrors: string[] = [];
  private uncapturedGpuErrors: string[] = [];
  private shaderErrors: ShaderCompileError[] = [];
  private jsErrors: string[] = [];
  private events: string[] = [];
  private deviceLost: DeviceLostInfo | null = null;
  private activeLostCb: ((info: DeviceLostInfo) => void) | null = null;
  private abortFlag = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  recordEvent(kind: string, msg: string) {
    const dt = ((performance.now() - this.tBoot) / 1000).toFixed(1);
    this.events.push(`[+${dt}s] ${kind}: ${msg}`);
    if (this.events.length > 80) this.events.shift();
  }

  recordJsError(msg: string) {
    if (this.jsErrors.length < 40) this.jsErrors.push(msg.slice(0, 600));
    this.recordEvent("js-error", msg.slice(0, 200));
  }

  abort() {
    this.abortFlag = true;
  }

  private throwIfLost() {
    if (this.deviceLost) {
      throw new Error(`GPU device lost (${this.deviceLost.reason}): ${this.deviceLost.message}`);
    }
  }

  getDiagnostics(): BenchDiagnostics {
    return {
      deviceLost: this.deviceLost,
      shaderErrors: [...this.shaderErrors],
      uncapturedGpuErrors: [...this.uncapturedGpuErrors],
      jsErrors: [...this.jsErrors],
      events: [...this.events],
    };
  }

  async init(onStage?: (msg: string) => void): Promise<BootResult> {
    this.recordEvent("boot", "starting GPU probes");
    onStage?.("Probing GPU and WebGPU quirks…");
    const probe = await runDeviceProbes();
    this.capabilities = probe.capabilities;
    this.quirks = probe.quirks;
    this.device = probe.device;
    this.hasTimestampQuery = probe.capabilities.hasTimestampQuery;
    this.uncapturedGpuErrors = probe.diagnostics.uncapturedGpuErrors;
    this.shaderErrors = probe.diagnostics.shaderErrors;
    this.deviceLost = probe.diagnostics.deviceLost;

    probe.diagnostics.onUncapturedError((msg) => {
      this.caseErrors.push(msg);
      this.recordEvent("gpu-error", msg.slice(0, 200));
      console.error("[bench GPU error]", msg);
    });
    probe.diagnostics.onDeviceLost((info) => {
      this.deviceLost = info;
      this.abortFlag = true;
      this.recordEvent("device-lost", `${info.reason}: ${info.message}`);
      this.activeLostCb?.(info);
    });

    const detected = this.quirks.filter((q) => q.status === "quirk" || q.status === "fail").map((q) => q.id);
    this.recordEvent("probes", `done (${this.quirks.length} probes, quirks=${detected.join(",") || "none"})`);

    if (!this.device) {
      this.salinaError = probe.coreError ?? "No core WebGPU device.";
      this.recordEvent("init-skip", this.salinaError);
      return {
        capabilities: this.capabilities,
        quirks: this.quirks,
        salinaReady: false,
        salinaInitMs: null,
        salinaError: this.salinaError,
      };
    }

    onStage?.("Compiling Salina shaders…");
    const t0 = performance.now();
    try {
      const physics = new Physics();
      await physics.init(this.device, undefined, { enableQueries: false, enableAudioSignals: false });
      const renderer = new Renderer(this.device, this.canvas);
      await renderer.init(physics);
      this.physics = physics;
      this.renderer = renderer;
      this.salinaInitMs = +(performance.now() - t0).toFixed(1);
      this.salinaError = null;
      this.recordEvent("salina-init", `OK in ${this.salinaInitMs}ms`);
      return {
        capabilities: this.capabilities,
        quirks: this.quirks,
        salinaReady: true,
        salinaInitMs: this.salinaInitMs,
        salinaError: null,
      };
    } catch (err) {
      this.salinaInitMs = +(performance.now() - t0).toFixed(1);
      this.salinaError = err instanceof Error ? err.message : String(err);
      this.recordEvent("salina-init-error", this.salinaError.slice(0, 240));
      return {
        capabilities: this.capabilities,
        quirks: this.quirks,
        salinaReady: false,
        salinaInitMs: this.salinaInitMs,
        salinaError: this.salinaError,
      };
    }
  }

  buildDeviceOnlyReport(): BenchReport {
    return {
      tool: "salina-bench",
      version: "0.3.0",
      engineCommit: __ENGINE_COMMIT__,
      reportId: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      profileKey: null,
      profile: null,
      capabilities: { ...this.capabilities, timestamp: new Date().toISOString() },
      quirks: [...this.quirks],
      salinaInit: {
        ok: this.physics !== null && this.renderer !== null,
        initMs: this.salinaInitMs,
        error: this.salinaError,
      },
      diagnostics: this.getDiagnostics(),
      recommendedProfile: null,
      summary: {
        casesRun: 0,
        casesCorrupt: 0,
        casesErrored: 0,
        avgEstFps: 0,
        geoMeanFps: 0,
        worstCaseId: null,
        worstStepMs: 0,
        totalGpuErrors: this.uncapturedGpuErrors.length,
        totalJsErrors: this.jsErrors.length,
        deviceLost: this.deviceLost !== null,
        quirksDetected: this.quirks.filter((q) => q.status === "quirk" || q.status === "fail").map((q) => q.id),
      },
      results: [],
    };
  }

  resize(width: number, height: number) {
    const w = Math.max(64, Math.floor(width));
    const h = Math.max(64, Math.floor(height));
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    if (this.renderer && this.physics?.ready && !this.deviceLost) {
      autoFitCamera(this.renderer, this.physics);
      this.renderer.render();
    }
  }

  async runSuite(
    cases: readonly BenchCaseSpec[],
    profileKey: BenchProfileKey,
    cb: RunnerCallbacks = {},
  ): Promise<BenchReport> {
    if (!this.physics || !this.renderer || !this.device || this.deviceLost) {
      return this.buildDeviceOnlyReport();
    }
    this.abortFlag = false;
    this.activeLostCb = cb.onDeviceLost ?? null;
    const results: BenchCaseResult[] = [];
    const profileCfg = profileConfigFor(profileKey);
    this.recordEvent("suite-start", `profile=${profileKey} cases=${cases.length}`);

    try {
      for (let i = 0; i < cases.length; i++) {
        if (this.abortFlag || this.deviceLost) break;
        const spec = cases[i]!;
        cb.onCaseStart?.(spec, i, cases.length);
        const result = await this.runCase(spec, profileCfg, (phase, counts, localPct) => {
          const pct = ((i + localPct) / cases.length) * 100;
          cb.onCaseProgress?.(spec, phase, counts, pct);
        });
        results.push(result);
        cb.onCaseDone?.(result, i, cases.length);
        await nextFrame();
      }
    } finally {
      this.activeLostCb = null;
    }

    const ok = results.filter((r) => (r.status === "ok" || r.status === "slow") && r.estFps > 0);
    const casesCorrupt = results.filter((r) => r.status === "corrupt").length;
    const casesErrored = results.filter((r) => r.status === "error").length;
    const avgEstFps = ok.length > 0 ? ok.reduce((s, r) => s + r.estFps, 0) / ok.length : 0;
    const geoMeanFps =
      ok.length > 0 ? Math.exp(ok.reduce((s, r) => s + Math.log(Math.max(0.1, r.estFps)), 0) / ok.length) : 0;
    let worstCaseId: string | null = null;
    let worstStepMs = 0;
    for (const r of results) {
      if (r.stepWallMs > worstStepMs) {
        worstStepMs = r.stepWallMs;
        worstCaseId = r.id;
      }
    }

    this.recordEvent("suite-done", `cases=${results.length} corrupt=${casesCorrupt} errors=${casesErrored} geoFps=${geoMeanFps.toFixed(1)}`);
    return {
      tool: "salina-bench",
      version: "0.3.0",
      engineCommit: __ENGINE_COMMIT__,
      reportId: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      profileKey,
      profile: this.physics.getProfile(),
      capabilities: { ...this.capabilities, timestamp: new Date().toISOString() },
      quirks: [...this.quirks],
      salinaInit: {
        ok: true,
        initMs: this.salinaInitMs,
        error: null,
      },
      diagnostics: this.getDiagnostics(),
      recommendedProfile: recommendProfile(results),
      summary: {
        casesRun: results.length,
        casesCorrupt,
        casesErrored,
        avgEstFps: +avgEstFps.toFixed(1),
        geoMeanFps: +geoMeanFps.toFixed(1),
        worstCaseId,
        worstStepMs: +worstStepMs.toFixed(2),
        totalGpuErrors: this.uncapturedGpuErrors.length,
        totalJsErrors: this.jsErrors.length,
        deviceLost: this.deviceLost !== null,
        quirksDetected: this.quirks.filter((q) => q.status === "quirk" || q.status === "fail").map((q) => q.id),
      },
      results,
    };
  }

  private async snapshotInitial(ph: Physics): Promise<InitialSnapshot> {
    let xpbdCentroid: [number, number] | null = null;
    if (ph.particleCount > 0) {
      const pts = ph.particles;
      let sx = 0, sy = 0, n = 0;
      for (const p of pts) {
        if (p.mass > 0 && !p.isStatic) { sx += p.pos[0]; sy += p.pos[1]; n++; }
      }
      if (n > 0) xpbdCentroid = [sx / n, sy / n];
    }
    let mpmCentroid: [number, number] | null = null;
    if (ph.mpmParticleCount > 0) {
      const mpm = await ph.readMpmParticlesBack();
      let sx = 0, sy = 0, n = 0;
      for (const q of mpm) {
        if (q.mass > 0) { sx += q.pos[0]; sy += q.pos[1]; n++; }
      }
      if (n > 0) mpmCentroid = [sx / n, sy / n];
    }
    return { xpbdCentroid, mpmCentroid };
  }

  /** Szybki odczyt z GPU po zakończeniu sceny: sprawdza NaN/Infinity, ucieczkę poza świat, ruch i pękanie. */
  private async checkSanity(ph: Physics, spec: BenchCaseSpec, init: InitialSnapshot): Promise<BenchSanityCheck> {
    const issues: string[] = [];
    let nanXpbd = 0;
    let nanMpm = 0;
    let outOfBounds = 0;
    let liveXpbd = 0;
    let liveMpm = 0;
    let brokenConstraints = 0;
    let xpbdShift = 0;
    let mpmShift = 0;
    const wb = ph.simulation.params.worldBounds;
    const minX = wb[0] - 5;
    const minY = wb[1] - 5;
    const maxX = wb[2] + 5;
    const maxY = wb[3] + 5;

    if (ph.particleCount > 0) {
      const pts = await ph.readParticlesBack();
      let sx = 0, sy = 0, dyn = 0;
      for (const p of pts) {
        if (p.mass <= 0) continue;
        liveXpbd++;
        const x = p.pos[0], y = p.pos[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          nanXpbd++;
          continue;
        }
        if (x < minX || x > maxX || y < minY || y > maxY) outOfBounds++;
        if (!p.isStatic) { sx += x; sy += y; dyn++; }
      }
      if (dyn > 0 && init.xpbdCentroid) {
        xpbdShift = Math.hypot(sx / dyn - init.xpbdCentroid[0], sy / dyn - init.xpbdCentroid[1]);
      }
    }

    if (ph.mpmParticleCount > 0) {
      const mpm = await ph.readMpmParticlesBack();
      let sx = 0, sy = 0;
      for (const q of mpm) {
        if (q.mass <= 0) continue;
        liveMpm++;
        const x = q.pos[0], y = q.pos[1];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(q.vel[0]) || !Number.isFinite(q.vel[1])) {
          nanMpm++;
          continue;
        }
        if (x < minX || x > maxX || y < minY || y > maxY) outOfBounds++;
        sx += x;
        sy += y;
      }
      if (liveMpm > 0 && init.mpmCentroid) {
        mpmShift = Math.hypot(sx / liveMpm - init.mpmCentroid[0], sy / liveMpm - init.mpmCentroid[1]);
      }
    }

    if ((spec.scenario === "break" || spec.scenario === "mixed") && ph.constraintCount > 0) {
      const cons = await ph.readConstraintsBack();
      for (const c of cons) {
        if (c.kind === "distance_constraint" && c.broken) brokenConstraints++;
      }
    }

    const centroidShift = Math.max(xpbdShift, mpmShift);
    if (nanXpbd > 0) issues.push(`NaN XPBD (${nanXpbd})`);
    if (nanMpm > 0) issues.push(`NaN MPM (${nanMpm})`);
    if (outOfBounds > Math.max(5, (liveXpbd + liveMpm) * 0.05)) issues.push(`out-of-bounds (${outOfBounds})`);
    if (centroidShift < 0.05 && (init.xpbdCentroid || init.mpmCentroid)) issues.push(`frozen (Δ=${centroidShift.toFixed(3)})`);
    if ((spec.scenario === "mpm" || spec.scenario === "mixed") && ph.mpmMaxParticles > 0 && liveMpm === 0) {
      issues.push("all MPM lost");
    }

    return {
      ok: issues.length === 0,
      nanXpbd,
      nanMpm,
      outOfBounds,
      liveXpbd,
      liveMpm,
      brokenConstraints,
      centroidShift: +centroidShift.toFixed(2),
      issues,
    };
  }

  private async runCase(
    spec: BenchCaseSpec,
    profileCfg: PhysicsProfile,
    onProgress: (phase: string, counts: BenchCaseResult["counts"], localPct: number) => void,
  ): Promise<BenchCaseResult> {
    this.caseErrors = [];
    const ph = this.physics!;
    const renderer = this.renderer!;
    const device = this.device!;
    try {
      ph.detachSandometer();
      ph.resetConfig();
      ph.reset();
      ph.applyProfile(profileCfg);
      await setupScenario(ph, spec);
      autoFitCamera(renderer, ph);
      renderer.render();
      const initSnap = await this.snapshotInitial(ph);

      const counts = (): BenchCaseResult["counts"] => ({
        particles: ph.particleCount,
        constraints: ph.constraintCount,
        faces: ph.meshFaceCount,
        mpm: ph.mpmParticleCount,
      });

      onProgress("warmup", counts(), 0.05);
      const warmStart = performance.now();
      let warmSteps = 0;
      while (warmSteps < 20 && !this.abortFlag && !this.deviceLost) {
        ph.step(DT, false);
        warmSteps++;
        if (warmSteps % 4 === 0) {
          renderer.render();
          await withTimeout(device.queue.onSubmittedWorkDone(), 8000, `${spec.id} warmup`);
          await nextFrame();
          if (performance.now() - warmStart > 1100) break;
        }
      }
      this.throwIfLost();
      await withTimeout(device.queue.onSubmittedWorkDone(), 8000, `${spec.id} warmup-end`);
      onProgress("measure", counts(), 0.25);

      const stepSamples: number[] = [];
      const renderSamples: number[] = [];
      const measureStart = performance.now();
      const targetSteps = 36;
      let batchSize = 3;
      let measured = 0;

      while (measured < targetSteps && !this.abortFlag && !this.deviceLost) {
        const n = Math.min(batchSize, targetSteps - measured);
        const t0 = performance.now();
        for (let k = 0; k < n; k++) ph.step(DT, false);
        await withTimeout(device.queue.onSubmittedWorkDone(), 8000, `${spec.id} step`);
        const perStep = (performance.now() - t0) / n;
        for (let k = 0; k < n; k++) stepSamples.push(perStep);
        measured += n;

        const r0 = performance.now();
        renderer.render();
        await withTimeout(device.queue.onSubmittedWorkDone(), 8000, `${spec.id} render`);
        renderSamples.push(performance.now() - r0);

        if (perStep > 45) batchSize = 1;
        else if (perStep > 18) batchSize = 2;

        const elapsed = performance.now() - measureStart;
        onProgress("measure", counts(), 0.25 + 0.5 * Math.min(1, Math.max(measured / targetSteps, elapsed / 2200)));
        await nextFrame();
        if (elapsed > 2200 && measured >= 6) break;
        if (perStep > 450 && measured >= 3) break;
      }
      this.throwIfLost();

      let gpuMs: number | null = null;
      let gpuSpanMs: number | null = null;
      let gpuResolutionUs: number | null = null;
      let topPasses: BenchPassStat[] = [];

      if (this.hasTimestampQuery && !this.abortFlag && !this.deviceLost) {
        onProgress("gpu-probe", counts(), 0.8);
        const probe = await this.probePasses(stepSamples[0] && stepSamples[0] > 80 ? 3 : 6);
        if (probe) {
          gpuMs = probe.gpuMs;
          gpuSpanMs = probe.spanMs;
          gpuResolutionUs = probe.resUs;
          topPasses = probe.topPasses;
        }
      }

      onProgress("sanity", counts(), 0.94);
      const sanity = !this.deviceLost ? await withTimeout(this.checkSanity(ph, spec, initSnap), 6000, `${spec.id} sanity`) : null;
      try {
        renderer.render();
      } catch (renderErr) {
        const rMsg = renderErr instanceof Error ? renderErr.message : String(renderErr);
        this.caseErrors.push(`render: ${rMsg}`);
        this.recordEvent("render-error", rMsg.slice(0, 200));
      }

      const sorted = [...stepSamples].sort((a, b) => a - b);
      const mean = stepSamples.length > 0 ? stepSamples.reduce((s, x) => s + x, 0) / stepSamples.length : 0;
      const p50 = percentile(sorted, 0.5);
      const p95 = percentile(sorted, 0.95);
      const renderMean =
        renderSamples.length > 0 ? renderSamples.reduce((s, x) => s + x, 0) / renderSamples.length : 0;
      const estFps = mean > 0 ? 1000 / mean : 0;

      const hasCorrupt = (sanity !== null && !sanity.ok) || this.caseErrors.length > 0;
      const status: BenchCaseResult["status"] = hasCorrupt ? "corrupt" : mean > 120 ? "slow" : "ok";
      if (hasCorrupt) {
        this.recordEvent("sanity-fail", `${spec.id}: ${[...(sanity?.issues ?? []), ...this.caseErrors].join("; ").slice(0, 200)}`);
      }

      onProgress("done", counts(), 1);
      return {
        id: spec.id,
        scenario: spec.scenario,
        size: spec.size,
        title: spec.title,
        hint: spec.hint,
        status,
        counts: counts(),
        stepsMeasured: measured,
        stepWallMs: +mean.toFixed(2),
        stepP50Ms: +p50.toFixed(2),
        stepP95Ms: +p95.toFixed(2),
        renderMs: +renderMean.toFixed(2),
        estFps: +estFps.toFixed(1),
        gpuMs,
        gpuSpanMs,
        gpuResolutionUs,
        topPasses,
        sanity,
        gpuErrors: [...this.caseErrors],
      };
    } catch (err) {
      ph.detachSandometer();
      const msg = err instanceof Error ? err.message : String(err);
      this.recordEvent("case-error", `${spec.id}: ${msg.slice(0, 200)}`);
      return {
        id: spec.id,
        scenario: spec.scenario,
        size: spec.size,
        title: spec.title,
        hint: spec.hint,
        status: "error",
        error: msg,
        counts: {
          particles: ph.particleCount,
          constraints: ph.constraintCount,
          faces: ph.meshFaceCount,
          mpm: ph.mpmParticleCount,
        },
        stepsMeasured: 0,
        stepWallMs: 0,
        stepP50Ms: 0,
        stepP95Ms: 0,
        renderMs: 0,
        estFps: 0,
        gpuMs: null,
        gpuSpanMs: null,
        gpuResolutionUs: null,
        topPasses: [],
        sanity: null,
        gpuErrors: [...this.caseErrors],
      };
    }
  }

  private async probePasses(steps: number): Promise<{
    gpuMs: number;
    spanMs: number;
    resUs: number;
    topPasses: BenchPassStat[];
  } | null> {
    const ph = this.physics!;
    if (!ph.attachSandometer({ capacity: 1024 })) return null;
    const byLabel = new Map<string, { ns: number; calls: number }>();
    let totalGpuNs = 0;
    let totalSpanNs = 0;
    let resNs = 0;
    let count = 0;
    const tStart = performance.now();
    try {
      let attempts = 0;
      while (count < steps && attempts < steps * 6 && !this.abortFlag && !this.deviceLost) {
        attempts++;
        const report = await new Promise<SandometerReport | null>((resolve) => {
          let settled = false;
          const finish = (r: SandometerReport | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            ph.onSandometerReport = null;
            resolve(r);
          };
          const timer = window.setTimeout(() => finish(null), 500);
          ph.onSandometerReport = (rep) => finish(rep);
          ph.step(DT, false);
        });
        if (!report) {
          await new Promise((r) => setTimeout(r, 25));
          if (performance.now() - tStart > 1500) break;
          continue;
        }
        totalGpuNs += report.gpuNs;
        totalSpanNs += report.spanNs;
        resNs = report.resolutionNs;
        count++;
        for (const pass of report.passes) {
          const label = pass.label.replace(/^pass_/, "");
          const cur = byLabel.get(label) ?? { ns: 0, calls: 0 };
          cur.ns += pass.durationNs;
          cur.calls += 1;
          byLabel.set(label, cur);
        }
        if (performance.now() - tStart > 1200 && count >= 2) break;
      }
      if (count === 0) return null;
      const totalMs = totalGpuNs / 1e6 / count;
      const topPasses: BenchPassStat[] = [...byLabel.entries()]
        .map(([label, v]) => {
          const msPerStep = v.ns / 1e6 / count;
          return {
            label,
            msPerStep: +msPerStep.toFixed(3),
            callsPerStep: +(v.calls / count).toFixed(1),
            share: totalMs > 0 ? +(msPerStep / totalMs).toFixed(4) : 0,
          };
        })
        .sort((a, b) => b.msPerStep - a.msPerStep)
        .slice(0, 10);
      return {
        gpuMs: +totalMs.toFixed(2),
        spanMs: +(totalSpanNs / 1e6 / count).toFixed(2),
        resUs: +(resNs / 1e3).toFixed(1),
        topPasses,
      };
    } finally {
      ph.onSandometerReport = null;
      ph.detachSandometer();
    }
  }
}
