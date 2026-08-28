import type { Physics } from "../../../engine/src/physics/Physics";
import * as S from "../../../engine/src/util";
import {
  mkArea,
  mkDistance,
  mkMpmParticle,
  mkParticle,
  setForce,
  setGlobalForce,
  spawnMesh,
  triArea,
} from "../../../engine/src/testing/helpers";
import type { BenchmarkRunConfig } from "./types";
import {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
} from "../loader/xpbdMaterialPhysics";

export interface BenchmarkScenarioSetup {
  worldBounds: [number, number, number, number];
  camera: { pos: [number, number]; zoom: number };
}

export type BenchmarkScenario = (
  physics: Physics,
  config: BenchmarkRunConfig,
) => BenchmarkScenarioSetup;

const num = (config: BenchmarkRunConfig, key: string, fallback: number): number => {
  const value = config[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
};

const solid = (config: BenchmarkRunConfig, key: string, fallback: S.SolidType): S.SolidType => {
  const value = config[key];
  return typeof value === "string" && value in S.DEFAULT_SOLID_MATERIALS
    ? (value as S.SolidType)
    : fallback;
};

const MPM_TYPE_ORDER: readonly S.MpmType[] = [
  "co", "gravel", "junk", "lava", "methane", "nitrogen", "oil", "oxygen", "splinter", "steam", "water",
];

const mpm = (config: BenchmarkRunConfig, key: string, fallback: S.MpmType): S.MpmType => {
  const value = config[key];
  return typeof value === "string" && MPM_TYPE_ORDER.includes(value as S.MpmType)
    ? value as S.MpmType
    : fallback;
};

const none = { kind: "none" } as S.GameObject;

export function clearSimulationObjects(physics: Physics): void {
  physics.simulation.absorbers.fill(none);
  physics.simulation.heaters.fill(none);
  physics.simulation.forces.fill(none);
  physics.zoneCount = 0;
  physics.markSimulationDirty();
}

function applyCommonParams(
  physics: Physics,
  config: BenchmarkRunConfig,
  worldBounds: [number, number, number, number],
): void {
  physics.simulation.params.substeps = num(config, "substeps", S.SimulationParamsDefaults.substeps);
  physics.simulation.params.constraintIterations = num(config, "constraintIterations", 4);
  physics.simulation.params.collisionIterations = num(config, "collisionIterations", 1);
  physics.simulation.params.globalDamping = num(config, "damping", 0.999);
  physics.simulation.params.worldBounds = [...worldBounds];
  physics.simulation.params.dt = 1 / 60;
  physics.markSimulationDirty();
}

function spawnStaticFloor(physics: Physics, y: number, minX = -6, maxX = 6): void {
  const spacing = 0.5;
  const particles: S.Particle[] = [];
  const constraints: S.Constraint[] = [];
  for (let x = minX; x <= maxX + 1e-6; x += spacing) {
    particles.push(mkParticle([x, y], { isStatic: true, radius: 0.2, material: "rock" }));
  }
  for (let i = 0; i + 1 < particles.length; i++) {
    constraints.push({ ...mkDistance(i, i + 1, spacing), isBoundary: true } as S.Constraint);
  }
  spawnMesh(physics, particles, constraints);
}

function spawnMaterialBox(
  physics: Physics,
  opts: {
    center: [number, number];
    size: number;
    material: S.SolidType;
    compliance: number;
    areaCompliance: number;
    breakThreshold: number;
    radius: number;
    velocity?: [number, number];
    pinTopRow?: boolean;
  },
): void {
  const mat = S.DEFAULT_SOLID_MATERIALS[opts.material];
  const half = opts.size / 2;
  const step = opts.size / 2;
  const pts: [number, number][] = [];
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      pts.push([opts.center[0] - half + x * step, opts.center[1] + half - y * step]);
    }
  }
  const idx = (x: number, y: number) => y * 3 + x;
  const constraints: S.Constraint[] = [];
  const addDistance = (a: number, b: number) => {
    const pa = pts[a]!;
    const pb = pts[b]!;
    constraints.push(mkDistance(a, b, Math.hypot(pa[0] - pb[0], pa[1] - pb[1]), {
      compliance: opts.compliance,
      breakThreshold: opts.breakThreshold,
    }));
  };
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 2; x++) addDistance(idx(x, y), idx(x + 1, y));
  }
  for (let x = 0; x < 3; x++) {
    for (let y = 0; y < 2; y++) addDistance(idx(x, y), idx(x, y + 1));
  }
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      addDistance(idx(x, y), idx(x + 1, y + 1));
      addDistance(idx(x + 1, y), idx(x, y + 1));
      const a = idx(x, y);
      const b = idx(x + 1, y);
      const c = idx(x + 1, y + 1);
      const d = idx(x, y + 1);
      constraints.push(mkArea(a, b, c, triArea(pts[a]!, pts[b]!, pts[c]!), {
        compliance: opts.areaCompliance,
        breakThreshold: opts.breakThreshold,
      }));
      constraints.push(mkArea(a, c, d, triArea(pts[a]!, pts[c]!, pts[d]!), {
        compliance: opts.areaCompliance,
        breakThreshold: opts.breakThreshold,
      }));
    }
  }

  spawnMesh(
    physics,
    pts.map((p, i) =>
      mkParticle(p, {
        material: opts.material,
        friction: mat.friction,
        mass: mat.density * opts.radius * opts.radius,
        radius: opts.radius,
        vel: opts.velocity,
        // pinTopRow: górny wiersz (idx 0..2) statyczny → blok wisi, grawitacja go rozciąga.
        isStatic: opts.pinTopRow === true && i < 3,
      }),
    ),
    constraints,
  );
}

