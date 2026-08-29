// Kompiluje wygenerowany WGSL każdego programu fizyki na Dawn (headless).
//
// `link()` sprawdza layouty i skleja źródła, ale nie parsuje WGSL — dopiero prawdziwy
// kompilator mówi, czy to się trzyma kupy. Bierzemy źródła z artefaktu, nie z
// `engine.compile()`: compile woła `createComputePipelineAsync`, które w tym bindingu
// Dawna (webgpu@0.6.0) segfaultuje proces — wariant synchroniczny działa. Pełny silnik
// weryfikuje i tak `bun packages/sandbox/scripts/run-tests.ts` w chromium.
//
// Każdy program idzie w osobnym procesie: Dawn ubija proces po kilku nieudanych
// `createShaderModule` (std::system_error z natywnej strony), więc jeden wspólny proces
// pokazywałby tylko pierwsze 2-3 błędy z 44.
//
// Wymaga libvulkan na LD_LIBRARY_PATH — flake.nix repo to ustawia, więc odpalaj przez
// `nix develop`, albo ręcznie LD_LIBRARY_PATH=/run/opengl-driver/lib:<vulkan-loader>/lib
import { physicsArtifact } from "../src/physics.artifact.generated";

interface ArtifactProgram {
  readonly label: string;
  readonly source: string;
}

const artifact = JSON.parse(physicsArtifact) as { programs: ArtifactProgram[] };
const requested = process.argv[2];

if (requested) {
  const program = artifact.programs.find((p) => p.label === requested);
  if (!program) throw new Error(`Nie ma programu '${requested}' w artefakcie.`);

  const { create, globals } = await import("webgpu");
  Object.assign(globalThis, globals);
  const adapter = await create([]).requestAdapter();
  if (!adapter) throw new Error("Dawn nie oddał adaptera — brakuje libvulkan na LD_LIBRARY_PATH?");
  const device = await adapter.requestDevice();
  device.onuncapturederror = () => {};

  const module = device.createShaderModule({ label: program.label, code: program.source });
  const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === "error");
  for (const message of errors) {
    const line = program.source.split("\n")[message.lineNum - 1] ?? "";
    console.log(`  ${message.lineNum}:${message.linePos}  ${message.message.trim()}`);
    console.log(`      ${line.trim()}`);
  }
  if (process.env.DUMP_SOURCE) console.log(program.source);
  process.exit(errors.length ? 1 : 0);
}

const failures: string[] = [];
for (const program of artifact.programs) {
  const child = Bun.spawnSync([process.execPath, import.meta.path, program.label], {
    stderr: "pipe",
    env: process.env,
  });
  const out = child.stdout.toString().trim();
  if (child.exitCode === 0) {
    console.log(`  ok    ${program.label}`);
  } else {
    failures.push(program.label);
    console.log(`  BŁĄD  ${program.label}`);
    if (out) console.log(out);
    else console.log(`    (proces padł: ${child.stderr.toString().trim().split("\n").slice(-3).join(" | ")})`);
  }
}

console.log(
  `\n${artifact.programs.length - failures.length}/${artifact.programs.length} programów kompiluje się.` +
    (failures.length ? `\nniepowodzenia: ${failures.join(", ")}` : ""),
);
process.exit(failures.length ? 1 : 0);
