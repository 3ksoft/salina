// Zrzuty zgodności hosta C# (Godot) z Physics.ts: scenariusze XPBD na Node + Dawn.
//   bun run test --suite godot
// Każdy scenariusz zapisuje do packages/toy-g/generated/parity/<nazwa>/ stan GPU tuż przed pierwszym
// krokiem (cząstki, więzy, ścianki, xpbd_acc, Simulation z CPU) i cząstki po wybranych krokach.
// ParityTest.tscn w toy-g wczytuje ten sam stan, liczy te kroki w C# i porównuje.
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { registerSuite } from "../../engine/src/testing/node";
import { test, type UnitTest } from "../../engine/src/testing/harness";
import { mkAnchor, mkAngle, mkArea, mkDistance, mkGridMesh, mkMpmParticle, mkParticle, setForce, setGlobalForce, spawnMesh } from "../../engine/src/testing/helpers";
import { readBuffer } from "../../engine/src/physics/readback";
import { emptyCollider } from "../../engine/src/physics/simulation";
import { withConstraintDefaults } from "../../engine/src/physics/mesh";
import { buildRopeMesh, buildSolidMesh, buildTriangleMesh, type SolidMeshOptions } from "../../sandbox/src/loader/solidMesh";
import { attachChainEndpoints, type ChainEndpointAttachment } from "../../sandbox/src/loader/excalidraw";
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
async function dump(name: string, p: Physics, device: GPUDevice, extra: Record<string, unknown> = {},
  checkpoints = CHECKPOINTS) {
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
  const mpmBytes = () => read(p, device, b.mpmParticlesBuffer, p.mpmParticleCount * S.SIZEOF_MpmParticle, "mpm");
  if (p.mpmParticleCount > 0) await writeFile(path.join(dir, "mpm.bin"), await mpmBytes());
  const meta = {
    dt: DT,
    checkpoints,
    particleCount: p.particleCount,
    constraintCount: p.constraintCount,
    faceCount: p.meshFaceCount,
    mpmCellSize: p.mpmCellSize,
    xpbdGridStrategy: p.xpbdGridStrategy,
    fracture: !p.disableFractureMachinery,
    tearOnCrossing: p.tearOnCrossing,
    ...extra,
  };
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  let done = 0;
  for (const checkpoint of checkpoints) {
    for (; done < checkpoint; done++) p.step(DT, false);
    await device.queue.onSubmittedWorkDone();
    await writeFile(path.join(dir, `after_${checkpoint}.bin`),
      await read(p, device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, `after ${checkpoint}`));
    if (p.mpmParticleCount > 0) await writeFile(path.join(dir, `after_${checkpoint}_mpm.bin`), await mpmBytes());
  }
}

/**
 * MPM with XPBD: a water column and a gravel pile on a collider floor, a wooden box dropped into the water and a static
 * wall the water runs into (MPM↔XPBD collisions both ways, the reaction on the box through xpbd_acc.forces).
 */
function water(p: Physics) {
  p.disableFractureMachinery = true;
  setForce(p, 0, { force: [0, -9.81], size: [1e4, 1e4, 0, 0], affectMpm: true, affectXpbd: true });
  p.setColliders([{ ...emptyCollider(), shape: "box", size: [8, 0.5, 0, 0], pos: [0, 0], enabled: true, friction: 0.5 }]);
  const wall = mkGridMesh([3, 0.6], 1, 6, 0.4, { radius: 0.15, isStatic: true });
  spawnMesh(p, wall.particles, wall.constraints, wall.faces);
  const box = mkGridMesh([-1.2, 2.6], 3, 3, 0.3, { radius: 0.12, material: "wood" });
  spawnMesh(p, box.particles, box.constraints, box.faces);
  const f = Math.fround;
  const spacing = 0.12;
  const particles: S.MpmParticle[] = [];
  for (let i = 0; i < 24; i++) for (let j = 0; j < 14; j++)
    particles.push(mkMpmParticle([f(-2.4 + i * spacing), f(0.6 + j * spacing)], { mass: spacing * spacing, radius: 0.06, material: "water" }));
  for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++)
    particles.push(mkMpmParticle([f(1.5 + i * spacing), f(0.6 + j * spacing)],
      { mass: 1.6 * spacing * spacing, radius: 0.06, material: "gravel", solidFraction: 1 }));
  p.spawnMpm(particles);
}

