// Definicja renderera na Sandblasterze — 15 programów rysujących.
//
// Logika renderu została w `shaders/render.include.wgsl`: to ten sam kod co wcześniej, ze
// zdjętymi atrybutami entry pointów. Programy poniżej generują entry pointy i przepisują
// pola do/z własnych struktur IO. Znikają dzięki temu ręcznie pisane
// `@group(0) @binding(0) var<storage> particles: array<array<u32, 14>>` — rozmiar słowa
// wynika teraz z planu layoutu, a nie z liczby wklepanej obok deklaracji.
import { Sandblaster, type AnyBufferResource } from "@sandblaster/core";
import { referencedTypes } from "../../engine/src/definition";
import { $ } from "../../schema/src/schema";
import {
  COPY_DST_USAGE,
  OBJECT_ATLAS_FORMAT,
  SHAPE_INSTANCE_BYTES,
  FIELD_TEXTURES,
  RENDER_ATTACHMENT_USAGE,
  RENDER_BUFFERS,
  SPLAT_FORMAT,
  TEXTURE_BINDING_USAGE,
  type FieldTextureName,
  type RenderBufferName,
  type RenderBufferSpec,
} from "./render.layout";

/** Mieszanie alpha — wszystkie programy rysujące do canvasu. Bez `format`: to kanwa, Sandblaster podstawia
 * canvasFormat przy compile() (Renderer: preferowany format urządzenia). */
const BLEND_TARGET: Omit<GPUColorTargetState, "format"> = {
  blend: {
    color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
  },
};

/** Addytywna akumulacja ważonego koloru (rgb = kolor·w) i gęstości (a = Σw). */
const SPLAT_TARGET: GPUColorTargetState = {
  format: SPLAT_FORMAT,
  blend: {
    color: { srcFactor: "one", dstFactor: "one" },
    alpha: { srcFactor: "one", dstFactor: "one" },
  },
};

const HALF_RES_TARGET: GPUColorTargetState = { format: SPLAT_FORMAT };

