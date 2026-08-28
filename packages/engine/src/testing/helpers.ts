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
  };
}

export interface DistanceOpts {
  compliance?: number;
  breakThreshold?: number;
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
    isBoundary: false,
    collidesWithMpm: true,
    isRope: false,
    restValue,
    originalRest: restValue,
    breakThreshold: o.breakThreshold ?? 0,
    damage: 0,
    compliance: o.compliance ?? 1e-6,
    color: 0,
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
    color: 0,
    broken: false,
    lambda: 0,
  };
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
): void {
  p.spawnMeshObject({ particles, constraints, faces: [] } as S.MeshObject);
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

export function stepN(p: Physics, n: number, dt = 0.016): void {
  for (let i = 0; i < n; i++) p.step(dt, false);
}
