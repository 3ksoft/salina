import { World } from "miniplex";
import type { Physics } from "../../engine/src/physics/Physics";
import type { Renderer } from "../../renderer/src/core/Renderer";
import * as S from "../../engine/src/util";
import { loadExcalidrawScene } from "../../sandbox/src/loader/excalidraw";
import { buildRopeMesh, buildSolidMesh } from "../../sandbox/src/loader/solidMesh";
import { ZoneSystem } from "../../sandbox/src/systems/ZoneSystem";
import type { Entity } from "../../sandbox/src/types";
import clothRaw from "../../sandbox/src/scenes/cloth.excalidraw?raw";
import breakRaw from "../../sandbox/src/scenes/break.excalidraw?raw";

export type ScenarioId = "cloth" | "break" | "mpm" | "mixed";
export type SizeTier = "S" | "M" | "L";

export interface ScenarioMeta {
  id: ScenarioId;
  label: string;
  short: string;
  description: string;
}

export const SCENARIOS: readonly ScenarioMeta[] = [
  {
    id: "cloth",
    label: "Cloth (XPBD)",
    short: "Cloth",
    description: "XPBD cloth from cloth.excalidraw falling onto 3 posts — constraint solver and mesh collisions",
  },
  {
    id: "break",
    label: "Break (Fracture)",
    short: "Break",
    description: "Fracturing solids from break.excalidraw + constraint breaking, vertex splits and debris",
  },
  {
    id: "mpm",
    label: "MPM (Fluid + Gravel)",
    short: "MPM",
    description: "Water + gravel in a basin — MPM sorting, P2G, GridSolve, G2P and collider collisions",
  },
  {
    id: "mixed",
    label: "MPM + XPBD",
    short: "Mixed",
    description: "Breakable XPBD blocks + ropes + water and gravel — full coupling as in games",
  },
];

export const SIZE_TIERS: readonly SizeTier[] = ["S", "M", "L"];

export interface BenchCaseSpec {
  id: string;
  scenario: ScenarioId;
  size: SizeTier;
  title: string;
  /** Docelowy opis skali do wyświetlenia w tabeli. */
  hint: string;
}

export function buildCaseList(scenarios: readonly ScenarioId[], sizes: readonly SizeTier[]): BenchCaseSpec[] {
  const hints: Record<ScenarioId, Record<SizeTier, string>> = {
    cloth: { S: "~850 P cloth", M: "~2.6k P cloth", L: "~5.5k P cloth" },
    break: { S: "~400 P fracture", M: "break.excalidraw (~1k P)", L: "tower + crusher (~1.7k P)" },
    mpm: { S: "1 000 MPM", M: "3 000 MPM", L: "8 000 MPM" },
    mixed: { S: "6 solids + 1k MPM", M: "10 solids + 2.5k MPM", L: "16 solids + 5k MPM" },
  };
  const out: BenchCaseSpec[] = [];
  for (const scenario of scenarios) {
    const meta = SCENARIOS.find((s) => s.id === scenario)!;
    for (const size of sizes) {
      out.push({
        id: `${scenario}-${size.toLowerCase()}`,
        scenario,
        size,
        title: `${meta.short} ${size}`,
        hint: hints[scenario][size],
      });
    }
  }
  return out;
}

function boxPoly(cx: number, cy: number, hw: number, hh: number): { x: number; y: number }[] {
  return [
    { x: cx - hw, y: cy - hh },
    { x: cx + hw, y: cy - hh },
    { x: cx + hw, y: cy + hh },
    { x: cx - hw, y: cy + hh },
  ];
}

function setGravity(physics: Physics, g = -9.81) {
  physics.simulation.forces[0] = {
    kind: "force",
    enabled: true,
    pos: [0, 0],
    size: [200, 200, 0, 0],
    rotation: 0,
    shape: "box",
    field: "gravity",
    force: [0, g],
    affectXpbd: true,
    affectMpm: true,
    buoyancy: true,
    objectId: 0,
    filterMaterials: 0,
    driveGain: 0,
    driveMaxAccel: 0,
    tear: 0,
  };
  physics.markSimulationDirty();
}

function makeCollider(pos: [number, number], hx: number, hy: number, rotation = 0): S.Collider {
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
    friction: 0.45,
    surfaceSpeed: 0,
    onlyGroup: 0,
    vel: [0, 0],
  } as S.Collider;
}

