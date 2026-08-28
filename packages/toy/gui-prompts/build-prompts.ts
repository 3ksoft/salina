// Generuje JSON-y promptów Ideogram-4 (schema dyfuzora) dla arkuszy GUI toya.
//   bun packages/toy/gui-prompts/build-prompts.ts
//
// Zasady promptowania ideograma (od usera, 2026-07-21):
//  - arkusz MUSI być zapełniony od [0,0] do [1000,1000] — puste regiony model
//    dogenerowuje śmieciami (napisy, artefakty); bboxy kafelkują CAŁOŚĆ, krawędź w krawędź;
//  - bez negatywnych instrukcji ("No text" TRIGGERUJE napisy);
//  - high_level_description minimalny — nie powtarza zawartości elements (model
//    lubi wtedy dopowiadać własne rzeczy);
//  - width/height = wielokrotności 16 (aspect arkusza wynika z siatki komórek);
//  - ścisła kolejność kluczy JSON (jak ideogramPrompt w dyfuzorze);
//  - opis elementu = JEDEN obiekt (relacje "X obok Y" model rozbija na osobne obiekty).
// Seeds: gui-prompts/seeds.json (id → seed); generate-sheets czyta i aktualizuje.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Prompt } from "/home/kr/Projects/laboratorium/dyfuzor/src/schema/ideogram.ts";

type BBox = [number, number, number, number]; // [y_min, x_min, y_max, x_max] 0..1000

const OUT_DIR = import.meta.dir;

const LINE_STYLE = {
  aesthetics:
    "playful hand drawn game UI, uniform thick stroke, generous padding, highly readable at small sizes",
  lighting: "flat, no shading",
  medium: "digital illustration",
  art_style: "hand drawn monoline icon set, white line art on dark background",
  color_palette: ["#FFFFFF", "#0B0E14"],
};

const SWATCH_STYLE = {
  aesthetics: "glossy game inventory material orbs, tactile, readable at small size",
  lighting: "soft studio key light from upper left, subtle rim light",
  medium: "digital painting",
  art_style: "stylized hand painted 3D material spheres, game asset sheet",
  color_palette: ["#0B0E14", "#FFFFFF"],
};

const DARK_BG = "Solid very dark navy, flat, subtle paper grain.";

interface Item {
  name: string;
  desc: string;
  kind: "line" | "swatch" | "art";
  cutPx: number;
  palette?: string[];
}

interface Sheet {
  id: string;
  /** Siatka kafelków — items wypełniają ją wierszami; length musi się zgadzać. */
  cols: number;
  rowsCount: number;
  /** Rozmiar komórki w px docelowego obrazka (width = cols·cell, height = rows·cell). */
  cellPx: number;
  highLevel: string;
  style: typeof LINE_STYLE | typeof SWATCH_STYLE | Record<string, unknown>;
  background: string;
  items: Item[];
}

/** Kafelek siatki: krawędź w krawędź, pełne pokrycie 0..1000 w obu osiach. */
const cellBox = (sheet: Sheet, index: number): BBox => {
  const r = Math.floor(index / sheet.cols);
  const c = index % sheet.cols;
  const y0 = Math.round((r / sheet.rowsCount) * 1000);
  const y1 = Math.round(((r + 1) / sheet.rowsCount) * 1000);
  const x0 = Math.round((c / sheet.cols) * 1000);
  const x1 = Math.round(((c + 1) / sheet.cols) * 1000);
  return [y0, x0, y1, x1];
};

const line = (name: string, desc: string): Item => ({ name, desc, kind: "line", cutPx: 128 });
const swatch = (name: string, desc: string, palette: string[]): Item => ({
  name,
  desc,
  kind: "swatch",
  cutPx: 128,
  palette,
});

