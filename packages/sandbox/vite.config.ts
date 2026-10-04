import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import ui from "@nuxt/ui/vite";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { viteSingleFile } from "vite-plugin-singlefile";
import vueJsx from "@vitejs/plugin-vue-jsx";
import { defineConfig, type Plugin } from "vite";
import viteWesl from "wesl-plugin/vite";

// Dev-only middleware: POST /__save-test-result { name, content }
// Zapisuje plik do src/test/results/<name>_<timestamp>.txt. W produkcji
// nie ma serwera Vite więc endpoint po prostu nie istnieje — frontend
// łapie błąd silnie i ignoruje.
function saveTestResultsPlugin(): Plugin {
  const OUT_DIR = path.resolve(__dirname, "src/test/results");
  return {
    name: "save-test-results",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__save-test-result", (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            const { name, content } = JSON.parse(body) as {
              name?: string;
              content?: string;
            };
            if (!name || typeof content !== "string") {
              res.statusCode = 400;
              res.end("expected { name, content }");
              return;
            }
            // Sanityzacja nazwy — tylko alfanum, podkreślenia, kropki, myślniki.
            const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
            const file = path.join(OUT_DIR, `${safeName}_${Date.now()}.txt`);
            fs.mkdirSync(OUT_DIR, { recursive: true });
            fs.writeFileSync(file, content);
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                ok: true,
                file: path.relative(__dirname, file),
              }),
            );
          } catch (e) {
            res.statusCode = 500;
            res.end(String(e));
          }
        });
      });
    },
  };
}

// Dev-only: odpala Chromium BEZPOŚREDNIO (zamiast xdg-open/domyślnej przeglądarki), bo na
// NixOS chromium wywala się na sandboxie bez `--no-sandbox`, a `open`/xdg-open nie pozwala
// przekazać flag. Dorzucamy też flagi WebGPU/Vulkan (nieszkodliwe, pomagają na Linuksie).
// Nadpisania: BROWSER=<binarka> (domyślnie "chromium"), CHROMIUM_FLAGS="--foo --bar" (dodatkowe),
// SANDBOX_OPEN_PATH=/sandbox/<scena> (domyślnie /sandbox/template). Domyślnie WYŁĄCZONY —
// `bun run dev` stawia tylko serwer; SANDBOX_OPEN=1 włącza odpalanie przeglądarki.
function openChromiumPlugin(): Plugin {
  return {
    name: "open-chromium",
    apply: "serve",
    configureServer(server) {
      if (!process.env.SANDBOX_OPEN) return;
      server.httpServer?.once("listening", () => {
        const addr = server.httpServer?.address();
        if (!addr || typeof addr === "string") return;
        // Loopback/any-host → localhost; inne IPv6 owijamy w nawiasy (inaczej URL jest malformed).
        let host = addr.address;
        if (host === "::" || host === "0.0.0.0" || host === "::1" || host === "127.0.0.1") {
          host = "localhost";
        } else if (host.includes(":")) {
          host = `[${host}]`;
        }
        const openPath = process.env.SANDBOX_OPEN_PATH ?? "/sandbox/template";
        const url = `http://${host}:${addr.port}${openPath}`;
        const bin = process.env.BROWSER || "chromium";
        const flags = [
          "--no-sandbox",
          // NixOS: proces GPU chromium wywala się na własnym sandboxie → WebGPU/render nie działa.
          "--disable-gpu-sandbox",
          `--user-data-dir=${path.join(os.tmpdir(), "salina-sandbox-chromium")}`,
          ...(process.env.CHROMIUM_FLAGS ? process.env.CHROMIUM_FLAGS.split(" ").filter(Boolean) : []),
          url,
        ];
        try {
          const child = spawn(bin, flags, { detached: true, stdio: "ignore" });
          child.on("error", (e) =>
            server.config.logger.warn(
              `\n  ⚠ [open-chromium] nie udało się uruchomić "${bin}": ${e.message}` +
                `\n     Otwórz ręcznie: ${url}  (BROWSER=<binarka> by nadpisać)\n`,
            ),
          );
          child.unref();
          server.config.logger.info(`\n  ➜  Chromium: ${url}  (${bin} --no-sandbox)\n`);
        } catch (e) {
          server.config.logger.warn(`  ⚠ [open-chromium] ${String(e)} — otwórz ręcznie: ${url}`);
        }
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  server: {
    port: 3000,
    open: false,
    // HMR wyłączony: przy edycji suitów/scenariuszy w trakcie długiego biegu benchmarku
    // Vite wpychał hot-update do otwartej strony i RESETOWAŁ test. Świeże page.goto()
    // w run-benchmarks.ts i tak ładuje najnowszy kod (pełny reload przy nawigacji).
    hmr: false,
  },
  base: command === "serve" ? "/" : "/sandblaster/",
  assetsInclude: ["**/*.wgsl"],
  plugins: [
    vue(),
    vueJsx(),
    ui(),
    tailwindcss(),
    saveTestResultsPlugin(),
    openChromiumPlugin(),
    viteSingleFile(),
    viteWesl(),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
    // Excalidraw (React) + engine ma react@18 w swoim node_modules — dedupe wymusza JEDNĄ
    // instancję React (sandboxowy react@19), inaczej "Invalid hook call / useLayoutEffect null".
    dedupe: ["react", "react-dom"],
  },
  ui: {
    colors: {
      primary: "cyan",
    },
    autoImport: {
      imports: ["vue", "vue-router", "@vueuse/core"],
      dirs: ["src/game", "src/physics", "src/composables"],
    },
    components: {
      dirs: ["src/views", "src/components", "src/components/inputs"],
    },
  },
}));

