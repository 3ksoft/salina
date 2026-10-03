import { mat4 } from "wgpu-matrix";
import type { Physics } from "../../../engine/src/physics/Physics";
import { Sandblaster, type AnyRenderHandle, type TextureResource } from "@sandblaster/core";
import * as S from "../../../engine/src/util";
import { renderArtifact } from "../render.artifact.generated";
import {
  ADOPTED_FROM_PHYSICS,
  CANVAS_FORMAT,
  EDITOR_VERTEX_BYTES,
  EDITOR_VERTEX_FLOATS,
  FIELD_TEXTURES,
  RENDER_PROGRAM_NAMES,
  type FieldTextureName,
  type RenderProgramName,
} from "../render.layout";
import {
  RENDER_LAYER_ORDER,
  type Renderable,
  type RenderSpace,
  type Rgba,
  type Vec2,
} from "./Renderable";

export type { Renderable, RenderAttach, RenderLayer, RenderSpace } from "./Renderable";

/** Wierzchołek renderable bez przypięcia do cząstek (a < 0). */
const NO_ATTACH = [-1, -1, 0] as const;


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

  private currentVp = new Float32Array(16);
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Silnik renderu zbudowany z artefaktu: pipeline'y, bind groupy i tekstury pola gęstości.
  // Bufory sceny są ADOPTOWANE z Physics — renderer i solver muszą patrzeć na te same
  // GPUBuffery, inaczej rysowalibyśmy poprzednią klatkę.
  private engine!: Sandblaster<{}>;
  private programs!: Record<RenderProgramName, AnyRenderHandle>;
  private fields!: Record<FieldTextureName, TextureResource>;
  private fieldViews!: Record<FieldTextureName, GPUTextureView>;

  private editorVertexBuffer!: GPUBuffer;
  private editorVertexCapacity = 0;
  private editorVertexCount = 0;
  private renderParamsBuffer!: GPUBuffer;
  private objectColorsBuffer!: GPUBuffer;
  private physics!: Physics;

  constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    this.context = canvas.getContext("webgpu");
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    // Format bierzemy z artefaktu, nie z getPreferredCanvasFormat(): stan pipeline'u jest
    // zlinkowany na buildzie, a preferowany format to wyłącznie podpowiedź wydajnościowa —
    // bgra8unorm musi wspierać każdy kontekst canvasu wg specyfikacji.
    this.format = CANVAS_FORMAT;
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

    const result = await this.engine.compile({ device: this.device });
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

    this.ensureEditorVertexCapacity(1);
    this.ensureFluidTarget();
    this.updateCamera(this.cameraPos, this.cameraZoom);
  }

  updateCamera(pos: Float32Array, zoom: number) {
    this.cameraPos.set(pos);
    this.cameraZoom = zoom;
    const aspect = this.canvas.width / this.canvas.height;
    const h = 50 / zoom;
    const w = h * aspect;
    const vp = mat4.ortho(pos[0] - w, pos[0] + w, pos[1] - h, pos[1] + h, -1, 1);
    this.currentVp.set(vp as Float32Array);
    this.viewportWidth = this.canvas.width;
    this.viewportHeight = this.canvas.height;
    this.writeRenderParams();
  }

  canvasToWorld(cx: number, cy: number): [number, number] {
    const aspect = this.canvas.width / this.canvas.height;
    const h = 50 / this.cameraZoom;
    const w = h * aspect;
    const wx = this.cameraPos[0] + (cx / this.canvas.width - 0.5) * 2 * w;
    const wy = this.cameraPos[1] + (0.5 - cy / this.canvas.height) * 2 * h;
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

  /** Replaces the transient, renderer-owned editor scene. Pass [] to clear it. */
  setRenderables(renderables: readonly Renderable[]) {
    const floats: number[] = [];
    let attach: readonly [number, number, number] = NO_ATTACH;
    const push = (position: Vec2, color: Rgba, space: RenderSpace) => {
      floats.push(position[0], position[1], ...color, space === "screen" ? 1 : 0, ...attach);
    };
    const triangle = (a: Vec2, b: Vec2, c: Vec2, color: Rgba, space: RenderSpace) => {
      push(a, color, space);
      push(b, color, space);
      push(c, color, space);
    };

    const sorted = [...renderables].sort(
      (a, b) =>
        RENDER_LAYER_ORDER[a.layer ?? "worldPreview"] -
        RENDER_LAYER_ORDER[b.layer ?? "worldPreview"],
    );
    for (const item of sorted) {
      const space = item.space ?? "world";
      const at = space === "world" ? item.attach : undefined;
      attach = at ? [at.a, at.b, at.rotate ? 1 : 0] : NO_ATTACH;
      if (item.kind === "mesh") {
        const indices = item.indices ?? item.vertices.map((_, i) => i);
        for (let i = 0; i + 2 < indices.length; i += 3) {
          const a = item.vertices[indices[i]!];
          const b = item.vertices[indices[i + 1]!];
          const c = item.vertices[indices[i + 2]!];
          if (a && b && c) triangle(a, b, c, item.color, space);
        }
      } else if (item.kind === "line") {
        const count = item.closed ? item.points.length : item.points.length - 1;
        for (let i = 0; i < count; i++) {
          const a = item.points[i]!;
          const b = item.points[(i + 1) % item.points.length]!;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const length = Math.hypot(dx, dy);
          if (length === 0) continue;
          const nx = (-dy / length) * item.width * 0.5;
          const ny = (dx / length) * item.width * 0.5;
          const a0: Vec2 = [a[0] - nx, a[1] - ny];
          const a1: Vec2 = [a[0] + nx, a[1] + ny];
          const b0: Vec2 = [b[0] - nx, b[1] - ny];
          const b1: Vec2 = [b[0] + nx, b[1] + ny];
          triangle(a0, b0, a1, item.color, space);
          triangle(a1, b0, b1, item.color, space);
        }
      } else if (item.shape === "circle") {
        const segments = 32;
        for (let i = 0; i < segments; i++) {
          const a = (i / segments) * Math.PI * 2;
          const b = ((i + 1) / segments) * Math.PI * 2;
          triangle(
            item.position,
            [
              item.position[0] + Math.cos(a) * item.size[0],
              item.position[1] + Math.sin(a) * item.size[0],
            ],
            [
              item.position[0] + Math.cos(b) * item.size[0],
              item.position[1] + Math.sin(b) * item.size[0],
            ],
            item.color,
            space,
          );
        }
      } else {
        const c = Math.cos(item.rotation ?? 0);
        const s = Math.sin(item.rotation ?? 0);
        const corner = (x: number, y: number): Vec2 => [
          item.position[0] + x * c - y * s,
          item.position[1] + x * s + y * c,
        ];
        const a = corner(-item.size[0], -item.size[1]);
        const b = corner(item.size[0], -item.size[1]);
        const c0 = corner(item.size[0], item.size[1]);
        const d = corner(-item.size[0], item.size[1]);
        triangle(a, b, d, item.color, space);
        triangle(d, b, c0, item.color, space);
      }
    }

    this.editorVertexCount = floats.length / EDITOR_VERTEX_FLOATS;
    if (this.editorVertexCount === 0) return;
    this.ensureEditorVertexCapacity(this.editorVertexCount);
    this.device.queue.writeBuffer(this.editorVertexBuffer, 0, new Float32Array(floats));
  }

  private ensureEditorVertexCapacity(vertexCount: number) {
    if (vertexCount <= this.editorVertexCapacity) return;
    const capacity = Math.max(64, 2 ** Math.ceil(Math.log2(vertexCount)));
    this.editorVertexBuffer?.destroy();
    this.editorVertexBuffer = this.device.createBuffer({
      label: "renderer_editor_vertices",
      size: capacity * EDITOR_VERTEX_BYTES,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.editorVertexCapacity = capacity;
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
        viewport: [this.canvas.width, this.canvas.height],
        overlayMode: this.overlayMode,
        minVal: this.minOverlayVal,
        maxVal: this.maxOverlayVal,
        debugFlags:
          (this.showConstraints ? 1 : 0) |
          (this.showObjects ? 2 : 0) |
          (this.showTriangles ? 4 : 0) |
          (this.showStructuralDegree ? 8 : 0) |
          (this.showBoundaries ? 16 : 0) |
          (this.hideMeshParticles ? 32 : 0),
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
    const width = Math.max(1, this.canvas.width >> 1);
    const height = Math.max(1, this.canvas.height >> 1);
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

  render() {
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    if (this.viewportWidth !== this.canvas.width || this.viewportHeight !== this.canvas.height) {
      this.updateCamera(this.cameraPos, this.cameraZoom);
    }
    // Płyny MPM przez metaballs tylko w widoku domyślnym — overlaye pokazują surowe cząstki.
    const wantFluid = this.overlayMode === 0 && this.physics.mpmParticleCount > 0;
    if (wantFluid) this.ensureFluidTarget();
    const view = this.context.getCurrentTexture().createView();
    const clear = THEME_CLEAR_COLORS[this.theme] || THEME_CLEAR_COLORS.dark;

    this.engine.submit((encoder) => {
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
          // Composite gazów i płynów pod obiektami XPBD (mesh/constrainty/cząstki rysują
          // się na wierzchu). Gaz pierwszy — chmura jest ZA taflą płynu.
          if (wantFluid) {
            pass.setPipeline(this.programs.gasComposite);
            pass.draw(3, 1, 0, 0);
            pass.setPipeline(this.programs.fluidComposite);
            pass.draw(3, 1, 0, 0);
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
          if (this.editorVertexCount > 0) {
            pass.setPipeline(this.programs.editor);
            pass.setVertexBuffer(0, this.editorVertexBuffer);
            pass.draw(this.editorVertexCount);
          }
        },
      );
    });
  }
}
