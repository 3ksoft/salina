<script setup lang="ts">
import { convertToExcalidrawElements, Excalidraw } from "@excalidraw/excalidraw";
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from "vue";
import { AppEngine } from "@/core/AppEngine";
import { loadExcalidrawScene } from "@/loader/excalidraw";
import { getDefaultProps, writeSalinaData, type SalinaCustomData } from "@/loader/salinaCustomData";
// React i Excalidraw integration
import { defaultLibraryItems } from "@/loader/library";
import type { SimulationParams } from "../../../engine/src/util";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import SimulationParamsPanel from "./../components/SimulationParamsPanel.vue";
import { hexToRgba } from "../../../renderer/src/core/colorPalette";
import SalinaElementPanel from "../components/salina/SalinaElementPanel.vue";

// Route /sandbox/:scene (dev) — nazwa sceny startowej z src/scenes/; default template.
const props = defineProps<{ scene?: string }>();

const detectSystemTheme = (): "light" | "dark" =>
  window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";

// Vite glob: wszystkie .excalidraw z src/game/scenes/ jako async string loaders.
const sceneLoaders = import.meta.glob("@/scenes/*.excalidraw", {
  query: "?raw",
  import: "default",
}) as Record<string, () => Promise<string>>;

const sceneMap: Record<string, () => Promise<string>> = {};
for (const path of Object.keys(sceneLoaders)) {
  const name = path
    .split("/")
    .pop()!
    .replace(/\.excalidraw$/, "");
  sceneMap[name] = sceneLoaders[path]!;
}

const container = useTemplateRef<HTMLDivElement>("container");
const excalidrawRef = ref<HTMLDivElement | null>(null);

const OVERLAYS = [
  { mode: 0, label: "Off", min: 0, max: 1 },
  { mode: 1, label: "Temp", min: 0, max: 1000 },
  { mode: 2, label: "Dens", min: 0, max: 2 },
  { mode: 3, label: "Vel", min: 0, max: 10 },
  { mode: 4, label: "Wet", min: 0, max: 1 },
] as const;

const fps = ref(0);
const xpbdCount = ref(0);
const mpmCount = ref(0);
const zoneCount = ref(0);
const frameCount = ref(0);
const constraintStats = ref<{ total: number; buckets: number[] }>({ total: 0, buckets: [] });
const meshFaceCount = ref(0);

// Globalne statystyki fizyki (energia, temp, stężenia per materiał). Zbierane throttlowanym
// readbackiem ~1/s w onFpsUpdate — tanie, bez zmian w schema/shaderach.
const physStats = ref<{
  ke: number;
  avgTemp: number;
  maxTemp: number;
  mat: Record<string, number>;
} | null>(null);
let statsPending = false;
const isPaused = ref(false);
const overlayMode = ref(0);
const showConstraints = ref(false);
// Engine nie ma już mesh-triangles (usunięte w reorg), a cząstki mesh-bound są w shaderze
// ukryte gdy showObjects=false. Bez tego zaimportowany XPBD mesh jest niewidoczny — więc
// domyślnie pokazujemy cząstki (kolorowane per-obiekt).
const showObjects = ref(true);
const showTriangles = ref(false);
const showZones = ref(false);
const showParticles = ref(true);
const showStructuralDegree = ref(false);
const showBoundaries = ref(false);
const isLoupeActive = ref(false);
const loupeHit = ref<any>(null);
const loupePos = ref({ x: 0, y: 0 });
let loupeQueryPending = false;
const loadError = ref<string | null>(null);
// Błąd inicjalizacji WebGPU (brak wsparcia/adaptera/device) — pełnoekranowy komunikat w sim-pane.
const webgpuError = ref<string | null>(null);
const loading = ref(false);
const isParamsPanelOpen = ref(false);
const simParams = shallowRef<SimulationParams | null>(null);
const theme = ref<"light" | "dark">(detectSystemTheme());
const autoImport = ref(true);
const sceneElements = shallowRef<any[]>([]);
const selectedElementIds = ref<Record<string, boolean>>({});
const selectedElements = computed(() => {
  const selected = selectedElementIds.value;
  return sceneElements.value.filter((el) => selected[el.id] && !el.isDeleted && !el.containerId);
});
const selectedElement = computed(() => (selectedElements.value.length === 1 ? selectedElements.value[0] : null));

let engine: AppEngine | null = null;
let countTimer: ReturnType<typeof setInterval> | null = null;
let resizeObserver: ResizeObserver | null = null;
// Tryb widoku: editor (pełny excalidraw), split (50/50), play (pełna symulacja).
// v-show trzyma oba pane'y zamontowane (React root excalidrawa + canvas WebGPU żyją dalej);
// ResizeObserver łapie zmianę szerokości i dopasowuje canvas.
const viewMode = ref<"editor" | "split" | "play">("split");
let reactRoot: Root | null = null;
// Debounce dla auto-importu — Excalidraw onChange spamuje przy każdym ruchu myszy.
let autoImportTimer: ReturnType<typeof setTimeout> | null = null;
// Excalidraw onChange odpala się też dla selekcji/zoom/hover; sumujemy `version` per
// nie-deleted element (rośnie tylko przy faktycznej edycji geometrii/properties) — jeśli
// signature się nie zmienia, scena nie zmieniona → skip reload.
let lastSceneSig = "";
function computeSceneSig(elements: readonly any[]): string {
  let sum = 0;
  let count = 0;
  let custom = "";
  for (const el of elements) {
    if (el.isDeleted) continue;
    sum += el.version ?? 0;
    count++;
    if (el.customData?.salina) custom += `${el.id}:${JSON.stringify(el.customData.salina)};`;
  }
  return `${count}:${sum}:${custom}`;
}
let excalidrawAPI: ExcalidrawImperativeAPI | null = null;
// True gdy user aktualnie rysuje w Excalidraw (multi-point line / drag / edycja linear).
// Blokuje push `updateScene` w tym oknie — inaczej auto-attach kindu (SalinaElementPanel)
// podmienia rysowany `multiElement` i zwija wielokąt w prostą linię (bug: wielokąt→linia).
let drawingInProgress = false;

