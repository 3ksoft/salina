import { DEFAULT_SOLID_MATERIALS } from "../../../engine/src/util";
import type * as S from "../../../engine/src/util";
import type { ConstraintMetrics } from "./types";
import { STABILITY_THRESHOLDS } from "./thresholds";

export const emptyConstraintMetrics = (): ConstraintMetrics => ({
  distanceConstraints: 0,
  areaConstraints: 0,
  maxDistanceError: 0,
  avgDistanceError: 0,
  maxDistanceStrain: 0,
  avgDistanceStrain: 0,
  maxStretchStrain: 0,
  maxCompressionStrain: 0,
  maxAreaRatioError: 0,
  avgAreaRatioError: 0,
  brokenConstraints: 0,
  brokenDistanceConstraints: 0,
  brokenAreaConstraints: 0,
  maxBreakUtilization: 0,
  avgBreakUtilization: 0,
  nearBreakConstraints: 0,
  maxConstraintDamage: 0,
  avgConstraintDamage: 0,
  nanParticles: 0,
  maxDrift: 0,
  maxVelocity: 0,
  outOfBoundsParticles: 0,
  mpmParticles: 0,
  mpmNanParticles: 0,
  mpmOutOfBoundsParticles: 0,
  mpmMaxSpeed: 0,
  mpmKineticEnergy: 0,
  mpmMinJ: 1,
  mpmMaxJ: 1,
  mpmAvgJ: 1,
  mpmMaxJDeviation: 0,
  mpmWidth: 0,
  mpmHeight: 0,
  mpmAreaRatio: 1,
  mpmMaxAreaRatioDeviation: 0,
  mpmCoreAreaRatio: 1,
  mpmMaxCoreAreaRatioDeviation: 0,
  mpmVolumeRatio: 1,
  mpmMaxVolumeRatioDeviation: 0,
  mpmCentroidDrift: 0,
  mpmCentroidDeltaX: 0,
  mpmCentroidDeltaY: 0,
});

const distance = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0));

const signedArea = (a: readonly number[], b: readonly number[], c: readonly number[]): number =>
  0.5 * (((b[0] ?? 0) - (a[0] ?? 0)) * ((c[1] ?? 0) - (a[1] ?? 0)) -
    ((b[1] ?? 0) - (a[1] ?? 0)) * ((c[0] ?? 0) - (a[0] ?? 0)));

