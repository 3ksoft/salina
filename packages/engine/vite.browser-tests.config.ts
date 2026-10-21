// Strony testów GPU w przeglądarce (jak packages/webgpu/test/browser w chomato): każda strona
// sama odpala swoje sprawdzenia i wystawia #status OK / FAILED oraz log w #output.
//   bunx vite --config vite.browser-tests.config.ts   →   /accessors.html
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const packagesRoot = fileURLToPath(new URL("../", import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL("./test/browser/", import.meta.url)),
  server: {
    // Schema leży w sąsiednim pakiecie, sandblaster i schema-pop to linki poza repo.
    fs: { strict: false, allow: [packagesRoot] },
  },
});
