// E2E check toru fracture/vertex-split (claim→plan→rewrite→apply). Dwie fazy:
//
// 1. CUT (deterministyczna): kostka res=3 w spoczynku, łamiemy z CPU strukturalne
//    krawędzie środkowej kolumny (debugBreakConstraint) → mesh dzieli się na dwie
//    połówki dzielące wierzchołki 1,4,7 → claimVertexSplits MUSI
//    zaalokować ich kopie (allocator rośnie o 3). To jest dokładnie ścieżka, która
//    wieszała Adreno (spin-wait w planVertexSplit → VK_ERROR_DEVICE_LOST).
//
// 2. SHATTER (chaotyczna): zrzut kostki res=6 z niskim progiem — lawina pęknięć;
//    weryfikujemy że particles dekodują się bez korupcji (crash z telefonu objawiał
//    się "Unknown Enum value for SolidType: 192") i device przeżył.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:5180";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const browser = await chromium.launch({
  executablePath: bin,
  headless: false,
  args: [
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan",
    // RAF musi tykać nawet gdy okno jest przysłonięte — inaczej sim stoi (frame 0)
    // i test flakuje zależnie od tego, co window manager zrobi z oknem.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ],
});
let ok = true;
const fail = (msg: string) => {
  ok = false;
  console.log(`✗ ${msg}`);
};

const probeFn = async () => {
  const e: any = (window as any).engine;
  const alloc = await e.physics.readXpbdAllocatorBack();
  const cs = await e.physics.readConstraintsBack();
  let broken = 0;
  let total = 0;
  for (const c of cs) {
    if (!c || c.kind === "none") continue;
    total++;
    if ((c as any).broken) broken++;
  }
  // Dekodowanie CAŁEGO bufora particles — rzuci przy korupcji (np. SolidType 192).
  let decodeError = "";
  try {
    await e.physics.readParticlesBack();
  } catch (err) {
    decodeError = String(err);
  }
  return {
    broken,
    total,
    gpuParticles: alloc.particleCount as number,
    mpm: e.physics.mpmParticleCount as number,
    decodeError,
  };
};

const deviceLost = (page: import("playwright-core").Page) =>
  page.evaluate(() => {
    const e: any = (window as any).engine;
    return Promise.race([
      e.device.lost.then((i: any) => `${i.reason}: ${i.message}`),
      new Promise((r) => setTimeout(() => r(""), 500)),
    ]);
  });

