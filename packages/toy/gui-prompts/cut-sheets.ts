// Tnie wygenerowane arkusze (gui-prompts/sheets/<id>.png) wg sekcji `cut` z JSON-ów
// (bbox 0..1000 → px). Obróbka per kind:
//   line   → biały kolor + alfa z luminancji (antyaliasing zachowany)
//   swatch → RGB + maska kołowa (kulki materiałów)
//   art    → zwykły crop z alfą 1 (logo/splash)
// Wynik: packages/toy/public/icons/<name>.png w rozmiarze cutPx (cutPx 0 = pomijamy).
//   bun packages/toy/gui-prompts/cut-sheets.ts [id...]
import { chromium } from "playwright-core";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const DIR = import.meta.dir;
const SHEETS = path.join(DIR, "sheets");
const OUT_ROOT = path.join(DIR, "..", "public");
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

const only = process.argv.slice(2);
const specs = readdirSync(DIR)
  .filter((f) => f.endsWith(".json") && f !== "seeds.json")
  .filter((f) => only.length === 0 || only.includes(f.replace(".json", "")))
  .map((f) => JSON.parse(readFileSync(path.join(DIR, f), "utf8")))
  .filter((s) => {
    try {
      readFileSync(path.join(SHEETS, `${s.id}.png`));
      return true;
    } catch {
      console.warn(`~ ${s.id}: brak sheets/${s.id}.png — pomijam`);
      return false;
    }
  });

const browser = await chromium.launch({ executablePath: bin, headless: false, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  for (const spec of specs) {
    const b64 = readFileSync(path.join(SHEETS, `${spec.id}.png`)).toString("base64");
    const results: { out: string; b64: string }[] = await page.evaluate(
      async ({ img64, spec }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${img64}`;
        await img.decode();
        const W = img.width;
        const H = img.height;
        const src = document.createElement("canvas");
        src.width = W;
        src.height = H;
        const sctx = src.getContext("2d", { willReadFrequently: true })!;
        sctx.drawImage(img, 0, 0);

        const out: { out: string; b64: string }[] = [];
        for (const item of spec.cut) {
          if (!item.cutPx) continue;
          const [y0, x0, y1, x1] = item.bbox as number[];
          const tile = document.createElement("canvas");
          const tctx0 = () => tile.getContext("2d", { willReadFrequently: true })!;
          let tctx: CanvasRenderingContext2D;
          if (item.kind === "art") {
            // Art: dokładny prostokąt bboxa (bez paddingu i kwadratowania — kafle stykają
            // się krawędziami, kwadrat wciągałby sąsiadów). Wyjście: szer = cutPx, wys ∝ bbox.
            const px0 = (x0! / 1000) * W;
            const py0 = (y0! / 1000) * H;
            const pw = ((x1! - x0!) / 1000) * W;
            const ph = ((y1! - y0!) / 1000) * H;
            tile.width = item.cutPx;
            tile.height = Math.max(1, Math.round((item.cutPx * ph) / pw));
            tctx = tctx0();
            tctx.drawImage(src, px0, py0, pw, ph, 0, 0, tile.width, tile.height);
          } else {
            // Ikony/swatche: kwadrat wokół środka z małym paddingiem.
            const pad = 6;
            const px0 = ((x0! / 1000) * W) - pad;
            const py0 = ((y0! / 1000) * H) - pad;
            const pw = ((x1! - x0!) / 1000) * W + pad * 2;
            const ph = ((y1! - y0!) / 1000) * H + pad * 2;
            const side = Math.max(pw, ph);
            const cx = px0 + pw / 2;
            const cy = py0 + ph / 2;
            tile.width = item.cutPx;
            tile.height = item.cutPx;
            tctx = tctx0();
            tctx.drawImage(src, cx - side / 2, cy - side / 2, side, side, 0, 0, item.cutPx, item.cutPx);
          }
          const td = tctx.getImageData(0, 0, tile.width, tile.height);
          const d = td.data;

          if (item.kind === "line") {
            for (let i = 0; i < d.length; i += 4) {
              const lum = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
              d[i] = 255;
              d[i + 1] = 255;
              d[i + 2] = 255;
              d[i + 3] = Math.max(0, Math.min(255, Math.round((lum - 40) * 1.7)));
            }
          } else if (item.kind === "swatch") {
            const R = tile.width / 2 - 1;
            for (let y = 0; y < tile.height; y++) {
              for (let x = 0; x < tile.width; x++) {
                const i = (y * tile.width + x) * 4;
                const dist = Math.hypot(x - tile.width / 2, y - tile.height / 2);
                d[i + 3] = dist > R ? 0 : dist > R - 2 ? Math.round((255 * (R - dist)) / 2) : 255;
              }
            }
          }
          tctx.putImageData(td, 0, 0);
          out.push({ out: item.out, b64: tile.toDataURL("image/png").split(",")[1]! });
        }
        return out;
      },
      { img64: b64, spec },
    );
    for (const r of results) {
      const dest = path.join(OUT_ROOT, r.out);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, Buffer.from(r.b64, "base64"));
    }
    console.log(`✓ ${spec.id}: ${results.length} plików`);
  }
} finally {
  await browser.close();
}