function configureMpmMaterial(physics: Physics, config: BenchmarkRunConfig, material: S.MpmType): void {
  const index = MPM_TYPE_ORDER.indexOf(material);
  const current = physics.simulation.materials[index];
  if (!current) throw new Error(`Missing MPM material slot for ${material}`);
  physics.simulation.materials[index] = {
    ...current,
    blend: num(config, "blend", current.blend),
    bulkModulus: num(config, "bulkModulus", current.bulkModulus),
    gamma: num(config, "gamma", current.gamma),
    negativePressureScale: num(config, "negativePressureScale", current.negativePressureScale),
    viscosity: num(config, "viscosity", current.viscosity),
  };
  physics.simulation.params.mpmDamping = num(config, "mpmDamping", physics.simulation.params.mpmDamping);
  physics.simulation.params.mpmGasDamping = num(config, "mpmGasDamping", physics.simulation.params.mpmGasDamping);
  physics.simulation.params.jMin = num(config, "jMin", physics.simulation.params.jMin);
  physics.simulation.params.jMax = num(config, "jMax", physics.simulation.params.jMax);
  physics.simulation.params.jRelaxationRate = num(
    config,
    "jRelaxationRate",
    physics.simulation.params.jRelaxationRate,
  );
  physics.simulation.params.mpmXpbdStiffness = num(
    config,
    "mpmXpbdStiffness",
    physics.simulation.params.mpmXpbdStiffness,
  );
  physics.simulation.params.mpmXpbdMaxForce = num(
    config,
    "mpmXpbdMaxForce",
    physics.simulation.params.mpmXpbdMaxForce,
  );
  physics.markSimulationDirty();
}

function spawnMpmBlock(
  physics: Physics,
  material: S.MpmType,
  center: [number, number],
  size: [number, number],
  spacing: number,
  initialJ = 1,
  perturbation = 0,
): void {
  const particles: S.MpmParticle[] = [];
  const materialDefaults = material in S.DEFAULT_FLUID_MATERIALS
    ? S.DEFAULT_FLUID_MATERIALS[material as S.FluidType]
    : S.DEFAULT_GAS_MATERIALS[material as S.GasType];
  const startX = center[0] - size[0] / 2 + spacing / 2;
  const startY = center[1] - size[1] / 2 + spacing / 2;
  for (let x = startX; x < center[0] + size[0] / 2; x += spacing) {
    for (let y = startY; y < center[1] + size[1] / 2; y += spacing) {
      const direction = particles.length % 2 === 0 ? 1 : -1;
      particles.push(mkMpmParticle([x, y], {
        material,
        mass: materialDefaults.density * spacing * spacing,
        J: initialJ,
        vel: [direction * perturbation, -direction * perturbation],
      }));
    }
  }
  physics.spawnMpm(particles);
}

