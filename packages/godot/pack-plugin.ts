import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

/**
 * Packages Salina as a self-contained drop-in Godot 4.8+ (.NET) plugin:
 *   packages/godot/dist/addons/salina/
 *   packages/godot/dist/salina-godot.zip
 *
 * Users drop `addons/salina/` into their Godot C# project, enable the plugin in
 * Project Settings -> Plugins, and click Build — no .csproj edits, no ProjectReference,
 * and no shader build toolchain (Bun/Naga/Tint) required.
 */
const godotDir = import.meta.dir;
const addonSrc = resolve(godotDir, "../toy-g/addons/salina");
const distDir = join(godotDir, "dist");
const outAddon = join(distDir, "addons/salina");
const outCore = join(outAddon, "core");

const CORE_DIRS = ["Runtime", "Physics", "Mesh", "Rendering"];
const CORE_ROOT_FILES = [
  "SalinaGpu.g.cs",
  "SalinaEngine.g.cs",
  "SalinaDefaults.g.cs",
  "XpbdHost.cs",
  "XpbdSimulation.cs",
  "XpbdMesh.cs",
];

async function copyDirWithNullable(src: string, dst: string) {
  await mkdir(dst, { recursive: true });
  for (const entry of await readdir(src)) {
    const s = join(src, entry);
    const d = join(dst, entry);
    const info = await stat(s);
    if (info.isDirectory()) {
      await copyDirWithNullable(s, d);
    } else if (entry.endsWith(".cs")) {
      await copyCsWithNullable(s, d);
    } else {
      await cp(s, d);
    }
  }
}

async function copyCsWithNullable(src: string, dst: string) {
  let text = await readFile(src, "utf8");
  if (!text.startsWith("#nullable")) {
    text = "#nullable enable\n" + text;
  }
  await writeFile(dst, text, "utf8");
}

const PLUGIN_README = `# Salina for Godot 4.8+ (.NET)

GPU-accelerated 2D physics for Godot (XPBD deformable & fracturing solids, ropes, joints, motors, MPM fluids/grains/gases, force/heat/drain/pump zones, sensors, contact sounds, and snapshots).

## Requirements

- **Godot 4.8+ (.NET / C#)** with .NET 10 SDK
- **Forward+** or **Mobile** renderer (requires \`RenderingDevice\`; Compatibility / OpenGL is not supported)

## Installation (Drop-in)

1. Copy the \`addons/salina/\` folder into your Godot C# project.
2. Open the project in Godot and enable **Salina** in **Project -> Project Settings -> Plugins**.
3. Click **Build** (top right) to compile the C# scripts.
4. No \`.csproj\` edits or external build tools are needed — precompiled SPIR-V shaders live inside \`addons/salina/generated/\` and are automatically included in exported \`.pck\` builds by \`SalinaExportPlugin\`.

## Quick Start

1. Add a \`SalinaWorld2D\` node to your 2D scene (configure \`PixelsPerUnit\`, \`Gravity\`, \`Bounds\`).
2. Add \`SalinaSolid2D\` children (\`Polygon2D\`) under it:
   - Set \`Fill = Boundary\` and \`IsStatic = true\` for lightweight static terrain (rendered natively by \`Polygon2D\` with textures/shaders).
   - Set \`Fill = Solid\` for deformable/breakable dynamic bodies (wood, glass, rock, rubber, etc.).
3. Toggle **Salina mesh** on the 2D editor toolbar to preview particles, faces, boundary edges, and the particle/constraint budget.
4. Press **F6** to run.
`;

await rm(distDir, { recursive: true, force: true });
await mkdir(outCore, { recursive: true });

// 1. Copy addon nodes, CanvasItem shaders, plugin.cfg, salina_plugin.gd, and generated SPIR-V.
await copyDirWithNullable(addonSrc, outAddon);

// 2. Copy Salina.Godot C# core into addons/salina/core/ with `#nullable enable`.
for (const file of CORE_ROOT_FILES) {
  await copyCsWithNullable(join(godotDir, file), join(outCore, file));
}
for (const dir of CORE_DIRS) {
  await copyDirWithNullable(join(godotDir, dir), join(outCore, dir));
}

// 3. Write plugin README and copy LICENSE.
await writeFile(join(outAddon, "README.md"), PLUGIN_README, "utf8");
await cp(resolve(godotDir, "../../LICENSE"), join(outAddon, "LICENSE"));

// 4. Create distributable zip if python3 or zip is available.
const zipPath = join(distDir, "salina-godot.zip");
const zipProc = Bun.spawnSync(["zip", "-rq", zipPath, "addons"], { cwd: distDir, stdout: "ignore", stderr: "ignore" });
if (zipProc.exitCode !== 0) {
  const pyProc = Bun.spawnSync([
    "python3", "-c",
    `import os, zipfile, sys
root = sys.argv[1]
with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as z:
    for dp, _, files in os.walk(os.path.join(root, "addons")):
        for f in files:
            p = os.path.join(dp, f)
            z.write(p, os.path.relpath(p, root))`,
    distDir, zipPath,
  ], { stdout: "ignore", stderr: "inherit" });
  if (pyProc.exitCode !== 0) {
    console.warn("Could not create zip archive (neither zip nor python3 succeeded); directory is ready at", outAddon);
  }
}

// Summary
let fileCount = 0;
let totalBytes = 0;
async function tally(dir: string) {
  for (const e of await readdir(dir)) {
    const p = join(dir, e);
    const info = await stat(p);
    if (info.isDirectory()) await tally(p);
    else { fileCount++; totalBytes += info.size; }
  }
}
await tally(outAddon);
console.log(`Packed ${relative(resolve(godotDir, "../.."), outAddon)} (${fileCount} files, ${(totalBytes / 1024).toFixed(0)} KiB)`);
console.log(`Archive: ${relative(resolve(godotDir, "../.."), zipPath)}`);
