import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { type } from "arktype";

// Sprawdzamy pola odczytywane przez scripts/summarize.ts. Zachowujemy też
// pełną diagnostykę, w tym raporty urządzeń bez działającego WebGPU.
const adapter = type({
  vendor: "string", architecture: "string", device: "string",
  description: "string", features: "string[]",
}).or("null");
const report = type({
  tool: "'salina-bench'",
  version: "string",
  "engineCommit?": "string", // brak w raportach ze starszych buildów strony
  reportId: "string",
  timestamp: "string",
  profileKey: "string | null",
  capabilities: {
    userAgent: "string",
    clientHints: {
      model: "string | null", platform: "string | null",
      platformVersion: "string | null", browsers: "string[]",
    },
    webgl: { renderer: "string | null" },
    coreAdapter: adapter, compatibilityAdapter: adapter, fallbackAdapter: adapter,
  },
  salinaInit: { ok: "boolean", initMs: "number | null" },
  summary: {
    casesRun: "number", casesCorrupt: "number", casesErrored: "number",
    totalGpuErrors: "number", geoMeanFps: "number", deviceLost: "boolean",
    quirksDetected: "string[]",
  },
  results: type({ id: "string", stepWallMs: "number", estFps: "number" }).array(),
});

const dir = process.env.BENCH_REPORT_DIR ?? import.meta.dir + "/reports";
mkdirSync(dir, { recursive: true, mode: 0o700 });
const attempts = new Map<string, number>();
setInterval(() => attempts.clear(), 60_000);

async function submit(req: Request) {
  if (req.method === "HEAD" || req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response(null, { status: 405 });
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return new Response(null, { status: 415 });
  }
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  const count = attempts.get(ip) ?? 0;
  if (count >= 20) return new Response(null, { status: 429 });
  attempts.set(ip, count + 1);

  const value = await req.json().catch(() => null);
  if (!report.allows(value) || value.summary.casesRun !== value.results.length) {
    return new Response(null, { status: 400 });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = `device-${stamp}-${crypto.randomUUID()}.json`;
  const line = JSON.stringify(value) + "\n";
  writeFileSync(`${dir}/${file}`, line, { flag: "wx", mode: 0o600 });
  appendFileSync(`${dir}/devices.jsonl`, line, { mode: 0o600 });
  return Response.json({ ok: true, file });
}

const dist = import.meta.dir + "/dist";
const assets = new Set(new Bun.Glob("assets/*").scanSync(dist));
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.BENCH_PORT ?? 5186),
  development: false,
  maxRequestBodySize: 2 * 1024 * 1024,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/bench-report") return submit(req);
    if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
    const name = path === "/" ? "index.html" : path.slice(1);
    if (name !== "index.html" && !assets.has(name)) return new Response(null, { status: 404 });
    return new Response(Bun.file(`${dist}/${name}`), {
      headers: { "Cache-Control": name === "index.html" ? "no-cache" : "public, max-age=31536000, immutable" },
    });
  },
});
