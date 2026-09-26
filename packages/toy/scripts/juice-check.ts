// E2E check „feel" (E1): grawitacja z TUNING i knob ?g=, tilt z syntetycznego
// DeviceMotionEvent (obrót CCW 45° → grawitacja ekranowa (−0.7, −0.7)·g), slow-mo i wstrząs
// kamery po bombie wracające do zera.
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
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => fail(`pageerror: ${e.message}`));

  const open = async (query: string) => {
    await page.goto(`${base}/${query}`, { waitUntil: "load", timeout: 30000 });
    await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
    await page.waitForTimeout(300);
  };
  // Wektor strefy gravity z ECS (to, co ZoneSystem wysyła do silnika).
  const gravity = () =>
    page.evaluate(() => {
      const e: any = (window as any).engine;
      const g = [...e.world.with("force")].find((x: any) => x.force.field === "gravity");
      return [g.force.force.x, g.force.force.y] as [number, number];
    });

  // --- ?g= ---
  await open("?g=9.81");
  const g981 = await gravity();
  console.log(`?g=9.81 → gravity (${g981[0].toFixed(2)}, ${g981[1].toFixed(2)})`);
  if (!near(g981[1], -9.81, 1e-3)) fail("knob ?g= nie ustawił grawitacji");

  // --- default + tilt ---
  await open("?seed=full");
  const G = await page.evaluate(() => (window as any).toy.gravity as number);
  const g0 = await gravity();
  console.log(`default → gravity (${g0[0].toFixed(2)}, ${g0[1].toFixed(2)}), G=${G}`);
  if (!near(g0[1], -G, 1e-3)) fail("domyślna grawitacja ≠ TUNING.gravity");

  await page.locator("#cm-system .cm-pill").click();
  await page.locator('#cm-system .cm-btn[data-id="tilt"]').click();
  // Telefon obrócony o 45° CCW w płaszczyźnie ekranu: akcelerometr czuje +g wzdłuż
  // „góry" świata, w układzie urządzenia (sin45, cos45)·g.
  await page.evaluate(async () => {
    const a = 9.81 * Math.SQRT1_2;
    for (let i = 0; i < 40; i++) {
      window.dispatchEvent(
        new DeviceMotionEvent("devicemotion", {
          accelerationIncludingGravity: { x: a, y: a, z: 0 },
          interval: 16,
        }),
      );
      await new Promise((r) => setTimeout(r, 16));
    }
  });
  await page.waitForTimeout(100);
  const gt = await gravity();
  const desc = await page.evaluate(() => (window as any).toy.tilt.describe() as string);
  console.log(`tilt 45° → gravity (${gt[0].toFixed(2)}, ${gt[1].toFixed(2)}) | ${desc}`);
  const want = -G * Math.SQRT1_2;
  if (!near(gt[0], want, G * 0.03) || !near(gt[1], want, G * 0.03))
    fail(`tilt: oczekiwane (${want.toFixed(2)}, ${want.toFixed(2)})`);
  if (!desc.startsWith("tilt motion")) fail("tilt nie przeszedł na źródło devicemotion");

  // Powrót do down wyłącza czujnik.
  await page.locator("#cm-system .cm-pill").click();
  await page.locator('#cm-system .cm-btn[data-id="gravity"]').click();
  await page.waitForTimeout(100);
  const gd = await gravity();
  if (!near(gd[0], 0, 1e-3) || !near(gd[1], -G, 1e-3)) fail("powrót do down nie przywrócił grawitacji");

  // --- bomba: slow-mo + wstrząs, potem powrót ---
  await page.locator("#cm-tools .cm-pill").click();
  await page.locator('#cm-tools .cm-btn[data-id="bomb"]').click();
  await page.mouse.click(210, 620);
  const samples: { ts: number; off: number }[] = [];
  for (let i = 0; i < 8; i++) {
    samples.push(
      await page.evaluate(() => {
        const j = (window as any).toy.juice;
        return { ts: j.timeScale, off: Math.hypot(j.offset[0], j.offset[1]) };
      }),
    );
    await page.waitForTimeout(40);
  }
  const minTs = Math.min(...samples.map((s) => s.ts));
  const maxOff = Math.max(...samples.map((s) => s.off));
  console.log(`bomba → min timeScale ${minTs.toFixed(2)}, max offset ${maxOff.toFixed(2)}`);
  if (minTs > 0.35) fail("brak slow-mo po bombie");
  if (maxOff < 0.05) fail("brak wstrząsu kamery po bombie");

  await page.waitForTimeout(1500);
  const settled = await page.evaluate(() => {
    const j = (window as any).toy.juice;
    const e: any = (window as any).engine;
    return { ts: j.timeScale, engineTs: e.timeScale, off: Math.hypot(j.offset[0], j.offset[1]) };
  });
  console.log(`po 1.5 s → timeScale ${settled.ts}, offset ${settled.off.toFixed(3)}`);
  // Offset może być ≠ 0, jeśli impacty z wybuchu dorzucają traumę — ma być mały.
  if (settled.ts !== 1 || settled.engineTs !== 1) fail("slow-mo nie wróciło do 1×");
  if (settled.off > 0.3) fail("wstrząs nie wygasł");

  console.log(ok ? "✓ juice OK" : "✗ juice FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
