/** Progi stabilności współdzielone przez kod przeglądarkowy i runner Bun. */
export const STABILITY_THRESHOLDS = {
  fluid: { mpmMaxJDeviation: 0.5, mpmMaxVolumeRatioDeviation: 0.35, mpmMaxSpeed: 100 },
  gas: { mpmMaxSpeed: 100, mpmMinJ: 0.05, mpmMaxJ: 5 },
  constraint: { maxDistanceError: 0.1, maxAreaRatioError: 0.1, brokenConstraints: 0 },
} as const;
