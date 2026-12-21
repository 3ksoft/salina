// Stress test i profilowanie kroków GPU (wall-clock, CPU encoding, GPU passy i luki między passami).
//   bun run test --suite stress
//   bun run test --suite stress xpbd-s
import { registerSuite } from "./node";
import { resetState, test, type UnitTest } from "./harness";
import {
  mkDistance,
  mkGridMesh,
  mkMpmParticle,
  mkParticle,
  setGlobalForce,
  setParams,
  spawnMesh,
  stepN,
} from "./helpers";
import { applySolverEnv } from "./solverEnv";
import type { Physics } from "../physics/Physics";
import type { SandometerReport } from "@sandblaster/core";
import type * as S from "../util";

function collider(pos: V2, hx: number, hy: number, rotation = 0): S.Collider {
  return {
    shape: "box",
    size: [hx, hy, 0, 0],
    pos,
    rotation,
    angVel: 0,
    enabled: true,
    oneWay: false,
    passMpm: false,
    passMask: 0,
    passXpbd: false,
    attachA: 0,
    attachB: 0,
    friction: 0.5,
    surfaceSpeed: 0,
    onlyGroup: 0,
    vel: [0, 0],
  } as S.Collider;
}

const DT = 0.016;
const WARMUP = 60;
const STEPS = 60;
const BATCHES = 3;
const PROBE_STEPS = 15;
type V2 = [number, number];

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

function setupBase(p: Physics) {
  resetState(p);
  setParams(p, { substeps: 4, collisionIterations: 3, damping: 1, worldBounds: [-30, -30, 30, 30] });
  applySolverEnv(p);
  setGlobalForce(p, [0, -9.81]);
}

function addBodies(p: Physics, bodies: number, cells: number, withRopes = true) {
  terrain(p, [[-28, -28], [28, -28], [28, -27], [-28, -27]]);
  const pitch = cells * 0.25 + 0.35;
  const cols = Math.min(20, Math.max(1, Math.floor(52 / pitch)));
  for (let k = 0; k < bodies; k++) {
    const g = mkGridMesh(
      [-cols * 0.5 * pitch + (k % cols) * pitch, -26 + Math.floor(k / cols) * pitch],
      cells,
      cells,
      0.25,
      { radius: 0.08, mass: 0.1 },
    );
    spawnMesh(p, g.particles, g.constraints, g.faces);
  }
  if (withRopes) {
    for (let k = 0; k < 10; k++) rope(p, [-10 + k * 2.2, 28], [-10 + k * 2.2 + 0.5, 22]);
  }
}

