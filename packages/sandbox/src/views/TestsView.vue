<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ALL_TESTS } from "../../../engine/src/testing/cases";
import { formatResults, runTests, type TestOutcome } from "../../../engine/src/testing/harness";
import { CUSTOM_DATA_TESTS } from "@/testing/customDataCases";
import { BENCHMARK_TESTS } from "@/testing/benchmarkCases";

const ALL = [...ALL_TESTS, ...CUSTOM_DATA_TESTS, ...BENCHMARK_TESTS];
// ?test=<substring> uruchamia podzbiór testów (np. /tests?test=DIAG) — reszta harnessu bez zmian.
const testFilter = new URLSearchParams(window.location.search).get("test");
const TESTS = testFilter ? ALL.filter((t) => t.name.includes(testFilter)) : ALL;

// Harness testów fizyki. Ta sama ścieżka WebGPU co AppEngine (adapter→device), jeden runner.
// Wynik wystawiony na window.__testResults + console + DOM. Z CLI te same testy lecą bez
// przeglądarki: `bun run test` (Node + Dawn, engine/src/testing/node.ts).
const results = ref<TestOutcome[]>([]);
const status = ref("init WebGPU...");
const startedAt = ref<number | null>(null);
const finishedAt = ref<number | null>(null);
const nowMs = ref(performance.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;
const liveRows = ref(
  TESTS.map((t, index) => ({
    index,
    name: t.name,
    status: "pending" as "pending" | "running" | "passed" | "failed",
    durationMs: undefined as number | undefined,
    error: undefined as string | undefined,
  })),
);

const passedCount = computed(() => liveRows.value.filter((r) => r.status === "passed").length);
const failedCount = computed(() => liveRows.value.filter((r) => r.status === "failed").length);
const doneCount = computed(() => passedCount.value + failedCount.value);
const totalCount = computed(() => liveRows.value.length);
const runningRow = computed(() => liveRows.value.find((r) => r.status === "running"));
const elapsedMs = computed(() => {
  if (startedAt.value === null) return 0;
  return (finishedAt.value ?? nowMs.value) - startedAt.value;
});

const fmtMs = (ms?: number): string => {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
};

onMounted(async () => {
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("No WebGPU adapter");
    const device = await adapter.requestDevice();
    status.value = "running tests...";
    // Driver RAF — napędza GPU tick (bez tego mapAsync w readParticlesBack potrafi nie resolvować).
    let alive = true;
    const tick = () => {
      if (alive) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    clockTimer = setInterval(() => {
      nowMs.value = performance.now();
    }, 250);
    startedAt.value = performance.now();
    const res = await runTests(device, TESTS, {
      onProgress: (p) => {
        const row = liveRows.value[p.index];
        if (!row) return;
        row.status = p.status;
        row.durationMs = p.outcome?.durationMs;
        row.error = p.outcome?.error;
        status.value =
          p.status === "running"
            ? `running ${p.index + 1}/${p.total}: ${p.name}`
            : `completed ${doneCount.value}/${p.total}`;
      },
    });
    alive = false;
    finishedAt.value = performance.now();
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    results.value = res;
    (window as any).__testResults = res;
    console.log("[TESTS]\n" + formatResults(res));
    const passed = res.filter((r) => r.passed).length;
    status.value = `done: ${passed}/${res.length} passed`;
  } catch (e: any) {
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    status.value = "HARNESS ERROR: " + (e?.message ?? String(e));
    (window as any).__testResults = { error: status.value };
    console.error("[TESTS] harness error:", e);
  }
});

onBeforeUnmount(() => {
  if (clockTimer) clearInterval(clockTimer);
});
</script>

<template>
  <div class="tests-root">
    <header class="header">
      <div>
        <h1>Physics Unit Tests</h1>
        <p>{{ status }}</p>
      </div>
      <div class="summary">
        <span class="pill pass">{{ passedCount }} pass</span>
        <span class="pill fail">{{ failedCount }} fail</span>
        <span class="pill">{{ doneCount }}/{{ totalCount }}</span>
        <span class="pill">{{ fmtMs(elapsedMs) }}</span>
      </div>
    </header>

    <div class="progress">
      <div class="bar" :style="{ width: totalCount ? `${(doneCount / totalCount) * 100}%` : '0%' }" />
    </div>

    <section v-if="runningRow" class="running-card">
      <span class="spinner" />
      <span>{{ runningRow.name }}</span>
    </section>

    <main class="list">
      <article v-for="r in liveRows" :key="r.name" class="row" :class="r.status">
        <div class="row-main">
          <span class="badge">{{ r.status }}</span>
          <span class="name">{{ r.name }}</span>
          <span class="time">{{ fmtMs(r.durationMs) }}</span>
        </div>
        <pre v-if="r.error" class="err">{{ r.error }}</pre>
      </article>
    </main>
  </div>
</template>

<style scoped>
.tests-root {
  font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  padding: 24px;
  color: #e6e8ef;
  background: #101114;
  min-height: 100vh;
}
.header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.header h1 {
  font-size: 20px;
  line-height: 1.2;
  margin: 0 0 4px;
}
.header p {
  color: #aab0c0;
  margin: 0;
}
.summary {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.pill,
.badge {
  border: 1px solid #313642;
  border-radius: 6px;
  color: #c8cedc;
  padding: 2px 8px;
}
.pill.pass,
.passed .badge {
  border-color: #245f3c;
  color: #80e0a2;
}
.pill.fail,
.failed .badge {
  border-color: #71303a;
  color: #ff8995;
}
.progress {
  background: #1b1e25;
  border-radius: 6px;
  height: 8px;
  overflow: hidden;
  margin-bottom: 16px;
}
.bar {
  background: #5d7cfa;
  height: 100%;
  transition: width 160ms ease;
}
.running-card {
  align-items: center;
  background: #181b22;
  border: 1px solid #2b3040;
  border-radius: 8px;
  display: flex;
  gap: 10px;
  margin-bottom: 12px;
  padding: 10px 12px;
}
.spinner {
  animation: spin 0.8s linear infinite;
  border: 2px solid #3c4253;
  border-top-color: #8fa3ff;
  border-radius: 50%;
  height: 14px;
  width: 14px;
}
.list {
  display: grid;
  gap: 8px;
}
.row {
  background: #151820;
  border: 1px solid #252a36;
  border-radius: 8px;
  padding: 10px 12px;
}
.row-main {
  align-items: center;
  display: grid;
  gap: 12px;
  grid-template-columns: 82px minmax(0, 1fr) 80px;
}
.pending {
  opacity: 0.62;
}
.row.running {
  color: #dce4ff;
}
.name {
  overflow-wrap: anywhere;
}
.time {
  color: #8c93a6;
  text-align: right;
}
.err {
  margin: 8px 0 0 94px;
  color: #f99;
  white-space: pre-wrap;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
