import { defineConfig, type Plugin } from "vite";
import fs from "node:fs";
import path from "node:path";

// Odbiór raportów błędów z telefonów testerów (przycisk „Wyślij raport" w panelu błędu).
// POST /api/error-report z text/plain → plik w packages/toy/error-reports/ (gitignored).
// Działa przez tunel cloudflared tak samo jak reszta dev-serwera — bez osobnego backendu.
function errorReportEndpoint(): Plugin {
  return {
    name: "toy-error-report-endpoint",
    configureServer(server) {
      server.middlewares.use("/api/error-report", (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 512 * 1024) req.destroy(); // raporty mają ~kilka KB
          else chunks.push(c);
        });
        req.on("end", () => {
          const dir = path.join(import.meta.dirname, "error-reports");
          fs.mkdirSync(dir, { recursive: true });
          const name = `report-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
          fs.writeFileSync(path.join(dir, name), Buffer.concat(chunks));
          server.config.logger.info(`[error-report] zapisano ${path.join("error-reports", name)}`);
          res.statusCode = 204;
          res.end();
        });
      });
    },
  };
}

// Toy = minimalna zabawka fizyczna (chaos toy) na engine — bez Vue/Excalidraw/Nuxt UI.
// Importuje źródła engine/renderer/sandbox-loader po ścieżkach względnych, więc jedyne
// czego potrzebuje Vite to `?raw` dla WGSL (natywne) i host:true (test z telefonu w LAN;
// uwaga: WebGPU wymaga secure context — z telefonu przez IP trzeba tunelu/HTTPS).
export default defineConfig({
  plugins: [errorReportEndpoint()],
  server: {
    // Stały port (strictPort — bez auto-fallbacku), bo celuje w niego ingress tunelu
    // cloudflared (sandblaster.3ksoft.org → :5180, patrz ~/.cloudflared/config.yml).
    port: 5180,
    strictPort: true,
    host: true,
    open: false,
    allowedHosts: ["sandblaster.3ksoft.org"],
  },
  assetsInclude: ["**/*.wgsl"],
});