function setSelectedSalinaData(data: SalinaCustomData) {
  if (!excalidrawAPI || !selectedElement.value) return;
  // Nie ruszamy sceny w trakcie rysowania — updateScene przerwałoby multi-point drawing.
  if (drawingInProgress) return;
  const id = selectedElement.value.id;
  const next = excalidrawAPI.getSceneElements().map((el: any) =>
    el.id === id ? { ...el, customData: writeSalinaData(el, data) } : el,
  );
  excalidrawAPI.updateScene({ elements: next as any });
  sceneElements.value = next.filter((el: any) => !el.isDeleted);
}

function refreshCounts() {
  if (!engine) return;
  xpbdCount.value = engine.physics.particleCount;
  mpmCount.value = engine.physics.mpmParticleCount;
  zoneCount.value = engine.physics.zoneCount;
  meshFaceCount.value = engine.physics.meshFaceCount;
  refreshConstraintStats();
}

// CPU ma kanoniczne kolory nadane podczas spawnu. Histogram jest odświeżany razem z HUD-em
// (~1/s), więc nie wymaga kosztownego readbacku bufora constraintów z GPU.
function refreshConstraintStats() {
  if (!engine) return;
  const total = engine.physics.constraintCount;
  const buckets = new Array<number>(engine.physics.maxColor + 1).fill(0);
  for (let i = 0; i < total; i++) {
    const constraint = engine.physics.constraints[i];
    if (!constraint || constraint.kind === "none") continue;
    buckets[constraint.color] = (buckets[constraint.color] ?? 0) + 1;
  }
  constraintStats.value = { total, buckets };
}

async function loadScene(name: string) {
  if (!name || !sceneMap[name] || !excalidrawAPI) return;
  loading.value = true;
  loadError.value = null;
  try {
    const text = await sceneMap[name]!();
    const scene = JSON.parse(text);
    excalidrawAPI.updateScene({
      elements: scene.elements || [],
      appState: scene.appState || {},
    });
    // Obrazki: updateScene NIE przyjmuje `files` — bez addFiles elementy image renderują się
    // jako "broken image" (i wektoryzacja image→mesh nie ma źródła dataURL).
    if (scene.files && typeof scene.files === "object") {
      const files = Object.values(scene.files).filter((f: any) => f?.dataURL);
      if (files.length) excalidrawAPI.addFiles(files as any);
    }
    sceneElements.value = excalidrawAPI.getSceneElements().filter((el) => !el.isDeleted) as any[];
    // Po updateScene Excalidraw odpali onChange z nowymi `version`-ami — sync baseline
    // żeby auto-import nie triggerował się "z powodu" załadowania sceny.
    lastSceneSig = computeSceneSig(excalidrawAPI.getSceneElements());
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
    console.error("SandboxView loadScene:", err);
  } finally {
    loading.value = false;
  }
}

// Czysta scena: tylko gamearea + globalna grawitacja (Force Zone gravity z buoyancy).
// Nadpisuje CAŁĄ zawartość edytora (za potwierdzeniem) i od razu importuje do symulacji.
function newScene() {
  if (!excalidrawAPI) return;
  if (!window.confirm("Clear the scene? Only the game area and gravity will remain.")) return;
  const elements = convertToExcalidrawElements([
    {
      type: "rectangle",
      x: -300,
      y: -260,
      width: 600,
      height: 520,
      strokeColor: "#2f9e44",
      backgroundColor: "transparent",
      strokeWidth: 1,
      roughness: 0,
      customData: { salina: { version: 1, kind: "gamearea", props: getDefaultProps("gamearea") } },
    },
    {
      type: "rectangle",
      x: -300,
      y: -260,
      width: 600,
      height: 520,
      strokeColor: "#40c057",
      backgroundColor: "transparent",
      strokeStyle: "dashed",
      strokeWidth: 1,
      roughness: 0,
      customData: {
        salina: {
          version: 1,
          kind: "force",
          props: {
            ...getDefaultProps("force"),
            field: "gravity",
            accelerationX: 0,
            accelerationY: -9.81,
            buoyancy: true,
          },
        },
      },
      label: { text: "G", fontSize: 14, strokeColor: "#40c057" },
    },
  ] as any);
  excalidrawAPI.updateScene({ elements });
  sceneElements.value = excalidrawAPI.getSceneElements().filter((el) => !el.isDeleted) as any[];
  lastSceneSig = computeSceneSig(excalidrawAPI.getSceneElements());
  void reloadCurrent();
}