export function defineRenderer(include: string, fieldInclude: string, imageInclude: string) {
  // Te same ustawienia analizatora co codegen — rozjazd znaczyłby, że renderer czyta
  // struktury pod innymi offsetami, niż zapisał je solver.
  const engine = Sandblaster.create($, {
    schema: { schemaName: "gpu", layout: "std430", autoSort: true, autoPack: false },
    compactGroups: true,
    limits: {
      maxStructMemberOffset: 32768,
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBuffersInFragmentStage: 4,
      denseBindGroups: true,
    },
  });
  const schemaTypeNames = Object.keys($.export()).filter((name) => /^[A-Z]/.test(name));
  const support = referencedTypes(include + fieldInclude, schemaTypeNames).map((name) =>
    engine.type(name as never),
  );
  const common = { types: support, codecs: support, includes: [include] };
  // Programy pełnoekranowe dostają dodatkowo funkcje pola gęstości — jako jedyne mają
  // teksturę do samplowania.
  const fieldCommon = { ...common, includes: [include, fieldInclude] };
  // Ściany dostają obrazki obiektów (atlas i tabela prostokątów w grupie 1) — tylko one je czytają.
  const imageCommon = { ...common, includes: [include, imageInclude] };

  const buffers = {} as Record<RenderBufferName, AnyBufferResource>;
  for (const [name, spec] of Object.entries(RENDER_BUFFERS) as [
    RenderBufferName,
    RenderBufferSpec,
  ][]) {
    buffers[name] = engine.buffer(engine.type(spec.type as never), {
      label: name,
      ...(spec.count !== undefined ? { count: spec.count } : {}),
      ...(spec.representation !== undefined ? { representation: spec.representation } : {}),
    });
  }

  // Każdy program dostaje CAŁY zestaw sceny, bo include jest wspólny i odwołuje się do
  // wszystkich tych bindingów. Tak samo działał poprzedni renderer — jedna bind groupa na
  // wszystkie pipeline'y.
  const scene = Object.fromEntries(
    (Object.entries(RENDER_BUFFERS) as [RenderBufferName, RenderBufferSpec][]).map(
      ([name, spec]) => [
        name,
        {
          resource: buffers[name],
          group: 0,
          buffer: { type: spec.uniform ? "uniform" : "read-only-storage" },
        },
      ],
    ),
  );

  // Rozmiar 1×1 to placeholder: cele zależą od canvasu i dostają resize() po compile.
  const textures = {} as Record<FieldTextureName, ReturnType<typeof engine.texture>>;
  for (const name of FIELD_TEXTURES) {
    textures[name] = engine.texture({
      label: name,
      size: [1, 1],
      format: SPLAT_FORMAT,
      usage: RENDER_ATTACHMENT_USAGE | TEXTURE_BINDING_USAGE,
    });
  }
  const sampler = engine.sampler({ label: "fieldSampler", magFilter: "linear", minFilter: "linear" });

  // Obrazki na bryłach: atlas (1×1 do pierwszego setObjectImageAtlas) i prostokąt w nim dla każdego objectId
  // (zera — obiekt bez obrazka). Druga połowa tablicy mieści opcjonalne warstwy przed płynem.
  const objectAtlas = engine.texture({
    label: "object_atlas",
    size: [1, 1],
    format: OBJECT_ATLAS_FORMAT,
    usage: TEXTURE_BINDING_USAGE | COPY_DST_USAGE | RENDER_ATTACHMENT_USAGE,
  });
  const objectImages = engine.buffer(engine.type("vec4f" as never), { label: "object_images", count: 512 });
  const imageResources = {
    object_atlas: {
      resource: objectAtlas,
      group: 1,
      texture: { sampleType: "float" as const, viewDimension: "2d" as const },
    },
    object_atlas_samp: {
      resource: engine.sampler({ label: "objectAtlasSampler", magFilter: "linear", minFilter: "linear" }),
      group: 1,
      sampler: { type: "filtering" as const },
    },
    object_images: { resource: objectImages, group: 1, buffer: { type: "read-only-storage" as const } },
  };

  /** Źródło samplowane przez program pełnoekranowy; każdy ma dokładnie jedno. */
  const sampled = (name: FieldTextureName) => ({
    fluid_tex: {
      resource: textures[name],
      group: 1,
      texture: { sampleType: "float" as const, viewDimension: "2d" as const },
    },
    fluid_samp: { resource: sampler, group: 1, sampler: { type: "filtering" as const } },
  });

  const colorOut = engine.type({ color: "l0_vec4f" });
  const instanced = engine.type({ vi: "vertex_index", ii: "instance_index" });
  const vertexOnly = engine.type({ vi: "vertex_index" });

  /**
   * Program scenowy: wygenerowany VS woła funkcję z include'a i przepisuje jej pola do
   * własnej struktury wyjściowej, a FS składa strukturę z powrotem i woła swoją funkcję.
   * Cała treść entry pointa to te przepisania — logika została w include.
   */
  const scenePass = (
    label: string,
    fn: { vertex: string; fragment: string; struct: string },
    varyings: Record<string, string>,
    params: unknown,
    extra: {
      resources?: Record<string, unknown>;
      targets?: GPUColorTargetState[];
      fragmentReturns?: unknown;
      fragmentCode?: string;
      common?: typeof common;
      /** Domyślnie trójkąty; linie (constrainty) muszą to nadpisać, bo 6 wierzchołków
       *  odcinków jako triangle-list to dwa zdegenerowane trójkąty — i pusty ekran. */
      topology?: GPUPrimitiveTopology;
    } = {},
  ) => {
    const fields = Object.keys(varyings);
    return engine.render({
      label,
      ...(extra.common ?? common),
      resources: { ...scene, ...(extra.resources ?? {}) },
      vertex: {
        params,
        returns: engine.type({ pos: "builtin_position", ...varyings } as never),
        code: [
          `let v = ${fn.vertex}(${params === instanced ? "vi, ii" : "vi"});`,
          "out.pos = v.pos;",
          ...fields.map((field) => `out.${field} = v.${field};`),
        ].join("\n"),
      },
      fragment: {
        params: engine.type(varyings as never),
        returns: extra.fragmentReturns ?? colorOut,
        code: [
          `var v: ${fn.struct};`,
          "v.pos = vec4<f32>(0.0);",
          ...fields.map((field) => `v.${field} = ${field};`),
          extra.fragmentCode ?? `out.color = ${fn.fragment}(v);`,
        ].join("\n"),
        targets: extra.targets ?? [BLEND_TARGET],
      },
      primitive: { topology: extra.topology ?? "triangle-list" },
    } as never);
  };

  const fullscreen = (label: string, fragmentFn: string, source: FieldTextureName, targets: GPUColorTargetState[]) =>
    scenePass(
      label,
      { vertex: "vs_fullscreen", fragment: fragmentFn, struct: "FullscreenOut" },
      { uv: "l0_vec2f" },
      vertexOnly,
      { resources: sampled(source), targets, common: fieldCommon },
    );

  const meshPass = (label: string, vertex: string) => scenePass(
    label,
    { vertex, fragment: "fs_mesh_triangle", struct: "MeshTriOut" },
    {
      material: "f0_u32",
      color: "l1_vec4f",
      alive: "f2_u32",
      bary: "l3_vec3f",
      damage: "f4_f32",
      uv: "l5_vec2f",
      texInfo: "f6_u32",
    },
    vertexOnly,
    {
      resources: imageResources,
      common: imageCommon,
      fragmentCode: "out.color = fs_mesh_triangle_image(v);",
    },
  );

  const programs = {
    particles: scenePass(
      "particles",
      { vertex: "vs_particle", fragment: "fs_particle", struct: "VertexOutput" },
      { uv: "l0_vec2f", material: "f1_u32", alive: "f2_u32", color: "l3_vec4f" },
      instanced,
    ),
    mpmParticles: scenePass(
      "mpmParticles",
      { vertex: "vs_mpm_particle", fragment: "fs_mpm_particle", struct: "MpmOut" },
      {
        uv: "l0_vec2f",
        material: "f1_u32",
        alive: "f2_u32",
        temp: "l3_f32",
        color: "l4_vec4f",
        seed: "f5_u32",
      },
      instanced,
    ),
    constraints: scenePass(
      "constraints",
      { vertex: "vs_constraint", fragment: "fs_constraint", struct: "ConstraintLineOut" },
      { color: "f0_vec3f", alive: "f1_u32" },
      instanced,
      // 3 odcinki na instancję (Renderer: draw(6, constraintCount)) — line-list, jak przed
      // przeniesieniem na Sandblastera; triangle-list zjadało je bez śladu.
      { topology: "line-list" },
    ),
    meshTriangles: meshPass("meshTriangles", "vs_mesh_triangle"),
    meshBehindFluid: meshPass("meshBehindFluid", "vs_mesh_triangle_behind_fluid"),
    outline: scenePass(
      "outline",
      { vertex: "vs_outline", fragment: "fs_outline", struct: "OutlineOut" },
      {
        local: "l0_vec2f",
        len: "f1_f32",
        hw: "f2_f32",
        color: "l3_vec4f",
        alive: "f4_u32",
      },
      instanced,
    ),
    forceZones: zonePass("forceZones", "vs_force_zone"),
    heaterZones: zonePass("heaterZones", "vs_heater_zone"),
    absorberZones: zonePass("absorberZones", "vs_absorber_zone"),
    mpmSplat: scenePass(
      "mpmSplat",
      { vertex: "vs_mpm_splat", fragment: "fs_mpm_splat", struct: "MpmSplatOut" },
      { uv: "l0_vec2f", color: "l1_vec3f", field: "f2_u32", weight: "l3_f32", vel: "l4_vec2f" },
      instanced,
      {
        targets: [SPLAT_TARGET, SPLAT_TARGET, SPLAT_TARGET, SPLAT_TARGET],
        fragmentReturns: engine.type({ fluid: "l0_vec4f", gas: "l1_vec4f", grain: "l2_vec4f", motion: "l3_vec4f" }),
        fragmentCode: "let f = fs_mpm_splat(v);\nout.fluid = f.fluid;\nout.gas = f.gas;\nout.grain = f.grain;\nout.motion = f.motion;",
      },
    ),
    fluidBlur: fullscreen("fluidBlur", "fs_fluid_blur", "fluidSplat", [HALF_RES_TARGET]),
    gasBlur: fullscreen("gasBlur", "fs_gas_blur", "gasSplat", [HALF_RES_TARGET]),
    grainBlur: fullscreen("grainBlur", "fs_fluid_blur", "grainSplat", [HALF_RES_TARGET]),
    motionBlur: fullscreen("motionBlur", "fs_fluid_blur", "motionSplat", [HALF_RES_TARGET]),
    fluidComposite: fullscreen("fluidComposite", "fs_fluid_composite", "fluidBlur", [BLEND_TARGET]),
    gasComposite: fullscreen("gasComposite", "fs_gas_composite", "gasBlur", [BLEND_TARGET]),
    // Kształty renderables: jedna instancja (48 B) na koło, pudełko, odcinek albo trójkąt.
    shapes: engine.render({
      label: "shapes",
      ...common,
      resources: scene,
      vertex: {
        params: engine.type({ vi: "vertex_index", header: "l0_vec4u", p01: "l1_vec4f", ext: "l2_vec4f" }),
        returns: engine.type({
          pos: "builtin_position",
          color: "l0_vec4f",
          local: "l1_vec2f",
          params: "f2_vec2f",
          kind: "f3_u32",
          aa: "f4_f32",
        }),
        buffers: [
          {
            arrayStride: SHAPE_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "uint32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
            ],
          },
        ],
        code: [
          "var v: ShapeInput;",
          "v.vi = vi;",
          "v.header = header;",
          "v.p01 = p01;",
          "v.ext = ext;",
          "let o = vs_shape(v);",
          "out.pos = o.pos;",
          "out.color = o.color;",
          "out.local = o.local;",
          "out.params = o.params;",
          "out.kind = o.kind;",
          "out.aa = o.aa;",
        ].join("\n"),
      },
      fragment: {
        params: engine.type({ color: "l0_vec4f", local: "l1_vec2f", params: "f2_vec2f", kind: "f3_u32", aa: "f4_f32" }),
        returns: colorOut,
        code: [
          "var v: ShapeOutput;",
          "v.pos = vec4<f32>(0.0);",
          "v.color = color;",
          "v.local = local;",
          "v.params = params;",
          "v.kind = kind;",
          "v.aa = aa;",
          "out.color = fs_shape(v);",
        ].join("\n"),
        targets: [BLEND_TARGET],
      },
      primitive: { topology: "triangle-list" },
    } as never),
  } as const;

  function zonePass(label: string, vertexFn: string) {
    return scenePass(
      label,
      { vertex: vertexFn, fragment: "fs_zone", struct: "ZoneVertex" },
      {
        localPos: "l0_vec2f",
        params: "f1_vec4f",
        shape: "f2_u32",
        alive: "f3_u32",
        color: "l4_vec4f",
      },
      instanced,
    );
  }

  return { engine, buffers, textures, sampler, programs } as const;
}