export function collectConstraintMetrics(
  particles: S.Particle[],
  constraints: S.Constraint[],
  initialParticles: S.Particle[],
  worldBounds: [number, number, number, number],
  dt: number,
): ConstraintMetrics {
  const out = emptyConstraintMetrics();
  let distanceErrorSum = 0;
  let distanceStrainSum = 0;
  let distanceCount = 0;
  let areaErrorSum = 0;
  let areaCount = 0;
  let breakUtilizationSum = 0;
  let breakUtilizationCount = 0;
  let constraintDamageSum = 0;
  let constraintDamageCount = 0;

  for (let i = 0; i < particles.length; i++) {
    const p = particles[i]!;
    const [x, y] = p.pos;
    if (!Number.isFinite(x) || !Number.isFinite(y)) out.nanParticles++;
    if (x < worldBounds[0] - 1 || x > worldBounds[2] + 1 || y < worldBounds[1] - 1 || y > worldBounds[3] + 1) {
      out.outOfBoundsParticles++;
    }
    const initial = initialParticles[i];
    if (initial) out.maxDrift = Math.max(out.maxDrift, distance(p.pos, initial.pos));
    out.maxVelocity = Math.max(out.maxVelocity, distance(p.pos, p.prevPos) / Math.max(dt, 1e-6));
  }

  for (const c of constraints) {
    if (c.kind === "none") continue;
    if ("broken" in c && c.broken) out.brokenConstraints++;
    if ("damage" in c) {
      out.maxConstraintDamage = Math.max(out.maxConstraintDamage, c.damage);
      constraintDamageSum += c.damage;
      constraintDamageCount++;
    }

    if (c.kind === "distance_constraint") {
      out.distanceConstraints++;
      if (c.broken) out.brokenDistanceConstraints++;
      const a = particles[c.idxA];
      const b = particles[c.idxB];
      if (!a || !b) continue;
      const currentDistance = distance(a.pos, b.pos);
      const baseRest = Math.abs(c.originalRest) > 1e-9 ? c.originalRest : c.restValue;
      const signedErrFromOriginal = currentDistance - baseRest;
      const err = Math.abs(currentDistance - c.restValue);
      const strain = Math.abs(signedErrFromOriginal) / Math.max(Math.abs(baseRest), 1e-6);
      out.maxDistanceError = Math.max(out.maxDistanceError, err);
      out.maxDistanceStrain = Math.max(out.maxDistanceStrain, strain);
      out.maxStretchStrain = Math.max(
        out.maxStretchStrain,
        Math.max(0, signedErrFromOriginal) / Math.max(Math.abs(baseRest), 1e-6),
      );
      out.maxCompressionStrain = Math.max(
        out.maxCompressionStrain,
        Math.max(0, -signedErrFromOriginal) / Math.max(Math.abs(baseRest), 1e-6),
      );
      distanceErrorSum += err;
      distanceStrainSum += strain;
      distanceCount++;

      if (c.breakThreshold > 0) {
        const breakScale = (DEFAULT_SOLID_MATERIALS[a.material].breakScale + DEFAULT_SOLID_MATERIALS[b.material].breakScale) * 0.5;
        const effectiveThreshold = c.breakThreshold * breakScale;
        const breakUtilization = Math.max(0, signedErrFromOriginal) / Math.max(Math.abs(baseRest) * effectiveThreshold, 1e-6);
        out.maxBreakUtilization = Math.max(out.maxBreakUtilization, breakUtilization);
        breakUtilizationSum += breakUtilization;
        breakUtilizationCount++;
        if (!c.broken && breakUtilization >= 0.8) out.nearBreakConstraints++;
      }
    } else if (c.kind === "area_constraint") {
      out.areaConstraints++;
      if (c.broken) out.brokenAreaConstraints++;
      const a = particles[c.idxA];
      const b = particles[c.idxB];
      const cc = particles[c.idxC];
      if (!a || !b || !cc || Math.abs(c.restValue) < 1e-9) continue;
      const ratioErr = Math.abs(Math.abs(signedArea(a.pos, b.pos, cc.pos) / c.restValue) - 1);
      out.maxAreaRatioError = Math.max(out.maxAreaRatioError, ratioErr);
      areaErrorSum += ratioErr;
      areaCount++;
    }
  }

  out.avgDistanceError = distanceCount ? distanceErrorSum / distanceCount : 0;
  out.avgDistanceStrain = distanceCount ? distanceStrainSum / distanceCount : 0;
  out.avgAreaRatioError = areaCount ? areaErrorSum / areaCount : 0;
  out.avgBreakUtilization = breakUtilizationCount ? breakUtilizationSum / breakUtilizationCount : 0;
  out.avgConstraintDamage = constraintDamageCount ? constraintDamageSum / constraintDamageCount : 0;
  return out;
}

interface MpmBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
}