try {
  // === Faza 1: cut ===
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page.on("pageerror", (e) => fail(`pageerror: ${e.message}`));
  await page.goto(`${base}/?scene=box&res=3&bt=50`, { waitUntil: "load", timeout: 30000 });
  await page.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });
  await page.waitForTimeout(1000); // kostka osiada
  await page.evaluate(() => {
    const e: any = (window as any).engine;
    (window as any).__gpuErr = [];
    e.device.addEventListener("uncapturederror", (ev: any) =>
      (window as any).__gpuErr.push(String(ev.error?.message ?? ev.error)),
    );
  });

  const b0 = await page.evaluate(probeFn);
  console.log(`cut start: constraints ${b0.total}, gpu particles ${b0.gpuParticles}`);
  if (b0.decodeError) fail(`cut: dekodowanie na starcie: ${b0.decodeError}`);

  // Pionowe rozcięcie siatki 3×3: łamiemy strukturalne 1–4 i 4–7 (środkowa kolumna).
  // Każdy face traci ≤1 krawędź → WSZYSTKIE żyją (markDeadFaces wymaga ≥2), nie ma
  // sierot do transmutacji. Union przez złamane krawędzie nie przechodzi → 2 komponenty
  // dzielące wierzchołki 1,4,7 → claimVertexSplits musi zaalokować 3 kopie.
  const brokenIdx = await page.evaluate(() => {
    const e: any = (window as any).engine;
    const find = (a: number, b: number) =>
      e.physics.constraints.findIndex(
        (c: any) => c.kind === "distance_constraint" && c.idxA === a && c.idxB === b,
      );
    const targets = [find(1, 4), find(4, 7)];
    for (const i of targets) if (i >= 0) e.physics.debugBreakConstraint(i);
    return targets;
  });
  if (brokenIdx.some((i: number) => i < 0)) fail(`cut: nie znalazłem przekątnych (${brokenIdx})`);
  await page.waitForTimeout(1500); // >> 16 klatek — split ma czas przejść

  const b1 = await page.evaluate(probeFn);
  const diag = await page.evaluate(async () => {
    const e: any = (window as any).engine;
    const alloc = await e.physics.readXpbdAllocatorBack();
    const alive = await e.physics.readMeshFaceAliveBack(alloc.faceCount);
    const faces = await e.physics.readMeshFacesBack(alloc.faceCount);
    return {
      gpuErr: (window as any).__gpuErr as string[],
      faceCount: alloc.faceCount,
      alive: Array.from(alive as number[]),
      faces: (faces as any[]).map((f) => [f.idxA, f.idxB, f.idxC]),
    };
  });
  console.log(`  faces (alive?): ${diag.faces.map((f: number[], i: number) => `${diag.alive[i] ? "✓" : "✗"}[${f}]`).join(" ")}`);
  if (diag.gpuErr.length) fail(`cut: uncaptured GPU errors: ${diag.gpuErr.join(" | ")}`);
  const lost1 = await deviceLost(page);
  console.log(`cut po złamaniu: broken ${b1.broken}/${b1.total}, gpu particles ${b1.gpuParticles}`);
  if (lost1) fail(`cut: device lost: ${lost1}`);
  if (b1.decodeError) fail(`cut: dekodowanie po splicie: ${b1.decodeError}`);
  if (b1.gpuParticles > b0.gpuParticles) {
    console.log(`  ✓ split zaalokował ${b1.gpuParticles - b0.gpuParticles} kopii dzielonego wierzchołka`);
  } else {
    fail("cut: allocator nie urósł — claim/plan nie rozszczepił dzielonego wierzchołka");
  }
  await page.close();

  // === Faza 2: shatter ===
  const page2 = await browser.newPage({ viewport: { width: 420, height: 800 } });
  page2.on("pageerror", (e) => fail(`pageerror: ${e.message}`));
  await page2.goto(`${base}/?scene=box&res=6&bt=1&y=15`, { waitUntil: "load", timeout: 30000 });
  await page2.waitForSelector("#cm-tools .cm-pill", { timeout: 60000 });

  // Licznik `broken` żyje chwilę: przy całkowitym rozpadzie osierocone cząstki idą do MPM
  // razem z constraintami (con → 0), więc przy szybkim upadku (g=26) rzadkie próbkowanie
  // przegapia pik. Stąd gęste próbki i drugi dowód rozpadu: ubytek constraintów + nowe MPM.
  let maxBroken = 0;
  let startTotal = -1;
  let minTotal = Infinity;
  let maxMpm = 0;
  for (let i = 0; i < 40; i++) {
    await page2.waitForTimeout(150);
    const s = await page2.evaluate(probeFn);
    if (s.decodeError) {
      fail(`shatter: korupcja particles (t=${(i * 0.15).toFixed(2)}s): ${s.decodeError}`);
      break;
    }
    if (startTotal < 0) startTotal = s.total;
    minTotal = Math.min(minTotal, s.total);
    maxMpm = Math.max(maxMpm, s.mpm);
    maxBroken = Math.max(maxBroken, s.broken);
  }
  const transmuted = minTotal < startTotal && maxMpm > 0;
  const lost2 = await deviceLost(page2);
  if (lost2) fail(`shatter: device lost: ${lost2}`);
  if (maxBroken === 0 && !transmuted) fail("shatter: nic nie pękło — scena repro nie zadziałała");
  console.log(
    `shatter: peak broken ${maxBroken}, con ${startTotal}→${minTotal}, mpm ${maxMpm}, device OK, dekodowanie czyste`,
  );

  console.log(ok ? "✓ fracture OK" : "✗ fracture FAILED");
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
