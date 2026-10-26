// Ławka lin i cienkich przeszkód dla `bun run bench` (Node + Dawn, jak testy): przypadki z bench.ts,
// na końcu tabela na rodzinę. SALINA_BENCH_JSON=plik — wiersze także jako JSON (do porównań wersji).
import { writeFileSync } from "node:fs";
import { after } from "node:test";
import { BENCH_PARAMS, BENCH_ROWS, BENCH_TESTS } from "./bench";
import { registerSuite } from "./node";

registerSuite(BENCH_TESTS);

after(() => {
  const families = [...new Set(BENCH_ROWS.map((r) => r.family))];
  const out: string[] = [`\nŁawka lin (${BENCH_PARAMS.text})`];
  for (const family of families) {
    const rows = BENCH_ROWS.filter((r) => r.family === family);
    const keys = Object.keys(rows[0]!.metrics);
    const cells = [["przypadek", ...keys], ...rows.map((r) => [r.case, ...keys.map((k) => r.metrics[k] ?? "")])];
    const widths = cells[0]!.map((_, c) => Math.max(...cells.map((line) => line[c]!.length)));
    const line = (l: string[]) => `| ${l.map((s, c) => s.padEnd(widths[c]!)).join(" | ")} |`;
    out.push(`\n## ${family}\n`, line(cells[0]!), `|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`, ...cells.slice(1).map(line));
  }
  console.log(out.join("\n"));
  const json = process.env.SALINA_BENCH_JSON;
  if (json) writeFileSync(json, JSON.stringify({ params: BENCH_PARAMS.text, rows: BENCH_ROWS }, null, 2));
});