function makeMpm(x: number, y: number, material: S.MpmType, mass: number, radius: number): S.MpmParticle {
  return {
    kind: "mpm_particle",
    material,
    pos: [x, y],
    vel: [0, 0],
    C0: [0, 0],
    C1: [0, 0],
    F0: [1, 0],
    F1: [0, 1],
    mass,
    radius,
    temp: 20,
    J: 1,
    solidFraction: material === "water" ? 0 : 1,
    idle: 0,
    stuck: false,
  };
}

/** Klonuje scenę .excalidraw i ustawia `polyDensity` (oraz opcjonalnie `radius`) brył ruchomych dla S / M / L. */
function cloneExcalidrawWithDensity(raw: string, density: number, radius?: number): any {
  const parsed = JSON.parse(raw);
  for (const el of parsed.elements ?? []) {
    const salina = el?.customData?.salina;
    if (salina?.kind === "solid" && !salina.props?.isStatic && typeof salina.props?.polyDensity === "number") {
      salina.props.polyDensity = density;
      if (radius !== undefined) salina.props.radius = radius;
    }
  }
  return parsed;
}

async function setupCloth(physics: Physics, size: SizeTier) {
  const density = size === "S" ? 1.25 : size === "M" ? 0.72 : 0.48;
  const radius = size === "S" ? 0.22 : size === "M" ? 0.16 : 0.12;
  const scene = cloneExcalidrawWithDensity(clothRaw, density, radius);
  const world = new World<Entity>();
  const zones = new ZoneSystem(world, physics);
  zones.init();
  await loadExcalidrawScene(scene, world, physics);
  zones.update(0);
}

async function setupBreak(physics: Physics, size: SizeTier) {
  const density = size === "S" ? 1.1 : 0.7;
  const scene = cloneExcalidrawWithDensity(breakRaw, density);
  const world = new World<Entity>();
  const zones = new ZoneSystem(world, physics);
  zones.init();
  await loadExcalidrawScene(scene, world, physics);
  zones.update(0);

  if (size === "L") {
    // Dodatkowe łamliwe belki szklane i drewniane + ciężki blok metalowy z góry
    for (let k = 0; k < 4; k++) {
      const cx = -12 + (k % 2) * 24;
      const cy = 6 + Math.floor(k / 2) * 5;
      const beam = buildSolidMesh(boxPoly(cx, cy, 4.2, 1.1), {
        material: k % 2 === 0 ? "glass" : "wood",
        radius: 0.25,
        polyDensity: 0.75,
        objectId: 0,
        isStatic: false,
        breakThreshold: 0.14,
      });
      if (beam) physics.spawnMeshObject(beam);
    }
    const crusher = buildSolidMesh(boxPoly(0, 20, 4.5, 2.2), {
      material: "metal",
      radius: 0.3,
      polyDensity: 0.85,
      objectId: 0,
      isStatic: false,
      breakThreshold: 0,
    });
    if (crusher) physics.spawnMeshObject(crusher);
  }
}

function setupMpm(physics: Physics, size: SizeTier) {
  physics.simulation.params.worldBounds = [-24, -20, 24, 20];
  setGravity(physics, -9.81);
  // Niecka z koliderów (podłoga + lekko pochylone ścianki + centralny klin rozdzielający strumień)
  const colliders = [
    makeCollider([0, -18.5], 20, 1.0, 0),
    makeCollider([-18.5, -6], 1.0, 13, 0.08),
    makeCollider([18.5, -6], 1.0, 13, -0.08),
    makeCollider([0, -9], 2.6, 1.0, 0.35),
  ];
  colliders.forEach((c, i) => (physics.simulation.colliders[i] = c));
  physics.simulation.colliderCount = colliders.length;
  physics.markSimulationDirty();

  const count = size === "S" ? 1000 : size === "M" ? 3000 : 8000;
  const sp = size === "L" ? 0.18 : 0.22;
  const cols = size === "S" ? 50 : size === "M" ? 80 : 120;
  const halfSpan = ((cols - 1) * sp) / 2;
  const out: S.MpmParticle[] = [];
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = -halfSpan + col * sp;
    const y = -3 + row * sp;
    const isGravel = i % 3 === 0;
    const density = isGravel ? 1.6 : 1.0;
    out.push(makeMpm(x, y, isGravel ? "gravel" : "water", density * sp * sp, sp * 0.45));
  }
  physics.spawnMpm(out);
}

