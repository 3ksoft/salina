// Porównuje ABI zapisane w artefakcie z tym, którego używa CPU.
//
// Artefakt niesie plany layoutu policzone przez chirurgiczne scope'y Sandblastera,
// a `util/codec.ts` powstaje z pełnego planu w packages/schema. To są dwie niezależne
// ścieżki do tych samych liczb i wystarczy, żeby jedna z nich policzyła inaczej,
// a symulacja czyta śmieci — bez żadnego błędu kompilacji, bo WGSL widzi tylko
// `array<u32, N>`.
//
// Sprawdzamy dwie osie, na których to już raz pękło:
//   * wartości tagów unii (CPU pisze tag 2, shader porównuje z 4) — pytamy sam kodek,
//     co zapisuje dla danego wariantu,
//   * rozmiary spakowanych typów w słowach (SIZEOF_X/4 vs array<u32, N>).
import { physicsArtifact } from "../src/physics.artifact.generated";
import * as codec from "../src/util/codec";

const artifact = JSON.parse(physicsArtifact) as { programs: { label: string; source: string }[] };
const cpu = codec as unknown as Record<string, unknown>;

/** Liczba, którą kodek zapisuje jako tag; undefined, gdy nie zna typu albo wariantu. */
const cpuTag = (type: string, variant: string): number | undefined => {
  const serialize = cpu[`serialize${type}`] as ((value: string, view: DataView, offset: number) => void) | undefined;
  const deserialize = cpu[`deserialize${type}`] as ((view: DataView, offset: number) => string) | undefined;
  if (!serialize || !deserialize) return undefined;
  const view = new DataView(new ArrayBuffer(4));
  serialize(variant, view, 0);
  // Dla nieznanego wariantu serialize milczy i zostawia zero, czyli tag pierwszego wariantu.
  return deserialize(view, 0) === variant ? view.getUint32(0, true) : undefined;
};

const problems: string[] = [];
let tagsChecked = 0;
let sizesChecked = 0;

for (const { label, source } of artifact.programs) {
  for (const [, type, variant, value] of source.matchAll(/const (\w+Tag)_(\w+):\s*\w+ = (\d+)u;/g)) {
    tagsChecked++;
    const expected = cpuTag(type!, variant!);
    if (expected === undefined) problems.push(`${label}: ${type}_${variant} nie istnieje w kodeku CPU`);
    else if (expected !== Number(value)) problems.push(`${label}: ${type}_${variant} = ${value}, a CPU ma ${expected}`);
  }
  for (const [, name, words] of source.matchAll(/alias (\w+) = array<u32, (\d+)>;/g)) {
    const bytes = cpu[`SIZEOF_${name}`];
    if (typeof bytes !== "number") continue;
    sizesChecked++;
    if (Number(words) * 4 !== bytes) {
      problems.push(`${label}: alias ${name} = array<u32, ${words}> (${Number(words) * 4} B), a SIZEOF_${name} = ${bytes}`);
    }
  }
}
// Zero znaczy, że zmienił się zapis stałych w WGSL i wzorce wyżej już niczego nie znajdują.
if (tagsChecked === 0 || sizesChecked === 0) problems.push("nie znaleziono w artefakcie stałych tagów albo rozmiarów");

for (const problem of problems) console.log(`  ${problem}`);
console.log(
  `sprawdzono ${tagsChecked} stałych tagów i ${sizesChecked} rozmiarów w ${artifact.programs.length} programach; ` +
    (problems.length ? `NIEZGODNOŚCI: ${problems.length}` : "zgodne"),
);
process.exit(problems.length ? 1 : 0);