function addMpmPool(p: Physics, count: number, startY = -25) {
  const sp = 0.14;
  const cols = 160;
  const out = [];
  for (let i = 0; i < count; i++) {
    const x = -11 + (i % cols) * sp;
    const y = startY + Math.floor(i / cols) * sp;
    out.push({ ...mkMpmParticle([x, y], { material: i % 3 === 0 ? "gravel" : "water", mass: 1.0 * sp * sp }), radius: 0.05 });
  }
  p.spawnMpm(out);
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

interface ProbeStats {
  gpuMs: number;
  spanMs: number;
  gapMs: number;
  probeWallMs: number;
  passCount: number;
  skipped: number;
  resNs: number;
  byLabel: Map<string, { ms: number; calls: number }>;
  byGap: Map<string, { ms: number; calls: number }>;
}

async function probeSteps(p: Physics, steps: number): Promise<ProbeStats | null> {
  if (!p.attachSandometer({ capacity: 1024 })) return null;
  const byLabel = new Map<string, { ns: number; calls: number }>();
  const byGap = new Map<string, { ns: number; calls: number }>();
  let gpuNs = 0;
  let spanNs = 0;
  let wallMs = 0;
  let passCount = 0;
  let skipped = 0;
  let resNs = 0;
  try {
    for (let k = 0; k < steps; k++) {
      const report = await new Promise<SandometerReport>((resolve) => {
        p.onSandometerReport = resolve;
        p.step(DT, false);
      });
      gpuNs += report.gpuNs;
      spanNs += report.spanNs;
      wallMs += report.wallMs;
      passCount += report.passes.length;
      skipped += report.skipped;
      resNs = report.resolutionNs;
      let prevEnd = 0;
      let prevLabel = "<start>";
      for (let i = 0; i < report.passes.length; i++) {
        const pass = report.passes[i]!;
        const label = pass.label.replace(/^pass_/, "");
        const cur = byLabel.get(label) ?? { ns: 0, calls: 0 };
        cur.ns += pass.durationNs;
        cur.calls += 1;
        byLabel.set(label, cur);

        if (i > 0) {
          const gap = Math.max(0, pass.offsetNs - prevEnd);
          const key = `${prevLabel} -> ${label}`;
          const g = byGap.get(key) ?? { ns: 0, calls: 0 };
          g.ns += gap;
          g.calls += 1;
          byGap.set(key, g);
        }
        prevEnd = pass.offsetNs + pass.durationNs;
        prevLabel = label;
      }
    }
  } finally {
    p.onSandometerReport = null;
    p.detachSandometer();
  }
  const norm = (m: Map<string, { ns: number; calls: number }>) =>
    new Map([...m].map(([k, v]) => [k, { ms: v.ns / steps / 1e6, calls: v.calls / steps }]));
  return {
    gpuMs: gpuNs / steps / 1e6,
    spanMs: spanNs / steps / 1e6,
    gapMs: (spanNs - gpuNs) / steps / 1e6,
    probeWallMs: wallMs / steps,
    passCount: passCount / steps,
    skipped: skipped / steps,
    resNs,
    byLabel: norm(byLabel),
    byGap: norm(byGap),
  };
}

interface Scenario {
  name: string;
  setup: (p: Physics) => void;
}

const SCENARIOS: Scenario[] = [
  {
    name: "empty",
    setup: (p) => {
      setupBase(p);
    },
  },
  {
    name: "xpbd-tiny",
    setup: (p) => {
      setupBase(p);
      addBodies(p, 10, 3, false);
    },
  },
  {
    name: "xpbd-s",
    setup: (p) => {
      setupBase(p);
      addBodies(p, 120, 3, true);
    },
  },
  {
    name: "xpbd-s-radix",
    setup: (p) => {
      setupBase(p);
      p.xpbdGridStrategy = "radix";
      addBodies(p, 120, 3, true);
    },
  },
  {
    name: "xpbd-s-nofrac",
    setup: (p) => {
      setupBase(p);
      p.disableFractureMachinery = true;
      addBodies(p, 120, 3, true);
    },
  },
  {
    name: "xpbd-m",
    setup: (p) => {
      setupBase(p);
      addBodies(p, 240, 5, true);
    },
  },
  {
    name: "xpbd-l",
    setup: (p) => {
      setupBase(p);
      addBodies(p, 240, 8, true);
    },
  },
  {
    name: "xpbd-l-radix",
    setup: (p) => {
      setupBase(p);
      p.xpbdGridStrategy = "radix";
      addBodies(p, 240, 8, true);
    },
  },
  {
    name: "xpbd-max",
    setup: (p) => {
      setupBase(p);
      addBodies(p, 240, 9, false);
    },
  },
  {
    name: "mpm-3k",
    setup: (p) => {
      setupBase(p);
      p.setColliders([collider([0, -27.5], 28, 0.5)]);
      addMpmPool(p, 3000);
    },
  },
  {
    name: "mpm-10k",
    setup: (p) => {
      setupBase(p);
      p.setColliders([collider([0, -27.5], 28, 0.5)]);
      addMpmPool(p, 10000);
    },
  },
  {
    name: "mpm-max",
    setup: (p) => {
      setupBase(p);
      p.setColliders([collider([0, -27.5], 28, 0.5)]);
      addMpmPool(p, 16000);
    },
  },
  {
    name: "mixed-heavy",
    setup: (p) => {
      setupBase(p);
      p.setColliders([collider([-28, 0], 0.5, 28), collider([28, 0], 0.5, 28)]);
      addBodies(p, 240, 5, true);
      addMpmPool(p, 12000, -10);
    },
  },
];

interface Row {
  name: string;
  particles: number;
  constraints: number;
  mpm: number;
  wallMs: number;
  cpuMs: number;
  probe: ProbeStats | null;
}

const rows: Row[] = [];

const tests: UnitTest[] = SCENARIOS.map((sc) =>
  test(`stress: ${sc.name}`, async (p, device) => {
    sc.setup(p);
    stepN(p, WARMUP, DT);
    await device.queue.onSubmittedWorkDone();

    const walls: number[] = [];
    const cpus: number[] = [];
    for (let b = 0; b < BATCHES; b++) {
      const t0 = performance.now();
      stepN(p, STEPS, DT);
      const t1 = performance.now();
      await device.queue.onSubmittedWorkDone();
      const t2 = performance.now();
      cpus.push((t1 - t0) / STEPS);
      walls.push((t2 - t0) / STEPS);
    }

    const wallMs = median(walls);
    const cpuMs = median(cpus);
    const probe = await probeSteps(p, PROBE_STEPS);
    rows.push({
      name: sc.name,
      particles: p.particleCount,
      constraints: p.constraintCount,
      mpm: p.mpmParticleCount,
      wallMs,
      cpuMs,
      probe,
    });

    const topPasses = probe
      ? [...probe.byLabel]
          .sort((a, b) => b[1].ms - a[1].ms)
          .slice(0, 6)
          .map(([k, v]) => `${k}(×${v.calls.toFixed(0)})=${v.ms.toFixed(2)}ms`)
          .join(", ")
      : "n/a";
    const topGaps = probe
      ? [...probe.byGap]
          .sort((a, b) => b[1].ms - a[1].ms)
          .slice(0, 4)
          .map(([k, v]) => `[${k}](×${v.calls.toFixed(0)})=${v.ms.toFixed(2)}ms`)
          .join(", ")
      : "n/a";
    console.log(
      `\n[${sc.name}] P=${p.particleCount} C=${p.constraintCount} MPM=${p.mpmParticleCount}` +
        ` | wall=${wallMs.toFixed(2)}ms cpu=${cpuMs.toFixed(2)}ms` +
        (probe
          ? ` | gpu=${probe.gpuMs.toFixed(2)}ms span=${probe.spanMs.toFixed(2)}ms gap=${probe.gapMs.toFixed(2)}ms` +
            ` passes=${probe.passCount.toFixed(0)} skip=${probe.skipped.toFixed(0)}`
          : ""),
    );
    console.log(`  top passes: ${topPasses}`);
    console.log(`  top gaps:   ${topGaps}`);
  }),
);

process.on("beforeExit", () => {
  if (rows.length === 0) return;
  console.log("\n=== STRESS SUMMARY (ms/step) ===");
  console.log(
    `${"scene".padEnd(15)} ${"P".padStart(6)} ${"C".padStart(6)} ${"MPM".padStart(6)} | ` +
      `${"wall".padStart(6)} ${"cpu".padStart(6)} | ` +
      `${"gpu".padStart(6)} ${"span".padStart(6)} ${"gap".padStart(6)} ${"passes".padStart(6)}`,
  );
  console.log("-".repeat(86));
  for (const r of rows) {
    const g = r.probe ? r.probe.gpuMs.toFixed(2) : "-";
    const s = r.probe ? r.probe.spanMs.toFixed(2) : "-";
    const gap = r.probe ? r.probe.gapMs.toFixed(2) : "-";
    const pc = r.probe ? r.probe.passCount.toFixed(0) : "-";
    console.log(
      `${r.name.padEnd(15)} ${String(r.particles).padStart(6)} ${String(r.constraints).padStart(6)} ${String(r.mpm).padStart(6)} | ` +
        `${r.wallMs.toFixed(2).padStart(6)} ${r.cpuMs.toFixed(2).padStart(6)} | ` +
        `${g.padStart(6)} ${s.padStart(6)} ${gap.padStart(6)} ${pc.padStart(6)}`,
    );
  }
});

registerSuite(tests);
