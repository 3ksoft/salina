import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { physicsArtifact } from "../engine/src/physics.artifact.generated";
import { ENGINE } from "../schema/src/engine";
import { SimulationParamsDefaults } from "../schema/src/schema";

type Binding = { name: string; resourceId: number; group: number; binding: number };
type Program = {
  label: string;
  source: string;
  manifest: { entryPoint: string; workgroupSize: [number, number, number]; bindings: Binding[] };
};
type Buffer = {
  resourceId: number;
  label: string;
  typeName: string;
  count: number;
  plan: { types: { name: string; paddedSize: number }[] };
};
type ManifestBinding = { name: string; group: number; binding: number; kind: "storage" | "uniform" };

const artifact = JSON.parse(physicsArtifact) as { programs: Program[]; buffers: Buffer[] };
// Programs that the WGSL → GLSL → SPIR-V path cannot compile yet. Every other artifact program is built.
const skipped: Record<string, string> = {
  // Naga rejects ptr<storage, atomic<…>> function parameters (atomicAddF32, loadGridFixed, atomicAddFixedClamped).
  mpmP2g: "storage pointer helpers",
  mpmGridSolve: "storage pointer helpers",
  mpmG2p: "storage pointer helpers",
  prepareTransfers: "storage pointer helpers",
  solveMpmXpbdCollisions: "storage pointer helpers",
  // Naga rejects allocateParticleCopy: a function ending in an endless loop without a trailing return.
  claimVertexSplits: "no return after the loop in allocateParticleCopy",
};
const radixSource = resolve(import.meta.dir, "../engine/src/shaders/radixSort.wgsl");
const radixEntryPoints = ["radixHistogram", "radixScanGlobal", "radixScatter"];
const output = resolve(import.meta.dir, "../toy-g/generated");
const scratch = await mkdtemp(join(tmpdir(), "salina-godot-"));
const buffersById = new Map(artifact.buffers.map((buffer) => [buffer.resourceId, buffer]));

