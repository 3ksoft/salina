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

const artifact = JSON.parse(physicsArtifact) as { programs: Program[]; buffers: Buffer[] };
const programNames = ["applyZonesXpbd", "integrate", "countConstraintRefs", "solveConstraints", "applyJacobi", "solveColliders"];
const output = resolve(import.meta.dir, "../toy-g/generated");
const scratch = await mkdtemp(join(tmpdir(), "salina-godot-"));
const buffersById = new Map(artifact.buffers.map((buffer) => [buffer.resourceId, buffer]));

function run(command: string[]) {
  const result = Bun.spawnSync(command, { cwd: scratch, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} exited with ${result.exitCode}`);
}

try {
  const used = new Set<number>();
  const programs = [];
  for (const name of programNames) {
    const program = artifact.programs.find(({ label }) => label === name);
    if (!program) throw new Error(`Missing physics program ${name}`);
    const { entryPoint, workgroupSize, bindings } = program.manifest;
    const entry = new RegExp(`\\bfn\\s+${entryPoint}(?=\\s*\\()`);
    if (!entry.test(program.source)) throw new Error(`Missing entry point ${entryPoint}`);
    // Godot creates Vulkan pipelines with the entry point "main".
    // This Naga version rejects storage pointer parameters even in unused helpers.
    // These passes never call the storage pointer helpers from the shared WGSL include.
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
    await writeFile(join(scratch, `${name}.wgsl`), source);
    // Naga's SPIR-V backend can generate mismatched types for storage arrays
    // passed by value. Its GLSL output preserves their shape for glslang.
    run(["naga", "--compact", "--profile", "core450", `${name}.wgsl`, `${name}.comp`]);
    const glsl = await readFile(join(scratch, `${name}.comp`), "utf8");
    const activeBindings: Binding[] = [];
    // Naga uses these names for its GLSL storage block members. Restore the
    // descriptor sets and bindings that GLSL for OpenGL leaves unspecified.
    const vulkan = glsl.replace(
      /^layout\(std430\)([^{}]*\{[^{}]*_group_(\d+)_binding_(\d+)_\w+[^{}]*\};)/gm,
      (declaration, block: string, group: string, binding: string) => {
        const spec = bindings.find((b) => b.group === Number(group) && b.binding === Number(binding));
        if (!spec) throw new Error(`Unknown GLSL binding in ${name}: ${declaration}`);
        activeBindings.push(spec);
        return `layout(std430, set = ${group}, binding = ${binding})${block}`;
      },
    );
    await writeFile(join(scratch, `${name}.comp`), vulkan);
    run(["glslangValidator", "-V", "--target-env", "vulkan1.1", `${name}.comp`, "-o", `${name}.spv`]);
    for (const binding of activeBindings) used.add(binding.resourceId);
    programs.push({
      name,
      workgroupSize: workgroupSize[0],
      bindings: activeBindings.map(({ name, group, binding }) => ({ name, group, binding })),
    });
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
  await writeFile(join(output, "physics.json"), JSON.stringify({ buffers, programs, solver }, null, 2) + "\n");
  console.log(`Generated ${programs.length + 1} Salina compute pipelines in ${output}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
