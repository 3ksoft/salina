import { Physics } from "../../../engine/src/physics/Physics";
import { shaderCodeMap } from "../../../engine/src/shaders/shaderCodeMap";
import * as S from "../../../engine/src/util";
import { Renderer } from "../../../renderer/src/core/Renderer";
import { collectConstraintMetrics, collectMpmMetrics, emptyConstraintMetrics, isRunStable, mergeMetrics, stopReasonForMetrics } from "./metrics";
import { generateRunConfigs, runDirName, safeTimestamp, safeTitle } from "./matrix";
import { clearSimulationObjects, setupBenchmarkScenario } from "./scenarios";
import type {
  BenchmarkArtifacts,
  BenchmarkReport,
  BenchmarkRunArtifact,
  BenchmarkRunConfig,
  BenchmarkRunResult,
  BenchmarkSuite,
  ConstraintMetrics,
  FrameData,
} from "./types";

export interface BenchmarkProgress {
  suiteId: string;
  runIndex: number;
  runTotal: number;
  frame: number;
  frameTotal: number;
  message: string;
}

export interface RunBenchmarkOptions {
  suite: BenchmarkSuite;
  canvas: HTMLCanvasElement;
  limit?: number;
  offset?: number;
  onProgress?: (progress: BenchmarkProgress) => void;
}

interface Recorder {
  captureFrame: () => void;
  stop: () => Promise<Blob>;
}

const DT = 1 / 60;

const cloneParticle = (p: S.Particle): S.Particle => ({
  ...p,
  pos: [p.pos[0], p.pos[1]],
  prevPos: [p.prevPos[0], p.prevPos[1]],
  topoIndex: [p.topoIndex[0], p.topoIndex[1]],
});

function resetPhysicsState(physics: Physics): void {
  physics.reset();
  clearSimulationObjects(physics);
  Object.assign(physics.simulation.params, {
    ...S.SimulationParamsDefaults,
    worldBounds: [...S.SimulationParamsDefaults.worldBounds],
  });
  physics.markSimulationDirty();
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

function chooseBestResult(results: BenchmarkRunResult[], suite: BenchmarkSuite): BenchmarkRunResult | null {
  if (suite.selectionPolicy === "none") return null;
  const targetBrokenFraction = suite.targetBrokenFraction ?? 0.25;
  const sorted = [...results].sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? -1 : 1;
    if (a.frameCount !== b.frameCount) return b.frameCount - a.frameCount;
    if (a.metrics.nanParticles !== b.metrics.nanParticles) return a.metrics.nanParticles - b.metrics.nanParticles;
    if (suite.selectionPolicy === "target-fracture") {
      const fraction = (result: BenchmarkRunResult) => result.metrics.distanceConstraints
        ? result.metrics.brokenDistanceConstraints / result.metrics.distanceConstraints
        : 0;
      const da = Math.abs(fraction(a) - targetBrokenFraction);
      const db = Math.abs(fraction(b) - targetBrokenFraction);
      if (da !== db) return da - db;
    }
    if (a.metrics.brokenConstraints !== b.metrics.brokenConstraints) {
      return a.metrics.brokenConstraints - b.metrics.brokenConstraints;
    }
    if (a.metrics.maxDistanceError !== b.metrics.maxDistanceError) {
      return a.metrics.maxDistanceError - b.metrics.maxDistanceError;
    }
    return b.avgFps - a.avgFps;
  });
  return sorted[0] ?? null;
}

function mergeFrameMetrics(frames: FrameData[]): ConstraintMetrics {
  return frames.reduce(
    (acc, frame) => mergeMetrics(acc, frame.data),
    emptyConstraintMetrics(),
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? result.split(",").pop()! : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function canvasToWebpBase64(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) return resolve("");
        resolve(await blobToBase64(blob));
      },
      "image/webp",
      0.82,
    );
  });
}

function createRecorder(canvas: HTMLCanvasElement, enabled: boolean): Recorder {
  if (!enabled || typeof MediaRecorder === "undefined" || !canvas.captureStream) {
    return { captureFrame: () => {}, stop: async () => new Blob([], { type: "video/webm" }) };
  }
  const stream = canvas.captureStream(0);
  const chunks: Blob[] = [];
  const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
    ? "video/webm;codecs=vp9"
    : "video/webm";
  const recorder = new MediaRecorder(stream, { mimeType });
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  recorder.start();
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
  return {
    captureFrame: () => track?.requestFrame?.(),
    stop: () =>
      new Promise((resolve) => {
        recorder.onstop = () => {
          for (const t of stream.getTracks()) t.stop();
          resolve(new Blob(chunks, { type: "video/webm" }));
        };
        recorder.stop();
      }),
  };
}

