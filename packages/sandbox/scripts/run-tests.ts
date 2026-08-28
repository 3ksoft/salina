// Headless runner testów fizyki. Wymaga działającego dev-servera (bun run dev w packages/sandbox).
// Ładuje route /tests (ta sama ścieżka WebGPU co AppEngine), czeka na window.__testResults.
//
// Użycie: bun packages/sandbox/scripts/run-tests.ts
// Env: SHOT_URL (domyślnie http://localhost:3000), CHROMIUM_BIN.

import { chromium } from "playwright-core";

const base = process.env.SHOT_URL ?? "http://localhost:3000";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
// Opcjonalny argument = substring filtra testów (patrz TestsView: ?test=...).
const filter = process.argv[2];
const url = `${base}/tests${filter ? `?test=${encodeURIComponent(filter)}` : ""}`;
const closeTimeoutMs = 2000;

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

const browser = await chromium.launch({
  executablePath: bin,
  headless: false, // WebGPU potrzebuje GPU; z DISPLAY headed działa
  args: ["--no-sandbox", "--disable-gpu-sandbox"],
});

let failed = 0;
let page: Awaited<ReturnType<typeof browser.newPage>> | undefined;
let resolveConsoleSummary: ((summary: { passed: number; total: number }) => void) | undefined;
const consoleSummary = new Promise<{ passed: number; total: number }>((resolve) => {
  resolveConsoleSummary = resolve;
});
try {
  page = await browser.newPage();
  page.setDefaultTimeout(150000); // kompilacja shaderów na zimnym cache bywa wolna (~25s)
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("[TESTS]") || m.type() === "error") {
      console.log(t);
      const match = t.match(/(\d+)\/(\d+) passed/);
      if (match) {
        resolveConsoleSummary?.({ passed: Number(match[1]), total: Number(match[2]) });
        resolveConsoleSummary = undefined;
      }
    }
  });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));

  console.log(`→ ${url}`);
  await page.goto(url, { waitUntil: "load", timeout: 30000 });

  // Czekaj aż harness ustawi window.__testResults (max ~60s na kompilację shaderów + testy).
  const done = await Promise.race([
    page
      .waitForFunction(() => (window as any).__testResults !== undefined, { timeout: 150000 })
      .then(async () => ({ kind: "window" as const, results: await page!.evaluate(() => (window as any).__testResults) })),
    consoleSummary.then((summary) => ({ kind: "console" as const, summary })),
  ]);

  const results: any = done.kind === "window" ? done.results : undefined;

  if (done.kind === "console") {
    failed = done.summary.total - done.summary.passed;
  } else if (results?.error) {
    console.log(`\nHARNESS ERROR: ${results.error}`);
    failed = 1;
  } else if (Array.isArray(results)) {
    console.log("\n=== WYNIKI ===");
    for (const r of results) {
      console.log(`[${r.passed ? "PASS" : "FAIL"}] ${r.name}${r.error ? `\n       ${r.error}` : ""}`);
    }
    const passed = results.filter((r: any) => r.passed).length;
    failed = results.length - passed;
    console.log(`\n${passed}/${results.length} passed`);
  } else {
    console.log("Brak wyników (window.__testResults nie jest tablicą).");
    failed = 1;
  }
} finally {
  if (page) {
    await withTimeout(page.close({ runBeforeUnload: false }).then(() => true).catch(() => true), closeTimeoutMs, false);
  }
  const closed = await withTimeout(browser.close().then(() => true).catch(() => true), closeTimeoutMs, false);
  if (!closed) {
    (browser as any).process?.()?.kill?.("SIGKILL");
  }
}

process.exit(failed > 0 ? 1 : 0);
