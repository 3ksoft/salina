// Zgrubne porównanie wydajności hosta C# (Godot) z Physics.ts na tym samym GPU.
//   bun run test --suite perf
// Scena jak `bench 0` (bryły 4×4 cząstki na podłodze z terenu, 10 lin) w kilku rozmiarach. Każda zapisuje do
// packages/toy-g/generated/perf/<nazwa>/ stan przed pierwszym krokiem (jak dump.suite.ts) i czas TS: rozgrzewka,
// potem kilka serii kroków bez czekania, a na końcu serii czekanie na GPU. PerfTest.tscn w toy-g liczy to samo w C#.
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerSuite } from "../../engine/src/testing/node";
import { resetState, test, type UnitTest } from "../../engine/src/testing/harness";
import { mkDistance, mkGridMesh, mkParticle, setGlobalForce, setParams, spawnMesh, stepN } from "../../engine/src/testing/helpers";
import { applySolverEnv } from "../../engine/src/testing/solverEnv";
import { readBuffer } from "../../engine/src/physics/readback";
import type { Physics } from "../../engine/src/physics/Physics";
import * as S from "../../engine/src/util";

const REPO = process.env.SALINA_REPO;
if (!REPO) throw new Error("SALINA_REPO nie ustawione — uruchamiaj przez `bun run test --suite perf`");
const OUT = path.join(REPO, "packages/toy-g/generated/perf");
const DT = 0.016;
const WARMUP = 60;
const STEPS = 120;
const BATCHES = 3;
type V2 = [number, number];

/** Statyczny obrys CCW co ≤ 0.5 wu z krawędziami brzegowymi (jak spawnTerrain w bench.ts). */
function terrain(p: Physics, poly: V2[]) {
  const pts: V2[] = [];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]!;
    const k = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5));
    for (let j = 0; j < k; j++) pts.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
  });
  const edges = pts.map((q, i) => {
    const r = pts[(i + 1) % pts.length]!;
    return mkDistance(i, (i + 1) % pts.length, Math.hypot(r[0] - q[0], r[1] - q[1]), { isBoundary: true, solidSide: 1 });
  });
  spawnMesh(p, pts.map((q) => mkParticle(q, { isStatic: true, radius: 0.1 })), edges);
}

/** Wąż z bench.ts (HOSE, odcinek 0.25) od `a` do `b`, górny koniec nieruchomy. */
function rope(p: Physics, a: V2, b: V2) {
  const n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.25));
  const pts = Array.from({ length: n + 1 }, (_, i): V2 => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
  const rest = Math.hypot(b[0] - a[0], b[1] - a[1]) / n;
  spawnMesh(
    p,
    pts.map((q, i) => mkParticle(q, { mass: 0.04, radius: 0.05, isStatic: i === 0 })),
    pts.slice(1).map((_, i) => mkDistance(i, i + 1, rest, { isRope: true, isBoundary: true, maxRatio: 1, compliance: 4e-7 })),
  );
}

/** `bodies` brył `cells`×`cells` komórek siatki (co 0.25 wu) w rzędach po 20 nad podłogą, 10 lin zwisających z góry
 * świata. Brył najwyżej ~240: objectId to bajt (255 z liną i terenem), więc scena rośnie wielkością brył. */
function scene(p: Physics, bodies: number, cells: number) {
  resetState(p);
  setParams(p, { substeps: 4, collisionIterations: 3, damping: 1, worldBounds: [-30, -30, 30, 30] });
  applySolverEnv(p);
  setGlobalForce(p, [0, -9.81]);
  terrain(p, [[-28, -28], [28, -28], [28, -27], [-28, -27]]);
  const pitch = cells * 0.25 + 0.35;
  for (let k = 0; k < bodies; k++) {
    const g = mkGridMesh([-10 * pitch + (k % 20) * pitch, -26 + Math.floor(k / 20) * pitch], cells, cells, 0.25, { radius: 0.08, mass: 0.1 });
    spawnMesh(p, g.particles, g.constraints, g.faces);
  }
  for (let k = 0; k < 10; k++) rope(p, [-10 + k * 2.2, 28], [-10 + k * 2.2 + 0.5, 22]);
}

async function read(device: GPUDevice, buffer: GPUBuffer, size: number, label: string): Promise<Uint8Array> {
  if (size === 0) return new Uint8Array();
  return readBuffer(device, buffer, 0, size, label, (raw) => new Uint8Array(raw.slice(0)));
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function measure(name: string, bodies: number, cells: number, p: Physics, device: GPUDevice) {
  scene(p, bodies, cells);
  const dir = path.join(OUT, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const b = p.buffers;
  const simulation = new ArrayBuffer(S.SIZEOF_Simulation);
  S.serializeSimulation(p.simulation, new DataView(simulation), 0);
  await writeFile(path.join(dir, "simulation.bin"), new Uint8Array(simulation));
  await writeFile(path.join(dir, "particles.bin"), await read(device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, "particles"));
  await writeFile(path.join(dir, "constraints.bin"), await read(device, b.constraintsBuffer, p.constraintCount * S.SIZEOF_Constraint, "constraints"));
  await writeFile(path.join(dir, "faces.bin"), await read(device, b.meshFacesBuffer, p.meshFaceCount * S.SIZEOF_MeshFace, "faces"));
  await writeFile(path.join(dir, "acc.bin"), await read(device, b.xpbdAccBuffer, S.SIZEOF_XpbdAccumulators, "xpbd_acc"));

  stepN(p, WARMUP, DT);
  await device.queue.onSubmittedWorkDone();
  const total: number[] = [];
  const cpu: number[] = [];
  for (let k = 0; k < BATCHES; k++) {
    const t0 = performance.now();
    stepN(p, STEPS, DT);
    const t1 = performance.now();
    await device.queue.onSubmittedWorkDone();
    const t2 = performance.now();
    cpu.push((t1 - t0) / STEPS);
    total.push((t2 - t0) / STEPS);
  }
  const s = p.simulation.params;
  const meta = {
    dt: DT,
    warmup: WARMUP,
    steps: STEPS,
    batches: BATCHES,
    bodies,
    particleCount: p.particleCount,
    constraintCount: p.constraintCount,
    faceCount: p.meshFaceCount,
    mpmCellSize: p.mpmCellSize,
    xpbdGridStrategy: p.xpbdGridStrategy,
    fracture: !p.disableFractureMachinery,
    tearOnCrossing: p.tearOnCrossing,
    solver: { substeps: s.substeps, constraintIterations: s.constraintIterations, collisionIterations: s.collisionIterations },
    ts: { msPerStep: median(total), cpuMsPerStep: median(cpu), batches: total },
  };
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log(`perf ${name}: ${p.particleCount} cząstek, ${p.constraintCount} więzów — TS ${meta.ts.msPerStep.toFixed(2)} ms/krok ` +
    `(CPU nagrania ${meta.ts.cpuMsPerStep.toFixed(2)})`);
}

// s to bench 0 (120 brył 4×4 cząstki); m i l — po 240 brył 6×6 i 9×9 cząstek.
const SIZES: [string, number, number][] = [["s", 120, 3], ["m", 240, 5], ["l", 240, 8]];
const tests: UnitTest[] = SIZES.map(([name, bodies, cells]) =>
  test(`perf: bench 0 scene ${name}, ${bodies} bodies of ${(cells + 1) ** 2} particles`, async (p, device) =>
    measure(name, bodies, cells, p, device)),
);

registerSuite(tests);