function run(command: string[]) {
  const result = Bun.spawnSync(command, { cwd: scratch, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} exited with ${result.exitCode}`);
}

/**
 * WGSL → GLSL (naga) → SPIR-V (glslang). Returns the bindings the compiled shader keeps, named by
 * `nameOf(group, binding)`. Naga leaves descriptor sets out of GLSL for OpenGL; they are restored here.
 */
async function compile(
  name: string,
  wgsl: string,
  entryPoint: string | undefined,
  nameOf: (group: number, binding: number) => string | undefined,
) {
  await writeFile(join(scratch, `${name}.wgsl`), wgsl);
  const entry = entryPoint ? ["--entry-point", entryPoint, "--shader-stage", "compute"] : [];
  // Naga's SPIR-V backend can generate mismatched types for storage arrays
  // passed by value. Its GLSL output preserves their shape for glslang.
  run(["naga", "--compact", "--profile", "core450", ...entry, `${name}.wgsl`, `${name}.comp`]);
  const glsl = await readFile(join(scratch, `${name}.comp`), "utf8");
  const bindings: ManifestBinding[] = [];
  // Naga uses these names for its GLSL block members: std430 for storage, std140 for uniform blocks.
  const vulkan = glsl.replace(
    /^layout\((std430|std140)\)([^{}]*\{[^{}]*_group_(\d+)_binding_(\d+)_\w+[^{}]*\};)/gm,
    (declaration, packing: string, block: string, group: string, binding: string) => {
      const bindingName = nameOf(Number(group), Number(binding));
      if (!bindingName) throw new Error(`Unknown GLSL binding in ${name}: ${declaration}`);
      bindings.push({
        name: bindingName,
        group: Number(group),
        binding: Number(binding),
        kind: packing === "std140" ? "uniform" : "storage",
      });
      return `layout(${packing}, set = ${group}, binding = ${binding})${block}`;
    },
  );
  await writeFile(join(scratch, `${name}.comp`), vulkan);
  run(["glslangValidator", "-V", "--target-env", "vulkan1.1", `${name}.comp`, "-o", `${name}.spv`]);
  const size = /layout\(local_size_x = (\d+)/.exec(vulkan);
  if (!size) throw new Error(`Missing workgroup size in ${name}`);
  return { bindings, workgroupSize: Number(size[1]) };
}

try {
  const used = new Set<number>();
  const programs = [];
  for (const program of artifact.programs) {
    const name = program.label;
    if (name in skipped) continue;
    const { entryPoint, workgroupSize, bindings } = program.manifest;
    const entry = new RegExp(`\\bfn\\s+${entryPoint}(?=\\s*\\()`);
    if (!entry.test(program.source)) throw new Error(`Missing entry point ${entryPoint}`);
    // Godot creates Vulkan pipelines with the entry point "main".
    // Naga rejects storage pointer parameters even in unused helpers.
    // Programs that call these helpers are listed in `skipped`.
    let source = program.source.replace(entry, "fn main").replace(
      /^fn \w+\([^\n]*ptr<storage,[^\n]*\{\n[\s\S]*?^\}\n/gm, "",
    );
    // The Godot host binds whole buffers at the capacities in the artifact.
    // Fold their lengths here to avoid OpArrayLength in Godot's shader parser.
    source = source.replace(/\barrayLength\(\s*&\s*(\w+)\s*\)/g, (call, name: string) => {
      const binding = bindings.find((b) => b.name === name);
      const buffer = binding && buffersById.get(binding.resourceId);
      return buffer && buffer.count > 1 ? `${buffer.count}u` : call;
    });
    const compiled = await compile(name, source, undefined, (group, binding) => {
      const spec = bindings.find((b) => b.group === group && b.binding === binding);
      if (spec) used.add(spec.resourceId);
      return spec?.name;
    });
    if (compiled.workgroupSize !== workgroupSize[0]) throw new Error(`Workgroup size mismatch in ${name}`);
    programs.push({ name, workgroupSize: compiled.workgroupSize, bindings: compiled.bindings });
  }

  // The radix sort lives outside the artifact. Its passes bind ranges of spatial_sort chosen by the host,
  // so its bindings carry the WGSL variable names. Each pass declares its bindings before its entry point,
  // so a slot takes the name of its last declaration above that entry point.
  const radix = await readFile(radixSource, "utf8");
  for (const entryPoint of radixEntryPoints) {
    const at = radix.search(new RegExp(`\\bfn\\s+${entryPoint}\\s*\\(`));
    if (at < 0) throw new Error(`Missing radix entry point ${entryPoint}`);
    const names = new Map<string, string>();
    for (const m of radix.slice(0, at).matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<[^>]*>)?\s+(\w+)/g)) {
      names.set(`${m[1]}:${m[2]}`, m[3]!);
    }
    const compiled = await compile(entryPoint, radix, entryPoint, (group, binding) => names.get(`${group}:${binding}`));
    programs.push({ name: entryPoint, workgroupSize: compiled.workgroupSize, bindings: compiled.bindings });
  }

  const buffers = artifact.buffers.filter(({ resourceId }) => used.has(resourceId)).map((buffer) => {
    const type = buffer.plan.types.find(({ name }) => name === buffer.typeName);
    if (!type) throw new Error(`Missing layout for ${buffer.label}: ${buffer.typeName}`);
    return { name: buffer.label, stride: type.paddedSize, count: buffer.count };
  });
  await mkdir(output, { recursive: true });
  run(["glslangValidator", "-V", "--target-env", "vulkan1.1", join(import.meta.dir, "positions.comp"),
    "-o", join(output, "positions.spv")]);
  for (const { name } of programs) await writeFile(join(output, `${name}.spv`), await readFile(join(scratch, `${name}.spv`)));
  const { jacobiRelaxation, chebyshevRho, chebyshevDelay, contactFriction, collisionIterations } = SimulationParamsDefaults;
  const solver = { jacobiRelaxation, chebyshevRho, chebyshevDelay, contactFriction, collisionIterations,
    maxIterations: ENGINE.MAX_SOLVER_ITERATIONS };
  await writeFile(join(output, "physics.json"),
    JSON.stringify({ buffers, programs, skipped, solver }, null, 2) + "\n");
  console.log(`Generated ${programs.length + 1} Salina compute pipelines in ${output}`);
  for (const [name, reason] of Object.entries(skipped)) console.log(`Skipped ${name}: ${reason}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
