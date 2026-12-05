import { mat4 } from "wgpu-matrix";
import type { Physics } from "../../../engine/src/physics/Physics";
import { Sandblaster, type AnyRenderHandle, type TextureResource } from "@sandblaster/core";
import * as S from "../../../engine/src/util";
import { renderArtifact } from "../render.artifact.generated";
import {
  ADOPTED_FROM_PHYSICS,
  SHAPE_INSTANCE_BYTES,
  SHAPE_INSTANCE_WORDS,
  FIELD_TEXTURES,
  RENDER_PROGRAM_NAMES,
  type FieldTextureName,
  type RenderProgramName,
} from "../render.layout";
import { RENDER_LAYER_ORDER, type Renderable, type RenderSpace } from "./Renderable";

export type { Renderable, RenderAttach, RenderLayer, RenderSpace } from "./Renderable";

// Instancja kształtu — te same stałe co SHAPE_* w render.include.wgsl.
const SHAPE_CIRCLE = 0;
const SHAPE_BOX = 1;
const SHAPE_ELLIPSE = 2;
const SHAPE_SEGMENT = 3;
const SHAPE_TRIANGLE = 4;
const SHAPE_ROTATE = 16;
const SHAPE_SCREEN = 32;
const SHAPE_CHAIN = 64;
const NO_PARTICLE = 0xffffffff;

/** rgba 0..1 → rgba8 (unpack4x8unorm w shaderze). */
function packColor(c: readonly number[]): number {
  const b = (v: number | undefined) => Math.max(0, Math.min(255, Math.round((v ?? 0) * 255)));
  return (b(c[0]) | (b(c[1]) << 8) | (b(c[2]) << 16) | (b(c[3]) << 24)) >>> 0;
}


export const THEME_CLEAR_COLORS = {
  light: { r: 1, g: 1, b: 1, a: 1 }, // Kolor jasnego tła Excalidraw (#f5f5f4)
  dark: { r: 11 / 256, g: 11 / 256, b: 11 / 256, a: 1 }, // #121212
};

export class Renderer {
  device: GPUDevice;
  context: GPUCanvasContext | null;
  format: GPUTextureFormat;
  canvas: HTMLCanvasElement;

  theme: "light" | "dark" = "dark";
  cameraPos = new Float32Array([0, 0]);
  cameraZoom = 1.5;

  overlayMode = 0; // 0=default, 1=temperature, 2=pressure, 3=velocity, 4=wetness
  minOverlayVal = 0;
  maxOverlayVal = 100;

  // Debug toggles — gating draw calls + override koloru w shaderze (bity w debugFlags).
  //   showConstraints: rysuj wszystkie distance/area/bending jako linie, kolor = hash(c.color)
  //                    (wizualizacja graph-coloringu przed solverem)
  //   showObjects:     particle color = hash(object_id) zamiast material color
  //   showTriangles:   gate na meshTrianglesPipeline (wyłącz żeby zobaczyć szkielet)
  //   showZones:       renderuj debugowe SDF-y stref force/heater/absorber
  showConstraints = false;
  showObjects = false;
  showTriangles = true;
  showZones = false;
  // Rysowanie cząstek XPBD (kropki). Wyłącz, żeby zobaczyć sam mesh (Tris/constrainty) bez kropek.
  showParticles = true;
  showStructuralDegree = false;
  // Podświetl distance-constrainty z isBoundary (brzeg meshu kolidujący z MPM) na magenta.
  showBoundaries = false;
  // Wygląd „gry" (toy): kontur brył po brzegowych constraintach + bez kropek cząstek meshy.
  // Sandbox zostaje przy widoku debugowym (oba false).
  showOutline = false;
  hideMeshParticles = false;
  /** Kropki cząstek z wysypem (Particle.flags: PARTICLE_SPILL_*) w kolorze ich MPM zamiast koloru bryły — co
   * wyleci przy pęknięciu (sok w kartonie, woda w kuli). */
  showSpill = false;
  /** Tint uszkodzenia: ściany z narastającym damage ciemnieją i czerwienieją, zanim pękną (widać, gdzie bryła zaraz
   * się rozsypie). Sandbox go chce, gra może wyłączyć. */
  damageTint = true;
  /** Składanie płynów (metaballs) w scenie. false — splat i blur dalej się liczą, a pole gęstości
   * (fluidField) składa gra sama, np. na własnej warstwie, która zna teren. */
  compositeFluids = true;
  /** Rysuj trójkąty z flagą PARTICLE_FLAG_BEHIND_FLUID przed kompozycją MPM. */
  showBackgroundMeshes = false;
  /** To samo dla gazów (gasField). */
  compositeGases = true;
  /** Pole gęstości sypkich (grainField): splat i blur ziaren jak płynów. Domyślnie wyłączone — składanie saliny go
   * nie używa, ziarna rysują się osobno; bierze je gra (np. żeby woda nie miała dziury w miejscu zanurzonego kopca). */
  grainFieldOn = false;
  /** Pole z ostatniego render() jest aktualne (były cząstki płynów, widok domyślny). */
  private fluidFieldFresh = false;
  /** To samo dla pola sypkich (było włączone w ostatnim render()). */
  private grainFresh = false;
  /** Pole ruchu płynów (motionField). Domyślnie wyłączone. */
  motionFieldOn = false;
  private motionFresh = false;

