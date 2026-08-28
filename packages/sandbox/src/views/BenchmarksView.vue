<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import { useRoute } from "vue-router";
import { BENCHMARK_SUITES, getBenchmarkSuite } from "@/benchmarks/suites";
import { generateRunConfigs } from "@/benchmarks/matrix";
import { runBenchmarkSuite, type BenchmarkProgress } from "@/benchmarks/runner";
import type { BenchmarkArtifacts } from "@/benchmarks/types";

const route = useRoute();
const canvasRef = useTemplateRef<HTMLCanvasElement>("canvas");
const status = ref("idle");
const progress = ref<BenchmarkProgress | null>(null);
const result = ref<BenchmarkArtifacts | null>(null);
const error = ref<string | null>(null);

const suiteId = computed(() => String(route.query.suite ?? "constraint-basic"));
const limit = computed(() => {
  const raw = route.query.limit;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
});
const offset = computed(() => {
  const raw = route.query.offset;
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
});

const selectedSuite = computed(() => getBenchmarkSuite(suiteId.value));
const totalRuns = computed(() => {
  const count = generateRunConfigs(selectedSuite.value.params).length;
  const remaining = Math.max(0, count - offset.value);
  return limit.value ? Math.min(limit.value, remaining) : remaining;
});
const doneRuns = computed(() => progress.value?.runIndex ?? 0);
const framePct = computed(() => {
  const p = progress.value;
  if (!p) return 0;
  return p.frameTotal ? ((p.frame + 1) / p.frameTotal) * 100 : 0;
});

onMounted(async () => {
  (window as any).__benchmarkResults = undefined;
  const canvas = canvasRef.value;
  if (!canvas) return;
  status.value = "running";
  try {
    result.value = await runBenchmarkSuite({
      suite: selectedSuite.value,
      canvas,
      limit: limit.value,
      offset: offset.value,
      onProgress: (p) => {
        progress.value = p;
        status.value = p.message;
      },
    });
    status.value = `done: ${result.value.report.results.length}/${totalRuns.value} runs`;
    (window as any).__benchmarkResults = result.value;
    console.log(`[BENCH] ${status.value}`);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    status.value = `error: ${error.value}`;
    (window as any).__benchmarkResults = { error: error.value };
    console.error("[BENCH] error:", err);
  }
});
</script>

<template>
  <div class="bench-root">
    <header class="bench-header">
      <div>
        <h1>Constraint Benchmarks</h1>
        <p>{{ selectedSuite.title }}</p>
      </div>
      <div class="summary">
        <span>{{ status }}</span>
        <span>{{ doneRuns + 1 }}/{{ totalRuns }}</span>
      </div>
    </header>

    <main class="bench-main">
      <section class="canvas-panel">
        <canvas ref="canvas" width="512" height="512" />
      </section>

      <section class="info-panel">
        <h2>{{ selectedSuite.id }}</h2>
        <p>{{ selectedSuite.description }}</p>
        <div class="progress">
          <div class="bar" :style="{ width: `${framePct}%` }" />
        </div>
        <pre v-if="progress">{{ JSON.stringify(progress, null, 2) }}</pre>
        <pre v-if="result">{{ JSON.stringify(result.report.bestResult, null, 2) }}</pre>
        <pre v-if="error" class="error">{{ error }}</pre>
        <h3>Suites</h3>
        <ul>
          <li v-for="suite in BENCHMARK_SUITES" :key="suite.id">{{ suite.id }}</li>
        </ul>
      </section>
    </main>
  </div>
</template>

<style scoped>
.bench-root {
  min-height: 100vh;
  background: #101114;
  color: #e6e8ef;
  font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  padding: 18px;
}

.bench-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

h1,
h2,
h3,
p {
  margin: 0;
}

h1 {
  font-size: 20px;
}

.summary {
  display: flex;
  gap: 8px;
}

.summary span {
  border: 1px solid #313642;
  border-radius: 6px;
  padding: 3px 8px;
}

.bench-main {
  display: grid;
  grid-template-columns: 540px minmax(280px, 1fr);
  gap: 18px;
}

.canvas-panel,
.info-panel {
  background: #151820;
  border: 1px solid #2b3040;
  border-radius: 8px;
  padding: 14px;
}

canvas {
  width: 512px;
  height: 512px;
  display: block;
  background: #0b0b0b;
}

.info-panel {
  display: grid;
  align-content: start;
  gap: 10px;
}

.progress {
  background: #1b1e25;
  border-radius: 6px;
  height: 8px;
  overflow: hidden;
}

.bar {
  background: #5d7cfa;
  height: 100%;
  transition: width 120ms ease;
}

pre {
  background: #0d0f14;
  border: 1px solid #252a35;
  border-radius: 6px;
  color: #cbd3e3;
  max-height: 260px;
  overflow: auto;
  padding: 10px;
}

.error {
  color: #ff8995;
}
</style>
