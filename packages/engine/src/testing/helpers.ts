// Buildery/pomocniki do zwięzłego pisania testów fizyki.
import type { Physics } from "../physics/Physics";
import * as S from "../util";

export interface ParticleOpts {
  vel?: [number, number]; // prędkość jako przemieszczenie PER KROK (Verlet: prevPos = pos - vel)
  mass?: number;
  radius?: number;
  friction?: number;
  isStatic?: boolean;
  material?: S.SolidType;
  temp?: number;
}

export interface MpmParticleOpts {
  vel?: [number, number];
  mass?: number;
  radius?: number;
  material?: S.MpmType;
  temp?: number;
  J?: number;
  solidFraction?: number;
  F0?: [number, number];
  F1?: [number, number];
}

export function mkParticle(pos: [number, number], o: ParticleOpts = {}): S.Particle {
  const vel = o.vel ?? [0, 0];
  return {
    kind: "particle",
    pos: [...pos],
    prevPos: [pos[0] - vel[0], pos[1] - vel[1]],
    mass: o.mass ?? 1,
    friction: o.friction ?? 0.5,
    radius: o.radius ?? 0.5,
    isStatic: o.isStatic ?? false,
    material: o.material ?? "rock",
    temp: o.temp ?? 20,
    objectId: 0,
    collisionGroupId: 0,
    wetness: 0,
    salinity: 0,
    damage: 0,
    topoIndex: [0, 0],
    flags: 0,
  };
}

export function mkMpmParticle(pos: [number, number], o: MpmParticleOpts = {}): S.MpmParticle {
  return {
    kind: "mpm_particle",
    pos: [...pos],
    vel: [...(o.vel ?? [0, 0])],
    C0: [0, 0],
    C1: [0, 0],
    F0: [...(o.F0 ?? [1, 0])],
    F1: [...(o.F1 ?? [0, 1])],
    material: o.material ?? "water",
    mass: o.mass ?? 1,
    radius: o.radius ?? Math.sqrt(o.mass ?? 1),
    temp: o.temp ?? 20,
    J: o.J ?? 1,
    solidFraction: o.solidFraction ?? 0,
    idle: 0,
    stuck: false,
  };
}

export interface DistanceOpts {
  compliance?: number;
  breakThreshold?: number;
  /** Luz jako wielokrotność rest (0 = brak granicy z tej strony). */
  minRatio?: number;
  maxRatio?: number;
  /** Krawędź kolizyjna (punkt–odcinek); oneSided: bryła po lewej stronie A→B. */
  isBoundary?: boolean;
  oneSided?: boolean;
  /** Strona bryły względem A→B: 1 = po lewej, 2 = po prawej (spawn z trójkątami liczy sam). */
  solidSide?: number;
  /** Segment liny (dwustronny, z testem przejścia punktu przez segment). */
  isRope?: boolean;
  /** Tłumienie XPBD względnego ruchu końców wzdłuż więzu. */
  damping?: number;
  /** Złącze między komponentami jednego obiektu: rozszczepianie go nie zrywa (1). */
  isJoint?: number;
}

export function mkDistance(
  idxA: number,
  idxB: number,
  restValue: number,
  o: DistanceOpts = {},
): S.DistanceConstraint {
  return {
    kind: "distance_constraint",
    idxA,
    idxB,
    isBoundary: o.isBoundary ?? false,
    collidesWithMpm: true,
    isRope: o.isRope ?? false,
    oneSided: o.oneSided ?? false,
    solidSide: o.solidSide ?? 0,
    isJoint: o.isJoint ?? 0,
    minRatio: o.minRatio ?? 0,
    maxRatio: o.maxRatio ?? 0,
    restValue,
    originalRest: restValue,
    breakThreshold: o.breakThreshold ?? 0,
    damage: 0,
    compliance: o.compliance ?? 1e-6,
    damping: o.damping ?? 0,
    broken: false,
    lambda: 0,
  };
}

export function mkArea(
  idxA: number,
  idxB: number,
  idxC: number,
  restArea: number,
  o: DistanceOpts = {},
): S.AreaConstraint {
  return {
    kind: "area_constraint",
    idxA,
    idxB,
    idxC,
    restValue: restArea,
    originalRest: restArea,
    breakThreshold: o.breakThreshold ?? 0,
    damage: 0,
    compliance: o.compliance ?? 1e-6,
    broken: false,
    lambda: 0,
  };
}

export interface AnchorOpts {
  compliance?: number;
  /** Limit impulsu (siła); 0 = bez limitu. */
  maxForce?: number;
  /** Tłumienie (siła na wu/s) ruchu względem celu; działa tylko z podatnością. */
  damping?: number;
}

