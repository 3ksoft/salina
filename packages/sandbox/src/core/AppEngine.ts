import { Physics } from "../../../engine/src/physics/Physics";
import { Renderer } from "../../../renderer/src/core/Renderer";
import { world } from "../ecs";
import type { BaseSystem } from "../systems/BaseSystem";
import { EmitterSystem } from "../systems/EmitterSystem";
import { SchedulerSystem } from "../systems/SchedulerSystem";
import { ZoneSystem } from "../systems/ZoneSystem";

function shouldEnableGpuQueries(): boolean {
  // Queries włączone też na mobile: kompilację wywalały lokalne kopie unii Query w shaderach
  // (32×Particle/MpmParticle/Constraint + 256×GpuEvent przekraczały private memory na
  // Metal/Adreno) — pojemności zbite do 8/64 (QUERY_RESULT_MAX). Grab (TOOLS.md) ich potrzebuje.
  // Wyłącznik awaryjny: ?gpuQueries=0.
  const override = new URLSearchParams(window.location.search).get("gpuQueries");
  if (override !== null) return override !== "0" && override !== "false";
  return true;
}

/** Tolerancja przyciągania czasu klatki do wielokrotności kroku fizyki (s). */
const FRAME_SNAP = 0.002;

// Orkiestrator sandboxa: tworzy canvas + WebGPU device, spina Physics (silnik) z Rendererem,
// podłącza systemy ECS (Emitter/Zone) i prowadzi pętlę gry (fixed timestep). Odtworzony po
// reorganizacji monorepo — importuje Physics/Renderer po ścieżkach względnych do pakietów.
export class AppEngine {
  canvas: HTMLCanvasElement;
  device!: GPUDevice;
  physics!: Physics;
  renderer!: Renderer;
  world = world;
  systems: BaseSystem[] = [];

  alive = true;
  isPaused = true;
  skipPhysics = false; // fixture runner overruje gdy chce sterować dispatchami sam
  dt = 1 / 60;
  /** Tempo symulacji względem czasu rzeczywistego (slow-mo). Skaluje AKUMULATOR, nie dt —
   * solver zawsze dostaje ten sam krok, więc stabilność nie zależy od tempa. */
  timeScale = 1;
  /** Ile kroków fizyki może naraz czekać w kolejce GPU (0 = bez limitu). Gdy GPU nie nadąża,
   * pętla dokładała kroki szybciej, niż GPU je liczyło: kolejka rosła, a readback stanu dla
   * logiki gry (lustra cząstek, sensory) spóźniał się o dziesiątki kroków — sterowanie
   * rozjeżdżało się z symulacją. Z limitem zaległy czas przepada: symulacja zwalnia, ale
   * opóźnienie GPU↔CPU zostaje ograniczone. */
  maxStepsInFlight = 6;
  /** Czy można już zlecić następny krok (np. dotarł raport z poprzedniego — lockstep CPU↔GPU). Gdy nie,
   * zaległy czas przepada: symulacja zwalnia, ale logika gry nigdy nie liczy kilku kroków na starym stanie. */
  stepGate: (() => boolean) | null = null;

  private lastTime = performance.now();
  private accumulator = 0;
  private stepsInFlight = 0;
  private fpsTimer = 0;
  private fpsFrameCount = 0;
  onFpsUpdate?: (fps: number) => void;
  enableAudioSignals = false;
  // Postęp sekwencyjnej kompilacji shaderów (loader UI) — ustaw PRZED init().
  onInitProgress?: (done: number, total: number, endpoint: string) => void;

  constructor(container: HTMLElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.width = container.clientWidth;
    this.canvas.height = container.clientHeight;
    this.canvas.style.position = "absolute";
    this.canvas.style.inset = "0";
    container.appendChild(this.canvas);
  }