async function reloadCurrent() {
  if (!excalidrawAPI || !engine) return;
  loading.value = true;
  loadError.value = null;
  try {
    engine.physics.reset();
    engine.world.clear();

    // Pobranie na żądanie aktualnych obiektów bezpośrednio z API edytora Excalidraw
    const elements = excalidrawAPI.getSceneElements().filter((el) => !el.isDeleted);
    // files: dataURL-e obrazków (image→mesh wektoryzacja w loaderze).
    // objectColors: loader wypełnia objectId→hex; renderer koloruje cząstki 1:1 z excalidraw.
    const objectColors = new Map<number, string>();
    await loadExcalidrawScene(
      { elements: elements as any, files: excalidrawAPI.getFiles() as any },
      engine.world,
      engine.physics,
      { objectColors },
    );
    lastObjectColorsHex = objectColors;
    pushObjectColors();
    refreshCounts();
    // DIAG: pozycje spawnu (frame 0, CPU) vs kadr kamery — czy cząstki są w widoku?
    {
      const ps = engine.physics.particles;
      if (ps.length) {
        let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
        for (const p of ps) {
          mnx = Math.min(mnx, p.pos[0]); mxx = Math.max(mxx, p.pos[0]);
          mny = Math.min(mny, p.pos[1]); mxy = Math.max(mxy, p.pos[1]);
        }
        console.log(
          `[DIAG] particles=${ps.length} bounds x[${mnx.toFixed(1)},${mxx.toFixed(1)}] ` +
            `y[${mny.toFixed(1)},${mxy.toFixed(1)}] sample pos=${JSON.stringify(ps[0].pos)} ` +
            `r=${ps[0].radius} mass=${ps[0].mass} isStatic=${ps[0].isStatic} ` +
            `objectId=${ps[0].objectId} collisionGroupId=${ps[0].collisionGroupId} ` +
            `cam=${Array.from(engine.renderer.cameraPos)} zoom=${engine.renderer.cameraZoom}`,
        );
      }
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
    console.error("SandboxView manual reload error:", err);
  } finally {
    loading.value = false;
  }
}

// Globalne staty: jeden readback MPM+XPBD/s. Energia kinetyczna, temp, stężenia per materiał.
// isQuerying-guard → nie koliduje z zapytaniem lupy (współdzielą tor readbacku GPU).
async function updateStats() {
  if (!engine?.physics?.ready || statsPending || engine.physics.isQuerying) return;
  statsPending = true;
  try {
    const mpm = await engine.physics.readMpmParticlesBack();
    const xpbd = await engine.physics.readParticlesBack();
    const dt = Math.max(engine.physics.params.dt, 1e-6);
    const mat: Record<string, number> = {};
    let ke = 0;
    let tempSum = 0;
    let n = 0;
    let maxTemp = -Infinity;
    let minTemp = Infinity;
    let maxVel = 0;
    let minDens = Infinity;
    let maxDens = -Infinity;
    for (const p of mpm) {
      if (p.mass <= 0) continue;
      n++;
      mat[p.material] = (mat[p.material] ?? 0) + 1;
      const v2 = p.vel[0] * p.vel[0] + p.vel[1] * p.vel[1];
      ke += 0.5 * p.mass * v2;
      maxVel = Math.max(maxVel, Math.sqrt(v2));
      tempSum += p.temp;
      maxTemp = Math.max(maxTemp, p.temp);
      minTemp = Math.min(minTemp, p.temp);
      minDens = Math.min(minDens, p.J);
      maxDens = Math.max(maxDens, p.J);
    }
    for (const p of xpbd) {
      if (p.mass <= 0) continue;
      n++;
      const vx = (p.pos[0] - p.prevPos[0]) / dt;
      const vy = (p.pos[1] - p.prevPos[1]) / dt;
      ke += 0.5 * p.mass * (vx * vx + vy * vy);
      maxVel = Math.max(maxVel, Math.hypot(vx, vy));
      tempSum += p.temp;
      maxTemp = Math.max(maxTemp, p.temp);
      minTemp = Math.min(minTemp, p.temp);
      minDens = Math.min(minDens, p.mass);
      maxDens = Math.max(maxDens, p.mass);
    }
    physStats.value = { ke, avgTemp: n ? tempSum / n : 0, maxTemp: n ? maxTemp : 0, mat };
    // Auto-range gradientów (Temp/Dens/Vel; Wet zostaje na fizycznym 0..1).
    if (n > 0) {
      overlayAutoRange.set(1, { min: minTemp, max: Math.max(maxTemp, minTemp + 1) });
      overlayAutoRange.set(2, { min: minDens, max: Math.max(maxDens, minDens + 1e-3) });
      overlayAutoRange.set(3, { min: 0, max: Math.max(maxVel, 0.5) });
      if (overlayMode.value !== 0) applyOverlay();
    }
  } catch {
    // readback może się nie udać przy resecie/reload — ignoruj, spróbuj za sekundę.
  } finally {
    statsPending = false;
  }
}

// Skrócone etykiety materiałów dla HUD stężeń (tylko niezerowe pokazywane).
const MAT_LABELS: Record<string, string> = {
  water: "H₂O", oil: "oil", lava: "lava", gravel: "gravel", junk: "junk", splinter: "splinters",
  methane: "CH₄", co: "CO", steam: "steam", oxygen: "O₂", nitrogen: "N₂",
};
const concentrations = computed(() => {
  const m = physStats.value?.mat;
  if (!m) return [];
  return Object.entries(m)
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, c]) => ({ label: MAT_LABELS[k] ?? k, count: c }));
});

onMounted(async () => {
  console.log("[SBX] onMounted, container=", !!container.value);
  if (!container.value) {
    console.error("[SBX] container ref is null — engine not started");
    return;
  }
  try {
    engine = new AppEngine(container.value);
    engine.onFpsUpdate = (v) => {
      fps.value = v;
      frameCount.value = engine!.physics.frameCount;
      xpbdCount.value = engine!.physics.particleCount;
      mpmCount.value = engine!.physics.mpmParticleCount;
      zoneCount.value = engine!.physics.zoneCount;
      meshFaceCount.value = engine!.physics.meshFaceCount;
      refreshConstraintStats();
      void updateStats();
    };
    await engine.init();
    console.log("[SBX] engine.init resolved");
  } catch (err) {
    console.error("[SBX] engine.init FAILED:", err);
    // Zamiast cichego pustego canvasa — komunikat w sim-pane (najczęściej brak WebGPU).
    // NIE przerywamy onMounted: edytor excalidraw niżej ma działać dalej (rysowanie/zapis scen).
    webgpuError.value = err instanceof Error ? err.message : String(err);
    engine?.dispose();
    engine = null;
  }
  if (engine) {
  // Sandbox = rigid-body playground. Kolizje mesh<->mesh on by default
  // (technicznie i tak default w PhysicsBase, ale tu zapis czyni intencję widoczną).
  // enableParticleCollisions usunięte z API silnika w reorg — kolizje mesh<->mesh domyślne.
  engine.physics.params.collisionIterations = 4;
  // Owijamy params w Vue reactive proxy — engine czyta `this.params.X` przez proxy
  // (transparentne), a panel widzi mutacje przez v-model.
  engine.physics.params = reactive(engine.physics.params) as SimulationParams;
  simParams.value = engine.physics.params;
  engine.isPaused = false;
  isPaused.value = false;
  // Wypchnij początkowy stan flag debug do renderera (nie synchronizuje się sam z refów).
  engine.renderer.setDebugFlags({
    showConstraints: showConstraints.value,
    showObjects: showObjects.value,
    showTriangles: showTriangles.value,
    showZones: showZones.value,
    showParticles: showParticles.value,
    showStructuralDegree: showStructuralDegree.value,
    showBoundaries: showBoundaries.value,
  });
  } // if (engine) — po nieudanym init WebGPU edytor niżej działa dalej

  if (excalidrawRef.value) {
    reactRoot = createRoot(excalidrawRef.value);
    reactRoot.render(
      React.createElement(Excalidraw, {
        theme: theme.value,
        initialData: { libraryItems: defaultLibraryItems },
        excalidrawAPI: (api: ExcalidrawImperativeAPI) => {
          excalidrawAPI = api;
          sceneElements.value = api.getSceneElements().filter((el) => !el.isDeleted) as any[];
          // Scena startowa z route (/sandbox/:scene), fallback template.
          void loadScene(props.scene && sceneMap[props.scene] ? props.scene : "template");
        },
        onChange: (elements, appState) => {
          sceneElements.value = elements.filter((el: any) => !el.isDeleted) as any[];
          selectedElementIds.value = appState?.selectedElementIds ?? {};
          // multiElement = wieloklikowy line w trakcie; newElement = drag; editingLinearElement = edycja punktów.
          drawingInProgress = !!(
            (appState as any)?.multiElement ||
            (appState as any)?.newElement ||
            (appState as any)?.editingLinearElement
          );
          const sig = computeSceneSig(elements);
          if (sig === lastSceneSig) return;
          lastSceneSig = sig;
          if (!autoImport.value) return;
          if (autoImportTimer) clearTimeout(autoImportTimer);
          autoImportTimer = setTimeout(() => {
            void reloadCurrent();
          }, 300);
        },
        onLinkOpen: (_element, event) => {
          // 1. Blokujemy domyślne przejście pod wskazany URL
          event.preventDefault();
        },
      }),
    );
  }

  countTimer = setInterval(refreshCounts, 250);
  window.addEventListener("keydown", onKeydown);

  // Canvas podąża za kontenerem (resize okna, przełączanie view mode editor/split/play).
  if (container.value) {
    resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) engine?.resize(rect.width, rect.height);
    });
    resizeObserver.observe(container.value);
  }
});

