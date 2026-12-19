// Zrzuty zgodności hosta C# (Godot) z Physics.ts: scenariusze XPBD na Node + Dawn.
//   bun run test --suite godot
// Każdy scenariusz zapisuje do packages/toy-g/generated/parity/<nazwa>/ stan GPU tuż przed pierwszym
// krokiem (cząstki, więzy, ścianki, xpbd_acc, Simulation z CPU) i cząstki po wybranych krokach.
// ParityTest.tscn w toy-g wczytuje ten sam stan, liczy te kroki w C# i porównuje.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerSuite } from "../../engine/src/testing/node";
import { test, type UnitTest } from "../../engine/src/testing/harness";
import { mkAnchor, mkAngle, mkArea, mkDistance, mkGridMesh, mkParticle, setForce, setGlobalForce, spawnMesh } from "../../engine/src/testing/helpers";
import { readBuffer } from "../../engine/src/physics/readback";
import { emptyCollider } from "../../engine/src/physics/simulation";
import type { Physics } from "../../engine/src/physics/Physics";
import * as S from "../../engine/src/util";

// Bundel suite leży w cache silnika, więc katalog repo przychodzi z scripts/test.ts.
const REPO = process.env.SALINA_REPO;
if (!REPO) throw new Error("SALINA_REPO nie ustawione — uruchamiaj przez `bun run test --suite godot`");
const OUT = path.join(REPO, "packages/toy-g/generated/parity");
const DT = 1 / 60;
const CHECKPOINTS = [1, 10, 60];

async function read(p: Physics, device: GPUDevice, buffer: GPUBuffer, size: number, label: string): Promise<Uint8Array> {
  if (size === 0) return new Uint8Array();
  return readBuffer(device, buffer, 0, size, label, (raw) => new Uint8Array(raw.slice(0)));
}

/** Zapisuje stan przed pierwszym krokiem, liczy kroki i zapisuje cząstki w punktach kontrolnych. */
async function dump(name: string, p: Physics, device: GPUDevice, extra: Record<string, unknown> = {}) {
  const dir = path.join(OUT, name);
  await mkdir(dir, { recursive: true });
  const b = p.buffers;
  const simulation = new ArrayBuffer(S.SIZEOF_Simulation);
  S.serializeSimulation(p.simulation, new DataView(simulation), 0);
  await writeFile(path.join(dir, "simulation.bin"), new Uint8Array(simulation));
  await writeFile(path.join(dir, "particles.bin"), await read(p, device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, "particles"));
  await writeFile(path.join(dir, "constraints.bin"), await read(p, device, b.constraintsBuffer, p.constraintCount * S.SIZEOF_Constraint, "constraints"));
  await writeFile(path.join(dir, "faces.bin"), await read(p, device, b.meshFacesBuffer, p.meshFaceCount * S.SIZEOF_MeshFace, "faces"));
  await writeFile(path.join(dir, "acc.bin"), await read(p, device, b.xpbdAccBuffer, S.SIZEOF_XpbdAccumulators, "xpbd_acc"));
  const meta = {
    dt: DT,
    checkpoints: CHECKPOINTS,
    particleCount: p.particleCount,
    constraintCount: p.constraintCount,
    faceCount: p.meshFaceCount,
    mpmCellSize: p.mpmCellSize,
    xpbdGridStrategy: p.xpbdGridStrategy,
    ...extra,
  };
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  let done = 0;
  for (const checkpoint of CHECKPOINTS) {
    for (; done < checkpoint; done++) p.step(DT, false);
    await device.queue.onSubmittedWorkDone();
    await writeFile(path.join(dir, `after_${checkpoint}.bin`),
      await read(p, device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, `after ${checkpoint}`));
  }
}