const SHEETS: Sheet[] = [
  {
    id: "tools-a",
    cols: 4,
    rowsCount: 2,
    cellPx: 256,
    highLevel: "A sprite sheet of hand drawn game interface icons.",
    style: LINE_STYLE,
    background: DARK_BG,
    items: [
      line("grab", "An open hand with spread fingers, palm forward, thick white outline."),
      line("spawn", "A bold plus sign inside a circle, thick white outline."),
      line("pour", "A water tap with a single falling drop, thick white outline."),
      line("heat", "A flame with two licks, thick white outline."),
      line("cool", "A six-armed snowflake, thick white outline."),
      line("bomb", "A round bomb with a short lit sparking fuse, thick white outline."),
      line("absorb", "A funnel with three droplets falling into it, thick white outline."),
      line("reset", "A circular arrow forming almost a full circle, thick white outline."),
    ],
  },

  {
    id: "tools-b",
    cols: 4,
    rowsCount: 2,
    cellPx: 256,
    highLevel: "A sprite sheet of hand drawn game interface icons.",
    style: LINE_STYLE,
    background: DARK_BG,
    items: [
      line("gravity-down", "A bold arrow pointing down onto a short ground line, thick white outline."),
      line("gravity-tilt", "A smartphone outline tilted thirty degrees with two curved motion arrows around it, thick white outline."),
      line("gravity-zero", "A pebble, a droplet and a small cube floating weightless with tiny motion trails, thick white outline."),
      line("pause", "Two thick vertical bars, thick white outline."),
      line("play", "A triangle pointing right, thick white outline."),
      line("sound-on", "A speaker with two curved sound waves, thick white outline."),
      line("sound-off", "A speaker with one thick diagonal slash drawn across its body, thick white outline."),
      line("more", "Three dots in a horizontal row, thick white outline."),
    ],
  },

  {
    id: "swatches-solid",
    cols: 3,
    rowsCount: 2,
    cellPx: 320,
    highLevel: "A sprite sheet of glossy material spheres.",
    style: SWATCH_STYLE,
    background: DARK_BG,
    items: [
      swatch("mat-wood", "A glossy sphere of warm brown wood with visible grain rings.", ["#8B5A2B", "#5C3A1E"]),
      swatch("mat-rock", "A glossy sphere of dark grey chipped stone with sharp facets.", ["#4A4E57", "#23262C"]),
      swatch("mat-glass", "A transparent glass sphere with light refraction and thin cracks.", ["#D7E8F5", "#8FB7CF"]),
      swatch("mat-metal", "A brushed steel sphere with a cold specular streak.", ["#A9B2BD", "#5E6773"]),
      swatch("mat-rubber", "A matte black rubber sphere with a single soft highlight.", ["#1E2126", "#3A3F47"]),
      swatch("mat-styrofoam", "A white styrofoam sphere made of tiny pressed foam beads.", ["#F2F4F5", "#C9CFD4"]),
    ],
  },

  {
    id: "swatches-mpm",
    cols: 3,
    rowsCount: 3,
    cellPx: 320,
    highLevel: "A sprite sheet of glossy material spheres.",
    style: SWATCH_STYLE,
    background: DARK_BG,
    items: [
      swatch("mat-water", "A glossy sphere of deep blue water with rolling waves.", ["#1E6FD9", "#0B3E8C"]),
      swatch("mat-oil", "A glossy sphere of thick amber oil with slow bubbles.", ["#E8A013", "#8C5A08"]),
      swatch("mat-lava", "A glossy sphere of molten lava, glowing orange cracks through dark cooling crust.", ["#FF6B1A", "#2B1008"]),
      swatch("mat-gravel", "A sphere packed with small grey pebbles, granular surface.", ["#8C8F94", "#4A4E57"]),
      swatch("mat-junk", "A sphere of rusty scrap, bolts and bent metal shreds.", ["#9C5A2E", "#57331A"]),
      swatch("mat-splinter", "A sphere packed with sharp raw wooden splinters and shards.", ["#C9A227", "#8B5A2B"]),
      swatch("mat-oxygen", "A sphere of pale cyan mist, airy and translucent.", ["#9FE8F0", "#3FA8C4"]),
      swatch("mat-methane", "A sphere of pale violet mist, airy and translucent.", ["#C9A8F0", "#7C5AC4"]),
      swatch("mat-steam", "A sphere of hot white vapor with soft swirls.", ["#F5F7F8", "#B8C2C9"]),
    ],
  },
];

// Branding i splash mają własne, niesiatkowe layouty — też kafelkowane do pełna.
interface FreeSheet {
  id: string;
  width: number;
  height: number;
  highLevel: string;
  style: Record<string, unknown>;
  background: string;
  elements: { type: "obj" | "text"; bbox: BBox; text?: string; desc: string; palette?: string[] }[];
  cut: { name: string; out: string; kind: "line" | "swatch" | "art"; cutPx: number; bbox: BBox }[];
}