onBeforeUnmount(() => {
  if (countTimer) clearInterval(countTimer);
  if (autoImportTimer) clearTimeout(autoImportTimer);
  resizeObserver?.disconnect();
  if (reactRoot) {
    reactRoot.unmount();
  }
  window.removeEventListener("keydown", onKeydown);
  engine?.dispose();
});

function onKeydown(e: KeyboardEvent) {
  const tag = (e.target as Element)?.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;
  if (e.key === "F1") {
    e.preventDefault();
    isParamsPanelOpen.value = !isParamsPanelOpen.value;
    return;
  }
  if (e.key === "Escape" && isParamsPanelOpen.value) {
    isParamsPanelOpen.value = false;
    return;
  }
  if (e.key === " ") {
    e.preventDefault();
    togglePause();
    return;
  }
  if (e.key === ".") {
    e.preventDefault();
    step();
  }
}

function step() {
  if (!engine) return;
  engine.stepOnce();
}

watch(theme, (v) => {
  if (engine?.renderer) {
    engine.renderer.theme = v;
    // Kolory obiektów są filtrowane per motyw (dark = filtr excalidraw) — przelicz.
    pushObjectColors();
  }
  if (excalidrawAPI) {
    excalidrawAPI.updateScene({
      appState: { theme: v },
    });
  }
});

function togglePause() {
  if (!engine) return;
  engine.isPaused = !engine.isPaused;
  isPaused.value = engine.isPaused;
}

// Kolory obiektów XPBD 1:1 z excalidraw. W DARK MODE excalidraw wyświetla kolory przez filtr
// CSS `invert(93%) hue-rotate(180deg)` (w danych elementu siedzi jasny hex!) — żeby symulacja
// pokazywała TO SAMO co edytor, aplikujemy ten sam filtr numerycznie przed wysłaniem na GPU.
let lastObjectColorsHex = new Map<number, string>();

function darkThemeFilter([r, g, b, a]: [number, number, number, number]): [number, number, number, number] {
  // invert(93%): v' = 0.93·(1−v) + 0.07·v
  const ir = 0.93 - 0.86 * r;
  const ig = 0.93 - 0.86 * g;
  const ib = 0.93 - 0.86 * b;
  // hue-rotate(180°) — macierz z SVG/CSS filter spec (cos=−1, sin=0).
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clamp(-0.574 * ir + 1.43 * ig + 0.144 * ib),
    clamp(0.426 * ir + 0.43 * ig + 0.144 * ib),
    clamp(0.426 * ir + 1.43 * ig - 0.856 * ib),
    a,
  ];
}

function pushObjectColors() {
  if (!engine) return;
  const rgbaMap = new Map<number, [number, number, number, number]>();
  for (const [id, hex] of lastObjectColorsHex) {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) continue; // excalidraw daje pełne hexy; inne pomijamy
    const rgba = hexToRgba(hex);
    rgbaMap.set(id, theme.value === "dark" ? darkThemeFilter(rgba) : rgba);
  }
  engine.renderer.setObjectColors(rgbaMap);
}

// Auto-range overlayów: zakres gradientu z FAKTYCZNYCH wartości w scenie (odświeżany ~1/s
// w updateStats), nie ze statycznych min/max — inaczej np. Temp 0..1000 przy scenie 20..80°
// używał 6% skali barw. Statyczne OVERLAYS.min/max zostają jako fallback przed 1. odczytem.
const overlayAutoRange = new Map<number, { min: number; max: number }>();

function applyOverlay() {
  const o = OVERLAYS.find((x) => x.mode === overlayMode.value) ?? OVERLAYS[0];
  const auto = overlayAutoRange.get(o.mode);
  if (auto && auto.max > auto.min) {
    // Lekki padding, żeby skrajne cząstki nie siedziały idealnie na końcach mapy barw.
    const pad = (auto.max - auto.min) * 0.05;
    engine?.renderer?.setOverlay(o.mode, auto.min - pad, auto.max + pad);
  } else {
    engine?.renderer?.setOverlay(o.mode, o.min, o.max);
  }
}

function selectOverlay(mode: number) {
  overlayMode.value = mode;
  applyOverlay();
}

function toggleDebug(
  key: "showConstraints" | "showObjects" | "showTriangles" | "showZones" | "showParticles" | "showStructuralDegree" | "showBoundaries",
) {
  const flag = { showConstraints, showObjects, showTriangles, showZones, showParticles, showStructuralDegree, showBoundaries }[key];
  flag.value = !flag.value;
  engine?.renderer?.setDebugFlags({ [key]: flag.value });
}

function toggleLoupe() {
  isLoupeActive.value = !isLoupeActive.value;
  if (!isLoupeActive.value) loupeHit.value = null;
}

// Zoom-to-mouse: scroll skaluje kamerę wykładniczo, a punkt świata pod kursorem zostaje
// pod kursorem (przesuwamy cameraPos o różnicę wynikającą ze zmiany zasięgu widoku).
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 200;

