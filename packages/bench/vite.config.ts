import { defineConfig, type Plugin } from "vite";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Commit silnika wbudowany w stronę, żeby dało się porównywać FPS między raportami.
// "-dirty" = niezacommitowane zmiany w kodzie, który trafia do benchmarku (testy się nie liczą).
function engineCommit(): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: path.join(import.meta.dirname, "../.."), encoding: "utf8" }).trim();
  try {
    const dirty = git(
      "status", "--porcelain", "--",
      "packages/engine/src", "packages/renderer/src", "packages/sandbox/src", "packages/bench/src",
      ":!packages/engine/src/testing",
    );
    return git("rev-parse", "--short", "HEAD") + (dirty ? "-dirty" : "");
  } catch {
    return "unknown";
  }
}

// Opcjonalny odbiór raportów z urządzeń w sieci LAN / przez tunel (POST /api/bench-report).
// Zapisuje pełny JSON do packages/bench/reports/ + dopisuje 1 linię do devices.jsonl (gitignored).
// W produkcji można podać VITE_SUBMIT_URL (np. Cloudflare Worker + D1/R2) — bez backendu przycisk
// Share Results i tak działa w 100% lokalnie (Web Share API, Copy Markdown/JSON, Download JSON).
function benchReportEndpoint(): Plugin {
  return {
    name: "salina-bench-report-endpoint",
    configureServer(server) {
      server.middlewares.use("/api/bench-report", (req, res) => {
        if (req.method === "HEAD" || req.method === "OPTIONS") {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 2 * 1024 * 1024) req.destroy();
          else chunks.push(c);
        });
        req.on("end", () => {
          const dir = path.join(import.meta.dirname, "reports");
          fs.mkdirSync(dir, { recursive: true });
          const raw = Buffer.concat(chunks).toString("utf8");
          const ts = new Date().toISOString().replace(/[:.]/g, "-");
          const name = `device-${ts}.json`;
          fs.writeFileSync(path.join(dir, name), raw);
          try {
            const oneLine = JSON.stringify(JSON.parse(raw));
            fs.appendFileSync(path.join(dir, "devices.jsonl"), `${oneLine}\n`);
          } catch {
            // Nieprawidłowy JSON zostaje tylko w pliku surowym.
          }
          server.config.logger.info(`[bench-report] zapisano ${path.join("reports", name)}`);
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, file: name }));
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [benchReportEndpoint()],
  define: { __ENGINE_COMMIT__: JSON.stringify(engineCommit()) },
  server: {
    fs: {
      // Vite zastępuje domyślne deny, więc zachowujemy reguły Vite 8.
      deny: [".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**", "**/reports/**"],
    },
    port: 5185,
    strictPort: true,
    host: true,
    open: false,
    allowedHosts: true,
  },
  assetsInclude: ["**/*.wgsl", "**/*.excalidraw"],
});