/**
 * Zones on MPM: a heater under oil and water (boiling, burning in ambient air), a vortex and a cone fan, a water
 * drain, a pump with an outlet packing check, and reactions on.
 */
function zones(p: Physics) {
  p.disableFractureMachinery = true;
  const f = Math.fround;
  setForce(p, 0, { field: "gravity", force: [0, -9.81], size: [1e4, 1e4, 0, 0], affectMpm: true, affectXpbd: true, buoyancy: true });
  setForce(p, 1, { field: "vortex", pos: [2, 2], size: [1.2, 0, 0, 0], shape: "circle", force: [-12, 0], affectMpm: true });
  setForce(p, 2, { field: "cone", pos: [-3.5, 3], size: [2.5, 0, 0, 0], shape: "circle", force: [8, 2], affectMpm: true });
  p.simulation.heaters[0] = {
    kind: "heater", shape: "box", size: [1.2, 0.3, 0, 0], pos: [-1.5, 0.6], rotation: 0,
    targetTemp: 600, power: 20, affectMpm: true, affectXpbd: true, enabled: true,
  } as S.GameObject;
  p.simulation.absorbers[0] = {
    kind: "absorber", shape: "box", size: [0.6, 0.4, 0, 0], pos: [4.2, 0.8], rotation: 0,
    filterMaterials: 1 << 18, enabled: true, tally: 0,
  } as S.GameObject;
  p.simulation.params.enableReactions = 1;
  p.setColliders([{ ...emptyCollider(), shape: "box", size: [8, 0.5, 0, 0], pos: [0, 0], enabled: true, friction: 0.5 }]);
  p.setTransfers([{
    shape: "box", size: [0.5, 0.3, 0, 0], pos: [3, 0.8], rotation: 0, enabled: true, outlet: [0, 4], outletRadius: 0.2,
    // No rate limit: with one, which particles fit the substep's budget is a race of atomicAdd (the same count, other
    // particles), so positions could not match.
    outletVel: [-1, 0], filterMaterials: 0, rate: 0, maxPacking: 0.8, tally: 0,
  } as S.Transfer]);
  const particles: S.MpmParticle[] = [];
  const sp = 0.12;
  const block = (x0: number, y0: number, nx: number, ny: number, material: S.MpmType, mass: number, solidFraction = 0) => {
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++)
      particles.push(mkMpmParticle([f(x0 + i * sp), f(y0 + j * sp)], { mass: mass * sp * sp, radius: 0.06, material, solidFraction }));
  };
  block(-2.4, 0.6, 10, 5, "water", 1);
  block(-1.2, 0.6, 8, 4, "oil", 0.9);
  block(1.6, 1.6, 7, 7, "gravel", 1.6, 1);
  block(2.6, 0.6, 14, 6, "water", 1);
  p.spawnMpm(particles);
  p.markSimulationDirty();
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

/** Record type with its codec, for writing raw meshes. */
type Codec<T> = { size: number; write: (v: T, view: DataView, offset: number) => void; read: (view: DataView, offset: number) => T };
const PARTICLE: Codec<S.Particle> = { size: S.SIZEOF_Particle, write: S.serializeParticle, read: (v, o) => S.deserializeParticle(v, o) };
const CONSTRAINT: Codec<S.Constraint> = { size: S.SIZEOF_Constraint, write: S.serializeConstraint, read: S.deserializeConstraint };
const FACE: Codec<S.MeshFace> = { size: S.SIZEOF_MeshFace, write: S.serializeMeshFace, read: (v, o) => S.deserializeMeshFace(v, o) };

