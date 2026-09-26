// Roundtrip check GPU query po zmniejszeniu buforów (QUERY_RESULT_MAX=8, events 64):
// ładuje toy z seedem (woda na dole), strzela radius query mpm+xpbd i drukuje wynik.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: ["--no-sandbox", "--disable-gpu-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
let ok = false;
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(`${base}/?seed=full`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(1500); // woda zdąży opaść na dno

  const res = await page.evaluate(async () => {
    const p: any = (window as any).engine.physics;
    // Woda seedowana na (0,-20), po opadnięciu ~dno (y≈-30). Duży promień = na pewno trafi.
    const mpm = await p.submitRadiusQuery([0, -28], 8, "mpm");
    const xpbd = await p.submitRadiusQuery([0, -28], 30, "xpbd");
    return {
      mpmKind: mpm?.kind,
      sampleCount: mpm?.sampleCount,
      totalCount: mpm?.totalCount,
      firstMaterial: mpm?.mpm?.[0]?.material,
      mpmLen: mpm?.mpm?.length,
      xpbdKind: xpbd?.kind,
      xpbdLen: xpbd?.xpbd?.filter((q: any) => q && q.mass > 0).length,
    };
  });
  console.log("QUERY:", JSON.stringify(res));
  ok = res.mpmKind === "mpm_result" && (res.sampleCount ?? 0) > 0 && res.firstMaterial === "water";
  console.log(ok ? "✓ query roundtrip OK" : "✗ query roundtrip FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
