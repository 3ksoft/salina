import { createRouter, createWebHistory } from "vue-router";
// import HarnessView from "@/gui/views/HarnessView.vue";
import SandboxView from "./views/SandboxView.vue";
import TestsView from "./views/TestsView.vue";
import BenchmarksView from "./views/BenchmarksView.vue";
import MusicSynth from "./components/MusicSynth.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    // `/sandbox` — tryb sandbox: ładuje .excalidraw z src/game/scenes/, live mode (nie test runner).
    { path: "/", component: SandboxView },
    // { path: "/test", component: HarnessView },
    // `/test/<fixture-name>` — wchodzisz na konkretny fixture, autostart przy mount.
    // { path: "/test/:fixture", component: HarnessView, props: true },
    { path: "/sandbox/:scene", component: SandboxView, props: true },
    // `/tests` — headless-friendly runner testów fizyki (window.__testResults).
    { path: "/tests", component: TestsView },
    // `/benchmarks` — headless-friendly runner benchmarków constraintów.
    { path: "/benchmarks", component: BenchmarksView },
    { path: "/audio", component: MusicSynth },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