function encode<T>(items: T[], codec: Codec<T>): Uint8Array {
  const bytes = new ArrayBuffer(items.length * codec.size);
  const view = new DataView(bytes);
  items.forEach((item, i) => codec.write(item, view, i * codec.size));
  return new Uint8Array(bytes);
}

/** The records as C# will read them (f32, defaults filled in), so both sides spawn from the same values. */
function roundTrip<T>(items: T[], codec: Codec<T>): T[] {
  const view = new DataView(encode(items, codec).buffer);
  return items.map((_, i) => codec.read(view, i * codec.size));
}

type Op =
  | { op: "spawn"; mesh: number }
  | { op: "addConstraints"; mesh: number }
  | { op: "collide"; a: number; b: number; collide: boolean }
  | { op: "ghost"; group: number; on: boolean }
  | { op: "traction"; group: number; speed: number; grip: number }
  | { op: "reserve"; count: number }
  | { op: "anchorPos"; index: number; pos: [number, number]; vel?: [number, number] }
  | { op: "remove"; index: number }
  | { op: "attachRopes"; meshes: number[] };

/**
 * World changes for C# to repeat: each op runs in TS at once and is written down with the number of steps done
 * before it. Meshes go to mesh_<k>_{particles,constraints,faces}.bin.
 */
class Script {
  readonly ops: (Op & { at: number })[] = [];
  private meshes = 0;
  steps = 0;
  constructor(private readonly p: Physics, private readonly dir: string) {}

  private async mesh(particles: S.Particle[], constraints: S.Constraint[], faces: S.MeshFace[]) {
    const k = this.meshes++;
    const prefix = path.join(this.dir, `mesh_${k}`);
    await writeFile(`${prefix}_particles.bin`, encode(particles, PARTICLE));
    await writeFile(`${prefix}_constraints.bin`, encode(constraints, CONSTRAINT));
    await writeFile(`${prefix}_faces.bin`, encode(faces, FACE));
    return k;
  }

  async spawn(particles: S.Particle[], constraints: S.Constraint[] = [], faces: S.MeshFace[] = []) {
    const ps = roundTrip(particles, PARTICLE);
    const cs = roundTrip(constraints.map((c) => withConstraintDefaults({ ...c })), CONSTRAINT);
    const fs = roundTrip(faces.map((f) => ({ ...f, alive: f.alive !== false })), FACE);
    const mesh = await this.mesh(ps, cs, fs);
    const constraintOffset = this.p.constraintCount;
    const particleOffset = this.p.particleCount;
    if (!this.p.spawnMeshObject({ particles: ps, constraints: cs, faces: fs } as S.MeshObject)) throw new Error("spawn failed");
    this.ops.push({ at: this.steps, op: "spawn", mesh });
    return { mesh, constraintOffset, particleOffset, particleCount: this.p.particleCount - particleOffset,
      objectId: this.p.particles[this.p.particleCount - 1]!.objectId };
  }

  /** The loader's attach pass for both ends of each rope (C#: XpbdWorld.RopeEnds + AttachRopeEnds). */
  attachRopes(ropes: { mesh: number; particleOffset: number; particleCount: number }[]) {
    const ends: ChainEndpointAttachment[] = ropes.flatMap((r) => [r.particleOffset, r.particleOffset + r.particleCount - 1].map((i) => {
      const q = this.p.particles[i]!;
      return { chainIdx: i, chainCollisionGroupId: q.collisionGroupId, pos: [q.pos[0], q.pos[1]] as [number, number], radius: q.radius };
    }));
    attachChainEndpoints(this.p, ends);
    this.ops.push({ at: this.steps, op: "attachRopes", meshes: ropes.map((r) => r.mesh) });
  }