export function mkAnchor(idxA: number, pos: [number, number], o: AnchorOpts = {}): S.AnchorConstraint {
  return {
    kind: "anchor_constraint",
    idxA,
    pos: [...pos],
    maxForce: o.maxForce ?? 0,
    damping: o.damping ?? 0,
    vel: [0, 0],
    compliance: o.compliance ?? 1e-6,
    broken: false,
    lambda: 0,
  };
}

export interface AngleOpts {
  compliance?: number;
  /** Dopuszczalne wychylenie od restValue; domyślnie pełny obrót = staw bez limitu. */
  minAngle?: number;
  maxAngle?: number;
  motorTorque?: number;
  motorCompliance?: number;
  /** Kąt B→C względem osi x świata (idxA pomijane — podaj idxB). */
  worldAxis?: boolean;
  /** Tłumienie silnika (moment na rad/s). */
  motorDamping?: number;
  /** Tempo obracania celu (rad/s). */
  motorRate?: number;
  /** Silnik obrotowy: GPU sam przesuwa cel o motorRate od kąta stawu (1). */
  motorSpin?: number;
  /** Staw między komponentami jednego obiektu: rozszczepianie go nie zrywa (1). */
  isJoint?: number;
}

/** Staw A → B (wierzchołek) → C o spoczynkowym kącie `restAngle` (radiany, jak jointAngle). */
export function mkAngle(
  idxA: number,
  idxB: number,
  idxC: number,
  restAngle: number,
  o: AngleOpts = {},
): S.AngleConstraint {
  return {
    kind: "angle_constraint",
    idxA,
    idxB,
    idxC,
    restValue: restAngle,
    originalRest: restAngle,
    minAngle: o.minAngle ?? -Math.PI,
    maxAngle: o.maxAngle ?? Math.PI,
    motorTorque: o.motorTorque ?? 0,
    motorCompliance: o.motorCompliance ?? 0.002,
    motorLambda: 0,
    worldAxis: o.worldAxis ?? false,
    motorDamping: o.motorDamping ?? 0,
    motorRate: o.motorRate ?? 0,
    motorSpin: o.motorSpin ?? 0,
    isJoint: o.isJoint ?? 0,
    compliance: o.compliance ?? 1e-6,
    broken: false,
    lambda: 0,
  };
}

/** Kąt A→B→C tym samym atan2 co solver (bending i angle_constraint). */
export const jointAngle = (
  a: readonly number[],
  b: readonly number[],
  c: readonly number[],
): number => {
  const dx0 = a[0]! - b[0]!;
  const dy0 = a[1]! - b[1]!;
  const dx1 = c[0]! - b[0]!;
  const dy1 = c[1]! - b[1]!;
  return Math.atan2(dx0 * dy1 - dy0 * dx1, dx0 * dx1 + dy0 * dy1);
};

export const wrapAngle = (x: number): number => {
  let v = x;
  while (v > Math.PI) v -= 2 * Math.PI;
  while (v < -Math.PI) v += 2 * Math.PI;
  return v;
};

/** Kroki symulacji do pierwszego odczytu sensorów (readback co trzecią klatkę) i jego wynik. */
export async function readSensorsOnce(p: Physics, steps = 3): Promise<S.Sensor[]> {
  let got: S.Sensor[] | null = null;
  p.onSensorsUpdated = (list) => {
    got = list.map((sensor) => ({ ...sensor }));
  };
  stepN(p, steps);
  await p.waitForGpu();
  for (let i = 0; i < 200 && got === null; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  p.onSensorsUpdated = null;
  if (got === null) throw new Error("sensory nie oddały odczytu po " + steps + " krokach");
  return got;
}

/** Signed area trójkąta (shoelace) — zgodne ze znakiem używanym w solverze. */
export const triArea = (
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): number => 0.5 * ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));

/** Spawnuje cząstki (+opcjonalnie constrainty) jako jeden MeshObject. */
export function spawnMesh(
  p: Physics,
  particles: S.Particle[],
  constraints: S.Constraint[] = [],
  faces: S.MeshFace[] = [],
): void {
  p.spawnMeshObject({ particles, constraints, faces } as S.MeshObject);
}

export interface GridMesh {
  particles: S.Particle[];
  constraints: S.Constraint[];
  faces: S.MeshFace[];
  /** Obwód (indeksy lokalne) w kolejności CCW — tylko dla prostokąta bez wyciętych komórek. */
  outline: number[];
}

/**
 * Bryła z siatki cząstek: komórki (nx × ny, bok `spacing`, lewy dolny róg `origin`), które
 * przepuszcza `keep`, po dwa trójkąty. Krawędzie siatki i przekątne to więzy; krawędź jednej
 * komórki (jeden trójkąt) jest brzegiem kolizyjnym. Stronę bryły brzegów liczy spawn.
 */
