// Testy fizyki bez przeglądarki: bun bundluje suite do jednego pliku JS, Node odpala go na Dawnie
// (npm `webgpu`). Bun sam nie może — patrz src/testing/node.ts.
//
// Użycie (z roota):
//   bun run test                  wszystkie suite
//   bun run test 5.1 "MPM sypkie" tylko testy, których nazwa zawiera którykolwiek fragment
//   bun run test --suite engine   jedna suite (engine | sandbox | bench)
//   bun run bench [fragment…]     ławka lin (--suite bench) — tylko na żądanie, nie w „wszystkich"
// Solver więzów z env (testy i ławka): SALINA_JACOBI_GAMMA, SALINA_CHEBYSHEV_RHO,
// SALINA_CHEBYSHEV_DELAY, SALINA_ITERATIONS (src/testing/solverEnv.ts).
// Env: NODE_BIN (domyślnie `node` z PATH).
import path from "node:path";
import { gpuEnv } from "./gpuEnv";

const REPO = path.resolve(import.meta.dir, "../../..");
const SANDBOX_SRC = path.join(REPO, "packages/sandbox/src");
// W node_modules silnika, bo stamtąd node rozwiąże zewnętrzny `webgpu` (natywny addon, nie do bundla).
const OUT_DIR = path.resolve(import.meta.dir, "../node_modules/.cache/salina-tests");

const SUITES: Record<string, string> = {
  engine: path.join(REPO, "packages/engine/src/testing/physics.suite.ts"),
  sandbox: path.join(SANDBOX_SRC, "testing/sandbox.suite.ts"),
  bench: path.join(REPO, "packages/engine/src/testing/bench.suite.ts"),
  // Zrzuty zgodności dla hosta C# w Godocie (packages/toy-g/ParityTest.tscn) — tylko na żądanie.
  godot: path.join(REPO, "packages/godot/parity/dump.suite.ts"),
  // Zgrubne porównanie wydajności z hostem C# (packages/toy-g/PerfTest.tscn) — tylko na żądanie.
  perf: path.join(REPO, "packages/godot/parity/perf.suite.ts"),
  // Stress test i profilowanie passów + luk GPU (Sandometer) — tylko na żądanie.
  stress: path.join(REPO, "packages/engine/src/testing/stress.suite.ts"),
};
const ON_DEMAND = new Set(["bench", "godot", "perf", "stress"]);

const filters: string[] = [];
// Ławka mierzy, nie ocenia — bez --suite bench nie leci.
let suiteNames = Object.keys(SUITES).filter((name) => !ON_DEMAND.has(name));
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]!;
  if (arg === "--suite") {
    const name = process.argv[++i] ?? "";
    if (!SUITES[name]) throw new Error(`Nie ma suite '${name}' (są: ${Object.keys(SUITES).join(", ")})`);
    suiteNames = [name];
  } else {
    filters.push(arg);
  }
}

/** `?raw` jak w Vite (Physics bierze tak radixSort.wgsl, testy sandboxa — sceny .excalidraw). */
const rawImports: Bun.BunPlugin = {
  name: "vite-raw",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: path.resolve(path.dirname(args.importer), args.path.slice(0, -"?raw".length)),
      namespace: "raw",
    }));
    build.onLoad({ filter: /.*/, namespace: "raw" }, async (args) => ({
      contents: `export default ${JSON.stringify(await Bun.file(args.path).text())};`,
      loader: "js",
    }));
  },
};

/** Alias `@/` sandboxa (tsconfig.app.json / vite.config.ts) — bundler bun go nie widzi przez references. */
const sandboxAlias: Bun.BunPlugin = {
  name: "sandbox-alias",
  setup(build) {
    build.onResolve({ filter: /^@\// }, (args) => {
      const base = path.join(SANDBOX_SRC, args.path.slice(2));
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (Bun.file(candidate).size > 0) return { path: candidate };
      }
      return undefined;
    });
  },
};

// SALINA_REPO: zbundlowana suite leży w cache, więc ścieżek w repo nie policzy od siebie (zrzuty suite godot).
const env = { ...gpuEnv(), SALINA_TEST_FILTER: filters.join("\n"), SALINA_REPO: REPO };
const nodeBin = process.env.NODE_BIN ?? "node";
let failed = false;

for (const name of suiteNames) {
  const built = await Bun.build({
    entrypoints: [SUITES[name]!],
    outdir: OUT_DIR,
    naming: `${name}.[ext]`,
    target: "node",
    format: "esm",
    external: ["webgpu"],
    plugins: [rawImports, sandboxAlias],
  });
  if (!built.success) {
    for (const log of built.logs) console.error(log);
    process.exit(1);
  }

  console.log(`\n=== ${name} ===`);
  // --test-force-exit: Dawn trzyma pętlę zdarzeń przy życiu po ostatnim teście.
  const run = Bun.spawn([nodeBin, "--test-force-exit", built.outputs[0]!.path], {
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await run.exited) !== 0) failed = true;
}

process.exit(failed ? 1 : 0);
