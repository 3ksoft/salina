// Arkusz kontrolny wyciętych ikon: wszystkie public/icons/raw/*.png na ciemnych kafelkach
// z nazwami → scratchpad/icons-contact.png (do wizualnej weryfikacji cięcia).
import { chromium } from "playwright-core";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const RAW = process.argv[3] ?? path.join(import.meta.dir, "../public/icons");
const OUT = process.argv[2] ?? "/tmp/icons-contact.png";
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const files = readdirSync(RAW).filter((f) => f.endsWith(".png")).sort();
const items = files.map((f) => ({
  name: f.replace(".png", ""),
  b64: readFileSync(path.join(RAW, f)).toString("base64"),
}));

const browser = await chromium.launch({ executablePath: bin, headless: false, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  const b64 = await page.evaluate(async (icons) => {
    const TILE = 128;
    const COLS = 5;
    const rows = Math.ceil(icons.length / COLS);
    const cv = document.createElement("canvas");
    cv.width = COLS * TILE;
    cv.height = rows * (TILE + 18);
    const ctx = cv.getContext("2d")!;
    ctx.fillStyle = "#141a26";
    ctx.fillRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < icons.length; i++) {
      const img = new Image();
      img.src = `data:image/png;base64,${icons[i]!.b64}`;
      await img.decode();
      const x = (i % COLS) * TILE;
      const y = ((i / COLS) | 0) * (TILE + 18);
      ctx.strokeStyle = "#2a3550";
      ctx.strokeRect(x + 4, y + 4, TILE - 8, TILE - 8);
      ctx.drawImage(img, x + 12, y + 12, TILE - 24, TILE - 24);
      ctx.fillStyle = "#9fb3d9";
      ctx.font = "10px monospace";
      ctx.fillText(icons[i]!.name.slice(5, 30), x + 6, y + TILE + 10);
    }
    return cv.toDataURL("image/png").split(",")[1]!;
  }, items);
  writeFileSync(OUT, Buffer.from(b64, "base64"));
  console.log(`✓ ${OUT} (${items.length} ikon)`);
} finally {
  await browser.close();
}