export function mkGridMesh(
  origin: [number, number],
  nx: number,
  ny: number,
  spacing: number,
  o: ParticleOpts = {},
  keep: (i: number, j: number) => boolean = () => true,
): GridMesh {
  const node = new Map<number, number>();
  const particles: S.Particle[] = [];
  const at = (i: number, j: number): number => {
    const key = j * (nx + 1) + i;
    let idx = node.get(key);
    if (idx === undefined) {
      idx = particles.length;
      node.set(key, idx);
      particles.push(mkParticle([origin[0] + i * spacing, origin[1] + j * spacing], o));
    }
    return idx;
  };
  const faces: S.MeshFace[] = [];
  const edgeFaces = new Map<number, number>();
  const edges: [number, number][] = [];
  const addEdge = (a: number, b: number) => {
    const key = Math.min(a, b) * 65536 + Math.max(a, b);
    const n = edgeFaces.get(key);
    if (n === undefined) edges.push([a, b]);
    edgeFaces.set(key, (n ?? 0) + 1);
  };
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!keep(i, j)) continue;
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i + 1, j + 1);
      const d = at(i, j + 1);
      faces.push({ idxA: a, idxB: b, idxC: c, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 });
      faces.push({ idxA: a, idxB: c, idxC: d, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 });
      addEdge(a, b);
      addEdge(b, c);
      addEdge(c, d);
      addEdge(d, a);
      // Przekątna należy do obu trójkątów komórki — dwa wpisy, więc nigdy nie jest brzegiem.
      addEdge(a, c);
      addEdge(a, c);
    }
  }
  const constraints = edges.map(([a, b]) => {
    const pa = particles[a]!.pos;
    const pb = particles[b]!.pos;
    const boundary = edgeFaces.get(Math.min(a, b) * 65536 + Math.max(a, b)) === 1;
    return mkDistance(a, b, Math.hypot(pb[0] - pa[0], pb[1] - pa[1]), { isBoundary: boundary });
  });
  const outline: number[] = [];
  for (let i = 0; i < nx; i++) outline.push(node.get(i)!);
  for (let j = 0; j < ny; j++) outline.push(node.get(j * (nx + 1) + nx)!);
  for (let i = nx; i > 0; i--) outline.push(node.get(ny * (nx + 1) + i)!);
  for (let j = ny; j > 0; j--) outline.push(node.get(j * (nx + 1))!);
  return { particles, constraints, faces, outline };
}

/** Punkt w wielokącie (parzystość przecięć). */
export function pointInPolygon(pt: readonly number[], poly: readonly (readonly number[])[]): boolean {
  let inside = false;
  for (let i = 0, k = poly.length - 1; i < poly.length; k = i++) {
    const a = poly[i]!;
    const b = poly[k]!;
    if (a[1]! > pt[1]! !== b[1]! > pt[1]! && pt[0]! < ((b[0]! - a[0]!) * (pt[1]! - a[1]!)) / (b[1]! - a[1]!) + a[0]!) {
      inside = !inside;
    }
  }
  return inside;
}

/** Ustawia globalną siłę (np. grawitację) obejmującą cały świat, tylko XPBD. */
export function setGlobalForce(p: Physics, force: [number, number]): void {
  setForce(p, 0, { force, size: [1e4, 1e4, 0, 0] });
}

export interface ForceOpts {
  field?: S.ForceField;
  shape?: S.SdfShape;
  size?: [number, number, number, number];
  pos?: [number, number];
  rotation?: number;
  force: [number, number];
  affectMpm?: boolean;
  affectXpbd?: boolean;
  buoyancy?: boolean;
  enabled?: boolean;
  objectId?: number;
  driveGain?: number;
  driveMaxAccel?: number;
  filterMaterials?: number;
  tear?: number;
}

/** Ustawia pojedynczy slot force-zone w Simulation. */
export function setForce(p: Physics, slot: number, o: ForceOpts): void {
  p.simulation.forces[slot] = {
    kind: "force",
    field: o.field ?? "force",
    shape: o.shape ?? "box",
    size: o.size ?? [1, 1, 0, 0],
    pos: o.pos ?? [0, 0],
    rotation: o.rotation ?? 0,
    force: o.force,
    affectMpm: o.affectMpm ?? false,
    affectXpbd: o.affectXpbd ?? true,
    buoyancy: o.buoyancy ?? false,
    enabled: o.enabled ?? true,
    objectId: o.objectId ?? 0,
    driveGain: o.driveGain ?? 0,
    driveMaxAccel: o.driveMaxAccel ?? 0,
    filterMaterials: o.filterMaterials ?? 0,
    tear: o.tear ?? 0,
  };
  p.markSimulationDirty();
}