  async addConstraints(constraints: S.Constraint[]) {
    const cs = roundTrip(constraints.map((c) => withConstraintDefaults({ ...c })), CONSTRAINT);
    const mesh = await this.mesh([], cs, []);
    const first = this.p.constraintCount;
    this.p.addConstraints(cs);
    this.ops.push({ at: this.steps, op: "addConstraints", mesh });
    return first;
  }

  run(op: Op) {
    const p = this.p;
    switch (op.op) {
      case "collide": p.setGroupsCollide(op.a, op.b, op.collide); break;
      case "ghost": p.setGroupGhost(op.group, op.on); break;
      case "traction": p.setGroupTraction(op.group, { speed: op.speed, grip: op.grip }); break;
      case "reserve": if (!p.reserveContactGroups(op.count)) throw new Error("reserve failed"); break;
      case "anchorPos": p.setAnchorPos(op.index, op.pos, op.vel); break;
      case "remove": p.removeConstraint(op.index); break;
      default: throw new Error(`run: ${op.op}`);
    }
    this.ops.push({ at: this.steps, ...op });
  }
}

/**
 * Bodies spawned on an empty world, as C# spawns them from the same raw meshes: pooled and loader objectIds,
 * group masks, reserved contact channels, joints between bodies, an anchor moved and then removed, and a body
 * spawned in the middle of the run. C# compares the spawned buffers and then the positions.
 */
async function spawns(s: Script, p: Physics) {
  s.run({ op: "reserve", count: 2 });
  const a = mkGridMesh([-3, 1], 4, 2, 0.4, { radius: 0.15 });
  const boxA = await s.spawn(a.particles, a.constraints, a.faces);
  // Flipped winding (and a broken-edge mask) on one face: spawn must turn it counter-clockwise.
  const c = mkGridMesh([-2.6, 2.5], 3, 3, 0.4, { radius: 0.15, material: "wood" });
  const f0 = c.faces[0]!;
  c.faces[0] = { ...f0, idxB: f0.idxC, idxC: f0.idxB, brokenEdges: 1 } as S.MeshFace;
  const boxC = await s.spawn(c.particles, c.constraints, c.faces);
  s.run({ op: "collide", a: boxA.objectId, b: boxC.objectId, collide: false });
  // Loader objectId on every particle.
  const d = mkGridMesh([1, 1], 3, 2, 0.4, { radius: 0.15, material: "metal" });
  for (const q of d.particles) q.objectId = 40;
  await s.spawn(d.particles, d.constraints, d.faces);
  s.run({ op: "ghost", group: 40, on: true });
  s.run({ op: "traction", group: boxA.objectId, speed: 1.5, grip: 0.8 });
  const rope = Array.from({ length: 7 }, (_, i) => mkParticle([3 + i * 0.3, 4], { radius: 0.1, mass: 0.2 }));
  const links: S.Constraint[] = rope.slice(1).map((_, i) => mkDistance(i, i + 1, 0.3));
  links.push(mkAnchor(0, [3, 4]));
  const r = await s.spawn(rope, links);
  const anchor = r.constraintOffset + links.length - 1;
  // A joint between the rope's end and box D (global indices).
  const ropeEnd = p.particleCount - 1;
  await s.addConstraints([mkDistance(ropeEnd, ropeEnd - 7 - 5, 1.2)]);

  return {
    5: async () => s.run({ op: "anchorPos", index: anchor, pos: [2.5, 4.5], vel: [-3, 3] }),
    20: async () => s.run({ op: "remove", index: anchor }),
    30: async () => {
      const e = mkGridMesh([-0.5, 3], 2, 2, 0.4, { radius: 0.15 });
      await s.spawn(e.particles, e.constraints, e.faces);
    },
  };
}

/**
 * Bodies from the mesh builders (exact on both sides: a ready triangulation, an outline loop, ropes) and the
 * loader's rope attach pass: one rope from a static block to a hanging body, one rope left with a free end.
 */
