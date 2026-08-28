import { createPinia } from "pinia";
import { createApp } from "vue";
import App from "./App.vue";
import "./styles.css";
import ui from "@nuxt/ui/vue-plugin";
import { useColorMode } from "@vueuse/core";

const colorMode = useColorMode();

colorMode.store.value = "light";

async function bootstrap() {
  const app = createApp(App);
  app.use(createPinia());
  app.use(ui);

  // Router tylko w devie (serve): sandbox/tests/benchmarks pod różnymi ścieżkami, a headless
  // runnery (playwright) potrzebują /tests i /benchmarks. Produkcyjny build to viteSingleFile —
  // czysty sandbox niezależnie od ścieżki, więc router w ogóle się nie ładuje (dynamiczny import
  // pod `if (DEV)` znika w tree-shakingu, bo DEV → false).
  if (import.meta.env.DEV) {
    const { router } = await import("./router");
    app.use(router);
  }

  app.mount("#app");
}

void bootstrap();