  private currentVp = new Float32Array(16);
  /**
   * Kamera z GPU: bufor z macierzą viewProj (mat4x4<f32>, 64 bajty od `offset`, kolumnami — jak
   * mat4.ortho z wgpu-matrix: ortho(l, r, b, t, -1, 1)). render() kopiuje ją w parametry renderu na
   * początku swojej komendy, po każdym zapisie z CPU, więc kamerę może liczyć shader gry z danych,
   * które są na GPU (np. pozycja postaci) — bez odczytu na CPU i jego zmiennego opóźnienia.
   * updateCamera nadal ustawia zoom i viewport, ale jej pozycję nadpisuje źródło; canvasToWorld liczy
   * z ostatniej pozycji z CPU. null — kamera z updateCamera.
   */
  cameraSource: { buffer: GPUBuffer; offset: number } | null = null;
  /** Bufor CPU instancji setRenderables (słowa nagłówka i liczby na jednym ArrayBuffer), rośnie ×2. */
  private shapeWords = new Uint32Array(SHAPE_INSTANCE_WORDS * 256);
  private shapeFloats = new Float32Array(this.shapeWords.buffer);
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Silnik renderu zbudowany z artefaktu: pipeline'y, bind groupy i tekstury pola gęstości.
  // Bufory sceny są ADOPTOWANE z Physics — renderer i solver muszą patrzeć na te same
  // GPUBuffery, inaczej rysowalibyśmy poprzednią klatkę.
  private engine!: Sandblaster<{}>;
  private programs!: Record<RenderProgramName, AnyRenderHandle>;
  private fields!: Record<FieldTextureName, TextureResource>;
  private fieldViews!: Record<FieldTextureName, GPUTextureView>;
  /** Atlas obrazków na bryłach i prostokąty w nim (setObjectImageAtlas, setObjectImages). */
  private objectAtlas!: TextureResource;
  private objectImagesBuffer!: GPUBuffer;

  /** Cel renderu zamiast kanwy (setOffscreen) i jego widok. */
  private offscreen: GPUTexture | null = null;
  private offscreenView: GPUTextureView | null = null;

  private shapeBuffer!: GPUBuffer;
  private shapeCapacity = 0;
  private shapeCount = 0;
  private renderParamsBuffer!: GPUBuffer;
  private objectColorsBuffer!: GPUBuffer;
  private physics!: Physics;

  constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    this.context = canvas.getContext("webgpu");
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    // Preferowany format urządzenia (Android: rgba8unorm) — inny wymusza kopię przy każdej klatce. Ten sam idzie do
    // compile() jako canvasFormat celów kanwy (definition.ts), więc pipeline'y i kontekst się zgadzają.
    this.format = navigator.gpu?.getPreferredCanvasFormat?.() ?? "bgra8unorm";
    this.context.configure({
      device,
      format: this.format,
      alphaMode: "premultiplied",
    });
  }

  async init(physics: Physics) {
    this.physics = physics;

    this.engine = Sandblaster.fromArtifact(renderArtifact, {
      buffers: Object.fromEntries(
        Object.entries(ADOPTED_FROM_PHYSICS).map(([label, field]) => [
          label,
          { buffer: physics.buffers[field] },
        ]),
      ),
    });

    const result = await this.engine.compile({ device: this.device, canvasFormat: this.format });
    const failed = result.programs.filter((program) => program.status === "failed");
    if (failed.length > 0) {
      const details = failed
        .map((program) =>
          `${program.label} [${program.phase}]:\n` +
          (program.errors ?? [])
            .map((error) => `  ${error.lineNum}:${error.linePos} ${error.message}`)
            .join("\n"),
        )
        .join("\n");
      console.error("[RENDER] kompilacja nieudana:\n" + details);
      throw new Error("Renderer compilation failed:\n" + details);
    }

    this.programs = Object.fromEntries(
      RENDER_PROGRAM_NAMES.map((name) => [name, this.engine.renderProgram(name)]),
    ) as Record<RenderProgramName, AnyRenderHandle>;
    this.fields = Object.fromEntries(
      FIELD_TEXTURES.map((name) => [name, this.engine.textureResource(name)]),
    ) as Record<FieldTextureName, TextureResource>;
    this.renderParamsBuffer = this.engine.resource("renderParams").gpu;
    this.objectColorsBuffer = this.engine.resource("object_colors").gpu;
    this.objectAtlas = this.engine.textureResource("object_atlas");
    this.objectImagesBuffer = this.engine.resource("object_images").gpu;

    this.ensureShapeCapacity(1);
    this.ensureFluidTarget();
    this.updateCamera(this.cameraPos, this.cameraZoom);
  }

  /** Rozmiar celu renderu w pikselach: tekstura z setOffscreen albo kanwa. */
  get width(): number {
    return this.offscreen?.width ?? this.canvas.width;
  }
  get height(): number {
    return this.offscreen?.height ?? this.canvas.height;
  }

  /** Render do własnej tekstury width×height zamiast do kanwy; null — z powrotem na kanwę. Gra
   * składa wtedy obraz sama (`output`), np. kilka widoków i warstw na jednej kanwie: każda kanwa
   * WebGPU odświeżana w klatce to w Chromium stały koszt wystawienia jej w procesie GPU (~3 ms
   * głównego wątku, niezależnie od rozmiaru). Tekstura: format kanwy (Renderer.format), premultiplied alpha. */
  setOffscreen(size: { width: number; height: number } | null) {
    const width = size ? Math.max(1, Math.floor(size.width)) : 0;
    const height = size ? Math.max(1, Math.floor(size.height)) : 0;
    if (this.offscreen && this.offscreen.width === width && this.offscreen.height === height) return;
    this.offscreen?.destroy();
    this.offscreen = size
      ? this.device.createTexture({
          label: "renderer_offscreen",
          size: [width, height],
          format: this.format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        })
      : null;
    this.offscreenView = this.offscreen?.createView() ?? null;
  }

  /** Obraz z ostatniego render() w trybie setOffscreen (null — renderujemy na kanwę). */
  get output(): GPUTexture | null {
    return this.offscreen;
  }

  updateCamera(pos: Float32Array, zoom: number) {
    this.cameraPos.set(pos);
    this.cameraZoom = zoom;
    const aspect = this.width / this.height;
    const h = 50 / zoom;
    const w = h * aspect;
    const vp = mat4.ortho(pos[0] - w, pos[0] + w, pos[1] - h, pos[1] + h, -1, 1);
    this.currentVp.set(vp as Float32Array);
    this.viewportWidth = this.width;
    this.viewportHeight = this.height;
    this.writeRenderParams();
  }

  canvasToWorld(cx: number, cy: number): [number, number] {
    const aspect = this.width / this.height;
    const h = 50 / this.cameraZoom;
    const w = h * aspect;
    const wx = this.cameraPos[0] + (cx / this.width - 0.5) * 2 * w;
    const wy = this.cameraPos[1] + (0.5 - cy / this.height) * 2 * h;
    return [wx, wy];
  }

  /** Kolory obiektów XPBD (objectId → rgba 0..1). Nadpisuje całą tablicę 256 wpisów. */
  setObjectColors(colors: Map<number, [number, number, number, number]>) {
    const arr = new Float32Array(256 * 4); // zera = alpha 0 = shaderowy fallback
    for (const [id, rgba] of colors) {
      if (id < 0 || id >= 256) continue;
      arr.set(rgba, id * 4);
    }
    this.device.queue.writeBuffer(this.objectColorsBuffer, 0, arr);
  }

  /**
   * Atlas obrazków na bryłach: jeden obraz z bitmapami wszystkich obiektów (np. kafelki 256×256). Ładowany jako
   * premultiplied alpha — filtrowanie liniowe nie wciąga na brzeg koloru przezroczystych pikseli. Prostokąty
   * obiektów w nim podaje setObjectImages.
   */
  setObjectImageAtlas(source: ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas) {
    const width = Math.max(1, source.width);
    const height = Math.max(1, source.height);
    const gpu = this.objectAtlas.gpu;
    if (gpu.width !== width || gpu.height !== height) {
      this.objectAtlas.resize({ width, height });
      // Bind groupa ścian trzymała widok starej tekstury.
      this.engine.rebindResources();
    }
    this.device.queue.copyExternalImageToTexture(
      { source },
      { texture: this.objectAtlas.gpu, premultipliedAlpha: true },
      { width, height },
    );
  }

  /**
   * Obrazki obiektów XPBD: objectId → prostokąt w atlasie [u0, v0, u1, v1] (0..1, v w dół jak w obrazku).
   * Obiekt z prostokątem rysuje bitmapę zamiast tekstury materiału, pomnożoną przez swój kolor (setObjectColors —
   * biały: bez zmian); poza nieprzezroczystymi pikselami zostaje kolor obiektu. UV cząstek takiej bryły podaje
   * loader (Particle.flags z PARTICLE_FLAG_UV: 0..255 na cały prostokąt) — spawnMeshObject ich wtedy nie nadpisuje.
   * Dla brył oznaczonych BEHIND_FLUID drugi zestaw prostokątów rysuje detale na wierzchu płynu.
   */
  setObjectImages(
    images: ReadonlyMap<number, readonly [number, number, number, number]>,
    foreground?: ReadonlyMap<number, readonly [number, number, number, number]>,
  ) {
    const arr = new Float32Array(512 * 4);
    for (const [id, rect] of images) {
      if (id < 0 || id >= 256) continue;
      arr.set(rect, id * 4);
    }
    if (foreground) {
      for (const [id, rect] of foreground) {
        if (id < 0 || id >= 256) continue;
        arr.set(rect, (id + 256) * 4);
      }
    }
    this.device.queue.writeBuffer(this.objectImagesBuffer, 0, arr);
  }

  /** Replaces the transient, renderer-owned editor scene. Pass [] to clear it.
   * Każdy kształt to jedna instancja (SHAPE_INSTANCE_BYTES) w buforze CPU reużywanym między klatkami:
   * koło, pudełko, elipsa i odcinek linii to SDF liczone na GPU, siatka idzie trójkątami. Dawniej
   * koło było wachlarzem 96 wierzchołków składanym tutaj co klatkę. Kolejność instancji = kolejność
   * rysowania (warstwy, potem kolejność na liście). */
  setRenderables(renderables: readonly Renderable[]) {
    let words = this.shapeWords;
    let floats = this.shapeFloats;
    let n = 0;
    const W = SHAPE_INSTANCE_WORDS;
    const put = (
      header: number,
      a: number,
      b: number,
      color: number,
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      e0: number,
      e1: number,
      e2: number,
    ) => {
      if ((n + 1) * W > words.length) {
        const next = new ArrayBuffer(words.byteLength * 2);
        new Uint32Array(next).set(words);
        words = this.shapeWords = new Uint32Array(next);
        floats = this.shapeFloats = new Float32Array(next);
      }
      const o = n * W;
      words[o] = header;
      words[o + 1] = a;
      words[o + 2] = b;
      words[o + 3] = color;
      floats[o + 4] = x0;
      floats[o + 5] = y0;
      floats[o + 6] = x1;
      floats[o + 7] = y1;
      floats[o + 8] = e0;
      floats[o + 9] = e1;
      floats[o + 10] = e2;
      floats[o + 11] = 0;
      n++;
    };

    const sorted = [...renderables].sort(
      (a, b) =>
        RENDER_LAYER_ORDER[a.layer ?? "worldPreview"] -
        RENDER_LAYER_ORDER[b.layer ?? "worldPreview"],
    );
    for (const item of sorted) {
      const space: RenderSpace = item.space ?? "world";
      const at = space === "world" ? item.attach : undefined;
      const color = packColor(item.color);
      const flags = (space === "screen" ? SHAPE_SCREEN : 0) | (at?.rotate ? SHAPE_ROTATE : 0);
      const a = at ? at.a >>> 0 : NO_PARTICLE;
      const b = at ? at.b >>> 0 : NO_PARTICLE;
      if (item.kind === "mesh") {
        const vertices = item.vertices;
        const indices = item.indices;
        const count = indices ? indices.length : vertices.length;
        for (let i = 0; i + 2 < count; i += 3) {
          const p = vertices[indices ? indices[i]! : i];
          const q = vertices[indices ? indices[i + 1]! : i + 1];
          const r = vertices[indices ? indices[i + 2]! : i + 2];
          if (!p || !q || !r) continue;
          put(SHAPE_TRIANGLE | flags, a, b, color, p[0], p[1], q[0], q[1], r[0], r[1], 0);
        }
      } else if (item.kind === "line") {
        const points = item.points;
        const chain = space === "world" ? item.particles : undefined;
        const count = item.closed ? points.length : points.length - 1;
        const half = item.width * 0.5;
        for (let i = 0; i < count; i++) {
          const j = (i + 1) % points.length;
          const p = points[i]!;
          const q = points[j]!;
          if (chain) {
            const pa = chain[i] ?? -1;
            const pb = chain[j] ?? -1;
            put(SHAPE_SEGMENT | SHAPE_CHAIN | flags, pa >= 0 ? pa : NO_PARTICLE, pb >= 0 ? pb : NO_PARTICLE, color, p[0], p[1], q[0], q[1], half, 0, 0);
          } else {
            put(SHAPE_SEGMENT | flags, a, b, color, p[0], p[1], q[0], q[1], half, 0, 0);
          }
        }
      } else {
        const shape = item.shape === "circle" ? SHAPE_CIRCLE : item.shape === "ellipse" ? SHAPE_ELLIPSE : SHAPE_BOX;
        put(shape | flags, a, b, color, item.position[0], item.position[1], 0, 0, item.size[0], item.size[1], item.rotation ?? 0);
      }
    }

    this.shapeCount = n;
    if (n === 0) return;
    this.ensureShapeCapacity(n);
    this.device.queue.writeBuffer(this.shapeBuffer, 0, words, 0, n * W);
  }

  private ensureShapeCapacity(count: number) {
    if (count <= this.shapeCapacity) return;
    const capacity = Math.max(64, 2 ** Math.ceil(Math.log2(count)));
    this.shapeBuffer?.destroy();
    this.shapeBuffer = this.device.createBuffer({
      label: "renderer_shapes",
      size: capacity * SHAPE_INSTANCE_BYTES,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.shapeCapacity = capacity;
  }

  setOverlay(mode: number, minVal = 0, maxVal = 100) {
    this.overlayMode = mode;
    this.minOverlayVal = minVal;
    this.maxOverlayVal = maxVal;
    this.writeRenderParams();
  }

  setDebugFlags(opts: {
    showConstraints?: boolean;
    showObjects?: boolean;
    showTriangles?: boolean;
    showZones?: boolean;
    showParticles?: boolean;
    showStructuralDegree?: boolean;
    showBoundaries?: boolean;
    showOutline?: boolean;
    hideMeshParticles?: boolean;
    showSpill?: boolean;
    damageTint?: boolean;
  }) {
    if (opts.showConstraints !== undefined) this.showConstraints = opts.showConstraints;
    if (opts.showObjects !== undefined) this.showObjects = opts.showObjects;
    if (opts.showTriangles !== undefined) this.showTriangles = opts.showTriangles;
    if (opts.showZones !== undefined) this.showZones = opts.showZones;
    if (opts.showParticles !== undefined) this.showParticles = opts.showParticles;
    if (opts.showStructuralDegree !== undefined)
      this.showStructuralDegree = opts.showStructuralDegree;
    if (opts.showBoundaries !== undefined) this.showBoundaries = opts.showBoundaries;
    if (opts.showOutline !== undefined) this.showOutline = opts.showOutline;
    if (opts.hideMeshParticles !== undefined) this.hideMeshParticles = opts.hideMeshParticles;
    if (opts.showSpill !== undefined) this.showSpill = opts.showSpill;
    if (opts.damageTint !== undefined) this.damageTint = opts.damageTint;
    this.writeRenderParams();
  }

  private writeRenderParams() {
    // Offsety z wygenerowanego codeca, nie liczone ręcznie: autoSort przestawia pola
    // (viewport wylądował przed overlayMode) i ręczna wersja rozjechałaby się po cichu.
    const buf = new ArrayBuffer(S.SIZEOF_RenderParams);
    S.serializeRenderParams(
      {
        viewProj: [
          [this.currentVp[0]!, this.currentVp[1]!, this.currentVp[2]!, this.currentVp[3]!],
          [this.currentVp[4]!, this.currentVp[5]!, this.currentVp[6]!, this.currentVp[7]!],
          [this.currentVp[8]!, this.currentVp[9]!, this.currentVp[10]!, this.currentVp[11]!],
          [this.currentVp[12]!, this.currentVp[13]!, this.currentVp[14]!, this.currentVp[15]!],
        ],
        viewport: [this.width, this.height],
        overlayMode: this.overlayMode,
        minVal: this.minOverlayVal,
        maxVal: this.maxOverlayVal,
        debugFlags:
          (this.showConstraints ? 1 : 0) |
          (this.showObjects ? 2 : 0) |
          (this.showTriangles ? 4 : 0) |
          (this.showStructuralDegree ? 8 : 0) |
          (this.showBoundaries ? 16 : 0) |
          (this.hideMeshParticles ? 32 : 0) |
          (this.grainFieldOn ? 64 : 0) |
          (this.motionFieldOn ? 128 : 0) |
          (this.showSpill ? 256 : 0) |
          (this.damageTint ? 0 : 512),
      } as S.RenderParams,
      new DataView(buf),
      0,
    );
    this.device.queue.writeBuffer(this.renderParamsBuffer, 0, buf);
  }

  // Half-res cele splatu i blura; przetwarzane gdy canvas zmieni rozmiar. Artefakt tworzy
  // je w rozmiarze 1×1 (rozdzielczość to fakt runtime'owy), więc pierwszy resize jest
  // obowiązkowy — stąd wywołanie w init().
  private ensureFluidTarget() {
    const width = Math.max(1, this.width >> 1);
    const height = Math.max(1, this.height >> 1);
    const current = this.fields.fluidSplat.gpu;
    if (this.fieldViews && current.width === width && current.height === height) return;
    for (const name of FIELD_TEXTURES) this.fields[name].resize({ width, height });
    // Bind groupy trzymały widoki starych tekstur — bez tego programy pełnoekranowe
    // samplowałyby zniszczone zasoby.
    this.engine.rebindResources();
    this.fieldViews = Object.fromEntries(
      FIELD_TEXTURES.map((name) => [name, this.fields[name].createView()]),
    ) as Record<FieldTextureName, GPUTextureView>;
  }

  /** Rozmyte pole gęstości płynów z ostatniego render() (połowa rozdzielczości kanwy, rgba16float:
   * rgb = kolor·waga, a = suma wag; próg izolinii płynu ≈ 0.55) albo null, gdy płynów nie było.
   * Tekstura zmienia się przy zmianie rozmiaru kanwy — trzymaj bind groupy po obiekcie. */
  get fluidField(): GPUTexture | null {
    return this.fluidFieldFresh ? this.fields.fluidBlur.gpu : null;
  }

  /** Rozmyte pole gęstości gazów, jak fluidField (kernel szerszy, blur rozstrzelony; para z wagą). */
  get gasField(): GPUTexture | null {
    return this.fluidFieldFresh ? this.fields.gasBlur.gpu : null;
  }

  /** Rozmyte pole gęstości sypkich (żwir, sól, drzazgi), jak fluidField: rgb = kolor·waga, a = suma wag w tej samej
   * skali co płyny (pełny kopiec ≈ pełna woda). null bez grainFieldOn. */
  get grainField(): GPUTexture | null {
    return this.grainFresh ? this.fields.grainBlur.gpu : null;
  }

  /** Rozmyte pole ruchu płynów (rgba16float, ta sama siatka co fluidField): rg = prędkość·w, b = |prędkość|·w,
   * a = suma wag. Średnia prędkość = rg/a (wu/s), średnia szybkość = b/a. null bez motionFieldOn. */
  get motionField(): GPUTexture | null {
    return this.motionFresh ? this.fields.motionBlur.gpu : null;
  }

  /** Włącza pole ruchu płynów (motionField) od najbliższego render(). */
  setMotionField(on: boolean) {
    if (this.motionFieldOn === on) return;
    this.motionFieldOn = on;
    this.writeRenderParams();
  }

  /** Włącza pole gęstości sypkich (grainField) od najbliższego render(). */
  setGrainField(on: boolean) {
    if (this.grainFieldOn === on) return;
    this.grainFieldOn = on;
    this.writeRenderParams();
  }

  render() {
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    if (this.viewportWidth !== this.width || this.viewportHeight !== this.height) {
      this.updateCamera(this.cameraPos, this.cameraZoom);
    }
    // Płyny MPM przez metaballs tylko w widoku domyślnym — overlaye pokazują surowe cząstki.
    const wantFluid = this.overlayMode === 0 && this.physics.mpmParticleCount > 0;
    if (wantFluid) this.ensureFluidTarget();
    this.fluidFieldFresh = wantFluid;
    const wantGrain = wantFluid && this.grainFieldOn;
    this.grainFresh = wantGrain;
    const wantMotion = wantFluid && this.motionFieldOn;
    this.motionFresh = wantMotion;
    const view = this.offscreenView ?? this.context.getCurrentTexture().createView();
    const clear = THEME_CLEAR_COLORS[this.theme] || THEME_CLEAR_COLORS.dark;

    this.engine.submit((encoder) => {
      if (this.cameraSource) {
        encoder.gpu.copyBufferToBuffer(this.cameraSource.buffer, this.cameraSource.offset, this.renderParamsBuffer, viewProjOffset(), 64);
      }
      if (wantFluid) {
        const clearAttachment = (target: GPUTextureView): GPURenderPassColorAttachment => ({
          view: target,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        });
        encoder.render(
          {
            label: "mpm_splat",
            colorAttachments: [
              clearAttachment(this.fieldViews.fluidSplat),
              clearAttachment(this.fieldViews.gasSplat),
              clearAttachment(this.fieldViews.grainSplat),
              clearAttachment(this.fieldViews.motionSplat),
            ],
          },
          (pass) => {
            pass.setPipeline(this.programs.mpmSplat);
            pass.draw(6, this.physics.mpmParticleCount, 0, 0);
          },
        );
        const blur = (program: AnyRenderHandle, target: GPUTextureView) => {
          encoder.render(
            { colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store" }] },
            (pass) => {
              pass.setPipeline(program);
              pass.draw(3, 1, 0, 0);
            },
          );
        };
        blur(this.programs.fluidBlur, this.fieldViews.fluidBlur);
        blur(this.programs.gasBlur, this.fieldViews.gasBlur);
        if (wantGrain) blur(this.programs.grainBlur, this.fieldViews.grainBlur);
        if (wantMotion) blur(this.programs.motionBlur, this.fieldViews.motionBlur);
      }

      encoder.render(
        {
          label: "scene",
          colorAttachments: [{ view, clearValue: clear, loadOp: "clear", storeOp: "store" }],
        },
        (pass) => {
          if (this.showZones && this.physics.zoneCount > 0) {
            pass.setPipeline(this.programs.forceZones);
            pass.draw(6, S.SIMULATION_FORCES_LEN, 0, 0);
            pass.setPipeline(this.programs.heaterZones);
            pass.draw(6, S.SIMULATION_HEATERS_LEN, 0, 0);
            pass.setPipeline(this.programs.absorberZones);
            pass.draw(6, S.SIMULATION_ABSORBERS_LEN, 0, 0);
          }
          if (this.showBackgroundMeshes && this.showTriangles && this.physics.meshFaceCount > 0) {
            pass.setPipeline(this.programs.meshBehindFluid);
            pass.draw(this.physics.meshFaceCount * 3, 1, 0, 0);
          }
          // Gaz pierwszy, chmura jest za taflą płynu. Zwykłe obiekty XPBD idą nad płynem.
          if (wantFluid) {
            if (this.compositeGases) {
              pass.setPipeline(this.programs.gasComposite);
              pass.draw(3, 1, 0, 0);
            }
            if (this.compositeFluids) {
              pass.setPipeline(this.programs.fluidComposite);
              pass.draw(3, 1, 0, 0);
            }
          }
          // Filled meshe pod constraintami i particlami. mesh_faces jest kanoniczną,
          // przepisywaną na GPU topologią renderu; area constraints należą wyłącznie do
          // solvera i nie sterują widocznością trójkątów.
          if (this.showTriangles && this.physics.meshFaceCount > 0) {
            pass.setPipeline(this.programs.meshTriangles);
            pass.draw(this.physics.meshFaceCount * 3, 1, 0, 0);
          }
          // Kontur na wierzchu wypełnienia: pół grubości na zewnątrz, pół na rancie.
          if (this.showOutline && this.physics.constraintCount > 0) {
            pass.setPipeline(this.programs.outline);
            pass.draw(6, this.physics.constraintCount, 0, 0);
          }
          if ((this.showConstraints || this.showBoundaries) && this.physics.constraintCount > 0) {
            // 3 line-list segmenty na instancję: area pokazuje AB/BC/CA, bending AB/BC,
            // distance wykorzystuje pierwszy segment, a resztę vertexów odrzuca shader.
            pass.setPipeline(this.programs.constraints);
            pass.draw(6, this.physics.constraintCount, 0, 0);
          }
          if (this.showParticles) {
            pass.setPipeline(this.programs.particles);
            pass.draw(6, this.physics.particleCount, 0, 0);
          }
          if (this.physics.mpmParticleCount > 0) {
            pass.setPipeline(this.programs.mpmParticles);
            pass.draw(6, this.physics.mpmParticleCount, 0, 0);
          }
          if (this.shapeCount > 0) {
            pass.setPipeline(this.programs.shapes);
            pass.setVertexBuffer(0, this.shapeBuffer);
            pass.draw(6, this.shapeCount);
          }
        },
      );
    });
  }
}

/** Offset viewProj w RenderParams — z próbnej serializacji kodeka (autoSort przestawia pola). */
let viewProjOffsetCache = -1;
function viewProjOffset(): number {
  if (viewProjOffsetCache >= 0) return viewProjOffsetCache;
  const SENTINEL = 0x5eedf0c5;
  const buf = new ArrayBuffer(S.SIZEOF_RenderParams);
  const probe = new Float32Array(1);
  new Uint32Array(probe.buffer)[0] = SENTINEL;
  const m = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  m[0]![0] = probe[0]!;
  S.serializeRenderParams(
    { viewProj: m, viewport: [0, 0], overlayMode: 0, minVal: 0, maxVal: 0, debugFlags: 0 } as S.RenderParams,
    new DataView(buf),
    0,
  );
  const words = new Uint32Array(buf);
  const at = words.indexOf(SENTINEL);
  if (at < 0) throw new Error("RenderParams.viewProj offset not found");
  viewProjOffsetCache = at * 4;
  return viewProjOffsetCache;
}
