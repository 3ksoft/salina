import { assert, type UnitTest, test } from "../../../engine/src/testing/harness";
import { DEFAULT_SOLID_MATERIALS } from "../../../engine/src/util";
import { generateRunConfigs, runDirName } from "@/benchmarks/matrix";
import { collectConstraintMetrics, collectMpmMetrics, emptyConstraintMetrics, isRunStable, stopReasonForMetrics } from "@/benchmarks/metrics";

export const BENCHMARK_TESTS: UnitTest[] = [
  test("7.1 benchmark matrix generuje kartesian parametrów", () => {
    const configs = generateRunConfigs({
      scenario: ["distance_pair", "triangle_area"],
      constraintIterations: [1, 4],
      damping: [0.999],
    });
    assert(configs.length === 4, `expected 4 configs, got ${configs.length}`);
    assert(configs.some((c) => c.scenario === "triangle_area" && c.constraintIterations === 4), "missing combo");
  }),

  test("7.2 benchmark runDirName jest stabilne i URL-safe", () => {
    const name = runDirName({ scenario: "distance_pair", compliance: 1e-6, damping: 0.999 });
    assert(name === "scenario=distance_pair_compliance=0.000001_damping=0.999", `unexpected name: ${name}`);
  }),

  test("7.3 benchmark stopReason wykrywa niestabilny run", () => {
    const reason = stopReasonForMetrics(
      {
        ...emptyConstraintMetrics(),
        nanParticles: 1,
      },
      1,
    );
    assert(reason === "nan", `expected nan stopReason, got ${reason}`);
  }),

  test("7.4 benchmark damage metrics liczą strain i break utilization", () => {
    const particles = [
      {
        kind: "particle",
        pos: [0, 0],
        prevPos: [0, 0],
        topoIndex: [0, 0],
        mass: 1,
        friction: 0.5,
        radius: 0.25,
        temp: 20,
        isStatic: false,
        material: "wood",
        objectId: 1,
        collisionGroupId: 1,
        wetness: 0,
        salinity: 0,
        damage: 0,
      },
      {
        kind: "particle",
        pos: [1.5, 0],
        prevPos: [1.5, 0],
        topoIndex: [0, 0],
        mass: 1,
        friction: 0.5,
        radius: 0.25,
        temp: 20,
        isStatic: false,
        material: "wood",
        objectId: 1,
        collisionGroupId: 1,
        wetness: 0,
        salinity: 0,
        damage: 0,
      },
    ] as any;
    const constraints = [
      {
        kind: "distance_constraint",
        minRatio: 0,
        maxRatio: 0,
        idxA: 0,
        idxB: 1,
        restValue: 1,
        originalRest: 1,
        breakThreshold: 1,
        damage: 0,
        compliance: 1e-6,
        color: 0,
        broken: false,
        isBoundary: false,
        collidesWithMpm: true,
        isRope: false,
        lambda: 0,
      },
    ] as any;

    const metrics = collectConstraintMetrics(particles, constraints, particles, [-10, -10, 10, 10], 1 / 60);
    assert(metrics.maxDistanceStrain === 0.5, `expected strain=0.5, got ${metrics.maxDistanceStrain}`);
    // Utilization = strain / (breakThreshold · breakScale materiału) — liczone z presetu,
    // żeby test nie gnił przy strojeniu materiałów (breakScale wood zmieniał się już z 1.0→0.8).
    const expectedUtil = 0.5 / (1 * DEFAULT_SOLID_MATERIALS.wood.breakScale);
    assert(
      Math.abs(metrics.maxBreakUtilization - expectedUtil) < 1e-9,
      `expected break utilization=${expectedUtil}, got ${metrics.maxBreakUtilization}`,
    );
  }),

  test("7.5 benchmark MPM mierzy J, energię i zmianę objętości", () => {
    const initial = [
      { pos: [0, 0], vel: [0, 0], C0: [0, 0], C1: [0, 0], F0: [1, 0], F1: [0, 1], mass: 1, radius: 1, temp: 20, J: 1, solidFraction: 0, idle: 0, stuck: false, material: "water", kind: "mpm_particle" },
      { pos: [2, 2], vel: [0, 0], C0: [0, 0], C1: [0, 0], F0: [1, 0], F1: [0, 1], mass: 1, radius: 1, temp: 20, J: 1, solidFraction: 0, idle: 0, stuck: false, material: "water", kind: "mpm_particle" },
    ] as any;
    const current = [
      { ...initial[0], pos: [1, 0], vel: [3, 4], J: 0.8 },
      { ...initial[1], pos: [2, 1], vel: [0, 0], J: 1.2 },
    ] as any;
    const metrics = collectMpmMetrics(current, initial, [-10, -10, 10, 10]);
    assert(metrics.mpmParticles === 2, `expected 2 MPM particles, got ${metrics.mpmParticles}`);
    assert(metrics.mpmMinJ === 0.8 && metrics.mpmMaxJ === 1.2, `unexpected J range ${metrics.mpmMinJ}..${metrics.mpmMaxJ}`);
    assert(Math.abs(metrics.mpmKineticEnergy - 12.5) < 1e-9, `unexpected kinetic energy ${metrics.mpmKineticEnergy}`);
    assert(Math.abs(metrics.mpmAreaRatio - 0.25) < 1e-9, `unexpected area ratio ${metrics.mpmAreaRatio}`);
    assert(Math.abs(metrics.mpmMaxAreaRatioDeviation - 0.75) < 1e-9, "area deviation should capture collapse");
    assert(Math.abs(metrics.mpmVolumeRatio - 1) < 1e-9, `unexpected volume ratio ${metrics.mpmVolumeRatio}`);
  }),

  test("7.6 benchmark isRunStable odrzuca 'completed' ale niestabilne biegi", () => {
    // Realny przypadek bulk=3000: stopReason 'completed', ale J/objętość/prędkość poza progami.
    const unstable = { ...emptyConstraintMetrics(), mpmMaxJDeviation: 0.89, mpmMaxVolumeRatioDeviation: 0.624, mpmMaxSpeed: 171 };
    assert(!isRunStable("mpm_column", unstable, true, undefined), "completed-ale-rozjechany MPM nie może być stable");

    const stable = { ...emptyConstraintMetrics(), mpmMaxJDeviation: 0.05, mpmMaxVolumeRatioDeviation: 0.015, mpmMaxSpeed: 16 };
    assert(isRunStable("mpm_column", stable, true, undefined), "spokojny MPM powinien być stable");
    assert(!isRunStable("mpm_column", stable, false, undefined), "niedokończony bieg nie może być stable");
    assert(!isRunStable("mpm_column", stable, true, "boom"), "bieg z błędem nie może być stable");

    const broken = { ...emptyConstraintMetrics(), brokenConstraints: 2 };
    assert(!isRunStable("distance_pair", broken, true, undefined), "constraint z pękniętymi nie może być stable");
  }),
];