function onCanvasWheel(e: WheelEvent) {
  const r = engine?.renderer;
  if (!r) return;
  // deltaMode 1 = linie (Firefox z myszą) — przeskaluj do ~pikseli.
  const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  const newZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, r.cameraZoom * Math.exp(-dy * 0.0015)));
  if (newZoom === r.cameraZoom) return;
  const [wx, wy] = r.canvasToWorld(e.offsetX, e.offsetY);
  const k = r.cameraZoom / newZoom;
  r.updateCamera(
    new Float32Array([wx - (wx - r.cameraPos[0]) * k, wy - (wy - r.cameraPos[1]) * k]),
    newZoom,
  );
}

// Pan pod środkowym przyciskiem: przesuwamy kamerę o deltę świata kursora między eventami.
// Pointer capture trzyma drag także poza canvasem; preventDefault ubija MMB-autoscroll Chrome.
let panLast: { x: number; y: number } | null = null;

function onCanvasPointerDown(e: PointerEvent) {
  if (e.button !== 1 || !engine?.renderer) return;
  e.preventDefault();
  panLast = { x: e.offsetX, y: e.offsetY };
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onCanvasPointerMove(e: PointerEvent) {
  const r = engine?.renderer;
  if (!panLast || !r) return;
  const [ax, ay] = r.canvasToWorld(panLast.x, panLast.y);
  const [bx, by] = r.canvasToWorld(e.offsetX, e.offsetY);
  r.updateCamera(
    new Float32Array([r.cameraPos[0] - (bx - ax), r.cameraPos[1] - (by - ay)]),
    r.cameraZoom,
  );
  panLast = { x: e.offsetX, y: e.offsetY };
}

function onCanvasPointerUp(e: PointerEvent) {
  if (e.button !== 1) return;
  panLast = null;
}

// Promień próbkowania lupy w jednostkach świata (kółko wokół kursora).
const LOUPE_RADIUS = 4;

async function onCanvasMouseMove(e: MouseEvent) {
  if (!isLoupeActive.value || !engine?.physics || !engine?.renderer) return;
  loupePos.value = { x: e.offsetX, y: e.offsetY };
  if (loupeQueryPending) return;
  loupeQueryPending = true;
  try {
    const [wx, wy] = engine.renderer.canvasToWorld(e.offsetX, e.offsetY);
    // Dwa radius query sekwencyjnie (każde rozstrzyga się w kolejnym step()):
    // MPM → liczności per materiał + próbka (stężenia gazów/płynów),
    // XPBD → próbka cząstek brył (materiały, temp, damage).
    const resMpm = await engine.physics.submitRadiusQuery([wx, wy], LOUPE_RADIUS, "mpm");
    const resXpbd = await engine.physics.submitRadiusQuery([wx, wy], LOUPE_RADIUS, "xpbd");
    const mpm = resMpm ? buildLoupeHit(resMpm) : null;
    const xpbd = resXpbd ? buildLoupeHit(resXpbd) : null;
    if (resMpm || resXpbd) {
      loupeHit.value = mpm || xpbd ? { kind: "combined", mpm, xpbd } : null;
    }
    // res === null → inne query w locie; zostawiamy poprzedni odczyt (bez migotania).
  } finally {
    loupeQueryPending = false;
  }
}

// Zamienia surowy wynik GPU (MpmResult/XpbdResult) na obiekt dla formatLoupeHit.
function buildLoupeHit(res: any): any {
  if (res.kind === "mpm_result") {
    const counts: Record<string, number> = {
      water: res.water,
      steam: res.steam,
      oxygen: res.oxygen,
      methane: res.methane,
      CO: res.co,
      oil: res.oil,
      nitrogen: res.nitrogen,
    };
    const total = res.totalCount ?? Object.values(counts).reduce((a, b) => a + b, 0);
    if (total === 0) return null;
    let tempSum = 0;
    let n = 0;
    let maxTemp = -Infinity;
    let jSum = 0;
    let jMin = Infinity;
    let jMax = -Infinity;
    const sample = res.mpm as any[];
    for (let i = 0; i < (res.sampleCount ?? sample.length) && i < sample.length; i++) {
      const p = sample[i];
      if (p && p.mass > 0) {
        tempSum += p.temp;
        maxTemp = Math.max(maxTemp, p.temp);
        jSum += p.J;
        jMin = Math.min(jMin, p.J);
        jMax = Math.max(jMax, p.J);
        n++;
      }
    }
    return {
      kind: "mpm_aggregate",
      counts,
      total,
      avgTemp: Number.isFinite(res.avgTemp) ? res.avgTemp : n ? tempSum / n : null,
      maxTemp: Number.isFinite(res.maxTemp) ? res.maxTemp : n ? maxTemp : null,
      avgJ: n ? jSum / n : null,
      minJ: n ? jMin : null,
      maxJ: n ? jMax : null,
      sampleN: n,
    };
  }
  if (res.kind === "xpbd_result") {
    // Próbka do 32 cząstek z collision grid (shader ucina — total to dolne ograniczenie).
    const parts = (res.xpbd as any[]).filter((p) => p && p.mass > 0);
    if (parts.length === 0) return null;
    const counts: Record<string, number> = {};
    let tempSum = 0;
    let maxTemp = -Infinity;
    let dmgSum = 0;
    let maxDmg = 0;
    let statics = 0;
    for (const p of parts) {
      counts[p.material] = (counts[p.material] ?? 0) + 1;
      tempSum += p.temp;
      maxTemp = Math.max(maxTemp, p.temp);
      const d = (p.damage ?? 0) / 255;
      dmgSum += d;
      maxDmg = Math.max(maxDmg, d);
      if (p.isStatic) statics++;
    }
    return {
      kind: "xpbd_aggregate",
      total: parts.length,
      capped: parts.length >= 32,
      counts,
      avgTemp: tempSum / parts.length,
      maxTemp,
      avgDamage: dmgSum / parts.length,
      maxDamage: maxDmg,
      statics,
    };
  }
  return null;
}

function formatLoupeHit(hit: any): string[] {
  if (!hit) return [];
  // Połączony odczyt obu światów: sekcja MPM + sekcja XPBD (separator gdy obie).
  if (hit.kind === "combined") {
    const mpm = formatLoupeHit(hit.mpm);
    const xpbd = formatLoupeHit(hit.xpbd);
    return mpm.length && xpbd.length ? [...mpm, "───", ...xpbd] : [...mpm, ...xpbd];
  }
  const f = (n: number, d = 2) => Number(n).toFixed(d);
  const pos = hit.pos as [number, number] | undefined;
  const lines: string[] = [];
  switch (hit.kind) {
    case "particle":
      lines.push("XPBD Particle");
      if (pos) lines.push(`pos  ${f(pos[0])}, ${f(pos[1])}`);
      lines.push(`r    ${f(hit.radius, 3)}`);
      lines.push(`mass ${f(hit.mass, 3)}`);
      lines.push(`temp ${f(hit.temp)}°`);
      if (hit.flags?.isStatic) lines.push("static");
      break;
    case "mpm_particle": {
      lines.push("MPM Particle");
      if (pos) lines.push(`pos  ${f(pos[0])}, ${f(pos[1])}`);
      const vel = hit.vel as [number, number] | undefined;
      if (vel) lines.push(`|v|  ${f(Math.hypot(vel[0], vel[1]))}`);
      lines.push(`mass ${f(hit.mass, 3)}`);
      lines.push(`temp ${f(hit.temp)}°`);
      if (hit.material) lines.push(`mat  ${hit.material}`);
      break;
    }
    case "heater":
      lines.push("Heater");
      if (pos) lines.push(`pos  ${f(pos[0])}, ${f(pos[1])}`);
      lines.push(`T→   ${f(hit.targetTemp)}°`);
      lines.push(`r    ${f(hit.radius)}`);
      break;
    case "force":
      lines.push("Force Zone");
      if (pos) lines.push(`pos  ${f(pos[0])}, ${f(pos[1])}`);
      if (hit.force) lines.push(`F    ${f(hit.force[0])}, ${f(hit.force[1])}`);
      break;
    case "mpm_aggregate": {
      lines.push(`MPM r=${LOUPE_RADIUS}`);
      lines.push(`particles ${hit.total}`);
      for (const [label, count] of Object.entries(hit.counts as Record<string, number>)) {
        if (count > 0) lines.push(`${label.padEnd(5)} ${count}`);
      }
      // Stosunek O₂:CH₄ steruje spalaniem (burn_modifier). <2 = tlenu za mało (nudno),
      // ≥3 = maks. Pomaga zdiagnozować kieszenie oxygen-starved.
      {
        const ch4 = hit.counts.methane as number;
        const o2 = hit.counts.oxygen as number;
        if (ch4 > 0 && o2 > 0) lines.push(`O₂:CH₄ ${(o2 / ch4).toFixed(1)}:1`);
        else if (ch4 > 0) lines.push(`O₂:CH₄ 0 (no oxygen)`);
      }
      if (hit.avgTemp != null) lines.push(`~temp ${f(hit.avgTemp)}°`);
      if (hit.maxTemp != null) lines.push(`max   ${f(hit.maxTemp)}°`);
      // Diagnostyka desync J vs gęstość: J≈1 przy 3× upakowaniu = desync (EOS ślepy),
      // J≈jMin = saturacja siły. Liczone z próbki do 32 cząstek (sampleN).
      if (hit.avgJ != null) {
        lines.push(`J    ~${f(hit.avgJ, 2)} [${f(hit.minJ, 2)}..${f(hit.maxJ, 2)}] n=${hit.sampleN}`);
      }
      break;
    }
    case "xpbd_aggregate": {
      lines.push(`XPBD r=${LOUPE_RADIUS}`);
      // Próbka shaderowa ucina na 32 — "32+" sygnalizuje, że w promieniu jest więcej.
      lines.push(`particles ${hit.total}${hit.capped ? "+" : ""}`);
      for (const [label, count] of Object.entries(hit.counts as Record<string, number>)) {
        if ((count as number) > 0) lines.push(`${label.padEnd(9)} ${count}`);
      }
      if (hit.statics > 0) lines.push(`static    ${hit.statics}`);
      if (hit.maxDamage > 0) {
        lines.push(`dmg  ~${f(hit.avgDamage * 100, 0)}% max ${f(hit.maxDamage * 100, 0)}%`);
      }
      if (hit.avgTemp != null) lines.push(`~temp ${f(hit.avgTemp)}°`);
      if (hit.maxTemp != null && hit.maxTemp !== hit.avgTemp) lines.push(`max   ${f(hit.maxTemp)}°`);
      break;
    }
    default:
      lines.push(String(hit.kind ?? "?"));
      if (pos) lines.push(`pos  ${f(pos[0])}, ${f(pos[1])}`);
  }
  return lines;
}
</script>

<template>
  <div class="flex flex-col h-screen w-screen overflow-hidden bg-stone-900 text-stone-100">
    <!-- NAGŁÓWEK (Vue Header) -->
    <header
      class="flex justify-between items-center h-12 px-6 bg-stone-950 border-b border-stone-800 shrink-0 z-30"
    >
      <div class="flex items-center gap-3">
        <span
          class="w-4 h-4 rounded inline-block bg-linear-to-tr from-amber-600 via-orange-600 to-sky-700"
        ></span>
        <h1 class="text-md font-semibold tracking-tight text-white">Sandblaster</h1>
      </div>
      <!-- Przełącznik widoku: Editor / Split / Play -->
      <div class="view-switch">
        <button
          v-for="mode in ['editor', 'split', 'play'] as const"
          :key="mode"
          class="view-switch-btn"
          :class="{ 'view-switch-active': viewMode === mode }"
          @click="viewMode = mode"
        >
          {{ mode === "editor" ? "✏️ Editor" : mode === "split" ? "◫ Split" : "▶ Play" }}
        </button>
      </div>
      <div class="flex items-center gap-3">
        <!-- Nowa scena: czyści edytor do gamearea + grawitacji -->
        <button
          @click="newScene"
          class="px-3 py-1 bg-stone-800 hover:bg-red-900/60 border border-stone-700 rounded text-sm text-stone-300 font-sans cursor-pointer transition select-none"
          title="Clear the scene (keeps game area + gravity)"
        >
          🗑 New scene
        </button>
        <!-- Przełącznik motywów -->
        <button
          @click="theme = theme === 'dark' ? 'light' : 'dark'"
          class="px-3 py-1 bg-stone-800 hover:bg-stone-700 border border-stone-700 rounded text-sm text-stone-300 font-sans cursor-pointer transition select-none"
        >
          {{ theme === "dark" ? "☀️ Light Mode" : "🌙 Dark Mode" }}
        </button>
      </div>
    </header>

    <!-- DWIE KOLUMNY (view mode chowa jedną przez v-show — oba pane'y pozostają zamontowane) -->
    <div class="flex flex-1 min-h-0 overflow-hidden">
      <!-- Lewa kolumna: Excalidraw Editor -->
      <div v-show="viewMode !== 'play'" class="flex-1 h-full relative border-r border-stone-800">
        <div ref="excalidrawRef" class="w-full h-full"></div>
        <SalinaElementPanel
          :element="selectedElement"
          :selected-count="selectedElements.length"
          @update:data="setSelectedSalinaData"
        />
      </div>

      <!-- Prawa kolumna: Game Engine Canvas -->
      <div
        v-show="viewMode !== 'editor'"
        class="flex-1 h-full relative bg-stone-950"
        :class="theme === 'dark' ? 'theme-dark' : 'theme-light'"
      >
        <div
          ref="container"
          class="canvas-host w-full h-full"
          @mousemove="onCanvasMouseMove"
          @wheel.prevent="onCanvasWheel"
          @pointerdown="onCanvasPointerDown"
          @pointermove="onCanvasPointerMove"
          @pointerup="onCanvasPointerUp"
          @pointercancel="onCanvasPointerUp"
        />

        <!-- Brak WebGPU / nieudany init silnika -->
        <div v-if="webgpuError" class="webgpu-error">
          <div class="webgpu-error-box">
            <div class="webgpu-error-title">⚠ WebGPU initialization failed</div>
            <p>{{ webgpuError }}</p>
            <p class="webgpu-error-hint">
              The editor still works — physics simulation is disabled.
              Check <code>chrome://gpu</code> for adapter status.
            </p>
          </div>
        </div>

        <!-- Loupe tooltip -->
        <div
          v-if="isLoupeActive && loupeHit"
          class="loupe-tooltip"
          :style="{ left: loupePos.x + 18 + 'px', top: loupePos.y - 8 + 'px' }"
        >
          <div
            v-for="(line, i) in formatLoupeHit(loupeHit)"
            :key="i"
            :class="i === 0 ? 'loupe-title' : 'loupe-line'"
          >
            {{ line }}
          </div>
        </div>

        <!-- Przyciski sterowania w lewym górnym rogu -->
        <div class="canvas-controls-top-left">
          <div class="canvas-controls-row">
            <button
              @click="reloadCurrent"
              :disabled="loading"
              class="canvas-btn"
              title="Reload scene from Excalidraw"
            >
              <UIcon name="i-lucide-arrow-right-from-line" class="size-4" />
              <span>Import</span>
            </button>
            <button
              @click="togglePause"
              class="canvas-btn canvas-btn-icon"
              :title="isPaused ? 'Resume (Space)' : 'Pause (Space)'"
            >
              <UIcon :name="isPaused ? 'i-lucide-play' : 'i-lucide-pause'" class="size-4" />
            </button>
            <button @click="step" class="canvas-btn canvas-btn-icon" title="Step one frame (.)">
              <UIcon name="i-lucide-step-forward" class="size-4" />
            </button>
            <button
              @click="toggleLoupe"
              class="canvas-btn canvas-btn-icon"
              :class="{ 'loupe-active': isLoupeActive }"
              title="Loupe — inspect object under cursor"
            >
              <UIcon name="i-lucide-scan-search" class="size-4" />
            </button>
          </div>

          <!-- Overlay selector -->
          <div class="canvas-controls-row canvas-overlay-row">
            <span class="overlay-label">Overlay</span>
            <button
              v-for="o in OVERLAYS"
              :key="o.mode"
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': overlayMode === o.mode }"
              @click="selectOverlay(o.mode)"
            >
              {{ o.label }}
            </button>
          </div>

          <!-- Debug toggles -->
          <div class="canvas-controls-row canvas-overlay-row">
            <span class="overlay-label">Debug</span>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showConstraints }"
              @click="toggleDebug('showConstraints')"
              title="Show all constraints as lines, color = graph-coloring color"
            >
              Constr
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showObjects }"
              @click="toggleDebug('showObjects')"
              title="Color particles/meshes by object_id"
            >
              Obj
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showTriangles }"
              @click="toggleDebug('showTriangles')"
              title="Render filled mesh triangles (off → wireframe only)"
            >
              Tris
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showZones }"
              @click="toggleDebug('showZones')"
              title="Render force/heater/absorber zones"
            >
              Zones
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showParticles }"
              @click="toggleDebug('showParticles')"
              title="Render XPBD particles (dots) — turn off to see the bare mesh"
            >
              Parts
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showStructuralDegree }"
              @click="toggleDebug('showStructuralDegree')"
              title="Structural degree: red=0, orange=1, yellow=2, green=3+, blue=line/rope"
            >
              Deg
            </button>
            <button
              class="canvas-btn canvas-btn-overlay"
              :class="{ 'overlay-active': showBoundaries }"
              @click="toggleDebug('showBoundaries')"
              title="Highlight boundary distance constraints (isBoundary, MPM collision edges) in magenta"
            >
              Bounds
            </button>
          </div>

          <label class="canvas-auto-import" title="Reload scene 300ms after each Excalidraw change">
            <input type="checkbox" v-model="autoImport" />
            <span>Auto import</span>
          </label>
        </div>

        <!-- HUD STATS (W prawym dolnym rogu) -->
        <div class="hud-bottom-right">
          <div class="stats-grid">
            <div>FPS: {{ fps }}</div>
            <div>XPBD: {{ xpbdCount }}</div>
            <div>constraints: {{ constraintStats.total }}</div>
            <div>faces: {{ meshFaceCount }}</div>
            <div>MPM: {{ mpmCount }}</div>
            <div>zones: {{ zoneCount }}</div>
            <div>frame: {{ frameCount }}</div>
          </div>
          <div v-if="showConstraints && constraintStats.buckets.length" class="stats-global constraint-colors">
            <div>graph colors: {{ constraintStats.buckets.length }}</div>
            <div class="constraint-color-list">
              <span v-for="(count, color) in constraintStats.buckets" :key="color">
                C{{ color }}&nbsp;{{ count }}
              </span>
            </div>
          </div>
          <div v-if="physStats" class="stats-global">
            <div>energy: {{ physStats.ke.toFixed(0) }}</div>
            <div>~temp: {{ physStats.avgTemp.toFixed(0) }}° · max {{ physStats.maxTemp.toFixed(0) }}°</div>
            <div v-if="concentrations.length" class="stats-conc">
              <span v-for="c in concentrations" :key="c.label">{{ c.label }}&nbsp;{{ c.count }}</span>
            </div>
          </div>
          <div v-if="loadError" class="err-box mt-2">{{ loadError }}</div>
        </div>

      </div>
    </div>

    <!-- Simulation params panel (F1 toggles, Esc/Cancel zamyka) -->
    <SimulationParamsPanel
      v-if="isParamsPanelOpen && simParams"
      :params="simParams"
      @close="isParamsPanelOpen = false"
    />
  </div>
