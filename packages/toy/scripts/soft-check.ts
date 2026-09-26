// Pomiar kształtu miękkich brył: kostki materiałów obok siebie, po 1.5 s na każdą spada
// kamienny klocek; po 4 s liczymy per obiekt max strain krawędzi, min stosunek pola trójkąta
// do spoczynkowego i liczbę odwróconych trójkątów. Kolapsy („guma w trójkąt") wychodzą jako
// area < 0.3 albo inwersje.
//
// Użycie: bun scripts/soft-check.ts [baseUrl] ['{"rubber":40}']  — drugi argument nadpisuje
// complianceScale materiałów w locie (bez przebudowy), do sweepów strojenia.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const overrides = JSON.parse(process.argv[3] ?? "{}") as Record<string, number>;
// SIZE — bok kostki materiału (pinch w toyu skaluje prefaby do 2.5×), LOAD — bok kamiennego
// ładunku, DROP — wysokość zrzutu ładunku. Domyślnie scena ciężka: większa bryła = cięższe
// cząstki = względnie miększe więzy.
const SIZE = Number(process.env.SIZE ?? 5.5);
const LOAD = Number(process.env.LOAD ?? 5);
const DROP = Number(process.env.DROP ?? 20);
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
const MATS = ["rubber", "jello", "plastic", "styrofoam", "wood", "rock"];
const GAP = 6;

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
let ok = true;
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(`${base}/?seed=0`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(300);

  await page.evaluate(
    async ({ mats, overrides, size, load, drop, gap, RES }) => {
      const e: any = (window as any).engine;
      // Kolejność enuma SolidType (alfabetyczna) = indeks w xpbd_materials.
      const order = ["glass", "ice", "jello", "metal", "plastic", "rock", "rubber", "styrofoam", "wood"];
      for (const [m, v] of Object.entries(overrides)) {
        e.physics.simulation.xpbd_materials[order.indexOf(m)].complianceScale = v;
      }
      e.physics.markSimulationDirty();
      const { spawnBoxDirect } = await import("/src/spawn.ts");
      const flags = { areaConstraints: true, shearConstraints: true, res: RES };
      mats.forEach((m: string, i: number) =>
        spawnBoxDirect(e, m, -15 + i * gap, -30 + size / 2, size, size, [0, 0], 0, flags),
      );
      await new Promise((r) => setTimeout(r, 1500));
      mats.forEach((_: string, i: number) =>
        spawnBoxDirect(e, "rock", -15 + i * gap, drop, load, load, [0, -10], 0, flags),
      );
    },
    { mats: MATS, overrides, size: SIZE, load: LOAD, drop: DROP, gap: GAP, RES: Number(process.env.RES ?? 2) },
  );
  await page.waitForTimeout(4000);

  const stats = await page.evaluate(async (mats) => {
    const e: any = (window as any).engine;
    const parts = await e.physics.readParticlesBack();
    const cons = await e.physics.readConstraintsBack();
    // objectId kostek materiałów = pierwsze N przydzielonych (spawn w kolejności).
    const byObj = new Map<number, { strain: number; minArea: number; inverted: number; mat: string }>();
    for (const c of cons) {
      if (!c || c.kind === "none" || c.broken) continue;
      const a = parts[c.idxA];
      if (!a) continue;
      const s = byObj.get(a.objectId) ?? { strain: 0, minArea: Infinity, inverted: 0, mat: a.material };
      if (c.kind === "distance_constraint") {
        const b = parts[c.idxB];
        const len = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1]);
        s.strain = Math.max(s.strain, Math.abs(len - c.restValue) / c.restValue);
      } else if (c.kind === "area_constraint") {
        const b = parts[c.idxB];
        const d = parts[c.idxC];
        const area =
          0.5 * ((b.pos[0] - a.pos[0]) * (d.pos[1] - a.pos[1]) - (b.pos[1] - a.pos[1]) * (d.pos[0] - a.pos[0]));
        const ratio = area / c.restValue;
        s.minArea = Math.min(s.minArea, ratio);
        if (ratio < 0) s.inverted++;
      }
      byObj.set(a.objectId, s);
    }
    return [...byObj.entries()]
      .sort((x, y) => x[0] - y[0])
      .slice(0, mats.length)
      .map(([id, s]) => ({ id, ...s }));
  }, MATS);

  for (const s of stats) {
    const bad = s.inverted > 0 || s.minArea < 0.3;
    if (bad) ok = false;
    console.log(
      `${bad ? "✗" : "✓"} ${s.mat.padEnd(10)} strain ${s.strain.toFixed(2)}  minArea ${s.minArea.toFixed(2)}  inverted ${s.inverted}`,
    );
  }
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  console.log(ok ? "✓ soft OK" : "✗ soft FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