/** Grawitacja, podłoga z kolidera, dwie bryły z siatki spadające na siebie i na podłogę, lina na kotwicy, wir. */
function boxes(p: Physics, strategy: "counting" | "radix") {
  p.disableFractureMachinery = true;
  p.xpbdGridStrategy = strategy;
  setGlobalForce(p, [0, -9.81]);
  setForce(p, 1, { field: "vortex", pos: [3, 3], size: [2, 2, 0, 0], force: [6, 0] });
  p.setColliders([{ ...emptyCollider(), shape: "box", size: [8, 0.5, 0, 0], pos: [0, 0], enabled: true, friction: 0.5 }]);
  const a = mkGridMesh([-1.5, 1], 4, 3, 0.4, { radius: 0.15 });
  spawnMesh(p, a.particles, a.constraints, a.faces);
  const b = mkGridMesh([-1.1, 2.8], 3, 3, 0.4, { radius: 0.15, material: "wood" });
  spawnMesh(p, b.particles, b.constraints, b.faces);
  const rope = Array.from({ length: 9 }, (_, i) => mkParticle([3 + i * 0.3, 5], { radius: 0.1, mass: 0.2 }));
  const links: S.Constraint[] = rope.slice(1).map((_, i) => mkDistance(i, i + 1, 0.3));
  links.push(mkAnchor(0, [3, 5]));
  spawnMesh(p, rope, links);
}

/**
 * Statyczny teren z siatki (więzy czysto statyczne poza constraint_order), koło pod strefą spin i grzałką,
 * ramię z kotwicą z tłumieniem, więzem kąta z silnikiem i więzem pola, dwie iteracje kolizji, focus na kole.
 */
function joints(p: Physics) {
  p.disableFractureMachinery = true;
  p.simulation.params.collisionIterations = 2;
  p.simulation.params.constraintIterations = 12;
  setGlobalForce(p, [0, -9.81]);
  const ground = mkGridMesh([-5, -1.5], 20, 1, 0.5, { radius: 0.2, isStatic: true });
  spawnMesh(p, ground.particles, ground.constraints, ground.faces);
  const wheel = mkGridMesh([-2, 0], 3, 3, 0.4, { radius: 0.15, material: "metal" });
  spawnMesh(p, wheel.particles, wheel.constraints, wheel.faces);
  const wheelId = p.particles[p.particleCount - 1]!.objectId;
  setForce(p, 1, { field: "spin", objectId: wheelId, pos: [-1.4, 0.6], size: [3, 3, 0, 0], force: [8, 0] });
  p.simulation.heaters[0] = {
    kind: "heater", shape: "box", size: [3, 3, 0, 0], pos: [-1.4, 0.6], rotation: 0,
    targetTemp: 300, power: 20, affectMpm: false, affectXpbd: true, enabled: true,
  } as S.GameObject;
  const arm = [mkParticle([2, 3], { radius: 0.1 }), mkParticle([2.6, 3], { radius: 0.1 }), mkParticle([3.2, 3.2], { radius: 0.1 }),
    mkParticle([2.6, 3.5], { radius: 0.1 })];
  spawnMesh(p, arm, [
    mkDistance(0, 1, 0.6), mkDistance(1, 2, Math.hypot(0.6, 0.2)), mkDistance(1, 3, 0.5), mkDistance(2, 3, Math.hypot(0.6, 0.3)),
    mkAngle(0, 1, 2, Math.PI - Math.atan2(0.2, 0.6), { motorTorque: 2 }),
    mkArea(1, 2, 3, 0.5 * Math.abs(0.6 * 0.5 - 0.2 * 0)),
    mkAnchor(0, [2, 3], { damping: 0.3 }),
  ]);
  p.focus = { objectId: wheelId, timeScale: 0.5 };
  p.markSimulationDirty();
  return { objectId: wheelId, timeScale: 0.5 };
}

const tests: UnitTest[] = [
  test("godot parity: joints, zones, focus", async (p, device) => {
    const focus = joints(p);
    await dump("joints", p, device, { focus });
  }),
  test("godot parity: boxes (counting)", async (p, device) => {
    boxes(p, "counting");
    await dump("boxes-counting", p, device);
  }),
  test("godot parity: boxes (radix)", async (p, device) => {
    boxes(p, "radix");
    await dump("boxes-radix", p, device);
  }),
];

registerSuite(tests);
