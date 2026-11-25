// Pomiar sypkości MPM (gravel/junk/splinter): kąt usypu i czy kupka się zatrzymała.
//
// Tryb domyślny = zawalenie kolumny: prostokąt ziaren stoi na podłodze bez prędkości i się
// osypuje — końcowy kąt zależy od tarcia wewnętrznego, nie od uderzenia. DROP=1 = blob
// zrzucony z 22 wu (jak spawn w toyu: miesza rozbryzg z usypem).
//
// Użycie: bun scripts/granular-check.ts [baseUrl] ['{"junk":{"plasticFlow":1}}']
//   drugi argument nadpisuje pola MpmMaterial w locie (bez przebudowy), do sweepów.
//   SHOT=plik.png — zrzut po osiadnięciu.
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const overrides = JSON.parse(process.argv[3] ?? "{}") as Record<string, Record<string, number>>;
const drop = process.env.DROP === "1";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
const MATS = ["gravel", "junk", "splinter"];
// Moduły spoza katalogu toya Vite serwuje pod /@fs/<ścieżka absolutna>.
const UTIL_URL = "/@fs" + resolve(import.meta.dir, "../../engine/src/util/index.ts");

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(`${base}/?seed=0`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(300);

  await page.evaluate(
    async ({ mats, overrides, drop, utilUrl }) => {
      const e: any = (window as any).engine;
      const S = await import(utilUrl);
      const { mpmPhaseParams, spawnMpmBlob } = await import("/src/spawn.ts");
      // Indeks w simulation.materials = wartość enuma MpmType z codeca.
      const view = new DataView(new ArrayBuffer(1));
      for (const [m, fields] of Object.entries(overrides)) {
        S.serializeMpmType(m, view, 0);
        Object.assign(e.physics.simulation.materials[view.getUint8(0)], fields);
      }
      e.physics.markSimulationDirty();
      const floor = e.physics.simulation.params.worldBounds[1];
      mats.forEach((m: string, i: number) => {
        const x0 = -12 + i * 12;
        if (drop) {
          spawnMpmBlob(e.physics, m, x0, -10, 2.5, [0, 0]);
          return;
        }
        // Kolumna 3 × 6 wu na podłodze.
        const { spacing, size } = mpmPhaseParams(m);
        const mass = S.DEFAULT_FLUID_MATERIALS[m].density * spacing * spacing;
        const parts = [];
        for (let x = x0 - 1.5; x <= x0 + 1.5; x += spacing) {
          for (let y = floor + size; y <= floor + 6; y += spacing) {
            parts.push({
              kind: "mpm_particle", pos: [x, y], vel: [0, 0], C0: [0, 0], C1: [0, 0],
              F0: [1, 0], F1: [0, 1], mass, radius: size, temp: 20, J: 1, solidFraction: 0, idle: 0, stuck: false, material: m,
            });
          }
        }
        e.physics.spawnMpm(parts);
      });
    },
    { mats: MATS, overrides, drop, utilUrl: UTIL_URL },
  );
  await page.waitForTimeout(5000);

  const res = await page.evaluate(async (mats) => {
    const e: any = (window as any).engine;
    const parts = await e.physics.readMpmParticlesBack();
    // Podłoga = najniższe ziarno (cząstki stoją promień nad ścianą świata).
    const floor = Math.min(...parts.map((p: any) => p.pos[1]));
    return mats.map((m: string) => {
      const ps = parts.filter((p: any) => p.material === m);
      const H = Math.max(...ps.map((p: any) => p.pos[1])) - floor;
      const base = ps.filter((p: any) => p.pos[1] < floor + 0.8).map((p: any) => p.pos[0]);
      const W = (Math.max(...base) - Math.min(...base)) / 2;
      const v = Math.max(...ps.map((p: any) => Math.hypot(p.vel[0], p.vel[1])));
      return { m, H, W, deg: (Math.atan2(H, W) * 180) / Math.PI, v, wb: [...e.physics.simulation.params.worldBounds], floor };
    });
  }, MATS);
  console.log("worldBounds", JSON.stringify(res[0]!.wb), "floor", res[0]!.floor.toFixed(2));
  console.log(drop ? "tryb: zrzut z 22 wu" : "tryb: zawalenie kolumny 3×6 wu");
  for (const r of res) {
    console.log(
      `${r.m.padEnd(9)} kąt ${r.deg.toFixed(1).padStart(5)}°  H ${r.H.toFixed(2)}  W ${r.W.toFixed(2)}  v_max ${r.v.toFixed(2)}${r.v > 0.5 ? "  (jeszcze płynie)" : ""}`,
    );
  }
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
} finally {
  await browser.close();
}
