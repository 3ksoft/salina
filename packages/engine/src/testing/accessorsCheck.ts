// Akcesory pól Sandblastera (`particles_pos(i)`, `particles_set_pos(i, v)`, …) kontra pełne
// pack/unpack schema-pop — na prawdziwym GPU, na typach silnika. Strona: test/browser/accessors.html.
//
// Akcesor i pack/unpack czytają ten sam bufor, więc muszą się zgadzać co do bitu:
//   * getter == pole z unpack_<typ>(słowa),
//   * setter na kopii X == unpack → podmiana pola → pack na kopii Y (porównanie słowo w słowo).
// Słowa wejściowe są losowe; bit 30 = 0 i bit 23 = 1 trzymają f32 skończone i znormalizowane
// (bez NaN/denormali, które GPU mógłby kanonizować przy przenoszeniu przez zmienną f32).
import { fieldAccessorsFor, Sandblaster } from "@sandblaster/core";
import { $ } from "../../../schema/src/schema";

const N = 4096;
// Te same ustawienia analizatora co definePhysics — inaczej layout różniłby się od silnika.
const SCHEMA = { schemaName: "gpu", layout: "std430", autoSort: true, autoPack: false } as const;

export interface AccessorCase {
  /** Typ silnika i jego reprezentacja w buforze (jak w PHYSICS_BUFFERS). */
  type: string;
  representation: "packed" | "native";
  /** Warianty unii (pusta lista = struct). */
  variants: string[];
}

export const ACCESSOR_CASES: AccessorCase[] = [
  { type: "Particle", representation: "packed", variants: [] },
  { type: "MeshFace", representation: "packed", variants: [] },
  { type: "MpmParticle", representation: "packed", variants: [] },
  {
    type: "Constraint",
    representation: "native",
    variants: ["DistanceConstraint", "BendingConstraint", "AreaConstraint", "AnchorConstraint", "AngleConstraint"],
  },
];

