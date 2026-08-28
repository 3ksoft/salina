export type BenchmarkParamValue = number | string | boolean;
export type BenchmarkRunConfig = Record<string, BenchmarkParamValue>;
export type BenchmarkParams = Record<string, readonly BenchmarkParamValue[]>;

export interface BenchmarkSuite {
  id: string;
  title: string;
  description: string;
  params: BenchmarkParams;
  scenarios: readonly string[];
  iterations: number;
  recordVideo: boolean;
  performanceOnly?: boolean;
  warmupIterations?: number;
  performanceBatchSize?: number;
  selectionPolicy?: "stability" | "target-fracture" | "none";
  targetBrokenFraction?: number;
}

export interface ConstraintMetrics {
  distanceConstraints: number;
  areaConstraints: number;
  maxDistanceError: number;
  avgDistanceError: number;
  maxDistanceStrain: number;
  avgDistanceStrain: number;
  maxStretchStrain: number;
  maxCompressionStrain: number;
  maxAreaRatioError: number;
  avgAreaRatioError: number;
  brokenConstraints: number;
  brokenDistanceConstraints: number;
  brokenAreaConstraints: number;
  maxBreakUtilization: number;
  avgBreakUtilization: number;
  nearBreakConstraints: number;
  maxConstraintDamage: number;
  avgConstraintDamage: number;
  nanParticles: number;
  maxDrift: number;
  maxVelocity: number;
  outOfBoundsParticles: number;
  mpmParticles: number;
  mpmNanParticles: number;
  mpmOutOfBoundsParticles: number;
  mpmMaxSpeed: number;
  mpmKineticEnergy: number;
  mpmMinJ: number;
  mpmMaxJ: number;
  mpmAvgJ: number;
  mpmMaxJDeviation: number;
  mpmWidth: number;
  mpmHeight: number;
  mpmAreaRatio: number;
  mpmMaxAreaRatioDeviation: number;
  mpmCoreAreaRatio: number;
  mpmMaxCoreAreaRatioDeviation: number;
  mpmVolumeRatio: number;
  mpmMaxVolumeRatioDeviation: number;
  mpmCentroidDrift: number;
  mpmCentroidDeltaX: number;
  mpmCentroidDeltaY: number;
}

export interface FrameData {
  frame: number;
  time: number;
  data: ConstraintMetrics;
}

export interface BenchmarkRunResult {
  dirName: string;
  config: BenchmarkRunConfig;
  avgFrameTimeMs: number;
  p95FrameTimeMs: number;
  avgFps: number;
  frameCount: number;
  completed: boolean;
  /** Twardy werdykt stabilności (progi STABILITY_THRESHOLDS); wiarygodniejszy niż `completed`. */
  stable: boolean;
  stopReason: string;
  metrics: ConstraintMetrics;
  terminalMetrics: ConstraintMetrics;
  error?: string;
}

export interface BenchmarkReport {
  suite: BenchmarkSuite & { runs: number };
  timestamp: string;
  bestResult: { config: BenchmarkRunConfig; path: string } | null;
  results: BenchmarkRunResult[];
}

export interface BenchmarkRunArtifact {
  dirName: string;
  frames: FrameData[];
  summary: BenchmarkRunResult;
  videoBase64: string;
  lastFrameBase64: string;
}

export interface BenchmarkArtifacts {
  suiteDirName: string;
  report: BenchmarkReport;
  runs: BenchmarkRunArtifact[];
}