async function runSingleBenchmark(
  physics: Physics,
  renderer: Renderer,
  canvas: HTMLCanvasElement,
  suite: BenchmarkSuite,
  config: BenchmarkRunConfig,
  runIndex: number,
  runTotal: number,
  onProgress?: (progress: BenchmarkProgress) => void,
): Promise<BenchmarkRunArtifact> {
  resetPhysicsState(physics);
  const setup = setupBenchmarkScenario(physics, config);
  renderer.updateCamera(new Float32Array(setup.camera.pos), setup.camera.zoom);
  renderer.setDebugFlags({
    showConstraints: true,
    showObjects: true,
    showTriangles: true,
    showZones: true,
  });
  renderer.setOverlay(0, 0, 1);

  const frames: FrameData[] = [];
  const frameTimes: number[] = [];
  const initialParticles = physics.particles.map(cloneParticle);
  const initialMpmParticles = await physics.readMpmParticlesBack();
  const recorder = createRecorder(canvas, suite.recordVideo);
  if (suite.performanceOnly) {
    for (let frame = 0; frame < (suite.warmupIterations ?? 30); frame++) {
      physics.step(DT, false);
    }
    await physics.waitForGpu();
  }
  const start = performance.now();
  let stopReason = "completed";
  let error: string | undefined;

  try {
    if (suite.performanceOnly) {
      const batchSize = Math.max(1, suite.performanceBatchSize ?? 10);
      for (let firstFrame = 0; firstFrame < suite.iterations; firstFrame += batchSize) {
        const count = Math.min(batchSize, suite.iterations - firstFrame);
        const batchStart = performance.now();
        for (let offset = 0; offset < count; offset++) physics.step(DT, false);
        await physics.waitForGpu();
        const time = (performance.now() - batchStart) / count;
        for (let offset = 0; offset < count; offset++) {
          const frame = firstFrame + offset;
          frameTimes.push(time);
          frames.push({ frame, time, data: emptyConstraintMetrics() });
        }
        onProgress?.({
          suiteId: suite.id,
          runIndex,
          runTotal,
          frame: firstFrame + count - 1,
          frameTotal: suite.iterations,
          message: `${String(config.scenario)} frame ${firstFrame + count}/${suite.iterations}`,
        });
      }
    } else for (let frame = 0; frame < suite.iterations; frame++) {
      const frameStart = performance.now();
      physics.step(DT, false);
      if (suite.recordVideo) {
        renderer.render();
        recorder.captureFrame();
      }
      const [particles, constraints, mpmParticles] = await Promise.all([
        physics.readParticlesBack(),
        physics.readConstraintsBack(),
        physics.readMpmParticlesBack(),
      ]);
      const metrics = mergeMetrics(
        collectConstraintMetrics(particles, constraints, initialParticles, setup.worldBounds, DT),
        collectMpmMetrics(mpmParticles, initialMpmParticles, setup.worldBounds),
      );
      const time = performance.now() - frameStart;
      frameTimes.push(time);
      frames.push({ frame, time, data: metrics });

      onProgress?.({
        suiteId: suite.id,
        runIndex,
        runTotal,
        frame,
        frameTotal: suite.iterations,
        message: `${String(config.scenario)} frame ${frame + 1}/${suite.iterations}`,
      });

      const reason = stopReasonForMetrics(metrics, constraints.length);
      if (reason) {
        stopReason = reason;
        break;
      }
      if (suite.recordVideo) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }
  } catch (err) {
    stopReason = "error";
    error = err instanceof Error ? err.message : String(err);
  }

  renderer.render();
  recorder.captureFrame();
  const videoBlob = await recorder.stop();
  const [videoBase64, lastFrameBase64] = await Promise.all([
    blobToBase64(videoBlob),
    canvasToWebpBase64(canvas),
  ]);
  const totalMs = performance.now() - start;
  let metrics = mergeFrameMetrics(frames);
  let terminalMetrics = frames.at(-1)?.data ?? emptyConstraintMetrics();
  if (suite.performanceOnly) {
    const [particles, constraints, mpmParticles] = await Promise.all([
      physics.readParticlesBack(),
      physics.readConstraintsBack(),
      physics.readMpmParticlesBack(),
    ]);
    terminalMetrics = mergeMetrics(
      collectConstraintMetrics(particles, constraints, initialParticles, setup.worldBounds, DT),
      collectMpmMetrics(mpmParticles, initialMpmParticles, setup.worldBounds),
    );
    metrics = terminalMetrics;
  }
  const avgFrameTimeMs = frameTimes.length
    ? frameTimes.reduce((sum, value) => sum + value, 0) / frameTimes.length
    : 0;
  const summary: BenchmarkRunResult = {
    dirName: runDirName(config),
    config,
    avgFrameTimeMs,
    p95FrameTimeMs: percentile(frameTimes, 0.95),
    avgFps: frames.length ? (frames.length / totalMs) * 1000 : 0,
    frameCount: frames.length,
    completed: stopReason === "completed",
    stable: isRunStable(String(config.scenario), metrics, stopReason === "completed", error),
    stopReason,
    metrics,
    terminalMetrics,
    error,
  };

  return {
    dirName: summary.dirName,
    frames,
    summary,
    videoBase64,
    lastFrameBase64,
  };
}

export async function runBenchmarkSuite({
  suite,
  canvas,
  limit,
  offset = 0,
  onProgress,
}: RunBenchmarkOptions): Promise<BenchmarkArtifacts> {
  canvas.width = canvas.width || 512;
  canvas.height = canvas.height || 512;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No WebGPU adapter");
  const device = await adapter.requestDevice();
  const physics = new Physics();
  await physics.init(device, shaderCodeMap);
  const renderer = new Renderer(device, canvas);
  await renderer.init(physics);
  renderer.theme = "dark";

  const allConfigs = generateRunConfigs(suite.params);
  const configs = allConfigs.slice(offset, typeof limit === "number" ? offset + limit : undefined);
  const timestamp = safeTimestamp();
  const suiteDirName = `benchmark_${safeTitle(suite.title)}_offset-${offset}_count-${configs.length}_${timestamp}`;
  const runs: BenchmarkRunArtifact[] = [];

  for (let i = 0; i < configs.length; i++) {
    runs.push(await runSingleBenchmark(
      physics,
      renderer,
      canvas,
      suite,
      configs[i]!,
      i,
      configs.length,
      onProgress,
    ));
  }

  const results = runs.map((run) => run.summary);
  const best = chooseBestResult(results, suite);
  const report: BenchmarkReport = {
    suite: { ...suite, runs: results.length },
    timestamp,
    bestResult: best ? { config: best.config, path: best.dirName } : null,
    results,
  };
  return { suiteDirName, report, runs };
}