</template>

<style scoped>
.canvas-host {
  width: 100%;
  height: 100%;
}

.webgpu-error {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: grid;
  place-items: center;
  padding: 24px;
}

.webgpu-error-box {
  max-width: 460px;
  padding: 18px 20px;
  border-radius: 10px;
  background: rgba(30, 15, 15, 0.95);
  border: 1px solid #7f1d1d;
  color: #fecaca;
  font: 13px/1.55 ui-sans-serif, system-ui, sans-serif;
}

.webgpu-error-title {
  font-weight: 700;
  font-size: 14px;
  margin-bottom: 8px;
  color: #fca5a5;
}

.webgpu-error-hint {
  margin-top: 10px;
  color: #d6a3a3;
  font-size: 12px;
}

.webgpu-error-box code {
  color: #fecaca;
  background: rgba(255, 255, 255, 0.08);
  padding: 1px 4px;
  border-radius: 3px;
}

.view-switch {
  display: flex;
  gap: 2px;
  padding: 2px;
  background: #1c1917;
  border: 1px solid #44403c;
  border-radius: 8px;
}

.view-switch-btn {
  padding: 3px 14px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #a8a29e;
  font: 500 12px/1.6 ui-sans-serif, system-ui, sans-serif;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
  user-select: none;
}

.view-switch-btn:hover {
  color: #e7e5e4;
  background: #292524;
}

