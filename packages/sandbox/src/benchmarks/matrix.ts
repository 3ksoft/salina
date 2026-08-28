import type { BenchmarkParams, BenchmarkRunConfig } from "./types";

export function generateCombinations<T extends BenchmarkParams>(
  params: T,
): Array<{ [K in keyof T]: T[K][number] }> {
  const entries = Object.entries(params) as [keyof T, readonly unknown[]][];
  return entries.reduce(
    (acc, [key, values]) =>
      acc.flatMap((prev) =>
        values.map((value) => ({
          ...prev,
          [key]: value,
        })),
      ),
    [{}] as Array<{ [K in keyof T]: T[K][number] }>,
  );
}

export function generateRunConfigs(params: BenchmarkParams): BenchmarkRunConfig[] {
  return generateCombinations(params).map((config) => ({ ...config }) as BenchmarkRunConfig);
}

export function runDirName(config: BenchmarkRunConfig): string {
  return Object.entries(config)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("_");
}

export function safeTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function safeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}
