// Headless-ish screenshot renderera przez playwright + system chromium (NixOS).
// Wymaga działającego dev-servera (domyślnie http://localhost:3000).
//
// Użycie:
//   bun packages/sandbox/scripts/shot.ts [scena] [outPng] [waitMs]
//   bun packages/sandbox/scripts/shot.ts template /tmp/shot.png 3500
//
// Env:
//   SHOT_URL       — baza dev-servera (domyślnie http://localhost:3000)
//   CHROMIUM_BIN   — ścieżka do chromium (domyślnie /run/current-system/sw/bin/chromium)
//
// Odpala chromium HEADED (WebGPU potrzebuje GPU; z DISPLAY=:0 działa), przechwytuje logi
// konsoli (w tym [DIAG]) do stdout i zapisuje PNG. Zwraca exit≠0 przy błędzie strony.

import { chromium } from "playwright-core";

const scene = process.argv[2] ?? "template";
const out = process.argv[3] ?? "/tmp/salina-shot.png";
const waitMs = Number(process.argv[4] ?? 3500);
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
  page.on("console", (m) => console.log(`[browser:${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => {
    hadError = true;
    console.log(`[browser:pageerror] ${e.message}`);
  });

  console.log(`→ ${url}`);
  await page.goto(url, { waitUntil: "load", timeout: 30000 });
  await page.waitForTimeout(2000);

  const diag = async (label: string) => {
    const d = await page.evaluate(() => {
      const e: any = (window as any).engine;
      return {
        gpu: !!(navigator as any).gpu,
        hasEngine: !!e,
        ready: e?.physics?.ready ?? null,
        alive: e?.alive ?? null,
        isPaused: e?.isPaused ?? null,
        particleCount: e?.physics?.particleCount ?? null,
        canvasW: e?.renderer?.canvas?.width ?? null,
        canvasH: e?.renderer?.canvas?.height ?? null,
        camZoom: e?.renderer?.cameraZoom ?? null,
      };
    });
    console.log(`[diag ${label}] ${JSON.stringify(d)}`);
    return d;
  };
  await diag("post-load");

  // Kliknij Import (Excalidraw musi najpierw załadować template — retry aż particleCount>0).
  const btn = page.getByRole("button", { name: "Import" });
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await btn.first().click({ timeout: 4000, force: true });
    } catch (e) {
      console.log(`import click attempt ${attempt} failed: ${String(e).slice(0, 60)}`);
    }
    await page.waitForTimeout(1500);
    const pc = await page.evaluate(() => (window as any).engine?.physics?.particleCount ?? 0);
    if (pc > 0) {
      console.log(`✓ imported (particleCount=${pc}) after ${attempt + 1} attempt(s)`);
      break;
    }
  }
  await page.waitForTimeout(waitMs);
  await diag("post-import");

  // Porównaj GPU-readback (codec.ts deserialize po compute/pack wgsl) z CPU spawn.
  try {
    const rb = await page.evaluate(async () => {
      const e: any = (window as any).engine;
      if (!e?.physics?.readParticlesBack) return "no readParticlesBack";
      const arr = await e.physics.readParticlesBack();
      const cpu = e.physics.particles.slice(0, 2).map((p: any) => ({ pos: p.pos, mass: p.mass, objectId: p.objectId }));
      const gpu = arr.slice(0, 2).map((p: any) => ({ pos: p.pos, mass: p.mass, objectId: p.objectId }));
      return { n: arr.length, cpu, gpu };
    });
    console.log(`[readback] ${JSON.stringify(rb)}`);
  } catch (e) {
    console.log(`[readback] failed: ${String(e)}`);
  }

  // Zatrzymaj tylko FIZYKĘ (isPaused), ale zostaw render kilka klatek — jeśli cząstki wtedy
  // trafią na miejsca, to był race compute-write vs render-read. Potem stop pętli do screenshotu.
  await page.evaluate(() => {
    const e: any = (window as any).engine;
    if (e) e.isPaused = true;
  });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    const e: any = (window as any).engine;
    if (e) e.alive = false;
  });
  await page.waitForTimeout(800);

  // Zrzut całej strony + osobno samego canvasa fizyki (jeśli jest).
  try {
    await page.screenshot({ path: out, timeout: 20000 });
    console.log(`✓ screenshot: ${out}`);
    const canvas = page.locator(".canvas-host canvas").first();
    if (await canvas.count()) {
      const canvasOut = out.replace(/\.png$/, "") + ".canvas.png";
      await canvas.screenshot({ path: canvasOut, timeout: 20000 });
      console.log(`✓ canvas: ${canvasOut}`);
    }
  } catch (e) {
    console.log(`screenshot failed: ${String(e).slice(0, 120)}`);
  }
} finally {
  await browser.close();
}

process.exit(hadError ? 1 : 0);