.view-switch-active {
  background: #3b5bdb !important;
  color: #fff !important;
}

.canvas-controls-top-left {
  position: absolute;
  top: 16px;
  left: 16px;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: auto;
}

.canvas-controls-row {
  display: flex;
  gap: 8px;
}

.canvas-auto-import {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  background: rgba(20, 20, 22, 0.6);
  color: #ccc;
  border: 1px solid #3b3b44;
  width: fit-content;
}
.canvas-auto-import input {
  accent-color: #6af;
  cursor: pointer;
}
.theme-light .canvas-auto-import {
  background: rgba(255, 255, 255, 0.85);
  border-color: #e0e0e0;
  color: #1c1c1f;
}

.canvas-btn {
  padding: 0 12px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}

/* Square icon-only variant — pasuje wizualnie do Excalidraw's tool buttons */
.canvas-btn-icon {
  width: 36px;
  padding: 0;
}

.theme-dark .canvas-btn {
  background: #232329;
  border: 1px solid #3b3b44;
  color: #ececf4;
}
.theme-dark .canvas-btn:hover:not(:disabled) {
  background: #2c2c35;
  border-color: #4a4a55;
}

.theme-light .canvas-btn {
  background: #ffffff;
  border: 1px solid #e0e0e0;
  color: #1c1c1f;
}
.theme-light .canvas-btn:hover:not(:disabled) {
  background: #f1f1f5;
  border-color: #cccccc;
}

