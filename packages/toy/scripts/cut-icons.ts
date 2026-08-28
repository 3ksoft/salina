// Tnie packages/toy/icons.png (wygenerowany sprite sheet) na pojedyncze PNG z alfą.
// Bez ImageMagicka (brak w systemie) — canvas w chromium przez playwright:
//  1. maska pikseli "ikonowych": jasne (białe linie) LUB nasycone (kolorowe swatche),
//  2. connected components (BFS) → bounding boxy, merge blisko siebie, filtr śmieci,
//  3. crop z paddingiem; ikona liniowa → biały kolor + alfa z luminancji,
//     swatch (kolorowy) → RGB + okrągła maska.
// Wynik: packages/toy/public/icons/raw/icon-XX-x<cx>-y<cy>.png (nazwy semantyczne nadajemy ręcznie).
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

const SRC = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(import.meta.dir, "../icons2.png");
const OUT = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(import.meta.dir, "../public/icons/raw");
const bin = process.env.CHROMIUM_BIN ?? "/run/current-system/sw/bin/chromium";

mkdirSync(OUT, { recursive: true });
const dataUrl = `data:image/png;base64,${readFileSync(SRC).toString("base64")}`;

const browser = await chromium.launch({ executablePath: bin, headless: false, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  const icons: { name: string; b64: string }[] = await page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const W = img.width;
    const H = img.height;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, W, H).data;

    // Maska: jasność (białe linie na ciemnym tle) albo nasycenie (kolorowe kulki).
    // Nagłówek ("SANDBLASTER TOY UI ICONS", górne ~15%) pomijamy.
    const mask = new Uint8Array(W * H);
    for (let y = Math.floor(H * 0.15); y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const r = px[i]!, g = px[i + 1]!, b = px[i + 2]!;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        // Strefa swatchy (dolne rzędy): niższe progi, inaczej ciemne kulki (rock) znikają.
        const thr = y > 700 ? (lum > 60 || sat > 30) : (lum > 150 || sat > 60);
        if (thr) mask[y * W + x] = 1;
      }
    }

    // Connected components (BFS, 8-sąsiedztwo z tolerancją 2px przez dylatację skoku).
    const seen = new Uint8Array(W * H);
    type Box = { x0: number; y0: number; x1: number; y1: number; count: number };
    const boxes: Box[] = [];
    const stack: number[] = [];
    for (let start = 0; start < W * H; start++) {
      if (!mask[start] || seen[start]) continue;
      const box: Box = { x0: W, y0: H, x1: 0, y1: 0, count: 0 };
      stack.push(start);
      seen[start] = 1;
      while (stack.length) {
        const p = stack.pop()!;
        const x = p % W;
        const y = (p / W) | 0;
        box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x);
        box.y0 = Math.min(box.y0, y); box.y1 = Math.max(box.y1, y);
        box.count++;
        // Skok do 3px łączy przerwane antyaliasingiem kreski.
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const np = ny * W + nx;
            if (mask[np] && !seen[np]) { seen[np] = 1; stack.push(np); }
          }
        }
      }
      if (box.count > 250) boxes.push(box); // filtr szumu tekstury tła
    }

    // Merge boxów, które się przecinają/stykają (fragmenty jednej ikony).
    const overlaps = (a: Box, b: Box, pad: number) =>
      a.x0 - pad < b.x1 && b.x0 - pad < a.x1 && a.y0 - pad < b.y1 && b.y0 - pad < a.y1;
    let merged = true;
    while (merged) {
      merged = false;
      outer: for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          if (overlaps(boxes[i]!, boxes[j]!, 6)) {
            boxes[i] = {
              x0: Math.min(boxes[i]!.x0, boxes[j]!.x0),
              y0: Math.min(boxes[i]!.y0, boxes[j]!.y0),
              x1: Math.max(boxes[i]!.x1, boxes[j]!.x1),
              y1: Math.max(boxes[i]!.y1, boxes[j]!.y1),
              count: boxes[i]!.count + boxes[j]!.count,
            };
            boxes.splice(j, 1);
            merged = true;
            break outer;
          }
        }
      }
    }

    // Odfiltruj podpisy tekstowe (GRAB/SPAWN/… — szerokie i niskie) i śmieci z nagłówka.
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i]!;
      const w = b.x1 - b.x0;
      const h = b.y1 - b.y0;
      if ((w / Math.max(h, 1) > 2.2 && h < 70) || b.y1 < 250) boxes.splice(i, 1);
    }

    // Sortuj wiersz po wierszu (czytelniejsze nazwy).
    boxes.sort((a, b) => (Math.abs(a.y0 - b.y0) > 60 ? a.y0 - b.y0 : a.x0 - b.x0));

    const out: { name: string; b64: string }[] = [];
    for (let bi = 0; bi < boxes.length; bi++) {
      const b = boxes[bi]!;
      const pad = 8;
      const x0 = Math.max(0, b.x0 - pad);
      const y0 = Math.max(0, b.y0 - pad);
      const w = Math.min(W, b.x1 + pad) - x0;
      const h = Math.min(H, b.y1 + pad) - y0;
      const side = Math.max(w, h);
      const tile = document.createElement("canvas");
      tile.width = side;
      tile.height = side;
      const tctx = tile.getContext("2d", { willReadFrequently: true })!;
      tctx.drawImage(cv, x0, y0, w, h, (side - w) / 2, (side - h) / 2, w, h);
      const td = tctx.getImageData(0, 0, side, side);
      const d = td.data;

      // Klasyfikacja: średnie nasycenie pikseli maski decyduje swatch vs ikona liniowa.
      let satSum = 0, cnt = 0;
      for (let i = 0; i < d.length; i += 4) {
        const s = Math.max(d[i]!, d[i + 1]!, d[i + 2]!) - Math.min(d[i]!, d[i + 1]!, d[i + 2]!);
        const lum = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
        if (lum > 110 || s > 45) { satSum += s; cnt++; }
      }
      void satSum; void cnt;
      // Swatche = dwa dolne rzędy sheeta (kolorowe kulki; saturacja myli się na rock/metal).
      const isSwatch = b.y0 + (b.y1 - b.y0) / 2 > 700;

      if (isSwatch) {
        // Okrągła maska (kulki materiałów) — alfa poza kołem = 0, miękka krawędź 2px.
        const cx = side / 2, cy = side / 2, R = side / 2 - 2;
        for (let y = 0; y < side; y++) {
          for (let x = 0; x < side; x++) {
            const i = (y * side + x) * 4;
            const dist = Math.hypot(x - cx, y - cy);
            d[i + 3] = dist > R ? 0 : dist > R - 2 ? Math.round(255 * (R - dist) / 2) : 255;
          }
        }
      } else {
        // Ikona liniowa: biały kolor, alfa = luminancja (antyaliasing zachowany).
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
          d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
          d[i + 3] = Math.max(0, Math.min(255, Math.round((lum - 40) * 1.6)));
        }
      }
      tctx.putImageData(td, 0, 0);
      const name = `icon-${String(bi + 1).padStart(2, "0")}-x${b.x0 + ((b.x1 - b.x0) >> 1)}-y${b.y0 + ((b.y1 - b.y0) >> 1)}${isSwatch ? "-swatch" : ""}`;
      out.push({ name, b64: tile.toDataURL("image/png").split(",")[1]! });
    }
    return out;
  }, dataUrl);

  for (const ic of icons) {
    writeFileSync(path.join(OUT, `${ic.name}.png`), Buffer.from(ic.b64, "base64"));
  }
  console.log(`✓ wyciętych ikon: ${icons.length} → ${OUT}`);
  console.log(icons.map((i) => i.name).join("\n"));
} finally {
  await browser.close();
}