async function builtBodies(s: Script, p: Physics) {
  const f = Math.fround;
  const opts = { material: "wood" as S.SolidType, radius: f(0.1), polyDensity: f(0.3), objectId: 0, isStatic: false,
    breakThreshold: f(0.1), temp: f(20) };
  const grid = (x0: number, y0: number, nx: number, ny: number, step: number) => {
    const points = [];
    for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) points.push({ x: f(x0 + i * step), y: f(y0 + j * step) });
    const indices: number[] = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i;
      indices.push(a, a + 1, a + nx + 2, a, a + nx + 2, a + nx + 1);
    }
    return { points, indices };
  };
  const block = grid(-1, 5, 3, 1, f(0.3));
  const top = buildTriangleMesh(block.points, block.indices, { ...opts, isStatic: true, material: "rock" })!;
  await s.spawn(top.particles, top.constraints, top.faces);
  const body = grid(-0.6, 1.5, 3, 2, f(0.3));
  const hanging = buildTriangleMesh(body.points, body.indices, { ...opts, bendingConstraints: true })!;
  await s.spawn(hanging.particles, hanging.constraints, hanging.faces);
  const hoop = buildSolidMesh(Array.from({ length: 24 }, (_, i) => ({ x: f(3 + Math.cos(i / 24 * 2 * Math.PI)), y: f(2 + 0.7 * Math.sin(i / 24 * 2 * Math.PI)) })),
    { ...opts, fill: "outline", bendingConstraints: true, material: "rubber" })!;
  await s.spawn(hoop.particles, hoop.constraints, hoop.faces);
  const ropeOpts = { material: "fabric" as S.SolidType, radius: f(0.06), polyDensity: f(0.2), objectId: 0, isStatic: false, temp: f(20) };
  const rope = buildRopeMesh([[f(-0.25), f(4.9)], [f(-0.2), f(3.5)], [f(-0.15), f(2.3)]], ropeOpts)!;
  const ropeA = await s.spawn(rope.particles, rope.constraints);
  const wire = buildRopeMesh([[f(5), f(6)], [f(6.5), f(6)]], { ...ropeOpts, material: "metal", bendingConstraints: true })!;
  const ropeB = await s.spawn(wire.particles, wire.constraints);
  s.attachRopes([ropeA, ropeB]);
  return {};
}

/** Triangulated grid (two triangles per cell) through the builder, f32 corner coordinates. */
function gridBody(x0: number, y0: number, nx: number, ny: number, step: number, opts: SolidMeshOptions) {
  const f = Math.fround;
  const points = [];
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) points.push({ x: f(x0 + i * step), y: f(y0 + j * step) });
  const indices: number[] = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const a = j * (nx + 1) + i;
    indices.push(a, a + 1, a + nx + 2, a, a + nx + 2, a + nx + 1);
  }
  return buildTriangleMesh(points, indices, opts)!;
}

/**
 * Fracture: a glass slab on two rock supports, a metal block dropped on its middle and a glass pane falling on
 * the floor. Edges break, faces die, vertices split every 16 frames; the allocator readback lands before the next
 * step on both sides. Particles of r 0.075 on a 0.15 grid: smaller ones slip through the cell diagonals and
 * tearOnCrossing cuts the slab apart before strain does.
 */
async function fractures(s: Script) {
  const f = Math.fround;
  const base = { radius: f(0.075), polyDensity: f(0.15), objectId: 0, isStatic: false, breakThreshold: f(0.1), temp: f(20) };
  for (const x of [-2.1, 1.7]) {
    const support = gridBody(x, 0.25, 2, 4, f(0.2), { ...base, material: "rock", isStatic: true, breakThreshold: 0 });
    await s.spawn(support.particles, support.constraints, support.faces);
  }
  // 0.02 above the supports' particles (radii 0.075 + 0.075), so nothing breaks from overlap at spawn. Glass at
  // threshold 0.1 shatters (damage spreads to neighbours): about 170 broken constraints, 37 dead faces, 1 split.
  const slab = gridBody(-2.4, 1.22, 32, 2, f(0.15), { ...base, material: "glass" });
  await s.spawn(slab.particles, slab.constraints, slab.faces);
  const block = gridBody(-0.3, 1.9, 4, 4, f(0.15), { ...base, material: "metal", breakThreshold: 0 });
  await s.spawn(block.particles, block.constraints, block.faces);
  const pane = gridBody(3, 2.2, 6, 1, f(0.15), { ...base, material: "glass" });
  await s.spawn(pane.particles, pane.constraints, pane.faces);
  return {};
}