export interface AccessorCheckResult {
  type: string;
  getters: number;
  setters: number;
  failed: string[];
  /** Gettery typów złożonych (struct, tablica) — porównywane tylko pośrednio, przez settery. */
  skipped: string[];
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Typ skalarny pod enumem / aliasem skalara z planu (`MpmType` → u32, `_buffer_3` → u32). */
function scalarOf(plan: { types: readonly any[] }, type: string): string {
  const t = plan.types.find((x) => x.name === type);
  if (t?.kind === "enum") return t.underlyingType === "i32" ? "i32" : "u32";
  if (t?.kind === "alias" && t.type.kind === "primitive") {
    const p = t.type.name;
    return p === "f32" ? "f32" : p === "i32" || p === "i16" || p === "i8" ? "i32" : "u32";
  }
  return type;
}

/** Warunek „wartości różnią się bitowo”; null = typ, którego nie porównujemy wprost. */
function differs(type: string, a: string, b: string): string | null {
  if (type === "f32") return `bitcast<u32>(${a}) != bitcast<u32>(${b})`;
  if (type === "u32" || type === "i32") return `${a} != ${b}`;
  const vec = type.match(/^vec(\d)<(f32|u32|i32)>$/);
  if (vec) {
    return vec[2] === "f32" ? `any(bitcast<vec${vec[1]}<u32>>(${a}) != bitcast<vec${vec[1]}<u32>>(${b}))` : `any(${a} != ${b})`;
  }
  return null;
}

function link(c: AccessorCase, code: string) {
  const engine = Sandblaster.create($, { schema: SCHEMA });
  const T = engine.type(c.type as never);
  const src = engine.buffer(T, { count: N, representation: c.representation });
  const xs = engine.buffer(T, { count: N, representation: c.representation });
  const ys = engine.buffer(T, { count: N, representation: c.representation });
  const bad = engine.buffer(engine.type("u32" as never), { count: 256 });
  const compute = engine.compute({
    label: `accessors_${c.type}`,
    resources: { src: { resource: src, buffer: { type: "read-only-storage" } }, xs, ys, bad },
    // Jak w definePhysics: typ w `codecs` daje helpery pack/unpack także unii w reprezentacji native.
    types: [T],
    codecs: [T],
    compute: { params: engine.type({ id: "global_invocation_id" } as never), workgroupSize: 64, code },
  });
  const linked = engine.link();
  return { compute, plan: linked.programs[0]!.plan! };
}

/** WGSL testu jednego typu; `bad[k] = 1` znaczy niezgodność sprawdzenia `labels[k]`. */
export function buildAccessorCheck(c: AccessorCase) {
  const { plan } = link(c, "");
  const root = plan.types.find((t: any) => t.name === c.type) as any;
  const words = Math.max(1, Math.ceil((root.paddedSize ?? root.size ?? 4) / 4));
  const binding = (name: string, writable: boolean) => ({
    name,
    typeName: c.type,
    indexed: true,
    writable,
    packed: c.representation === "packed",
  });
  const getters = fieldAccessorsFor(binding("src", false), plan);
  const setters = fieldAccessorsFor(binding("xs", true), plan).filter((a) => a.kind === "set");
  const T = snake(c.type);
  const labels: string[] = [];
  const skipped: string[] = [];
  const lines: string[] = [`let i = id.x;`, `if (i >= ${N}u) { return; }`, `let j = (i * 7u + 13u) % ${N}u;`];
  const flag = (cond: string, label: string) => {
    lines.push(`if (${cond}) { bad[${labels.length}] = 1u; }`);
    labels.push(label);
  };
  const unpackOf = (variant: string | undefined, raw: string) =>
    variant ? `unpack_${T}_as_${snake(variant)}(${raw})` : `unpack_${T}(${raw})`;
  const packOf = (variant: string | undefined, value: string) =>
    variant ? `pack_${T}_from_${snake(variant)}(${value})` : `pack_${T}(${value})`;

  // Gettery: każdy kontra pole z pełnego unpack.
  for (const g of getters) {
    if (g.kind === "tag") {
      flag(`src_tag(i) != get_${T}_tag(src[i])`, "get tag");
      continue;
    }
    const cond = differs(scalarOf(plan, g.type), `${g.name}(i)`, `${unpackOf(g.variant, "src[i]")}.${g.path.join(".")}`);
    if (cond) flag(cond, `get ${g.variant ? `${g.variant}.` : ""}${g.path.join(".")}`);
    else skipped.push(`${g.name} (${g.type})`);
  }

  // Settery: jeden wariant na element, X przez settery, Y przez pack, wartości z elementu j.
  const groups = c.variants.length ? c.variants : [undefined];
  groups.forEach((variant, vi) => {
    const body: string[] = [];
    // Normalizacja: obie kopie = pack(unpack(src)), wtedy jedyną różnicą mogą być zapisy pól.
    body.push(`let base = ${packOf(variant, unpackOf(variant, "src[i]"))};`, `xs[i] = base;`, `ys[i] = base;`);
    for (const s of setters.filter((s) => s.variant === variant)) {
      const field = s.path.join(".");
      const value = `${unpackOf(variant, "src[j]")}.${field}`;
      body.push(`${s.name}(i, ${value});`);
      body.push(`{ var v = ${unpackOf(variant, "ys[i]")}; v.${field} = ${value}; ys[i] = ${packOf(variant, "v")}; }`);
      body.push(`if (words_differ(xs[i], ys[i])) { bad[${labels.length}] = 1u; }`);
      labels.push(`set ${variant ? `${variant}.` : ""}${field}`);
    }
    lines.push(groups.length > 1 ? `if (i % ${groups.length}u == ${vi}u) {\n${body.join("\n")}\n}` : body.join("\n"));
  });

  // Ciało programu kończy się na `}` entry pointa — helper doklejamy za nim.
  const helper = words === 1
    ? `fn words_differ(a: u32, b: u32) -> bool { return a != b;`
    : `fn words_differ(a: array<u32, ${words}>, b: array<u32, ${words}>) -> bool {\n\tfor (var k = 0u; k < ${words}u; k++) { if (a[k] != b[k]) { return true; } }\n\treturn false;`;
  const { compute } = link(c, `${lines.join("\n")}\n}\n${helper}`);
  return {
    source: compute.source,
    bindings: compute.manifest.bindings.map((b) => b.name),
    labels,
    skipped,
    words,
    getters: labels.filter((l) => l.startsWith("get")).length,
  };
}

export async function runAccessorCheck(device: GPUDevice, c: AccessorCase): Promise<AccessorCheckResult> {
  const check = buildAccessorCheck(c);
  const module = device.createShaderModule({ label: `accessors_${c.type}`, code: check.source });
  const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === "error");
  if (errors.length) {
    const lines = check.source.split("\n");
    throw new Error(errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}\n  ${lines[m.lineNum - 1]?.trim()}`).join("\n"));
  }
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });

  const bytes = N * check.words * 4;
  const random = new Uint32Array(N * check.words);
  // getRandomValues przyjmuje najwyżej 64 KiB naraz.
  for (let k = 0; k < random.length; k += 16384) crypto.getRandomValues(random.subarray(k, k + 16384));
  for (let k = 0; k < random.length; k++) random[k] = (random[k]! & ~(1 << 30)) | (1 << 23);
  const storage = (size: number) =>
    device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  const buffers: Record<string, GPUBuffer> = { src: storage(bytes), xs: storage(bytes), ys: storage(bytes), bad: storage(256 * 4) };
  device.queue.writeBuffer(buffers.src!, 0, random);
  const read = device.createBuffer({ size: 256 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: check.bindings.map((name, binding) => ({ binding, resource: { buffer: buffers[name]! } })),
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(N / 64));
    pass.end();
    enc.copyBufferToBuffer(buffers.bad!, 0, read, 0, 256 * 4);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const flags = new Uint32Array(read.getMappedRange().slice(0));
    return {
      type: c.type,
      getters: check.getters,
      setters: check.labels.length - check.getters,
      failed: check.labels.filter((_, k) => flags[k] !== 0),
      skipped: check.skipped,
    };
  } finally {
    read.destroy();
    for (const buffer of Object.values(buffers)) buffer.destroy();
  }
}
