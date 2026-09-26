// E2E check ragdolla: manekin spada i spoczywa (bez NaN i eksplozji), szpilki trzymają
// stawy razem, kąty mieszczą się w limitach, a złapanie za głowę podnosi całe ciało.
//
// Użycie: bun scripts/ragdoll-check.ts [baseUrl]   (SHOT=prefix → zrzuty prefix-rest.png,
// prefix-hang.png)
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";
const shot = process.env.SHOT;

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
  await page.goto(`${base}/?seed=0&ragdoll=1&mat=wood`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(3500); // spada i osiada

  const probe = () =>
    page.evaluate(async () => {
      const e: any = (window as any).engine;
      const h = (window as any).toy.ragdolls[0];
      const parts = await e.physics.readParticlesBack();
      const body = parts.slice(h.start, h.start + h.count);
      const finite = body.every((p: any) => Number.isFinite(p.pos[0]) && Number.isFinite(p.pos[1]));
      const pinGap = Math.max(
        ...h.pins.map(([a, b]: [number, number]) =>
          Math.hypot(parts[a].pos[0] - parts[b].pos[0], parts[a].pos[1] - parts[b].pos[1]),
        ),
      );
      const angle = (a: number[], b: number[], c: number[]) => {
        const dx0 = a[0]! - b[0]!, dy0 = a[1]! - b[1]!, dx1 = c[0]! - b[0]!, dy1 = c[1]! - b[1]!;
        return Math.atan2(dx0 * dy1 - dy0 * dx1, dx0 * dx1 + dy0 * dy1);
      };
      const wrap = (x: number) => Math.atan2(Math.sin(x), Math.cos(x));
      const devs = h.joints.map((j: any) => wrap(angle(parts[j.a].pos, parts[j.b].pos, parts[j.c].pos) - j.rest));
      const overLimit = Math.max(
        0,
        ...h.joints.map((j: any, i: number) => Math.max(devs[i] - j.max, j.min - devs[i])),
      );
      const head = parts[h.joints[0].c];
      const r = e.renderer;
      const aspect = r.canvas.width / r.canvas.height;
      const hh = 50 / r.cameraZoom;
      const k = r.canvas.width / r.canvas.clientWidth;
      return {
        finite,
        pinGap,
        overLimit,
        devs: devs.map((d: number) => +d.toFixed(2)),
        minY: Math.min(...body.map((p: any) => p.pos[1])),
        headY: head.pos[1],
        headCss: [
          (((head.pos[0] - r.cameraPos[0]) / (2 * hh * aspect) + 0.5) * r.canvas.width) / k,
          ((0.5 - (head.pos[1] - r.cameraPos[1]) / (2 * hh)) * r.canvas.height) / k,
        ],
      };
    });

  const rest = await probe();
  console.log(
    `rest: pinGap ${rest.pinGap.toFixed(3)}  overLimit ${rest.overLimit.toFixed(3)}  minY ${rest.minY.toFixed(1)}  devs ${JSON.stringify(rest.devs)}`,
  );
  if (!rest.finite) fail("NaN w pozycjach ragdolla");
  if (rest.pinGap > 0.3) fail(`szpilka stawu się rozjechała (${rest.pinGap.toFixed(2)} wu)`);
  if (rest.overLimit > 0.2) fail(`staw poza limitem o ${rest.overLimit.toFixed(2)} rad`);
  if (rest.minY < -33) fail(`ragdoll przeszedł przez podłogę (minY ${rest.minY.toFixed(1)})`);
  if (shot) await page.screenshot({ path: `${shot}-rest.png` });

  // Złap za czubek głowy i podnieś do góry ekranu.
  const [hx, hy] = rest.headCss as [number, number];
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.waitForTimeout(300);
  // Powoli (~1.6 s) i z odczekaniem — szarpnięcie rozbujałoby ciało jak wahadło.
  for (let i = 1; i <= 40; i++) {
    await page.mouse.move(hx + (210 - hx) * (i / 40), hy + (220 - hy) * (i / 40));
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(2000);
  const hang = await probe();
  console.log(
    `hang: headY ${hang.headY.toFixed(1)}  minY ${hang.minY.toFixed(1)}  pinGap ${hang.pinGap.toFixed(3)}  overLimit ${hang.overLimit.toFixed(3)}`,
  );
  if (!hang.finite) fail("NaN podczas trzymania");
  if (hang.headY < 0) fail("głowa nie poszła w górę");
  if (hang.minY < -30) fail(`ciało nie oderwało się od podłogi (minY ${hang.minY.toFixed(1)})`);
  if (hang.pinGap > 0.6) fail(`szpilka rozjechana pod obciążeniem (${hang.pinGap.toFixed(2)} wu)`);
  if (shot) await page.screenshot({ path: `${shot}-hang.png` });

  await page.mouse.up();
  await page.waitForTimeout(1500);
  const after = await probe();
  if (!after.finite) fail("NaN po puszczeniu");
  if (after.pinGap > 0.3) fail(`szpilka rozjechana po upadku (${after.pinGap.toFixed(2)} wu)`);

  console.log(ok ? "✓ ragdoll OK" : "✗ ragdoll FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