const FREE_SHEETS: FreeSheet[] = [
  {
    id: "branding",
    width: 1024,
    height: 1024,
    highLevel: "A branding sheet for the physics sandbox game Sandblaster.",
    style: {
      aesthetics: "playful hand drawn game branding, gritty sand texture accents, bold and readable",
      lighting: "flat with subtle warm glow",
      medium: "digital illustration",
      art_style: "hand drawn game logo lettering",
      color_palette: ["#0B0E14", "#FFFFFF", "#35C3DD", "#E8590C", "#F5C542"],
    },
    background: DARK_BG,
    elements: [
      {
        type: "text",
        bbox: [0, 0, 300, 1000],
        text: "SANDBLASTER",
        desc: "Hand drawn logo lettering, bold chunky letters with gritty sand texture and a slight bounce to the baseline, white with warm sand colored edge.",
        palette: ["#FFFFFF", "#F5C542", "#E8590C"],
      },
      {
        type: "obj",
        bbox: [300, 0, 1000, 500],
        desc: "A round app icon: a small round black bomb with a lit sparking fuse, half buried in a splash of golden sand and a wave of blue water, bold circular composition filling the area.",
        palette: ["#0B0E14", "#F5C542", "#35C3DD", "#E8590C"],
      },
      {
        type: "obj",
        bbox: [300, 500, 1000, 1000],
        desc: "The same bomb in sand mark drawn as a single white thick outline, monochrome line art filling the area.",
        palette: ["#FFFFFF"],
      },
    ],
    cut: [
      { name: "logo-text", out: "icons/logo-text.png", kind: "art", cutPx: 1024, bbox: [0, 0, 300, 1000] },
      { name: "app-icon", out: "icons/app-icon.png", kind: "art", cutPx: 512, bbox: [300, 0, 1000, 500] },
      { name: "app-icon-mono", out: "icons/app-icon-mono.png", kind: "line", cutPx: 256, bbox: [300, 500, 1000, 1000] },
    ],
  },

  {
    id: "splash",
    width: 720,
    height: 1280,
    highLevel: "A splash screen for the physics sandbox game Sandblaster.",
    style: {
      aesthetics: "playful, moody, tactile, hand drawn game art",
      lighting: "soft top light, warm glow from a bomb fuse, cool reflections on water",
      medium: "digital painting",
      art_style: "hand drawn game splash illustration",
      color_palette: ["#0B0E14", "#35C3DD", "#F5C542", "#E8590C", "#8B98B8"],
    },
    background:
      "Very dark navy night sky with subtle paper grain filling the upper area, calm dark water across the bottom third with gentle ripples.",
    elements: [
      {
        type: "obj",
        bbox: [80, 100, 380, 900],
        desc: "A small round black bomb with a long lit sparking fuse falling from above, warm glow around the spark.",
      },
      {
        type: "obj",
        bbox: [380, 0, 1000, 1000],
        desc: "A tall stacked pile of chipped grey rocks and wooden crates rising out of dark water, a coiled rope hanging off the pile into the water, gentle ripples around the base.",
      },
    ],
    cut: [
      { name: "splash-bg", out: "icons/splash-bg.png", kind: "art", cutPx: 0, bbox: [0, 0, 1000, 1000] },
    ],
  },
];

let failed = 0;

const validateAndWrite = (
  id: string,
  width: number,
  height: number,
  prompt: unknown,
  cut: unknown[],
) => {
  const validated = Prompt(prompt);
  if (validated instanceof Error || (validated as { summary?: string })?.summary) {
    failed++;
    console.error(`✗ ${id}: schema INVALID:`, (validated as { summary?: string }).summary ?? validated);
    return;
  }
  if (width % 16 !== 0 || height % 16 !== 0) {
    failed++;
    console.error(`✗ ${id}: wymiary ${width}×${height} nie są wielokrotnością 16`);
    return;
  }
  writeFileSync(
    path.join(OUT_DIR, `${id}.json`),
    `${JSON.stringify({ id, width, height, prompt, cut }, null, 2)}\n`,
  );
  console.log(`✓ ${id}.json (${cut.length} cut, ${width}×${height})`);
};

for (const sheet of SHEETS) {
  if (sheet.items.length !== sheet.cols * sheet.rowsCount) {
    failed++;
    console.error(`✗ ${sheet.id}: ${sheet.items.length} itemów nie wypełnia siatki ${sheet.cols}×${sheet.rowsCount}`);
    continue;
  }
  const elements = sheet.items.map((it, i) => ({
    type: "obj" as const,
    bbox: cellBox(sheet, i),
    desc: it.desc,
    ...(it.palette ? { color_palette: it.palette } : {}),
  }));
  const prompt = {
    high_level_description: sheet.highLevel,
    style_description: sheet.style,
    compositional_deconstruction: { background: sheet.background, elements },
  };
  const cut = sheet.items.map((it, i) => ({
    name: it.name,
    out: `icons/${it.name}.png`,
    kind: it.kind,
    cutPx: it.cutPx,
    bbox: cellBox(sheet, i),
  }));
  validateAndWrite(sheet.id, sheet.cols * sheet.cellPx, sheet.rowsCount * sheet.cellPx, prompt, cut);
}

for (const fsheet of FREE_SHEETS) {
  const elements = fsheet.elements.map((e) => ({
    type: e.type,
    bbox: e.bbox,
    ...(e.text ? { text: e.text } : {}),
    desc: e.desc,
    ...(e.palette ? { color_palette: e.palette } : {}),
  }));
  const prompt = {
    high_level_description: fsheet.highLevel,
    style_description: fsheet.style,
    compositional_deconstruction: { background: fsheet.background, elements },
  };
  validateAndWrite(fsheet.id, fsheet.width, fsheet.height, prompt, fsheet.cut);
}

process.exit(failed ? 1 : 0);