/** A scenario of world changes from an empty world (Script), for C# to repeat; see spawns and builtBodies. */
async function scripted(name: string, p: Physics, device: GPUDevice,
  setup: (s: Script, p: Physics) => Promise<Record<number, () => Promise<void>>>, fracture = false,
  checkpoints = CHECKPOINTS) {
  const dir = path.join(OUT, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  p.disableFractureMachinery = !fracture;
  if (fracture) {
    // No grains from dead faces (random positions; ParityTest turns them off too) and no orphan scan (it compacts the
    // layout asynchronously; C# has none yet).
    p.fractureGrains = false;
    (p as unknown as { scanAndConvertOrphanParticles: () => void }).scanAndConvertOrphanParticles = () => {};
  }
  setGlobalForce(p, [0, -9.81]);
  p.setColliders([{ ...emptyCollider(), shape: "box", size: [10, 0.5, 0, 0], pos: [0, 0], enabled: true, friction: 0.6 }]);
  p.simulation.params.collisionIterations = 2;
  p.markSimulationDirty();
  const b = p.buffers;
  const simulation = new ArrayBuffer(S.SIZEOF_Simulation);
  S.serializeSimulation(p.simulation, new DataView(simulation), 0);
  await writeFile(path.join(dir, "simulation.bin"), new Uint8Array(simulation));
  await writeFile(path.join(dir, "acc.bin"), await read(p, device, b.xpbdAccBuffer, S.SIZEOF_XpbdAccumulators, "xpbd_acc"));
  const s = new Script(p, dir);
  const after = await setup(s, p);
  // The state right after the first ops, for a byte comparison.
  await writeFile(path.join(dir, "particles.bin"), await read(p, device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, "particles"));
  await writeFile(path.join(dir, "constraints.bin"), await read(p, device, b.constraintsBuffer, p.constraintCount * S.SIZEOF_Constraint, "constraints"));
  await writeFile(path.join(dir, "faces.bin"), await read(p, device, b.meshFacesBuffer, p.meshFaceCount * S.SIZEOF_MeshFace, "faces"));
  await writeFile(path.join(dir, "spawned_acc.bin"), await read(p, device, b.xpbdAccBuffer, S.SIZEOF_XpbdAccumulators, "xpbd_acc"));
  for (const checkpoint of checkpoints) {
    for (; s.steps < checkpoint; s.steps++) {
      await after[s.steps]?.();
      p.step(DT, false);
      // After a vertex split the allocator readback must land before the next step (C#: SynchronousSplitReadback),
      // so both sides dispatch the split particles from the same frame.
      if (fracture && !p.xpbdSpawnSafe) {
        await device.queue.onSubmittedWorkDone();
        for (let tries = 0; !p.xpbdSpawnSafe; tries++) {
          if (tries > 100) throw new Error("allocator readback after vertex split did not come back");
          await new Promise((r) => setTimeout(r, 1));
        }
      }
    }
    await device.queue.onSubmittedWorkDone();
    await writeFile(path.join(dir, `after_${checkpoint}.bin`),
      await read(p, device, b.particlesBuffer, p.particleCount * S.SIZEOF_Particle, `after ${checkpoint}`));
    // Fracture rewrites constraints (breaks, peeling, splits): C# compares them byte for byte at each checkpoint.
    if (fracture) await writeFile(path.join(dir, `after_${checkpoint}_constraints.bin`),
      await read(p, device, b.constraintsBuffer, p.constraintCount * S.SIZEOF_Constraint, `constraints after ${checkpoint}`));
  }
  // The world after the run, for comparing fracture where slot order is not deterministic (vertex-split allocation
  // races through atomics): counts, broken constraints and dead faces read back from the GPU.
  const constraints = await read(p, device, b.constraintsBuffer, p.constraintCount * S.SIZEOF_Constraint, "final constraints");
  const faces = await read(p, device, b.meshFacesBuffer, p.meshFaceCount * S.SIZEOF_MeshFace, "final faces");
  await writeFile(path.join(dir, "final_constraints.bin"), constraints);
  await writeFile(path.join(dir, "final_faces.bin"), faces);
  const cv = new DataView(constraints.buffer, constraints.byteOffset, constraints.byteLength);
  const fv = new DataView(faces.buffer, faces.byteOffset, faces.byteLength);
  let broken = 0, deadFaces = 0;
  for (let i = 0; i < p.constraintCount; i++) {
    const c = S.deserializeConstraint(cv, i * S.SIZEOF_Constraint) as { kind: string; broken?: boolean };
    if (c.kind !== "none" && c.broken) broken++;
  }
  for (let i = 0; i < p.meshFaceCount; i++) if (!S.deserializeMeshFace(fv, i * S.SIZEOF_MeshFace).alive) deadFaces++;
  const meta = {
    dt: DT, checkpoints, script: true, ops: s.ops,
    particleCount: 0, constraintCount: 0, faceCount: 0,
    mpmCellSize: p.mpmCellSize, xpbdGridStrategy: p.xpbdGridStrategy,
    fracture, tearOnCrossing: p.tearOnCrossing,
    final: { particleCount: p.particleCount, constraintCount: p.constraintCount, faceCount: p.meshFaceCount, broken, deadFaces },
  };
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
}

/**
 * Mesh builders (sandbox/src/loader/solidMesh.ts) on f32 inputs, for MeshParity in ParityTest.tscn: input.json and
 * the built particles, constraints and faces per case in generated/mesh-parity/<case>/.
 */
async function meshBuilders() {
  const root = path.join(REPO!, "packages/toy-g/generated/mesh-parity");
  await rm(root, { recursive: true, force: true });
  const f = Math.fround;
  const poly = (pts: [number, number][]) => pts.map(([x, y]) => ({ x: f(x), y: f(y) }));
  const ellipse = (cx: number, cy: number, rx: number, ry: number, n: number) =>
    poly(Array.from({ length: n }, (_, i) => [cx + rx * Math.cos((i / n) * 2 * Math.PI), cy + ry * Math.sin((i / n) * 2 * Math.PI)]));
  const base = { material: "rock" as S.SolidType, radius: f(0.12), polyDensity: f(0.3), objectId: 0, isStatic: false,
    breakThreshold: f(0.1), temp: f(20) };
  type Case = { name: string; input: Record<string, unknown>; mesh: { particles: S.Particle[]; constraints: S.Constraint[]; faces: S.MeshFace[] } | null };
  const cases: Case[] = [];
  const solid = (name: string, polygon: { x: number; y: number }[], opts: Partial<SolidMeshOptions>) => {
    const o = { ...base, ...opts } as SolidMeshOptions;
    cases.push({ name, input: { kind: "solid", polygon, opts: o }, mesh: buildSolidMesh(polygon, o) });
  };
  // Clockwise rectangle with a hole sticking out of its edge, bending along the outlines.
  solid("plate-hole", poly([[-2, -1], [-2, 1], [2, 1], [2, -1]]), {
    holes: [poly([[0.5, 0.6], [1.6, 0.6], [1.6, 1.4], [0.5, 1.4]]), poly([[-1.2, -0.4], [-0.6, -0.4], [-0.6, 0.2], [-1.2, 0.2]])],
    bendingConstraints: true, material: "wood", stiffness: f(2),
  });
  solid("disc-structural", ellipse(1, 2, 1.3, 0.9, 40), { shearConstraints: false, areaConstraints: false, boundarySpacing: f(0.2), material: "metal" });
  solid("hoop-outline", ellipse(0, 0, 1.5, 1, 48), { fill: "outline", bendingConstraints: true, material: "rubber" });
  // A ready triangulation with mixed winding and a long diagonal: exact comparison.
  const points = poly([[0, 0], [0.3, 0], [0.6, 0], [0.9, 0.05], [0, 0.3], [0.3, 0.3], [0.6, 0.3], [0.9, 0.35], [0.45, 0.7]]);
  const indices = [0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 4, 5, 8, 5, 6, 8, 6, 8, 7];
  const tri = { ...base, bendingConstraints: true, stiffness: f(0.5), material: "glass" as S.SolidType };
  cases.push({ name: "triangles", input: { kind: "triangles", points, indices, opts: tri }, mesh: buildTriangleMesh(points, indices, tri) });
  const ropePoints: [number, number][] = [[0, 0], [1.3, 0.4], [1.31, 2]].map(([x, y]) => [f(x!), f(y!)]);
  const rope = { material: "metal" as S.SolidType, radius: f(0.1), polyDensity: f(0.25), objectId: 7, isStatic: false, temp: f(35),
    stiffness: f(3), collidesWithMpm: false, bendingConstraints: true };
  cases.push({ name: "rope", input: { kind: "rope", points: ropePoints.map(([x, y]) => ({ x, y })), opts: rope }, mesh: buildRopeMesh(ropePoints, rope) });

  for (const c of cases) {
    if (!c.mesh) throw new Error(`mesh builder ${c.name} built nothing`);
    const dir = path.join(root, c.name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "input.json"), JSON.stringify(c.input, null, 2) + "\n");
    await writeFile(path.join(dir, "particles.bin"), encode(c.mesh.particles, PARTICLE));
    await writeFile(path.join(dir, "constraints.bin"), encode(c.mesh.constraints, CONSTRAINT));
    await writeFile(path.join(dir, "faces.bin"), encode(c.mesh.faces, FACE));
  }
}

