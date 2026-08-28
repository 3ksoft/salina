// Porównuje ABI zapisane w artefakcie z tym, którego używa CPU.
//
// Artefakt niesie plany layoutu policzone przez chirurgiczne scope'y Sandblastera,
// a `util/codec.ts` + `shaders/includes/schema.wgsl` powstają z pełnego planu w
// packages/schema. To są dwie niezależne ścieżki do tych samych liczb i wystarczy,
// żeby jedna z nich policzyła inaczej, a symulacja czyta śmieci — bez żadnego błędu
// kompilacji, bo WGSL widzi tylko `array<u32, N>`.
//
// Sprawdzamy dwie osie, na których to już raz pękło:
//   * wartości tagów unii (CPU pisze tag 2, shader porównuje z 4),
//   * rozmiary spakowanych typów w słowach (SIZEOF_X/4 vs array<u32, N>).
import { physicsArtifact } from "../src/physics.artifact.generated";

const artifact = JSON.parse(physicsArtifact) as { programs: { label: string; source: string }[] };
const schemaWgsl = await Bun.file(`${import.meta.dir}/../src/shaders/includes/schema.wgsl`).text();
const codecTs = await Bun.file(`${import.meta.dir}/../src/util/codec.ts`).text();

const tagConstants = (text: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/const ([A-Za-z0-9_]+Tag_[A-Za-z0-9_]+):\s*[A-Za-z0-9_]+ = (\d+)u;/g)) {
    out.set(m[1]!, m[2]!);
  }
  return out;
};

const wordAliases = (text: string): Map<string, number> => {
  const out = new Map<string, number>();
  for (const m of text.matchAll(/alias ([A-Za-z0-9_]+) = array<u32, (\d+)>;/g)) {
    out.set(m[1]!, Number(m[2]));
  }
  return out;
};

const sizeofBytes = new Map<string, number>();
for (const m of codecTs.matchAll(/export const SIZEOF_([A-Za-z0-9_]+) = (\d+);/g)) {
  sizeofBytes.set(m[1]!, Number(m[2]));
}

const truthTags = tagConstants(schemaWgsl);
const problems: string[] = [];
let tagsChecked = 0;
let sizesChecked = 0;

for (const program of artifact.programs) {
  for (const [name, value] of tagConstants(program.source)) {
    tagsChecked++;
    const expected = truthTags.get(name);
    if (expected === undefined) problems.push(`${program.label}: ${name} nie istnieje w schema.wgsl`);
    else if (expected !== value) {
      problems.push(`${program.label}: ${name} = ${value}, a CPU ma ${expected}`);
    }
  }
  for (const [name, words] of wordAliases(program.source)) {
    const bytes = sizeofBytes.get(name);
    if (bytes === undefined) continue;
    sizesChecked++;
    if (words * 4 !== bytes) {
      problems.push(`${program.label}: alias ${name} = array<u32, ${words}> (${words * 4} B), a SIZEOF_${name} = ${bytes}`);
    }
  }
}

for (const problem of problems) console.log(`  ${problem}`);
console.log(
  `sprawdzono ${tagsChecked} stałych tagów i ${sizesChecked} rozmiarów w ${artifact.programs.length} programach; ` +
    (problems.length ? `NIEZGODNOŚCI: ${problems.length}` : "zgodne"),
);
process.exit(problems.length ? 1 : 0);
