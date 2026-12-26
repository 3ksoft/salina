// Kształt renderera bez importów arktype — czyta to i build (definition.ts), i runtime
// (Renderer.ts), tak jak physics.layout.ts po stronie fizyki.
import { ENGINE } from "../../schema/src/engine";

// Formatu kanwy nie ma w artefakcie: cele rysujące do kanwy (definition.ts) są bez `format`, a Sandblaster
// podstawia `canvasFormat` przy compile() — Renderer bierze preferowany format urządzenia i tym samym konfiguruje
// kontekst. Zapieczony bgra8unorm działał wszędzie, ale tam, gdzie urządzenie woli rgba8unorm (Android), każda klatka
// szła przez dodatkową kopię (ostrzeżenie Chromium przy configure).

/** Pola gęstości płynów i gazów: half-res, HDR (akumulacja addytywna wychodzi poza 1.0). */
export const SPLAT_FORMAT: GPUTextureFormat = "rgba16float";

/**
 * GPUTextureUsage.RENDER_ATTACHMENT jako liczba — stałe WebGPU nie istnieją w procesie
 * budującym artefakt (bun bez Dawna), a deskryptor tekstury musi je nieść przez JSON.
 */
export const RENDER_ATTACHMENT_USAGE = 0x10;
/** GPUTextureUsage.TEXTURE_BINDING: pola gęstości czyta też gra (Renderer.fluidField, gasField, grainField), a pola
 * sypkich nie sampluje żaden program saliny — silnik sam by tego użycia nie dopisał. */
export const TEXTURE_BINDING_USAGE = 0x04;
/** GPUTextureUsage.COPY_DST: atlas obrazków obiektów wypełnia copyExternalImageToTexture (wymaga też RENDER_ATTACHMENT). */
export const COPY_DST_USAGE = 0x02;

/** Atlas obrazków na bryłach (Renderer.setObjectImageAtlas): rgba8, premultiplied alpha. Tabela prostokątów
 * (object_images, objectId → u0 v0 u1 v1) i atlas są w grupie 1 tylko programu ścian. */
export const OBJECT_ATLAS_FORMAT: GPUTextureFormat = "rgba8unorm";

export interface RenderBufferSpec {
  readonly type: string;
  readonly count?: number;
  readonly representation?: "native" | "packed";
  /** Bufor uniformów zamiast read-only storage. */
  readonly uniform?: true;
  /** Bufor należy do renderera; reszta jest adoptowana z Physics.buffers. */
  readonly own?: true;
}

/**
 * Zasoby grupy 0. Kolejność jest tą samą, co w poprzednim ręcznym bind groupie — numery
 * bindingów nadaje teraz linker, więc jest to już tylko kwestia czytelności.
 */
export const RENDER_BUFFERS = {
  particles: { type: "Particle", count: ENGINE.MAX_PARTICLES, representation: "packed" },
  renderParams: { type: "RenderParams", uniform: true, own: true },
  // Packed jak w physics.layout.ts: jako struct miałby pola za granicą 32 KiB (Adreno 610).
  simulation: { type: "Simulation", representation: "packed" },
  constraints: { type: "Constraint", count: ENGINE.MAX_CONSTRAINTS },
  mpm_particles: {
    type: "MpmParticle",
    count: ENGINE.MPM_MAX_PARTICLES,
    representation: "packed",
  },
  object_colors: { type: "vec4f", count: 256, own: true },
  mesh_faces: { type: "MeshFace", count: ENGINE.MAX_CONSTRAINTS, representation: "packed" },
  structural_degree_window: { type: "u32", count: ENGINE.MAX_PARTICLES },
} as const satisfies Record<string, RenderBufferSpec>;

export type RenderBufferName = keyof typeof RENDER_BUFFERS;

/**
 * Bufory adoptowane z fizyki: etykieta zasobu renderera → pole w `Physics.buffers`.
 * Renderer i solver muszą patrzeć na TE SAME GPUBuffery, inaczej rysowałby poprzednią klatkę.
 */
export const ADOPTED_FROM_PHYSICS = {
  particles: "particlesBuffer",
  simulation: "simulationBuffer",
  constraints: "constraintsBuffer",
  mpm_particles: "mpmParticlesBuffer",
  mesh_faces: "meshFacesBuffer",
  structural_degree_window: "structuralDegreeSnapshotBuffer",
} as const;

/** Cele renderu pola gęstości: splat → blur → composite, osobno dla płynów i gazów. Sypkie mają splat i blur bez
 * composite — pole bierze gra (Renderer.grainField). */
export const FIELD_TEXTURES = ["fluidSplat", "gasSplat", "grainSplat", "motionSplat", "fluidBlur", "gasBlur", "grainBlur", "motionBlur"] as const;
export type FieldTextureName = (typeof FIELD_TEXTURES)[number];

export const RENDER_PROGRAM_NAMES = [
  "particles",
  "mpmParticles",
  "constraints",
  "meshTriangles",
  "meshBehindFluid",
  "outline",
  "forceZones",
  "heaterZones",
  "absorberZones",
  "mpmSplat",
  "fluidBlur",
  "gasBlur",
  "grainBlur",
  "motionBlur",
  "fluidComposite",
  "gasComposite",
  "shapes",
] as const;
export type RenderProgramName = (typeof RENDER_PROGRAM_NAMES)[number];

// Instancja kształtu (shapes, ShapeInput w render.include.wgsl): nagłówek u32×4 (rodzaj|flagi,
// cząstka a, cząstka b, kolor rgba8), p01 f32×4, ext f32×4.
export const SHAPE_INSTANCE_WORDS = 12;
export const SHAPE_INSTANCE_BYTES = SHAPE_INSTANCE_WORDS * 4;
