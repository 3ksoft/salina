// Generuje arkusze GUI przez dyfuzora (lokalny ideogram4 + LoRA turbotime, 12 steps, cfg 1).
//   bun packages/toy/gui-prompts/generate-sheets.ts [id...]   (bez argumentów = wszystkie)
// Wyjście: gui-prompts/sheets/<id>.png (+ sidecar dyfuzora w ~/Pictures/Generated).
import { readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { generate } from "/home/kr/Projects/laboratorium/dyfuzor/src/index.ts";

const DIR = import.meta.dir;
const OUT = path.join(DIR, "sheets");
mkdirSync(OUT, { recursive: true });

// Seeds per arkusz — powtarzalna regeneracja pojedynczych arkuszy.
const SEEDS_PATH = path.join(DIR, "seeds.json");
const seeds: Record<string, number> = existsSync(SEEDS_PATH)
  ? JSON.parse(readFileSync(SEEDS_PATH, "utf8"))
  : {};

const only = process.argv.slice(2);
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".json") && f !== "seeds.json")
  .filter((f) => only.length === 0 || only.includes(f.replace(".json", "")));

for (const file of files) {
  const sheet = JSON.parse(readFileSync(path.join(DIR, file), "utf8"));
  const out = path.join(OUT, `${sheet.id}.png`);
  console.log(`→ ${sheet.id} (${sheet.cut.length} items)`);
  const t0 = Date.now();
  const result = await generate({
    model: "ideogram4-q8",
    prompt: sheet.prompt,
    width: sheet.width,
    height: sheet.height,
    steps: 12,
    cfgScale: 1,
    loras: [{ name: "ideogram_4_turbotime_v1", weight: 1 }],
    ...(seeds[sheet.id] !== undefined ? { seed: seeds[sheet.id] } : {}),
    output: out,
  });
  if (typeof result.seed === "number") {
    seeds[sheet.id] = result.seed;
    writeFileSync(SEEDS_PATH, `${JSON.stringify(seeds, null, 2)}
`);
  }
  console.log(`✓ ${sheet.id} seed=${result.seed} ${(Date.now() - t0) / 1000 | 0}s → ${out}`);
}