.canvas-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.canvas-overlay-row {
  align-items: center;
}

.overlay-label {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  color: #888;
  padding: 0 2px;
  user-select: none;
}

.canvas-btn-overlay {
  height: 26px;
  padding: 0 8px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  border-radius: 5px;
}

.theme-dark .overlay-active {
  background: #3b5bdb !important;
  border-color: #4c6ef5 !important;
  color: #fff !important;
}
.theme-light .overlay-active {
  background: #3b5bdb !important;
  border-color: #3b5bdb !important;
  color: #fff !important;
}

.hud-bottom-right {
  position: absolute;
  bottom: 16px;
  right: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  padding: 8px 12px;
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 10;
  pointer-events: none;
}

.theme-dark .hud-bottom-right {
  background: rgba(12, 10, 9, 0.85);
  border: 1px solid rgba(120, 113, 108, 0.2);
  color: #e7e5e4;
}
.theme-light .hud-bottom-right {
  background: rgba(255, 255, 255, 0.85);
  border: 1px solid rgba(0, 0, 0, 0.1);
  color: #1c1c1f;
}

.stats-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 2px;
}

.stats-global {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.stats-conc {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 220px;
  opacity: 0.85;
}

.constraint-color-list {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 8px;
  max-width: 260px;
  opacity: 0.9;
}

.err-box {
  color: #f87171;
  font-size: 11px;
  padding: 4px 8px;
  background: rgba(220, 38, 38, 0.1);
  border-radius: 4px;
  max-width: 200px;
  white-space: pre-wrap;
  word-break: break-word;
}

.theme-dark .loupe-active,
.theme-light .loupe-active {
  background: #1a6534 !important;
  border-color: #2d9a52 !important;
  color: #86efac !important;
}

.loupe-tooltip {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  line-height: 1.6;
  padding: 6px 10px;
  border-radius: 6px;
  min-width: 140px;
  white-space: pre;
}
.theme-dark .loupe-tooltip {
  background: rgba(10, 14, 20, 0.92);
  border: 1px solid rgba(100, 200, 120, 0.3);
  color: #d1fae5;
}
.theme-light .loupe-tooltip {
  background: rgba(255, 255, 255, 0.95);
  border: 1px solid rgba(40, 160, 80, 0.4);
  color: #064e3b;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
}
.loupe-title {
  font-weight: 700;
  margin-bottom: 2px;
  color: #4ade80;
}
.theme-light .loupe-title {
  color: #16a34a;
}
.loupe-line {
  opacity: 0.9;
}
</style>
