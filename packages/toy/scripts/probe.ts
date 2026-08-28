// Jednorazowa sonda diagnostyczna strony toy: pełne logi konsoli + tekst #error + stan engine.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:3002";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  const t0 = Date.now();
  page.on("console", (m) => console.log(`[+${Date.now() - t0}ms] [${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(base, { waitUntil: "load", timeout: 30000 });
  // Czekamy aż boot skończy (toolbar = ostatni krok bootu), nie sztywne 5 s —
  // inaczej gest wyprzedza podpięcie listenerów i "flick nic nie robi".
  await page.waitForSelector("#toolbar button", { timeout: 30000 });
  await page.waitForTimeout(500);

  // Flick kamienia jak w smoke — sprawdzamy ile cząstek naprawdę dochodzi.
  const before = await page.evaluate(() => (window as any).engine?.physics?.particleCount ?? -1);
  await page.mouse.move(210, 500);
  await page.mouse.down();
  await page.mouse.move(260, 380, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(1200);
  const after = await page.evaluate(() => (window as any).engine?.physics?.particleCount ?? -1);
  console.log(`FLICK: xpbd ${before} -> ${after} (delta ${after - before})`);
  const state = await page.evaluate(() => {
    const e: any = (window as any).engine;
    return {
      errorText: document.getElementById("error")?.textContent ?? "",
      errorShown: document.getElementById("error")?.style.display,
      ready: e?.physics?.ready ?? null,
      xpbd: e?.physics?.particleCount ?? null,
      mpm: e?.physics?.mpmParticleCount ?? null,
    };
  });
  console.log("STATE:", JSON.stringify(state, null, 2));
} finally {
  await browser.close();
}