const tests: UnitTest[] = [
  test("godot parity: mesh builders", async () => {
    await meshBuilders();
  }),
  test("godot parity: spawns, group masks, joints, anchors", async (p, device) => {
    await scripted("spawns", p, device, spawns);
  }),
  test("godot parity: built bodies and attached ropes", async (p, device) => {
    await scripted("built", p, device, builtBodies);
  }),
  test("godot parity: fracture and vertex splits", async (p, device) => {
    // Around the vertex splits (every 16 frames: the allocator readback lands between steps 16 and 17).
    await scripted("fracture", p, device, fractures, true, [1, 10, 15, 16, 17, 20, 30, 31, 32, 33, 40, 47, 48, 49, 60]);
  }),
  test("godot parity: joints, zones, focus", async (p, device) => {
    const focus = joints(p);
    await dump("joints", p, device, { focus });
  }),
  test("godot parity: water, gravel and a floating box (MPM)", async (p, device) => {
    water(p);
    // Bit-exact positions through step 60 (ParityTest MpmTolerance.ExactSteps).
    await dump("water", p, device, {}, [1, 10, 20, 30, 60]);
  }),
  test("godot parity: zones, heat and reactions on MPM", async (p, device) => {
    zones(p);
    // Two TS runs match bit for bit (the MPM grid sums in fixed point), but Dawn (Tint) and naga with glslang round
    // some expressions differently, and boiling and burning thresholds amplify that: after ~10 steps they pick other
    // particles, then only statistics compare.
    await dump("zones", p, device, { mpmTolerance: { exactSteps: 10, mean: 0.5, minCount: 6, countFraction: 0.25 } },
      [1, 10, 20, 30, 60]);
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