function setupMixed(physics: Physics, size: SizeTier) {
  physics.simulation.params.worldBounds = [-22, -18, 22, 18];
  setGravity(physics, -9.81);
  // Kosz z koliderów (jak w bosho-trash)
  const colliders = [
    makeCollider([0, -16.5], 15, 1.0, 0),
    makeCollider([-14.5, -4], 1.0, 13, 0),
    makeCollider([14.5, -4], 1.0, 13, 0),
  ];
  colliders.forEach((c, i) => (physics.simulation.colliders[i] = c));
  physics.simulation.colliderCount = colliders.length;
  physics.markSimulationDirty();

  const cfg =
    size === "S"
      ? { blocks: 6, cols: 3, density: 0.65, ropes: 2, mpm: 1000 }
      : size === "M"
        ? { blocks: 10, cols: 4, density: 0.56, ropes: 4, mpm: 2500 }
        : { blocks: 16, cols: 4, density: 0.48, ropes: 6, mpm: 5000 };

  for (let b = 0; b < cfg.blocks; b++) {
    const col = b % cfg.cols;
    const row = Math.floor(b / cfg.cols);
    const cx = -((cfg.cols - 1) * 2.4) + col * 4.8 + (row % 2) * 0.4;
    const cy = -12 + row * 3.8;
    const mat: S.SolidType = b % 3 === 0 ? "glass" : b % 3 === 1 ? "wood" : "rubber";
    const mesh = buildSolidMesh(boxPoly(cx, cy, 1.7, 1.25), {
      material: mat,
      radius: 0.24,
      polyDensity: cfg.density,
      objectId: 0,
      isStatic: false,
      breakThreshold: mat === "rubber" ? 0 : 0.2,
    });
    if (mesh) physics.spawnMeshObject(mesh);
  }

  for (let r = 0; r < cfg.ropes; r++) {
    const x = -10 + (r + 0.5) * (20 / cfg.ropes);
    const rope = buildRopeMesh(
      [
        [x, 15.5],
        [x + 0.6, 8.5],
      ],
      {
        material: "fabric",
        radius: 0.12,
        polyDensity: 0.45,
        objectId: 0,
        isStatic: false,
      },
    );
    if (rope) {
      rope.particles[0]!.isStatic = true;
      physics.spawnMeshObject(rope);
    }
  }

  const sp = 0.2;
  const mpmCols = size === "S" ? 60 : size === "M" ? 90 : 110;
  const halfSpan = Math.min(11.5, ((mpmCols - 1) * sp) / 2);
  const dx = (halfSpan * 2) / Math.max(1, mpmCols - 1);
  const mpm: S.MpmParticle[] = [];
  for (let i = 0; i < cfg.mpm; i++) {
    const x = -halfSpan + (i % mpmCols) * dx;
    const y = 3.5 + Math.floor(i / mpmCols) * sp;
    const isGravel = i % 3 === 0;
    mpm.push(makeMpm(x, y, isGravel ? "gravel" : "water", (isGravel ? 1.5 : 1.0) * sp * sp, sp * 0.45));
  }
  physics.spawnMpm(mpm);
}

export async function setupScenario(physics: Physics, spec: BenchCaseSpec): Promise<void> {
  if (spec.scenario === "cloth") await setupCloth(physics, spec.size);
  else if (spec.scenario === "break") await setupBreak(physics, spec.size);
  else if (spec.scenario === "mpm") setupMpm(physics, spec.size);
  else setupMixed(physics, spec.size);
}

export function autoFitCamera(renderer: Renderer, physics: Physics) {
  const [minX, minY, maxX, maxY] = physics.simulation.params.worldBounds;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const halfW = Math.max(4, (maxX - minX) / 2);
  const halfH = Math.max(4, (maxY - minY) / 2);
  const aspect = Math.max(0.25, renderer.width / Math.max(1, renderer.height));
  const zoom = Math.min(50 / (halfH * 1.08), (50 * aspect) / (halfW * 1.08));
  renderer.updateCamera(new Float32Array([cx, cy]), zoom);
}
