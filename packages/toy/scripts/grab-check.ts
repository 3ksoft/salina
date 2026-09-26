// E2E check Grab: łapie opadły kamień (particle 0), ciągnie go do góry, weryfikuje że
// podąża za palcem (anchor), puszcza i weryfikuje że spada z powrotem (anchor zwolniony).
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
let ok = true;
const fail = (msg: string) => {
  ok = false;
  console.log(`✗ ${msg}`);
};
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => fail(`pageerror: ${e.message}`));
  await page.goto(`${base}/?seed=full`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools button", { timeout: 60000 });
  await page.waitForTimeout(2500); // kamienie opadają na dno

  // Pozycja cząstki 0 (world) + parametry kamery → współrzędne ekranowe.
  const probe = () =>
    page.evaluate(async () => {
      const e: any = (window as any).engine;
      const parts = await e.physics.readParticlesBack(1);
      const r = e.renderer;
      const aspect = r.canvas.width / r.canvas.height;
      const h = 50 / r.cameraZoom;
      const w = h * aspect;
      const wx = parts[0].pos[0];
      const wy = parts[0].pos[1];
      const k = r.canvas.width / r.canvas.clientWidth;
      return {
        wx,
        wy,
        cssX: (((wx - r.cameraPos[0]) / (2 * w) + 0.5) * r.canvas.width) / k,
        cssY: ((0.5 - (wy - r.cameraPos[1]) / (2 * h)) * r.canvas.height) / k,
        constraints: e.physics.constraintCount,
      };
    });

  const before = await probe();
  console.log(`particle0: world (${before.wx.toFixed(1)}, ${before.wy.toFixed(1)}) css (${before.cssX | 0}, ${before.cssY | 0})`);

  // Grab (domyślny tool): dotknij cząstkę, przeciągnij powoli do środka ekranu w górę.
  await page.mouse.move(before.cssX, before.cssY);
  await page.mouse.down();
  await page.waitForTimeout(300); // readback + addConstraints
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(
      before.cssX + (210 - before.cssX) * (i / 20),
      before.cssY + (300 - before.cssY) * (i / 20),
    );
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(600); // anchor dociąga

  const held = await probe();
  console.log(`held:      world (${held.wx.toFixed(1)}, ${held.wy.toFixed(1)}) — constraints ${before.constraints} -> ${held.constraints}`);
  if (held.constraints !== before.constraints + 1) fail("anchor nie został dodany");
  if (held.wy < before.wy + 5) fail(`kamień nie poszedł w górę (dy=${(held.wy - before.wy).toFixed(1)})`);

  await page.mouse.up();

  // Bryła wisi na sztywnym anchorze za krawędź i po szarpnięciu buja się jak wahadło —
  // puszczona w fazie wznoszenia najpierw leci w górę/bok. Jeden odczyt po stałym czasie
  // łapał to jako „nie spadł" (flake ~1/5). Kryterium: anchor zwolniony i minimum wysokości
  // w oknie 3 s wyraźnie poniżej punktu puszczenia.
  await page.waitForTimeout(100);
  const anchorGone = await page.evaluate(
    (idx) => (window as any).engine.physics.constraints[idx]?.kind === "none",
    held.constraints - 1,
  );
  if (!anchorGone) fail("anchor nie został zwolniony po puszczeniu");
  let minY = Infinity;
  let after = held;
  for (let t = 0; t < 30; t++) {
    await page.waitForTimeout(100);
    after = await probe();
    minY = Math.min(minY, after.wy);
  }
  console.log(`released:  world (${after.wx.toFixed(1)}, ${after.wy.toFixed(1)}), min y ${minY.toFixed(1)}`);
  if (minY > held.wy - 5) fail(`kamień nie spadł po puszczeniu (min dy=${(minY - held.wy).toFixed(1)})`);

  console.log(ok ? "✓ grab OK" : "✗ grab FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
