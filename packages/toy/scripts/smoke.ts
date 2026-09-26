// Smoke test zabawki: odpala chromium (NixOS, WebGPU headed), ładuje toy z dev-servera,
// wykonuje gesty (flick kamienia, pour wody, bomba) i zapisuje screenshoty + diagnostykę.
//
// Użycie: bun packages/toy/scripts/smoke.ts [baseUrl] [outDir]
//   TOY_URL      — baza dev-servera (domyślnie http://localhost:5180)
//   CHROMIUM_BIN — ścieżka do chromium (domyślnie /run/current-system/sw/bin/chromium)

import { chromium } from "playwright-core";

const base = process.argv[2] ?? process.env.TOY_URL ?? "http://localhost:5180";
const outDir = process.argv[3] ?? "/tmp/salina-toy";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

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
  // Portret ~telefon.
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("console", (m) => {
    const t = m.type();
    if (t === "error" || t === "warning") console.log(`[browser:${t}] ${m.text()}`);
  });
  page.on("pageerror", (e) => {
    hadError = true;
    console.log(`[browser:pageerror] ${e.message}`);
  });

  console.log(`→ ${base}`);
  // Domyślna plansza jest pusta — smoke potrzebuje seeda.
  await page.goto(`${base}/?seed=full`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(3000);

  // Narzędzie z lewego dolnego rogu: pill rozwija panel, przycisk po data-id (CornerMenu).
  const pickTool = async (id: string) => {
    await page.locator("#cm-tools .cm-pill").click({ timeout: 5000 });
    await page.locator(`#cm-tools .cm-btn[data-id="${id}"]`).click({ timeout: 5000 });
  };

  const diag = async (label: string) => {
    const d = await page.evaluate(() => {
      const e: any = (window as any).engine;
      return {
        gpu: !!(navigator as any).gpu,
        ready: e?.physics?.ready ?? null,
        isPaused: e?.isPaused ?? null,
        xpbd: e?.physics?.particleCount ?? null,
        mpm: e?.physics?.mpmParticleCount ?? null,
        constraints: e?.physics?.constraintCount ?? null,
        zoom: e?.renderer?.cameraZoom ?? null,
      };
    });
    console.log(`[diag ${label}] ${JSON.stringify(d)}`);
    return d;
  };

  // page.screenshot potrafi wisieć przy ciągłym repaincie WebGPU (jak w shot.ts) —
  // na zrzut zatrzymujemy pętlę rAF (alive=false), potem wznawiamy (alive=true + tick()).
  const shoot = async (name: string) => {
    await page.evaluate(() => {
      ((window as any).engine as any).alive = false;
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${outDir}-${name}.png`, timeout: 10000 });
    await page.evaluate(() => {
      const e: any = (window as any).engine;
      e.alive = true;
      e.tick();
    });
  };

  const d0 = await diag("post-load");
  if (!d0.ready || !d0.xpbd) {
    hadError = true;
    console.log("✗ engine nie wystartował albo seed pusty");
  }
  await shoot("0-seed");

  // Flick kamienia (spawner: domyślnie rock/circle): szybki drag od środka w górę-prawo.
  await pickTool("spawn");
  await page.mouse.move(210, 500);
  await page.mouse.down();
  await page.mouse.move(260, 380, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(900);

  // Pour wody przez ~0.7 s.
  await pickTool("water");
  await page.mouse.move(160, 250);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await page.waitForTimeout(900);
  await shoot("1-water");

  // Bomba nisko po środku.
  await pickTool("bomb");
  await page.mouse.click(210, 620);
  await page.waitForTimeout(500);
  await shoot("2-boom");
  await page.waitForTimeout(1500);
  await shoot("3-settle");

  const d1 = await diag("post-interact");
  if ((d1.mpm ?? 0) <= (d0.mpm ?? 0)) {
    hadError = true;
    console.log("✗ woda/bomba nie dodały cząstek MPM");
  }
  if ((d1.xpbd ?? 0) <= (d0.xpbd ?? 0)) {
    hadError = true;
    console.log("✗ flick nie dodał cząstek XPBD");
  }
  console.log(hadError ? "✗ smoke FAILED" : "✓ smoke OK");
} finally {
  await browser.close();
}

process.exit(hadError ? 1 : 0);
