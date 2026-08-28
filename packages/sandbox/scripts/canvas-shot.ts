// Zrzut SAMEGO canvasa fizyki przez toDataURL — lżejsza alternatywa dla shot.ts, gdy
// interesuje nas tylko wynik renderera. Omija page.screenshot, który przy dłuższym waitMs
// potrafi wisieć 20s na "waiting for fonts" (lazy-loadowane fonty excalidraw).
// Wymaga działającego dev-servera (domyślnie http://localhost:3000).
//
// Użycie:
//   bun packages/sandbox/scripts/canvas-shot.ts [scena] [outPng] [waitMs]
//   bun packages/sandbox/scripts/canvas-shot.ts alot /tmp/alot.png 12000
//
// Env:
//   SHOT_URL       — baza dev-servera (domyślnie http://localhost:3000)
//   CHROMIUM_BIN   — ścieżka do chromium (domyślnie /run/current-system/sw/bin/chromium)
//
// Chromium HEADED jak w shot.ts (WebGPU potrzebuje GPU). Loguje błędy/warningi konsoli;
// exit≠0 przy pageerror lub braku canvasa.

import { chromium } from "playwright-core";

const scene = process.argv[2] ?? "template";
const out = process.argv[3] ?? "/tmp/salina-canvas.png";
const waitMs = Number(process.argv[4] ?? 5000);
const base = process.env.SHOT_URL ?? "http://localhost:3000";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
const url = `${base}/sandbox/${scene}`;

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: [
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan",
  ],
});

let hadError = false;
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("console", (m) => {
    const t = m.type();
    if (t === "error" || t === "warning") console.log(`[browser:${t}] ${m.text()}`);
  });
  page.on("pageerror", (e) => {
    hadError = true;
    console.log(`[browser:pageerror] ${e.message}`);
  });

  console.log(`→ ${url} (wait ${waitMs}ms)`);
  await page.goto(url, { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(waitMs);

  const dataUrl = await page.evaluate(() => {
    const e: any = (window as any).engine;
    if (e) e.isPaused = true; // stop fizyki; render biegnie dalej → świeży backbuffer
    const c = document.querySelector(".canvas-host canvas") as HTMLCanvasElement | null;
    if (!c) return null;
    // toDataURL w rAF, żeby złapać klatkę zaraz po submit renderera.
    return new Promise<string>((res) => requestAnimationFrame(() => res(c.toDataURL("image/png"))));
  });
  if (!dataUrl) {
    hadError = true;
    console.log("✗ canvas .canvas-host canvas nie znaleziony");
  } else {
    await Bun.write(out, Buffer.from((dataUrl as string).split(",")[1], "base64"));
    console.log(`✓ ${out}`);
  }
} finally {
  await browser.close();
}

process.exit(hadError ? 1 : 0);
