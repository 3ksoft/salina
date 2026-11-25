// Runtime'owe spawny zabawki. Solidy idą przez loadExcalidrawScene (mini-scena
// gamearea+prefab, objectIdStart z licznika — patrz LoadOptions), MPM (woda/wybuch)
// bezpośrednio przez physics.spawnMpm.
import type { AppEngine } from "../../sandbox/src/core/AppEngine";
import { loadExcalidrawScene } from "../../sandbox/src/loader/excalidraw";
import type { Physics } from "../../engine/src/physics/Physics";
import * as S from "../../engine/src/util";
import { spawnScene, type ToyElement } from "./prefabs";
import { buildBoxMesh } from "./mesh";
import { buildRagdoll, type RagdollJoint } from "./ragdoll";
import type { SolidType } from "../../engine/src/util";
import type { Entity } from "../../sandbox/src/types";
import { TUNING } from "./tuning";

// Licznik objectId kontynuowany między wywołaniami loadera — bez tego każde wywołanie
// numeruje od 1 i nowe meshe przestają kolidować ze starymi (collisionGroupId = objectId).
let nextObjectId = 1;
export const setNextObjectId = (v: number) => {
  nextObjectId = v;
};

/**
 * Nadaje prędkość początkową świeżo zespawnowanym cząstkom XPBD [start..particleCount).
 * Verlet: vel = (pos - prevPos) per SUBSTEP, więc offset to v * (dt / substeps).
 */
function kickTail(engine: AppEngine, start: number, vel: [number, number]) {
  const physics = engine.physics;
  const count = physics.particleCount - start;
  if (count <= 0 || (vel[0] === 0 && vel[1] === 0)) return;
  const subDt = engine.dt / Math.max(1, physics.simulation.params.substeps);
  const staging = new ArrayBuffer(count * S.SIZEOF_Particle);
  const view = new DataView(staging);
  for (let i = 0; i < count; i++) {
    const p = physics.particles[start + i]!;
    p.prevPos = [p.pos[0] - vel[0] * subDt, p.pos[1] - vel[1] * subDt];
    S.serializeParticle(p, view, i * S.SIZEOF_Particle);
  }
  engine.device.queue.writeBuffer(
    physics.buffers.particlesBuffer,
    start * S.SIZEOF_Particle,
    staging,
  );
}

/** Spawn prefaba XPBD z prędkością początkową (flick). */
export async function spawnSolid(
  engine: AppEngine,
  element: ToyElement,
  vel: [number, number] = [0, 0],
): Promise<void> {
  const start = engine.physics.particleCount;
  nextObjectId = await loadExcalidrawScene(
    spawnScene(element) as any,
    engine.world,
    engine.physics,
    { objectIdStart: nextObjectId },
  );
  kickTail(engine, start, vel);
}

/** Kostka przez BEZPOŚREDNI builder siatki (bez loadera excalidraw) — pełna kontrola
 * topologii; objectId przydziela silnik (fallback counter w spawnMeshObject). */
export function spawnBoxDirect(
  engine: AppEngine,
  material: SolidType,
  x: number,
  y: number,
  w: number,
  h: number,
  vel: [number, number] = [0, 0],
  breakPercent = 0,
  flags: { shearConstraints?: boolean; areaConstraints?: boolean; res?: number } = {},
): void {
  const start = engine.physics.particleCount;
  engine.physics.spawnMeshObject(buildBoxMesh({ material, x, y, w, h, breakPercent, ...flags }));
  kickTail(engine, start, vel);
}

/** Zespawnowany ragdoll: indeksy GLOBALNE (do testów i przyszłego sterowania stawami). */
export interface RagdollHandle {
  start: number;
  count: number;
  pins: [number, number][];
  joints: RagdollJoint[];
}

/** Ragdoll-manekin (ragdoll.ts): jeden MeshObject, objectId przydziela silnik. */
export function spawnRagdoll(
  engine: AppEngine,
  material: SolidType,
  x: number,
  y: number,
  height: number,
  vel: [number, number] = [0, 0],
  gravity: number = TUNING.gravity,
): RagdollHandle | null {
  const start = engine.physics.particleCount;
  const built = buildRagdoll({ material, x, y, height, gravity });
  engine.physics.spawnMeshObject(built.mesh);
  const count = engine.physics.particleCount - start;
  if (count === 0) return null; // odrzucony (limit cząstek/więzów)
  kickTail(engine, start, vel);
  return {
    start,
    count,
    pins: built.pins.map(([a, b]) => [a + start, b + start] as [number, number]),
    joints: built.joints.map((j) => ({ ...j, a: j.a + start, b: j.b + start, c: j.c + start })),
  };
}

const MPM_MATERIALS = { ...S.DEFAULT_FLUID_MATERIALS, ...S.DEFAULT_GAS_MATERIALS };

/** Spacing i rozmiar cząstki wg FAZY materiału (solid=sypkie dyski / fluid / gas). */
export const mpmPhaseParams = (
  material: S.MpmType,
): { spacing: number; size: number; phase: string } => {
  const phase = MPM_MATERIALS[material].phase as string;
  const M = TUNING.mpm;
  if (phase === "solid") return { spacing: M.solidSpacing, size: M.solidSize, phase };
  if (phase === "gas") return { spacing: M.gasSpacing, size: M.gasSize, phase };
  return { spacing: M.fluidSpacing, size: M.fluidSize, phase };
};

