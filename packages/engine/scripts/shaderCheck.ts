// Wspólny sprawdzacz WGSL dla artefaktów Sandblastera (fizyka i render).
//
// `link()` sprawdza layouty i skleja źródła, ale nie parsuje WGSL — dopiero prawdziwy
// kompilator mówi, czy to się trzyma kupy. Bierzemy źródła z artefaktu, nie z
// `engine.compile()`: compile woła `createComputePipelineAsync`, które w tym bindingu
// Dawna (webgpu@0.6.0) segfaultuje proces.
//
// Każdy program idzie w OSOBNYM procesie: Dawn ubija proces po kilku nieudanych
// `createShaderModule` (std::system_error z natywnej strony), więc jeden wspólny proces
// pokazywałby tylko pierwsze 2-3 błędy z kilkudziesięciu.
//
// Wymaga libvulkan na LD_LIBRARY_PATH — procesy-dzieci dostają je z gpuEnv() (nix develop
// niepotrzebny). Pod `nix develop` każdy program przechodzi też przez nagę (walidator Firefoksa).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gpuEnv } from "./gpuEnv";

interface ArtifactProgram {
  readonly label: string;
  readonly source: string;
}

export async function runShaderCheck(serialized: string, selfPath: string): Promise<never> {
  const artifact = JSON.parse(serialized) as { programs: ArtifactProgram[] };
  const requested = process.argv[2];

  if (requested) {
    const program = artifact.programs.find((entry) => entry.label === requested);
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
  const env = gpuEnv();
  // Naga (Firefox, wgpu) jest ostrzejsza od Tinta (Chrome, Dawn): np. odrzuca funkcje z parametrem
  // ptr<storage, atomic>. Jest w `nix develop` (wgpu-utils); bez niej sprawdza tylko Dawn.
  const naga = Bun.which("naga");
  const scratch = naga ? await mkdtemp(join(tmpdir(), "salina-naga-")) : undefined;
  for (const program of artifact.programs) {
    const child = Bun.spawnSync([process.execPath, selfPath, program.label], {
      stderr: "pipe",
      env,
    });
    const out = child.stdout.toString().trim();
    let nagaOut = "";
    if (naga && scratch) {
      const file = join(scratch, `${program.label}.wgsl`);
      await writeFile(file, program.source);
      const validated = Bun.spawnSync([naga, file], { stdout: "pipe", stderr: "pipe" });
      if (validated.exitCode !== 0) nagaOut = (validated.stderr.toString() + validated.stdout.toString()).trim();
    }
    if (child.exitCode === 0 && !nagaOut) {
      console.log(`  ok    ${program.label}`);
    } else {
      failures.push(program.label);
      console.log(`  BŁĄD  ${program.label}`);
      if (child.exitCode !== 0) {
        console.log(out || `    (proces padł: ${child.stderr.toString().trim().split("\n").slice(-3).join(" | ")})`);
      }
      if (nagaOut) console.log(`  naga:\n${nagaOut.split("\n").slice(0, 12).map((l) => `    ${l}`).join("\n")}`);
    }
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });

  console.log(
    `\n${artifact.programs.length - failures.length}/${artifact.programs.length} programów kompiluje się` +
      (naga ? " (Dawn i naga)." : " (tylko Dawn: nagi nie ma w PATH, uruchom przez `nix develop`).") +
      (failures.length ? `\nniepowodzenia: ${failures.join(", ")}` : ""),
  );
  process.exit(failures.length ? 1 : 0);
}