  async init(options: { requiredLimits?: Record<string, number> } = {}) {
    console.log("[AE] init: requesting adapter", {
      w: this.canvas.width,
      h: this.canvas.height,
    });
    // Czytelne błędy dla UI (SandboxView pokazuje je użytkownikowi zamiast pustego canvasa).
    if (!("gpu" in navigator)) {
      throw new Error(
        "WebGPU is not available in this browser. Use a recent Chrome/Edge (or Firefox Nightly), and make sure the page is served over HTTPS or localhost.",
      );
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      throw new Error(
        "WebGPU adapter not found — the browser supports WebGPU, but no usable GPU was exposed. Check hardware acceleration in browser settings (and GPU drivers); on Linux try launching the browser with --enable-unsafe-webgpu --enable-features=Vulkan.",
      );
    }
    console.log("[AE] init: got adapter, requesting device");

    // timestamp-query: sonda czasów passów GPU (Physics.attachSandometer). Sama prośba nic nie kosztuje —
    // znaczniki pisze dopiero podpięta sonda.
    const requiredFeatures: GPUFeatureName[] = adapter.features.has("timestamp-query") ? ["timestamp-query"] : [];
    this.device = await adapter.requestDevice({ requiredFeatures, requiredLimits: options.requiredLimits });
    this.device.addEventListener("uncapturederror", (event) => {
      console.error("[WebGPU] uncaptured error:", (event as GPUUncapturedErrorEvent).error);
    });
    void this.device.lost.then((info) => {
      console.error(`[WebGPU] device lost (${info.reason}): ${info.message}`);
    });
    console.log("[AE] init: got device, initing physics");

    this.physics = new Physics();
    const enableQueries = shouldEnableGpuQueries();
    console.log(`[AE] GPU query pipelines: ${enableQueries ? "enabled" : "disabled (mobile)"}`);
    await this.physics.init(this.device, this.onInitProgress, {
      enableQueries,
      enableAudioSignals: this.enableAudioSignals,
    });
    console.log("[AE] init: physics ready, initing renderer");

    this.renderer = new Renderer(this.device, this.canvas);
    await this.renderer.init(this.physics);
    console.log("[AE] init: renderer ready, systems");

    this.systems = [
      // Scheduler PRZED Emitter/Zone: toggluje enabled, które te systemy czytają w tym samym kroku.
      new SchedulerSystem(this.world, this.physics),
      new EmitterSystem(this.world, this.physics),
      new ZoneSystem(this.world, this.physics),
    ];
    for (const s of this.systems) s.init();

    (window as any).engine = this;
    console.log("[AE] init: DONE, starting tick");
    this.tick();
  }

  dispose() {
    this.alive = false;
    this.canvas.remove();
  }

  // Dopasowanie do kontenera (ResizeObserver w SandboxView). WebGPU swapchain podąża za
  // canvas.width/height automatycznie (context.configure raz; getCurrentTexture bierze
  // aktualny rozmiar), a Renderer liczy aspect z canvasa per klatkę — nic więcej nie trzeba.
  resize(width: number, height: number) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
  }

  stepOnce() {
    for (const s of this.systems) s.update(this.dt);
    this.physics.step(this.dt, false);
    this.accumulator = 0;
  }

  private tick(now = performance.now()) {
    if (!this.alive) return;
    requestAnimationFrame((time) => this.tick(time));

    // Czas klatki z rAF (chwila vsync, wspólna dla wszystkich callbacków klatki), nie
    // performance.now() z wnętrza callbacku — ten pływa z obciążeniem wątku. Przy ekranie 60 Hz
    // faza akumulatora siedziała przy granicy kroku i co chwilę wypadały 0 kroków w jednej klatce,
    // a 2 w następnej: wszystko rysowane wprost z GPU szarpało. Klatka prawie równa wielokrotności
    // kroku liczy się jako ta wielokrotność (ekran 59.94 Hz, drobne wahania).
    let frameDt = (now - this.lastTime) / 1000;
    if (frameDt > 0.25) frameDt = 0.25;
    this.lastTime = now;
    const multiple = Math.round(frameDt / this.dt);
    if (multiple >= 1 && Math.abs(frameDt - multiple * this.dt) < FRAME_SNAP) frameDt = multiple * this.dt;
    this.accumulator += frameDt * this.timeScale;

    this.fpsFrameCount++;
    this.fpsTimer += frameDt;
    if (this.fpsTimer >= 1) {
      this.onFpsUpdate?.(this.fpsFrameCount);
      this.fpsFrameCount = 0;
      this.fpsTimer -= 1;
    }

    if (!this.isPaused) {
      for (const s of this.systems) s.update(frameDt * this.timeScale);
    }
    let steps = 0;
    const maxInFlight = this.maxStepsInFlight > 0 ? this.maxStepsInFlight : Infinity;
    // Zapas na błąd zaokrąglenia: przy przyciągniętym czasie klatki akumulator rośnie dokładnie
    // o krok, a reszta bliska zera nie może zjechać poniżej i zgubić kroku w klatce.
    const open = () => this.isPaused || !this.stepGate || this.stepGate();
    let gated = false;
    while (this.accumulator >= this.dt - 1e-6 && steps < 5 && this.stepsInFlight < maxInFlight) {
      if (!open()) {
        gated = true;
        break;
      }
      this.physics.step(this.dt, this.isPaused);
      this.stepsInFlight++;
      void this.device.queue.onSubmittedWorkDone().then(() => this.stepsInFlight--);
      this.accumulator -= this.dt;
      steps++;
    }
    // GPU nie nadąża — nie nadrabiamy zaległości kolejnymi krokami w kolejce.
    if (gated || this.stepsInFlight >= maxInFlight) this.accumulator = Math.min(this.accumulator, this.dt);

    // Ukryty pane (view mode editor) → clientWidth 0; render na zerowym canvasie rzuca błędami.
    if (this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) {
      this.renderer.render();
    }
  }
}