function mpmDisc(opts: {
  x: number;
  y: number;
  radius: number;
  spacing: number;
  /** Promień pojedynczej cząstki; default = spacing (stare zachowanie). */
  particleSize?: number;
  material: S.MpmType;
  vel?: [number, number];
  radialSpeed?: number;
  temp?: number;
  massScale?: number;
  jitter?: number;
}): S.MpmParticle[] {
  const parts: S.MpmParticle[] = [];
  const r2 = opts.radius * opts.radius;
  const jitter = opts.jitter ?? 0.25;
  const mass = MPM_MATERIALS[opts.material].density * opts.spacing * opts.spacing * (opts.massScale ?? 1);
  for (let px = opts.x - opts.radius; px <= opts.x + opts.radius; px += opts.spacing) {
    for (let py = opts.y - opts.radius; py <= opts.y + opts.radius; py += opts.spacing) {
      const dx = px - opts.x;
      const dy = py - opts.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      let vx = opts.vel?.[0] ?? 0;
      let vy = opts.vel?.[1] ?? 0;
      if (opts.radialSpeed) {
        const d = Math.sqrt(d2) || 1e-4;
        const ramp = 0.35 + 0.65 * (d / opts.radius);
        vx += (dx / d) * opts.radialSpeed * ramp;
        vy += (dy / d) * opts.radialSpeed * ramp;
      }
      parts.push({
        kind: "mpm_particle",
        pos: [
          px + (Math.random() - 0.5) * opts.spacing * jitter,
          py + (Math.random() - 0.5) * opts.spacing * jitter,
        ],
        vel: [vx, vy],
        C0: [0, 0],
        C1: [0, 0],
        F0: [1, 0],
        F1: [0, 1],
        mass,
        radius: opts.particleSize ?? opts.spacing,
        temp: opts.temp ?? 20,
        J: 1,
        solidFraction: 0,
        idle: 0,
        stuck: false,
        material: opts.material,
      });
    }
  }
  return parts;
}

/** Chlust wody: krążek MPM z opcjonalną prędkością (pour = małe krążki pod palcem).
 * `spacing` zostaje jako parametr (knob URL ?space nadpisuje default fazy fluid). */
export function spawnWater(
  physics: Physics,
  x: number,
  y: number,
  radius = 1.6,
  vel: [number, number] = [0, 0],
  spacing: number = TUNING.mpm.fluidSpacing,
) {
  const parts = mpmDisc({
    x,
    y,
    radius,
    spacing,
    particleSize: TUNING.mpm.fluidSize,
    material: "water",
    vel,
    jitter: TUNING.mpm.jitter,
  });
  if (parts.length) physics.spawnMpm(parts);
}

/** Blob dowolnego materiału MPM (menu spawn, kształt=koło). Spacing i rozmiar cząstki
 * z FAZY materiału (solid=sypkie/fluid/gas — patrz mpmPhaseParams i TUNING.mpm).
 * Para spawnuje się gorąca — w 20° natychmiast skropliłaby się w wodę. */
export function spawnMpmBlob(
  physics: Physics,
  material: S.MpmType,
  x: number,
  y: number,
  radius = 2.5,
  vel: [number, number] = [0, 0],
  spacingScale = 1,
) {
  const pp = mpmPhaseParams(material);
  const parts = mpmDisc({
    x,
    y,
    radius,
    spacing: pp.spacing * spacingScale,
    particleSize: pp.size,
    material,
    vel,
    jitter: TUNING.mpm.jitter,
    temp:
      material === "steam"
        ? TUNING.mpm.steamSpawnTemp
        : material === "lava"
          ? TUNING.mpm.lavaSpawnTemp
          : 20,
  });
  if (parts.length) physics.spawnMpm(parts);
}

/**
 * Bomba: przegrzany, przegęszczony krążek pary z radialnym kopem. Ciśnienie gazu robi
 * resztę — rozpycha wodę, przewraca stosy, a progi break w XPBD łamią meshe w zasięgu.
 */
// Aktywne podmuchy granatów: strefa radialna żyje blastFrames klatek SYMULACJI (licznik
// fizyki, nie czas ścienny) — slow-mo po wybuchu nie może skracać impulsu.
const blasts: { entity: Entity; until: number }[] = [];

/** Granat: krótki podmuch radialny (impuls dla brył i MPM) + mały obłoczek pary. */
export function explode(engine: AppEngine, x: number, y: number, gravity: number = TUNING.gravity) {
  const b = TUNING.bomb;
  const entity = engine.world.add({
    transform: { pos: { x, y } },
    force: {
      enabled: true,
      field: "radial",
      shape: "circle",
      size: [b.blastRadius, b.blastRadius, 0, 0],
      rotation: 0,
      force: { x: -b.blastG * gravity, y: 0 }, // ujemne = odpycha
      affectMpm: true,
      affectXpbd: true,
    },
  } as Entity);
  blasts.push({ entity, until: engine.physics.frameCount + b.blastFrames });
  spawnSteamPuff(engine.physics, x, y);
}

/** Zdejmuje wygasłe podmuchy — wołane co klatkę przez hosta. */
export function tickBlasts(engine: AppEngine) {
  for (let i = blasts.length - 1; i >= 0; i--) {
    if (engine.physics.frameCount < blasts[i]!.until) continue;
    engine.world.remove(blasts[i]!.entity);
    blasts.splice(i, 1);
  }
}

/** Reset świata czyści encje sam — tu tylko zapominamy uchwyty. */
export function clearBlasts() {
  blasts.length = 0;
}

function spawnSteamPuff(physics: Physics, x: number, y: number) {
  const b = TUNING.bomb;
  const parts = mpmDisc({
    x,
    y,
    radius: b.radius,
    spacing: b.spacing,
    material: "steam",
    radialSpeed: b.radialSpeed,
    temp: b.temp,
    massScale: b.massScale,
    jitter: b.jitter,
  });
  if (parts.length) physics.spawnMpm(parts);
}