/** Domyślne parametry solvera pod deterministyczne testy. */
export function setParams(
  p: Physics,
  o: {
    dt?: number;
    substeps?: number;
    damping?: number;
    constraintIterations?: number;
    collisionIterations?: number;
    jRelaxationRate?: number;
    worldBounds?: [number, number, number, number];
  } = {},
): void {
  p.simulation.params.dt = o.dt ?? 0.016;
  p.simulation.params.substeps = o.substeps ?? 1;
  p.simulation.params.globalDamping = o.damping ?? 0;
  if (o.constraintIterations !== undefined) p.simulation.params.constraintIterations = o.constraintIterations;
  if (o.collisionIterations !== undefined) p.simulation.params.collisionIterations = o.collisionIterations;
  if (o.jRelaxationRate !== undefined) p.simulation.params.jRelaxationRate = o.jRelaxationRate;
  if (o.worldBounds !== undefined) p.simulation.params.worldBounds = [...o.worldBounds];
  p.markSimulationDirty();
}

/** Dawne domyślne sandboksa (przed przejęciem strojenia z mniam): komórka MPM 0.5, MPM bez oporu przy
 * ścianach, samotnych kropel, parowania i limitów prędkości, spalanie z cząstek tlenu bez duszenia. Dla testów
 * mechanizmów skalibrowanych w tej skali (rozstaw cząstek ~komórka, progi z pomiarów przy tych parametrach).
 * resetState przywraca potem domyślne. */
export function sandboxProfile(p: Physics): void {
  p.mpmCellSize = 0.5;
  Object.assign(p.simulation.params, {
    mpmGasDamping: 0.995,
    mpmGasJitter: 2.5,
    mpmAmbientCooling: 0,
    mpmIsolatedLifetime: 0,
    mpmEvaporationRate: 0,
    mpmEvaporationThin: 0,
    mpmXpbdFluidResponse: 1,
    mpmWallDrag: 0,
    mpmEdgeSkin: 1,
    mpmSparseFluid: 0,
    mpmFluidJitterVertical: 1,
    mpmAmbientAir: 0,
    mpmBurnRate: 1,
    mpmOilBurnRate: 1,
    mpmSplinterBurnRate: 0.15,
    mpmSmotherDensity: 0,
    mpmBoilHeat: 0,
    mpmQuenchWater: 0,
    mpmMethaneSteamMax: 0.85,
    mpmSmokeFade: 0,
    mpmFlameCooling: 0,
    depenetrationSpeed: 5,
  });
  const set = (m: S.MpmType, o: Partial<S.MpmMaterial>) => {
    const v = new DataView(new ArrayBuffer(1));
    S.serializeMpmType(m, v, 0);
    const k = v.getUint8(0);
    p.simulation.materials[k] = { ...p.simulation.materials[k]!, ...o };
  };
  set("water", { bulkModulus: 1500, maxSpeed: 0 });
  set("brine", { bulkModulus: 1500, maxSpeed: 0 });
  set("oil", { bulkModulus: 700 });
  set("lava", { bulkModulus: 1500 });
  set("gravel", { gamma: 8, maxSpeed: 0 });
  set("splinter", { bulkModulus: 800, maxSpeed: 0 });
  set("methane", { density: 0.55, maxSpeed: 0 });
  set("co", { gasExpansion: 0.4, maxSpeed: 0 });
  set("steam", { maxSpeed: 0 });
  p.markSimulationDirty();
}

/** Zrywa wgrane już więzy (jak gra kilofem): broken na kopii CPU i zapis na GPU. Więz zerwany przed spawnem
 * nie trafia do bufora (spawnMeshObject go pomija), więc topologia siatki nie widzi, że krawędź pękła. */
export function breakConstraints(p: Physics, device: GPUDevice, indices: Iterable<number>): void {
  p.notifyXpbdWrite();
  for (const k of indices) {
    const c = p.constraints[k] as S.DistanceConstraint | undefined;
    if (!c || c.kind !== "distance_constraint") continue;
    c.broken = true;
    const raw = new ArrayBuffer(S.SIZEOF_Constraint);
    S.serializeConstraint(c, new DataView(raw), 0);
    device.queue.writeBuffer(p.buffers.constraintsBuffer, k * S.SIZEOF_Constraint, raw);
  }
}

export function stepN(p: Physics, n: number, dt = 0.016): void {
  for (let i = 0; i < n; i++) p.step(dt, false);
}