function mpmBounds(particles: S.MpmParticle[]): MpmBounds | null {
  if (!particles.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let centerX = 0;
  let centerY = 0;
  for (const particle of particles) {
    minX = Math.min(minX, particle.pos[0]);
    minY = Math.min(minY, particle.pos[1]);
    maxX = Math.max(maxX, particle.pos[0]);
    maxY = Math.max(maxY, particle.pos[1]);
    centerX += particle.pos[0];
    centerY += particle.pos[1];
  }
  return { minX, minY, maxX, maxY, centerX: centerX / particles.length, centerY: centerY / particles.length };
}

function mpmCoreArea(particles: S.MpmParticle[]): number {
  if (particles.length < 2) return 0;
  const xs = particles.map((particle) => particle.pos[0]).sort((a, b) => a - b);
  const ys = particles.map((particle) => particle.pos[1]).sort((a, b) => a - b);
  const lo = Math.floor((particles.length - 1) * 0.05);
  const hi = Math.ceil((particles.length - 1) * 0.95);
  return Math.max((xs[hi]! - xs[lo]!) * (ys[hi]! - ys[lo]!), 0);
}

/** Metryki zachowania objętości i stabilności MPM, niezależne od metryk XPBD. */
export function collectMpmMetrics(
  particles: S.MpmParticle[],
  initialParticles: S.MpmParticle[],
  worldBounds: [number, number, number, number],
): ConstraintMetrics {
  const out = emptyConstraintMetrics();
  out.mpmParticles = particles.length;
  if (!particles.length) return out;

  let sumJ = 0;
  let volume = 0;
  out.mpmMinJ = Infinity;
  out.mpmMaxJ = -Infinity;
  for (const particle of particles) {
    const [x, y] = particle.pos;
    const [vx, vy] = particle.vel;
    if (![x, y, vx, vy, particle.J].every(Number.isFinite)) out.mpmNanParticles++;
    if (x < worldBounds[0] - 1 || x > worldBounds[2] + 1 || y < worldBounds[1] - 1 || y > worldBounds[3] + 1) {
      out.mpmOutOfBoundsParticles++;
    }
    const speed = Math.hypot(vx, vy);
    out.mpmMaxSpeed = Math.max(out.mpmMaxSpeed, speed);
    out.mpmKineticEnergy += 0.5 * particle.mass * speed * speed;
    out.mpmMinJ = Math.min(out.mpmMinJ, particle.J);
    out.mpmMaxJ = Math.max(out.mpmMaxJ, particle.J);
    out.mpmMaxJDeviation = Math.max(out.mpmMaxJDeviation, Math.abs(particle.J - 1));
    sumJ += particle.J;
    volume += particle.mass * particle.J;
  }
  out.mpmAvgJ = sumJ / particles.length;

  const bounds = mpmBounds(particles);
  const initialBounds = mpmBounds(initialParticles);
  const initialVolume = initialParticles.reduce((sum, particle) => sum + particle.mass * particle.J, 0);
  if (initialVolume > 1e-9) {
    out.mpmVolumeRatio = volume / initialVolume;
    out.mpmMaxVolumeRatioDeviation = Math.abs(out.mpmVolumeRatio - 1);
  }
  if (bounds) {
    out.mpmWidth = bounds.maxX - bounds.minX;
    out.mpmHeight = bounds.maxY - bounds.minY;
  }
  if (bounds && initialBounds) {
    const initialArea = Math.max(
      (initialBounds.maxX - initialBounds.minX) * (initialBounds.maxY - initialBounds.minY),
      1e-6,
    );
    out.mpmAreaRatio = (out.mpmWidth * out.mpmHeight) / initialArea;
    out.mpmMaxAreaRatioDeviation = Math.abs(out.mpmAreaRatio - 1);
    const initialCoreArea = Math.max(mpmCoreArea(initialParticles), 1e-6);
    out.mpmCoreAreaRatio = mpmCoreArea(particles) / initialCoreArea;
    out.mpmMaxCoreAreaRatioDeviation = Math.abs(out.mpmCoreAreaRatio - 1);
    out.mpmCentroidDrift = Math.hypot(
      bounds.centerX - initialBounds.centerX,
      bounds.centerY - initialBounds.centerY,
    );
    out.mpmCentroidDeltaX = bounds.centerX - initialBounds.centerX;
    out.mpmCentroidDeltaY = bounds.centerY - initialBounds.centerY;
  }
  return out;
}

export function mergeMetrics(a: ConstraintMetrics, b: ConstraintMetrics): ConstraintMetrics {
  return {
    distanceConstraints: Math.max(a.distanceConstraints, b.distanceConstraints),
    areaConstraints: Math.max(a.areaConstraints, b.areaConstraints),
    maxDistanceError: Math.max(a.maxDistanceError, b.maxDistanceError),
    avgDistanceError: Math.max(a.avgDistanceError, b.avgDistanceError),
    maxDistanceStrain: Math.max(a.maxDistanceStrain, b.maxDistanceStrain),
    avgDistanceStrain: Math.max(a.avgDistanceStrain, b.avgDistanceStrain),
    maxStretchStrain: Math.max(a.maxStretchStrain, b.maxStretchStrain),
    maxCompressionStrain: Math.max(a.maxCompressionStrain, b.maxCompressionStrain),
    maxAreaRatioError: Math.max(a.maxAreaRatioError, b.maxAreaRatioError),
    avgAreaRatioError: Math.max(a.avgAreaRatioError, b.avgAreaRatioError),
    brokenConstraints: Math.max(a.brokenConstraints, b.brokenConstraints),
    brokenDistanceConstraints: Math.max(a.brokenDistanceConstraints, b.brokenDistanceConstraints),
    brokenAreaConstraints: Math.max(a.brokenAreaConstraints, b.brokenAreaConstraints),
    maxBreakUtilization: Math.max(a.maxBreakUtilization, b.maxBreakUtilization),
    avgBreakUtilization: Math.max(a.avgBreakUtilization, b.avgBreakUtilization),
    nearBreakConstraints: Math.max(a.nearBreakConstraints, b.nearBreakConstraints),
    maxConstraintDamage: Math.max(a.maxConstraintDamage, b.maxConstraintDamage),
    avgConstraintDamage: Math.max(a.avgConstraintDamage, b.avgConstraintDamage),
    nanParticles: Math.max(a.nanParticles, b.nanParticles),
    maxDrift: Math.max(a.maxDrift, b.maxDrift),
    maxVelocity: Math.max(a.maxVelocity, b.maxVelocity),
    outOfBoundsParticles: Math.max(a.outOfBoundsParticles, b.outOfBoundsParticles),
    mpmParticles: Math.max(a.mpmParticles, b.mpmParticles),
    mpmNanParticles: Math.max(a.mpmNanParticles, b.mpmNanParticles),
    mpmOutOfBoundsParticles: Math.max(a.mpmOutOfBoundsParticles, b.mpmOutOfBoundsParticles),
    mpmMaxSpeed: Math.max(a.mpmMaxSpeed, b.mpmMaxSpeed),
    mpmKineticEnergy: Math.max(a.mpmKineticEnergy, b.mpmKineticEnergy),
    mpmMinJ: a.mpmParticles === 0 ? b.mpmMinJ : b.mpmParticles === 0 ? a.mpmMinJ : Math.min(a.mpmMinJ, b.mpmMinJ),
    mpmMaxJ: a.mpmParticles === 0 ? b.mpmMaxJ : b.mpmParticles === 0 ? a.mpmMaxJ : Math.max(a.mpmMaxJ, b.mpmMaxJ),
    mpmAvgJ: Math.abs(a.mpmAvgJ - 1) >= Math.abs(b.mpmAvgJ - 1) ? a.mpmAvgJ : b.mpmAvgJ,
    mpmMaxJDeviation: Math.max(a.mpmMaxJDeviation, b.mpmMaxJDeviation),
    mpmWidth: Math.max(a.mpmWidth, b.mpmWidth),
    mpmHeight: Math.max(a.mpmHeight, b.mpmHeight),
    mpmAreaRatio: Math.abs(a.mpmAreaRatio - 1) >= Math.abs(b.mpmAreaRatio - 1) ? a.mpmAreaRatio : b.mpmAreaRatio,
    mpmMaxAreaRatioDeviation: Math.max(a.mpmMaxAreaRatioDeviation, b.mpmMaxAreaRatioDeviation),
    mpmCoreAreaRatio: Math.abs(a.mpmCoreAreaRatio - 1) >= Math.abs(b.mpmCoreAreaRatio - 1) ? a.mpmCoreAreaRatio : b.mpmCoreAreaRatio,
    mpmMaxCoreAreaRatioDeviation: Math.max(a.mpmMaxCoreAreaRatioDeviation, b.mpmMaxCoreAreaRatioDeviation),
    mpmVolumeRatio: Math.abs(a.mpmVolumeRatio - 1) >= Math.abs(b.mpmVolumeRatio - 1) ? a.mpmVolumeRatio : b.mpmVolumeRatio,
    mpmMaxVolumeRatioDeviation: Math.max(a.mpmMaxVolumeRatioDeviation, b.mpmMaxVolumeRatioDeviation),
    mpmCentroidDrift: Math.max(a.mpmCentroidDrift, b.mpmCentroidDrift),
    mpmCentroidDeltaX: Math.abs(a.mpmCentroidDeltaX) >= Math.abs(b.mpmCentroidDeltaX) ? a.mpmCentroidDeltaX : b.mpmCentroidDeltaX,
    mpmCentroidDeltaY: Math.abs(a.mpmCentroidDeltaY) >= Math.abs(b.mpmCentroidDeltaY) ? a.mpmCentroidDeltaY : b.mpmCentroidDeltaY,
  };
}

/**
 * Progi „biegu stabilnego" — jedno źródło prawdy dla runnera (pole `stable`
 * w summary) i skryptu kalibracji. `completed`/`stopReason` są celowo luźne
 * (run leci do końca), więc realny werdykt stabilności liczymy tutaj.
 */
/** Czy bieg jest stabilny wg twardych progów — niezależnie od luźnego `completed`. */
export function isRunStable(
  scenario: string,
  metrics: ConstraintMetrics,
  completed: boolean,
  error?: string,
): boolean {
  if (!completed || error) return false;
  if (scenario.includes("gas")) {
    const t = STABILITY_THRESHOLDS.gas;
    return metrics.mpmNanParticles === 0
      && metrics.mpmOutOfBoundsParticles === 0
      && metrics.mpmMaxSpeed <= t.mpmMaxSpeed
      && metrics.mpmMinJ >= t.mpmMinJ
      && metrics.mpmMaxJ <= t.mpmMaxJ;
  }
  if (scenario.startsWith("mpm_")) {
    const t = STABILITY_THRESHOLDS.fluid;
    return metrics.mpmMaxJDeviation <= t.mpmMaxJDeviation
      && metrics.mpmMaxVolumeRatioDeviation <= t.mpmMaxVolumeRatioDeviation
      && metrics.mpmMaxSpeed <= t.mpmMaxSpeed;
  }
  const t = STABILITY_THRESHOLDS.constraint;
  return metrics.brokenConstraints === t.brokenConstraints
    && metrics.maxDistanceError <= t.maxDistanceError
    && metrics.maxAreaRatioError <= t.maxAreaRatioError;
}

export function stopReasonForMetrics(metrics: ConstraintMetrics, constraintCount: number): string | null {
  if (metrics.nanParticles > 0) return "nan";
  if (metrics.mpmNanParticles > 0) return "mpm_nan";
  if (metrics.outOfBoundsParticles > 0) return "out_of_bounds";
  if (metrics.mpmOutOfBoundsParticles > 0) return "mpm_out_of_bounds";
  if (metrics.mpmMaxSpeed > 500 || metrics.mpmMaxJ > 10 || metrics.mpmMinJ < 0) return "mpm_exploded";
  if (metrics.maxVelocity > 250 || metrics.maxDrift > 200) return "exploded";
  if (constraintCount > 0 && metrics.brokenConstraints > Math.max(2, constraintCount * 0.5)) {
    return "too_many_broken";
  }
  return null;
}
