import { mat4 } from "wgpu-matrix";
import type { Physics } from "../../../engine/src/physics/Physics";
import { renderer as renderShaderCode } from "../shaders/renderer";
import {
  RENDER_LAYER_ORDER,
  type Renderable,
  type RenderSpace,
  type Rgba,
  type Vec2,
} from "./Renderable";

export type { Renderable, RenderLayer, RenderSpace } from "./Renderable";

const EDITOR_VERTEX_FLOATS = 8;
const EDITOR_VERTEX_BYTES = EDITOR_VERTEX_FLOATS * 4;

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

  private currentVp = new Float32Array(16);
  private viewportWidth = 0;
  private viewportHeight = 0;
  private vpBuffer!: GPUBuffer;
  private particlesPipeline!: GPURenderPipeline;
  private mpmParticlesPipeline!: GPURenderPipeline;
  // Płyny i gazy MPM: splat gęstości (MRT: fluid+gas) do half-res RGBA16F → tent-blur
  // (gazy szerszy) → fullscreen composite (płyny: próg/kontur; gazy: miękka chmura pod
  // płynami). Tekstury odtwarzane leniwie przy zmianie rozmiaru canvasa.
  private mpmSplatPipeline!: GPURenderPipeline;
  private fluidBlurPipeline!: GPURenderPipeline;
  private gasBlurPipeline!: GPURenderPipeline;
  private fluidCompositePipeline!: GPURenderPipeline;
  private gasCompositePipeline!: GPURenderPipeline;
  private fluidTexBGL!: GPUBindGroupLayout;
  private fluidSplatSampleBindGroup!: GPUBindGroup; // sampluje splat fluid (dla blura)
  private gasSplatSampleBindGroup!: GPUBindGroup; // sampluje splat gas (dla blura)
  private fluidBlurSampleBindGroup!: GPUBindGroup; // sampluje blur fluid (dla composite)
  private gasBlurSampleBindGroup!: GPUBindGroup; // sampluje blur gas (dla composite)
  private fluidSampler!: GPUSampler;
  private fluidSplatTexture: GPUTexture | null = null;
  private fluidSplatView!: GPUTextureView;
  private fluidBlurTexture: GPUTexture | null = null;
  private fluidBlurView!: GPUTextureView;
  private gasSplatTexture: GPUTexture | null = null;
  private gasSplatView!: GPUTextureView;
  private gasBlurTexture: GPUTexture | null = null;
  private gasBlurView!: GPUTextureView;
  private forceZonesPipeline!: GPURenderPipeline;
  private heaterZonesPipeline!: GPURenderPipeline;
  private absorberZonesPipeline!: GPURenderPipeline;
  private constraintsPipeline!: GPURenderPipeline;
  private meshTrianglesPipeline!: GPURenderPipeline;
  private editorPipeline!: GPURenderPipeline;
  private editorVertexBuffer!: GPUBuffer;
  private editorVertexCapacity = 0;
  private editorVertexCount = 0;
  private bindGroup!: GPUBindGroup;
  // Kolory obiektów XPBD 1:1 z excalidraw, indeksowane objectId (256 × vec4f). Alpha 0 = brak
  // wpisu → shaderowy fallback neutralny. Wypełniane przez setObjectColors po loadzie sceny.
  private objectColorsBuffer!: GPUBuffer;
  private physics!: Physics;

  constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    this.context = canvas.getContext("webgpu");
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({
      device,
      format: this.format,
      alphaMode: "premultiplied",
    });
  }

  async init(physics: Physics) {
    this.physics = physics;

    this.vpBuffer = this.device.createBuffer({
      label: "renderer_vp",
      size: 96,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.objectColorsBuffer = this.device.createBuffer({
      label: "renderer_object_colors",
      size: 256 * 16, // 256 obiektów × vec4<f32>; zainicjowane zerami (alpha 0 = fallback)
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    // Prepend auto-generated structs and codec functions shared with physics shaders.
    // — single source of truth for binary layout, shared with physics shader.
    const mod = this.device.createShaderModule({
      code: renderShaderCode,
    });
    const compilation = await mod.getCompilationInfo();
    const shaderErrors = compilation.messages.filter((message) => message.type === "error");
    if (shaderErrors.length > 0) {
      const details = shaderErrors
        .map((message) => `${message.lineNum}:${message.linePos} ${message.message}`)
        .join("\n");
      console.error("[RENDER] WGSL compilation failed:\n" + details);
      throw new Error("Renderer WGSL compilation failed:\n" + details);
    }
    const bgl = this.device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          // Simulation is shared with compute pipelines, so the renderer reads it as storage.
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 7,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" },
        },
      ],
    });
    this.bindGroup = this.device.createBindGroup({
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: physics.buffers.particlesBuffer } },
        { binding: 1, resource: { buffer: this.vpBuffer } },
        { binding: 2, resource: { buffer: physics.buffers.simulationBuffer } },
        { binding: 3, resource: { buffer: physics.buffers.constraintsBuffer } },
        { binding: 4, resource: { buffer: physics.buffers.mpmParticlesBuffer } },
        { binding: 5, resource: { buffer: this.objectColorsBuffer } },
        { binding: 6, resource: { buffer: physics.buffers.meshFacesBuffer } },
        {
          binding: 7,
          resource: {
            buffer: physics.buffers.structuralDegreeSnapshotBuffer,
          },
        },
      ],
    });

    const layout = this.device.createPipelineLayout({
      bindGroupLayouts: [bgl],
    });
    const targets: GPUColorTargetState[] = [
      {
        format: this.format,
        blend: {
          color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
          alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
        },
      },
    ];
    this.particlesPipeline = this.device.createRenderPipeline({
      label: "pipeline_particles",
      layout,
      vertex: { module: mod, entryPoint: "vs_particle" },
      fragment: { module: mod, entryPoint: "fs_particle", targets },
      primitive: { topology: "triangle-list" },
    });
    this.forceZonesPipeline = this.device.createRenderPipeline({
      label: "pipeline_force_zones",
      layout,
      vertex: { module: mod, entryPoint: "vs_force_zone" },
      fragment: { module: mod, entryPoint: "fs_zone", targets },
      primitive: { topology: "triangle-list" },
    });
    this.heaterZonesPipeline = this.device.createRenderPipeline({
      label: "pipeline_heater_zones",
      layout,
      vertex: { module: mod, entryPoint: "vs_heater_zone" },
      fragment: { module: mod, entryPoint: "fs_zone", targets },
      primitive: { topology: "triangle-list" },
    });
    this.absorberZonesPipeline = this.device.createRenderPipeline({
      label: "pipeline_absorber_zones",
      layout,
      vertex: { module: mod, entryPoint: "vs_absorber_zone" },
      fragment: { module: mod, entryPoint: "fs_zone", targets },
      primitive: { topology: "triangle-list" },
    });
    this.constraintsPipeline = this.device.createRenderPipeline({
      label: "pipeline_constraints",
      layout,
      vertex: { module: mod, entryPoint: "vs_constraint" },
      fragment: { module: mod, entryPoint: "fs_constraint", targets },
      primitive: { topology: "line-list" },
    });
    this.mpmParticlesPipeline = this.device.createRenderPipeline({
      label: "pipeline_mpm_particles",
      layout,
      vertex: { module: mod, entryPoint: "vs_mpm_particle" },
      fragment: { module: mod, entryPoint: "fs_mpm_particle", targets },
      primitive: { topology: "triangle-list" },
    });
    this.meshTrianglesPipeline = this.device.createRenderPipeline({
      label: "pipeline_mesh_triangles",
      layout,
      vertex: { module: mod, entryPoint: "vs_mesh_triangle" },
      fragment: { module: mod, entryPoint: "fs_mesh_triangle", targets },
      primitive: { topology: "triangle-list" },
    });
    this.editorPipeline = this.device.createRenderPipeline({
      label: "pipeline_editor_renderables",
      layout,
      vertex: {
        module: mod,
        entryPoint: "vs_editor",
        buffers: [
          {
            arrayStride: EDITOR_VERTEX_BYTES,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x2" },
              { shaderLocation: 1, offset: 8, format: "float32x4" },
              { shaderLocation: 2, offset: 24, format: "float32" },
            ],
          },
        ],
      },
      fragment: { module: mod, entryPoint: "fs_editor", targets },
      primitive: { topology: "triangle-list" },
    });
    this.ensureEditorVertexCapacity(1);

    this.fluidSampler = this.device.createSampler({
      label: "renderer_fluid_sampler",
      magFilter: "linear",
      minFilter: "linear",
    });
    this.fluidTexBGL = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    // Addytywna akumulacja ważonego koloru (rgb = kolor·w) i gęstości (a = Σw).
    const splatTarget: GPUColorTargetState = {
      format: "rgba16float",
      blend: {
        color: { srcFactor: "one", dstFactor: "one" },
        alpha: { srcFactor: "one", dstFactor: "one" },
      },
    };
    this.mpmSplatPipeline = this.device.createRenderPipeline({
      label: "pipeline_mpm_splat",
      layout,
      vertex: { module: mod, entryPoint: "vs_mpm_splat" },
      fragment: {
        module: mod,
        entryPoint: "fs_mpm_splat",
        // MRT: target 0 = pole gęstości płynów, target 1 = gazów.
        targets: [splatTarget, splatTarget],
      },
      primitive: { topology: "triangle-list" },
    });
    const fluidTexLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [bgl, this.fluidTexBGL],
    });
    const fullscreenPipeline = (label: string, entryPoint: string, t: GPUColorTargetState[]) =>
      this.device.createRenderPipeline({
        label,
        layout: fluidTexLayout,
        vertex: { module: mod, entryPoint: "vs_fullscreen" },
        fragment: { module: mod, entryPoint, targets: t },
        primitive: { topology: "triangle-list" },
      });
    this.fluidBlurPipeline = fullscreenPipeline("pipeline_fluid_blur", "fs_fluid_blur", [
      { format: "rgba16float" },
    ]);
    this.gasBlurPipeline = fullscreenPipeline("pipeline_gas_blur", "fs_gas_blur", [
      { format: "rgba16float" },
    ]);
    this.fluidCompositePipeline = fullscreenPipeline(
      "pipeline_fluid_composite",
      "fs_fluid_composite",
      targets,
    );
    this.gasCompositePipeline = fullscreenPipeline(
      "pipeline_gas_composite",
      "fs_gas_composite",
      targets,
    );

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
    const push = (position: Vec2, color: Rgba, space: RenderSpace) => {
      floats.push(position[0], position[1], ...color, space === "screen" ? 1 : 0, 0);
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
  }) {
    if (opts.showConstraints !== undefined) this.showConstraints = opts.showConstraints;
    if (opts.showObjects !== undefined) this.showObjects = opts.showObjects;
    if (opts.showTriangles !== undefined) this.showTriangles = opts.showTriangles;
    if (opts.showZones !== undefined) this.showZones = opts.showZones;
    if (opts.showParticles !== undefined) this.showParticles = opts.showParticles;
    if (opts.showStructuralDegree !== undefined)
      this.showStructuralDegree = opts.showStructuralDegree;
    if (opts.showBoundaries !== undefined) this.showBoundaries = opts.showBoundaries;
    this.writeRenderParams();
  }

  private writeRenderParams() {
    const buf = new ArrayBuffer(96);
    new Float32Array(buf, 0, 16).set(this.currentVp);
    new Uint32Array(buf, 64, 1)[0] = this.overlayMode;
    new Float32Array(buf, 68, 1)[0] = this.minOverlayVal;
    new Float32Array(buf, 72, 1)[0] = this.maxOverlayVal;
    const debugFlags =
      (this.showConstraints ? 1 : 0) |
      (this.showObjects ? 2 : 0) |
      (this.showTriangles ? 4 : 0) |
      (this.showStructuralDegree ? 8 : 0) |
      (this.showBoundaries ? 16 : 0);
    new Uint32Array(buf, 76, 1)[0] = debugFlags;
    new Float32Array(buf, 80, 2).set([this.canvas.width, this.canvas.height]);
    this.device.queue.writeBuffer(this.vpBuffer, 0, buf);
  }

  // Half-res targety splatu i blura płynów; odtwarzane gdy canvas zmieni rozmiar.
  private ensureFluidTarget() {
    const w = Math.max(1, this.canvas.width >> 1);
    const h = Math.max(1, this.canvas.height >> 1);
    if (
      this.fluidSplatTexture &&
      this.fluidSplatTexture.width === w &&
      this.fluidSplatTexture.height === h
    )
      return;
    const make = (label: string) =>
      this.device.createTexture({
        label,
        size: { width: w, height: h },
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
    this.fluidSplatTexture?.destroy();
    this.fluidBlurTexture?.destroy();
    this.gasSplatTexture?.destroy();
    this.gasBlurTexture?.destroy();
    this.fluidSplatTexture = make("renderer_fluid_splat");
    this.fluidBlurTexture = make("renderer_fluid_blur");
    this.gasSplatTexture = make("renderer_gas_splat");
    this.gasBlurTexture = make("renderer_gas_blur");
    this.fluidSplatView = this.fluidSplatTexture.createView();
    this.fluidBlurView = this.fluidBlurTexture.createView();
    this.gasSplatView = this.gasSplatTexture.createView();
    this.gasBlurView = this.gasBlurTexture.createView();
    const sampleGroup = (view: GPUTextureView) =>
      this.device.createBindGroup({
        layout: this.fluidTexBGL,
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: this.fluidSampler },
        ],
      });
    this.fluidSplatSampleBindGroup = sampleGroup(this.fluidSplatView);
    this.fluidBlurSampleBindGroup = sampleGroup(this.fluidBlurView);
    this.gasSplatSampleBindGroup = sampleGroup(this.gasSplatView);
    this.gasBlurSampleBindGroup = sampleGroup(this.gasBlurView);
  }

  render() {
    if (!this.context)
      throw new Error("Could not get wbgpu context. Does your browser support WebGPU?");
    if (this.viewportWidth !== this.canvas.width || this.viewportHeight !== this.canvas.height) {
      this.updateCamera(this.cameraPos, this.cameraZoom);
    }
    const enc = this.device.createCommandEncoder();
    // Płyny MPM przez metaballs tylko w widoku domyślnym — overlaye pokazują surowe cząstki.
    const wantFluid = this.overlayMode === 0 && this.physics.mpmParticleCount > 0;
    if (wantFluid) {
      this.ensureFluidTarget();
      const clearAttachment = (view: GPUTextureView): GPURenderPassColorAttachment => ({
        view,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: "clear",
        storeOp: "store",
      });
      const splatPass = enc.beginRenderPass({
        colorAttachments: [
          clearAttachment(this.fluidSplatView),
          clearAttachment(this.gasSplatView),
        ],
      });
      splatPass.setBindGroup(0, this.bindGroup);
      splatPass.setPipeline(this.mpmSplatPipeline);
      splatPass.draw(6, this.physics.mpmParticleCount, 0, 0);
      splatPass.end();
      const blur = (pipeline: GPURenderPipeline, src: GPUBindGroup, dst: GPUTextureView) => {
        const blurPass = enc.beginRenderPass({
          colorAttachments: [{ view: dst, loadOp: "clear", storeOp: "store" }],
        });
        blurPass.setBindGroup(0, this.bindGroup);
        blurPass.setBindGroup(1, src);
        blurPass.setPipeline(pipeline);
        blurPass.draw(3, 1, 0, 0);
        blurPass.end();
      };
      blur(this.fluidBlurPipeline, this.fluidSplatSampleBindGroup, this.fluidBlurView);
      blur(this.gasBlurPipeline, this.gasSplatSampleBindGroup, this.gasBlurView);
    }
    const view = this.context.getCurrentTexture().createView();
    const clear = THEME_CLEAR_COLORS[this.theme] || THEME_CLEAR_COLORS.dark;
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view, clearValue: clear, loadOp: "clear", storeOp: "store" }],
    });
    pass.setBindGroup(0, this.bindGroup);
    if (this.showZones && this.physics.zoneCount > 0) {
      pass.setPipeline(this.forceZonesPipeline);
      pass.draw(6, 16, 0, 0);
      pass.setPipeline(this.heaterZonesPipeline);
      pass.draw(6, 16, 0, 0);
      pass.setPipeline(this.absorberZonesPipeline);
      pass.draw(6, 16, 0, 0);
    }
    // Composite gazów i płynów pod obiektami XPBD (mesh/constrainty/cząstki rysują się na
    // wierzchu). Gaz pierwszy — chmura jest ZA taflą płynu.
    if (wantFluid) {
      pass.setPipeline(this.gasCompositePipeline);
      pass.setBindGroup(1, this.gasBlurSampleBindGroup);
      pass.draw(3, 1, 0, 0);
      pass.setPipeline(this.fluidCompositePipeline);
      pass.setBindGroup(1, this.fluidBlurSampleBindGroup);
      pass.draw(3, 1, 0, 0);
    }
    // Filled meshe pod constraintami i particlami — łańcuchy/standalone particles
    // renderują się na wierzchu wypełnienia.
    // mesh_faces jest kanoniczną, przepisywaną na GPU topologią renderu. Area constraints
    // należą wyłącznie do solvera i nie sterują już widocznością ani indeksami trójkątów.
    if (this.showTriangles && this.physics.meshFaceCount > 0) {
      pass.setPipeline(this.meshTrianglesPipeline);
      pass.draw(this.physics.meshFaceCount * 3, 1, 0, 0);
    }
    if ((this.showConstraints || this.showBoundaries) && this.physics.constraintCount > 0) {
      pass.setPipeline(this.constraintsPipeline);
      // 3 line-list segments na instancję: area pokazuje AB/BC/CA, bending AB/BC,
      // distance wykorzystuje pierwszy segment, a pozostałe vertexy odrzuca shader.
      pass.draw(6, this.physics.constraintCount, 0, 0);
    }
    if (this.showParticles) {
      pass.setPipeline(this.particlesPipeline);
      pass.draw(6, this.physics.particleCount, 0, 0);
    }
    if (this.physics.mpmParticleCount > 0) {
      pass.setPipeline(this.mpmParticlesPipeline);
      pass.draw(6, this.physics.mpmParticleCount, 0, 0);
    }
    if (this.editorVertexCount > 0) {
      pass.setPipeline(this.editorPipeline);
      pass.setVertexBuffer(0, this.editorVertexBuffer);
      pass.draw(this.editorVertexCount);
    }
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }
}