export const BENCHMARK_SCENARIOS: Record<string, BenchmarkScenario> = {
  distance_pair(physics, config) {
    const compliance = num(config, "compliance", 1e-6);
    const worldBounds: [number, number, number, number] = [-5, -5, 5, 5];
    applyCommonParams(physics, config, worldBounds);
    spawnMesh(
      physics,
      [mkParticle([0, 0]), mkParticle([0, 1])],
      [mkDistance(0, 1, 2, { compliance, breakThreshold: 8 })],
    );
    return { worldBounds, camera: { pos: [0, 0.8], zoom: 7 } };
  },

  hanging_link(physics, config) {
    const compliance = num(config, "compliance", 1e-6);
    const worldBounds: [number, number, number, number] = [-6, -8, 6, 6];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    spawnMesh(
      physics,
      [mkParticle([0, 4], { isStatic: true }), mkParticle([0, 2])],
      [mkDistance(0, 1, 2, { compliance, breakThreshold: 8 })],
    );
    return { worldBounds, camera: { pos: [0, 0], zoom: 4 } };
  },

  triangle_area(physics, config) {
    const compliance = num(config, "compliance", 1e-6);
    const worldBounds: [number, number, number, number] = [-6, -6, 6, 6];
    applyCommonParams(physics, config, worldBounds);
    const pts: [number, number][] = [
      [-1.2, -0.8],
      [1.2, -0.8],
      [0.15, 1.1],
    ];
    const restA = triArea(pts[0], pts[1], pts[2]);
    spawnMesh(
      physics,
      pts.map((p) => mkParticle(p)),
      [
        mkDistance(0, 1, 2.4, { compliance, breakThreshold: 8 }),
        mkDistance(1, 2, 2.2, { compliance, breakThreshold: 8 }),
        mkDistance(2, 0, 2.2, { compliance, breakThreshold: 8 }),
        mkArea(0, 1, 2, restA, { compliance, breakThreshold: 0 }),
      ],
    );
    return { worldBounds, camera: { pos: [0, 0], zoom: 6 } };
  },

  soft_square(physics, config) {
    const compliance = num(config, "compliance", 1e-6);
    const worldBounds: [number, number, number, number] = [-6, -8, 6, 6];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    const pts: [number, number][] = [
      [-1, 2],
      [1, 2],
      [1, 0],
      [-1, 0],
    ];
    const constraints: S.Constraint[] = [
      mkDistance(0, 1, 2, { compliance, breakThreshold: 8 }),
      mkDistance(1, 2, 2, { compliance, breakThreshold: 8 }),
      mkDistance(2, 3, 2, { compliance, breakThreshold: 8 }),
      mkDistance(3, 0, 2, { compliance, breakThreshold: 8 }),
      mkDistance(0, 2, Math.SQRT2 * 2, { compliance, breakThreshold: 8 }),
      mkDistance(1, 3, Math.SQRT2 * 2, { compliance, breakThreshold: 8 }),
      mkArea(0, 1, 2, triArea(pts[0], pts[1], pts[2]), { compliance, breakThreshold: 0 }),
      mkArea(0, 2, 3, triArea(pts[0], pts[2], pts[3]), { compliance, breakThreshold: 0 }),
    ];
    spawnMesh(physics, pts.map((p) => mkParticle(p)), constraints);
    return { worldBounds, camera: { pos: [0, -0.8], zoom: 4.5 } };
  },

  cloth_grid(physics, config) {
    physics.xpbdGridStrategy = config.xpbdGridStrategy === "radix" ? "radix" : "counting";
    const size = Math.max(4, Math.floor(num(config, "gridSize", 32)));
    const spacing = num(config, "spacing", 0.3);
    const compliance = num(config, "compliance", 1e-5);
    const extent = (size - 1) * spacing;
    const worldBounds: [number, number, number, number] = [
      -extent * 0.75,
      -extent - 2,
      extent * 0.75,
      4,
    ];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    const particles: S.Particle[] = [];
    const constraints: S.Constraint[] = [];
    const index = (x: number, y: number) => y * size + x;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        particles.push(mkParticle([
          (x - (size - 1) * 0.5) * spacing,
          2 - y * spacing,
        ], {
          radius: spacing * 0.35,
          isStatic: y === 0 && (x === 0 || x === size - 1),
          material: "jello",
        }));
      }
    }
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (x + 1 < size) {
          constraints.push(mkDistance(index(x, y), index(x + 1, y), spacing, {
            compliance,
          }));
        }
        if (y + 1 < size) {
          constraints.push(mkDistance(index(x, y), index(x, y + 1), spacing, {
            compliance,
          }));
        }
      }
    }
    spawnMesh(physics, particles, constraints);
    return {
      worldBounds,
      camera: { pos: [0, 1 - extent * 0.5], zoom: Math.max(0.8, 10 / extent) },
    };
  },

  collision_constraint(physics, config) {
    const compliance = num(config, "compliance", 1e-6);
    const worldBounds: [number, number, number, number] = [-7, -7, 7, 7];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    spawnStaticFloor(physics, -2);
    spawnMesh(
      physics,
      [
        mkParticle([-0.9, 2], { isStatic: true }),
        mkParticle([0.9, 2], { isStatic: true }),
        mkParticle([0, 0.5]),
      ],
      [
        mkDistance(0, 2, 2, { compliance, breakThreshold: 8 }),
        mkDistance(1, 2, 2, { compliance, breakThreshold: 8 }),
      ],
    );
    return { worldBounds, camera: { pos: [0, -0.4], zoom: 4.5 } };
  },

  material_drop(physics, config) {
    const material = solid(config, "material", "glass");
    const compliance = num(config, "compliance", 1e-4);
    const breakThreshold = num(config, "breakThreshold", 2.0);
    const worldBounds: [number, number, number, number] = [-7, -5, 7, 8];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    spawnStaticFloor(physics, -2);
    spawnMaterialBox(physics, {
      center: [0, 2.5],
      size: 2.2,
      material,
      compliance,
      areaCompliance: compliance * 0.1,
      breakThreshold,
      radius: 0.22,
    });
    return { worldBounds, camera: { pos: [0, 1], zoom: 4.2 } };
  },

  material_impact(physics, config) {
    const material = solid(config, "material", "glass");
    const compliance = num(config, "compliance", 1e-4);
    const breakThreshold = num(config, "breakThreshold", 2.0);
    const impactVelocity = num(config, "impactVelocity", 0.08);
    const worldBounds: [number, number, number, number] = [-7, -5, 7, 8];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    spawnStaticFloor(physics, -2);
    spawnMaterialBox(physics, {
      center: [0, 1.15],
      size: 2.2,
      material,
      compliance,
      areaCompliance: compliance * 0.1,
      breakThreshold,
      radius: 0.22,
      velocity: [0, -impactVelocity],
    });
    return { worldBounds, camera: { pos: [0, 0.6], zoom: 4.6 } };
  },

  // Mierzy zróżnicowanie sztywności materiału: blok wisi za górny wiersz, grawitacja go
  // rozciąga. Compliance/break brane Z MATERIAŁU (util xpbdMaterialPhysics — ta sama ścieżka
  // co excalidraw), NIE z configu. maxStretchStrain w spoczynku ∝ complianceScale:
  // guma rozciąga się mocno, szkło/metal ledwo. Deterministyczne (bez uderzenia).
  material_stiffness(physics, config) {
    const material = solid(config, "material", "rubber");
    // complianceMult: globalny mnożnik na materiałowe compliance — do sweepu, żeby znaleźć
    // zakres, w którym miękkie materiały wyraźnie się uginają, a sztywne zostają sztywne.
    const mult = num(config, "complianceMult", 1);
    const worldBounds: [number, number, number, number] = [-7, -8, 7, 6];
    applyCommonParams(physics, config, worldBounds);
    setGlobalForce(physics, [0, -9.81]);
    spawnMaterialBox(physics, {
      center: [0, 3],
      size: 3,
      material,
      // Baza × mult; GPU domnaża complianceScale/breakScale materiału (getConstraintMaterialScales).
      compliance: CONSTRAINT_BASE_COMPLIANCE * mult,
      areaCompliance: AREA_CONSTRAINT_BASE_COMPLIANCE * mult,
      breakThreshold: num(config, "breakThreshold", 0),
      radius: 0.3,
      pinTopRow: true,
    });
    return { worldBounds, camera: { pos: [0, 0], zoom: 3.5 } };
  },

  mpm_rest(physics, config) {
    const material = mpm(config, "material", "water");
    const worldBounds: [number, number, number, number] = [-8, 0, 8, 12];
    applyCommonParams(physics, config, worldBounds);
    configureMpmMaterial(physics, config, material);
    spawnMpmBlock(
      physics,
      material,
      [0, 6],
      [3, 3],
      num(config, "spacing", 0.3),
      num(config, "initialJ", 0.9),
      num(config, "perturbation", 0.05),
    );
    return { worldBounds, camera: { pos: [0, 5], zoom: 3.5 } };
  },

  mpm_column(physics, config) {
    const material = mpm(config, "material", "water");
    const worldBounds: [number, number, number, number] = [-8, 0, 8, 12];
    applyCommonParams(physics, config, worldBounds);
    configureMpmMaterial(physics, config, material);
    setForce(physics, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
    });
    spawnMpmBlock(physics, material, [0, 5], [3, 5], num(config, "spacing", 0.3));
    return { worldBounds, camera: { pos: [0, 4], zoom: 3.5 } };
  },

  mpm_gas_buoyancy(physics, config) {
    const material = mpm(config, "material", "methane");
    const worldBounds: [number, number, number, number] = [-8, -8, 8, 12];
    applyCommonParams(physics, config, worldBounds);
    configureMpmMaterial(physics, config, material);
    physics.simulation.params.enableReactions = 0;
    setForce(physics, 0, {
      force: [0, -9.81],
      size: [100, 100, 0, 0],
      affectMpm: true,
      affectXpbd: false,
      buoyancy: true,
    });
    spawnMpmBlock(physics, material, [0, 1], [3, 3], num(config, "spacing", 0.3));
    return { worldBounds, camera: { pos: [0, 2], zoom: 3.2 } };
  },
};

export function setupBenchmarkScenario(
  physics: Physics,
  config: BenchmarkRunConfig,
): BenchmarkScenarioSetup {
  const scenario = String(config.scenario ?? "distance_pair");
  const setup = BENCHMARK_SCENARIOS[scenario];
  if (!setup) throw new Error(`Unknown benchmark scenario: ${scenario}`);
  return setup(physics, config);
}
