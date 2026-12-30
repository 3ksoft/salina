// Sonda możliwości WebGPU i znanych quirków sterowników (sandblaster/docs/device-quirks.md,
// bosho-trash/src/gpu/gridProbe.ts i phoneTest.ts). Działa samodzielnie — nawet gdy pełny silnik
// Salina nie może się skompilować (np. Safari iOS CAS albo brak core adaptera na Android < 12).

export type QuirkStatus = "pass" | "quirk" | "fail" | "unsupported";

export interface QuirkProbeResult {
  id: string;
  label: string;
  category: "addressing" | "bindgroup" | "atomics" | "compute" | "limits";
  status: QuirkStatus;
  summary: string;
  detail?: Record<string, unknown>;
  error?: string;
  ms: number;
}

export interface ClientHintsInfo {
  platform: string | null;
  platformVersion: string | null;
  model: string | null;
  architecture: string | null;
  bitness: string | null;
  browsers: string[];
}

export interface AdapterSummary {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
  isFallbackAdapter: boolean;
  features: string[];
  limits: Record<string, number>;
}

export interface WebGlGpuInfo {
  vendor: string | null;
  renderer: string | null;
}

export interface DeviceCapabilities {
  timestamp: string;
  url: string;
  userAgent: string;
  clientHints: ClientHintsInfo;
  hardwareConcurrency: number;
  deviceMemoryGb: number | null;
  maxTouchPoints: number;
  screen: string;
  dpr: number;
  webgl: WebGlGpuInfo;
  webgpuPresent: boolean;
  preferredCanvasFormat: string | null;
  coreAdapter: AdapterSummary | null;
  compatibilityAdapter: AdapterSummary | null;
  fallbackAdapter: AdapterSummary | null;
  deviceDefaultLimits: Record<string, number> | null;
  deviceRequestedFeatures: string[];
  hasTimestampQuery: boolean;
}

export interface ShaderCompileError {
  shader: string;
  line: number;
  column: number;
  message: string;
}

export interface DeviceLostInfo {
  reason: string;
  message: string;
  at: string;
}

export interface ProbeSuiteResult {
  capabilities: DeviceCapabilities;
  quirks: QuirkProbeResult[];
  /** Rdzeniowe urządzenie WebGPU do ponownego użycia przez benchmark (null, jeśli brak core adaptera). */
  device: GPUDevice | null;
  adapter: GPUAdapter | null;
  coreError: string | null;
  /** Błędy zebrane już w trakcie sond (uncapturederror, WGSL compilation info, device.lost). */
  diagnostics: {
    uncapturedGpuErrors: string[];
    shaderErrors: ShaderCompileError[];
    deviceLost: DeviceLostInfo | null;
    onDeviceLost: (cb: (info: DeviceLostInfo) => void) => void;
    onUncapturedError: (cb: (msg: string) => void) => void;
  };
}

function collectAllLimits(limits: GPUSupportedLimits): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = [
    "maxTextureDimension1D",
    "maxTextureDimension2D",
    "maxTextureDimension3D",
    "maxTextureArrayLayers",
    "maxBindGroups",
    "maxBindGroupsPlusVertexBuffers",
    "maxBindingsPerBindGroup",
    "maxDynamicUniformBuffersPerPipelineLayout",
    "maxDynamicStorageBuffersPerPipelineLayout",
    "maxSampledTexturesPerShaderStage",
    "maxSamplersPerShaderStage",
    "maxStorageBuffersPerShaderStage",
    "maxStorageBuffersInVertexStage",
    "maxStorageBuffersInFragmentStage",
    "maxStorageTexturesPerShaderStage",
    "maxStorageTexturesInVertexStage",
    "maxStorageTexturesInFragmentStage",
    "maxUniformBuffersPerShaderStage",
    "maxUniformBufferBindingSize",
    "maxStorageBufferBindingSize",
    "minUniformBufferOffsetAlignment",
    "minStorageBufferOffsetAlignment",
    "maxVertexBuffers",
    "maxBufferSize",
    "maxVertexAttributes",
    "maxVertexBufferArrayStride",
    "maxInterStageShaderVariables",
    "maxColorAttachments",
    "maxColorAttachmentBytesPerSample",
    "maxComputeWorkgroupStorageSize",
    "maxComputeInvocationsPerWorkgroup",
    "maxComputeWorkgroupSizeX",
    "maxComputeWorkgroupSizeY",
    "maxComputeWorkgroupSizeZ",
    "maxComputeWorkgroupsPerDimension",
  ];
  const rec = limits as unknown as Record<string, unknown>;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "number") out[k] = v;
  }
  return out;
}

function summarizeAdapter(adapter: GPUAdapter): AdapterSummary {
  const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
  const legacyFallback = (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter;
  return {
    vendor: info?.vendor ?? "",
    architecture: info?.architecture ?? "",
    device: info?.device ?? "",
    description: info?.description ?? "",
    isFallbackAdapter: Boolean(info?.isFallbackAdapter ?? legacyFallback ?? false),
    features: [...adapter.features].sort(),
    limits: collectAllLimits(adapter.limits),
  };
}

function probeWebGlGpu(): WebGlGpuInfo {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return { vendor: null, renderer: null };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const vendor = ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? "") : String(gl.getParameter(gl.VENDOR) ?? "");
    const renderer = ext
      ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "")
      : String(gl.getParameter(gl.RENDERER) ?? "");
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return { vendor: vendor || null, renderer: renderer || null };
  } catch {
    return { vendor: null, renderer: null };
  }
}

async function collectClientHints(): Promise<ClientHintsInfo> {
  type UAData = {
    getHighEntropyValues(hints: string[]): Promise<Record<string, unknown>>;
  };
  const uaData = (navigator as Navigator & { userAgentData?: UAData }).userAgentData;
  if (!uaData?.getHighEntropyValues) {
    return { platform: null, platformVersion: null, model: null, architecture: null, bitness: null, browsers: [] };
  }
  try {
    const v = await uaData.getHighEntropyValues([
      "platform",
      "platformVersion",
      "model",
      "architecture",
      "bitness",
      "fullVersionList",
    ]);
    const list = (v.fullVersionList as { brand: string; version: string }[] | undefined) ?? [];
    return {
      platform: typeof v.platform === "string" && v.platform ? v.platform : null,
      platformVersion: typeof v.platformVersion === "string" && v.platformVersion ? v.platformVersion : null,
      model: typeof v.model === "string" && v.model ? v.model : null,
      architecture: typeof v.architecture === "string" && v.architecture ? v.architecture : null,
      bitness: typeof v.bitness === "string" && v.bitness ? v.bitness : null,
      browsers: list.filter((b) => !/Not.?A.?Brand/i.test(b.brand)).map((b) => `${b.brand} ${b.version}`),
    };
  } catch {
    return { platform: null, platformVersion: null, model: null, architecture: null, bitness: null, browsers: [] };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`Timeout (${ms} ms) in ${label}`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function runTimedProbe(
  id: string,
  label: string,
  category: QuirkProbeResult["category"],
  fn: () => Promise<Omit<QuirkProbeResult, "id" | "label" | "category" | "ms">>,
): Promise<QuirkProbeResult> {
  const t0 = performance.now();
  try {
    const res = await withTimeout(fn(), 6000, id);
    return { id, label, category, ...res, ms: +(performance.now() - t0).toFixed(1) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      id,
      label,
      category,
      status: "fail",
      summary: msg.slice(0, 120),
      error: msg.slice(0, 1800),
      ms: +(performance.now() - t0).toFixed(1),
    };
  }
}

async function compileErrorOf(device: GPUDevice, code: string, label: string): Promise<string | null> {
  device.pushErrorScope("validation");
  const mod = device.createShaderModule({ label, code });
  const info = await mod.getCompilationInfo().catch(() => null);
  const wgslErr = info?.messages.filter((m) => m.type === "error").map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n");
  try {
    await device.createComputePipelineAsync({ label, layout: "auto", compute: { module: mod, entryPoint: "main" } });
  } catch (err) {
    await device.popErrorScope().catch(() => null);
    return [wgslErr, err instanceof Error ? err.message : String(err)].filter(Boolean).join("\n");
  }
  const valErr = await device.popErrorScope().catch(() => null);
  if (valErr) return valErr.message;
  return wgslErr || null;
}

/** Sonda #1 (Adreno 610): odczyt/zapis pola structa na offsetach 32 KiB - 4, 32 KiB i 64 KiB. */
async function probeStructOffset32k(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("struct_offset_32k", "Struct member offset ≥ 32 KiB", "addressing", async () => {
    const cases: { offsetBytes: number; prefix: number; read: number; low: number; high: number; ok: boolean }[] = [];
    for (const prefix of [8191, 8192, 16384]) {
      const code = `
        struct Data { prefix: array<u32, ${prefix}>, tail: array<u32, 64> }
        @group(0) @binding(0) var<storage, read_write> data: Data;
        @group(0) @binding(1) var<storage, read_write> result: array<u32, 1>;
        @compute @workgroup_size(1)
        fn main(@builtin(global_invocation_id) id: vec3<u32>) {
          result[0] = data.tail[id.x];
          data.tail[id.x] = 777u;
        }`;
      const mod = device.createShaderModule({ label: `probe-struct-${prefix}`, code });
      const pipe = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "main" } });
      const init = new Uint32Array(prefix + 64);
      init[0] = 101;
      init[prefix] = 301;
      const buf = device.createBuffer({ size: init.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      const resBuf = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const rb = device.createBuffer({ size: init.byteLength + 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buf, 0, init);
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: buf } },
            { binding: 1, resource: { buffer: resBuf } },
          ],
        }),
      );
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(buf, 0, rb, 0, init.byteLength);
      enc.copyBufferToBuffer(resBuf, 0, rb, init.byteLength, 4);
      device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(rb.getMappedRange());
      const read = words[init.length]!;
      const low = words[0]!;
      const high = words[prefix]!;
      rb.unmap();
      rb.destroy();
      buf.destroy();
      resBuf.destroy();
      cases.push({ offsetBytes: prefix * 4, prefix, read, low, high, ok: read === 301 && low === 101 && high === 777 });
    }
    const bad = cases.filter((c) => !c.ok);
    if (bad.length === 0) {
      return { status: "pass", summary: "32 KiB & 64 KiB struct offsets OK", detail: { cases } };
    }
    const first = bad[0]!;
    return {
      status: "quirk",
      summary: `QUIRK @ ${first.offsetBytes} B (read=${first.read}, low=${first.low}, high=${first.high})`,
      detail: { cases },
    };
  });
}

/** Sonda #2 (obejście Sandblaster packed): płaska tablica u32 i atomic<u32> > 64 KiB. */
async function probeFlatArray64k(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("flat_array_64k", "Flat array<u32> & atomic > 64 KiB", "addressing", async () => {
    const code = `
      @group(0) @binding(0) var<storage, read_write> data: array<u32, 32768>;
      @group(0) @binding(1) var<storage, read_write> atom: array<atomic<u32>, 32768>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3<u32>) {
        data[16384u + id.x] = id.x + 1u;
        atomicAdd(&atom[16384u + id.x], id.x + 10u);
        if (id.x == 0u) {
          data[0] = 101u;
          data[32767] = 105u;
          atomicStore(&atom[32767], 205u);
        }
      }`;
    const mod = device.createShaderModule({ label: "probe-flat-64k", code });
    const pipe = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "main" } });
    const bytes = 32768 * 4;
    const b0 = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const b1 = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const rb = device.createBuffer({ size: bytes * 2, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: b0 } },
          { binding: 1, resource: { buffer: b1 } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(b0, 0, rb, 0, bytes);
    enc.copyBufferToBuffer(b1, 0, rb, bytes, bytes);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const w = new Uint32Array(rb.getMappedRange());
    const okData = w[0] === 101 && w[16384] === 1 && w[16447] === 64 && w[32767] === 105;
    const okAtom = w[32768 + 16384] === 10 && w[32768 + 16447] === 73 && w[32768 + 32767] === 205;
    const detail = {
      data: [w[0], w[16384], w[16447], w[32767]],
      atom: [w[32768 + 16384], w[32768 + 16447], w[32768 + 32767]],
    };
    rb.unmap();
    rb.destroy();
    b0.destroy();
    b1.destroy();
    return okData && okAtom
      ? { status: "pass", summary: "128 KiB flat u32 & atomic<u32> OK", detail }
      : { status: "quirk", summary: `Mismatch in flat arrays > 64 KiB`, detail };
  });
}

/** Sonda #3 (Adreno 610): arrayLength() po przeskoczonym indeksie @group w tym samym CommandEncoderze. */
async function probeSparseArrayLength(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("sparse_bind_group_arrayLength", "arrayLength() with sparse @group", "bindgroup", async () => {
    const p1Code = `
      @group(0) @binding(0) var<storage, read_write> g0: array<u32>;
      @group(1) @binding(0) var<storage, read_write> g1: array<u32>;
      @compute @workgroup_size(1)
      fn main() { g0[0] = arrayLength(&g0); g1[0] = arrayLength(&g1); }`;
    const sparseCode = `
      @group(0) @binding(0) var<storage, read_write> outBuf: array<u32>;
      @group(2) @binding(0) var<storage, read_write> g2: array<u32>;
      @compute @workgroup_size(1)
      fn main() { outBuf[1] = arrayLength(&g2); g2[0] = 42u; }`;
    const denseCode = `
      @group(0) @binding(0) var<storage, read_write> outBuf: array<u32>;
      @group(1) @binding(0) var<storage, read_write> g1: array<u32>;
      @group(2) @binding(0) var<storage, read_write> g2: array<u32>;
      @compute @workgroup_size(1)
      fn main() { outBuf[2] = arrayLength(&g2) + (g1[0] & 0u); }`;

    const pipe1 = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: p1Code }), entryPoint: "main" },
    });
    const pipeSparse = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: sparseCode }), entryPoint: "main" },
    });
    const pipeDense = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: denseCode }), entryPoint: "main" },
    });

    const d0 = device.createBuffer({ size: 128, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const d1 = device.createBuffer({ size: 256, usage: GPUBufferUsage.STORAGE }); // 64 u32
    const d2 = device.createBuffer({ size: 8192, usage: GPUBufferUsage.STORAGE }); // 2048 u32
    const rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const enc = device.createCommandEncoder();
    // Pass 1: groups [0, 1]
    {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe1);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe1.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: d0 } }] }));
      pass.setBindGroup(1, device.createBindGroup({ layout: pipe1.getBindGroupLayout(1), entries: [{ binding: 0, resource: { buffer: d1 } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    // Pass 2 (sparse): groups [0, 2] — pominięta group 1!
    {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeSparse);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeSparse.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: d0 } }] }));
      pass.setBindGroup(2, device.createBindGroup({ layout: pipeSparse.getBindGroupLayout(2), entries: [{ binding: 0, resource: { buffer: d2 } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    // Pass 3 (dense): groups [0, 1, 2] — kontrola
    {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeDense);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeDense.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: d0 } }] }));
      pass.setBindGroup(1, device.createBindGroup({ layout: pipeDense.getBindGroupLayout(1), entries: [{ binding: 0, resource: { buffer: d1 } }] }));
      pass.setBindGroup(2, device.createBindGroup({ layout: pipeDense.getBindGroupLayout(2), entries: [{ binding: 0, resource: { buffer: d2 } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    enc.copyBufferToBuffer(d0, 0, rb, 0, 16);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = Array.from(new Uint32Array(rb.getMappedRange()));
    rb.unmap();
    rb.destroy();
    d0.destroy();
    d1.destroy();
    d2.destroy();

    const sparseLen = out[1]!;
    const denseLen = out[2]!;
    const detail = { expected: 2048, prevGroup1Len: 64, sparseLen, denseLen };
    if (sparseLen === 2048 && denseLen === 2048) {
      return { status: "pass", summary: `sparse=${sparseLen}, dense=${denseLen} (expected 2048)`, detail };
    }
    return {
      status: "quirk",
      summary: `QUIRK: sparse=${sparseLen} (expected 2048, dense=${denseLen})`,
      detail,
    };
  });
}

/** Sonda #4: atomicAdd<u32> (kompilacja + wykonanie na 64 wątkach). */
async function probeAtomicAdd(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("atomic_add_u32", "atomicAdd(u32) × 64 threads", "atomics", async () => {
    const code = `
      @group(0) @binding(0) var<storage, read_write> b: array<atomic<u32>, 1>;
      @compute @workgroup_size(64)
      fn main() { atomicAdd(&b[0], 1u); }`;
    const pipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ label: "probe-atomic-add", code }), entryPoint: "main" },
    });
    const buf = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const rb = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] }));
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(buf, 0, rb, 0, 4);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const val = new Uint32Array(rb.getMappedRange())[0]!;
    rb.unmap();
    rb.destroy();
    buf.destroy();
    return val === 64
      ? { status: "pass", summary: "compiled & sum=64 OK", detail: { val } }
      : { status: "quirk", summary: `sum=${val} (expected 64)`, detail: { val } };
  });
}

/** Sonda #5 (Safari iOS 18.7): atomicCompareExchangeWeak (storage u32 + 4 warianty składni z device-quirks.md). */
async function probeCasVariants(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("cas_variants", "atomicCompareExchangeWeak (iOS/MSL)", "atomics", async () => {
    const variants: Record<string, string> = {
      storage_u32_let: `
        struct B { x: atomic<u32> }
        @group(0) @binding(0) var<storage, read_write> b: B;
        @compute @workgroup_size(1)
        fn main() { let r = atomicCompareExchangeWeak(&b.x, 0u, 1u); if (r.exchanged) { atomicAdd(&b.x, r.old_value); } }`,
      storage_u32_inline: `
        struct B { x: atomic<u32> }
        @group(0) @binding(0) var<storage, read_write> b: B;
        @compute @workgroup_size(1)
        fn main() { if (atomicCompareExchangeWeak(&b.x, 0u, 1u).exchanged) { atomicAdd(&b.x, 1u); } }`,
      storage_u32_var_exp: `
        struct B { x: atomic<u32> }
        @group(0) @binding(0) var<storage, read_write> b: B;
        @compute @workgroup_size(1)
        fn main() { var exp = 0u; let r = atomicCompareExchangeWeak(&b.x, exp, 1u); if (r.exchanged) { atomicAdd(&b.x, 1u); } }`,
      storage_i32_let: `
        struct B { x: atomic<i32> }
        @group(0) @binding(0) var<storage, read_write> b: B;
        @compute @workgroup_size(1)
        fn main() { let r = atomicCompareExchangeWeak(&b.x, 0i, 1i); if (r.exchanged) { atomicAdd(&b.x, r.old_value); } }`,
      workgroup_u32: `
        @group(0) @binding(0) var<storage, read_write> out: array<u32, 1>;
        var<workgroup> w: atomic<u32>;
        @compute @workgroup_size(1)
        fn main() { atomicStore(&w, 0u); workgroupBarrier(); let r = atomicCompareExchangeWeak(&w, 0u, 7u); out[0] = select(0u, 1u, r.exchanged); }`,
    };
    const results: Record<string, { ok: boolean; error?: string }> = {};
    let passed = 0;
    const names = Object.keys(variants);
    for (const name of names) {
      const err = await compileErrorOf(device, variants[name]!, `probe-cas-${name}`);
      results[name] = err ? { ok: false, error: err.slice(0, 400) } : { ok: true };
      if (!err) passed++;
    }
    if (passed === names.length) {
      return { status: "pass", summary: `all ${passed}/${names.length} CAS variants compiled`, detail: results };
    }
    const okList = names.filter((n) => results[n]!.ok);
    const badList = names.filter((n) => !results[n]!.ok);
    const firstErr = results[badList[0]!]?.error;
    return {
      status: "quirk",
      summary: `QUIRK: ${passed}/${names.length} compiled (ok: ${okList.join(",") || "none"})`,
      detail: results,
      error: firstErr,
    };
  });
}

/** Sonda #6: workgroup_size(256) + shared memory + barrier (gridProbe.ts). */
async function probeWorkgroupScan(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("workgroup_256_scan", "Workgroup 256 + shared memory scan", "compute", async () => {
    if (device.limits.maxComputeInvocationsPerWorkgroup < 256) {
      return {
        status: "unsupported",
        summary: `maxComputeInvocationsPerWorkgroup=${device.limits.maxComputeInvocationsPerWorkgroup} (<256)`,
      };
    }
    const code = `
      @group(0) @binding(0) var<storage, read_write> grid: array<atomic<u32>>;
      var<workgroup> counts: array<u32, 256>;
      var<workgroup> offsets: array<u32, 256>;
      @compute @workgroup_size(64)
      fn build(@builtin(global_invocation_id) id: vec3<u32>) {
        if (id.x < 57u) { atomicAdd(&grid[2200u + id.x % 4u], 1u); }
      }
      @compute @workgroup_size(256)
      fn scan(@builtin(local_invocation_id) id: vec3<u32>) {
        let tid = id.x;
        let begin = tid * 16u;
        var sum = 0u;
        for (var cell = begin; cell < begin + 16u; cell++) { sum += atomicLoad(&grid[cell]); }
        counts[tid] = sum;
        workgroupBarrier();
        if (tid == 0u) {
          var running = 0u;
          for (var block = 0u; block < 256u; block++) { offsets[block] = running; running += counts[block]; }
        }
        workgroupBarrier();
        var offset = offsets[tid];
        for (var cell = begin; cell < begin + 16u; cell++) {
          let n = atomicLoad(&grid[cell]);
          atomicStore(&grid[cell], offset | (n << 16u));
          offset += n;
        }
      }`;
    const mod = device.createShaderModule({ label: "probe-wg256", code });
    const build = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "build" } });
    const scan = await device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "scan" } });
    const bytes = 4096 * 4;
    const buf = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const rb = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    for (const pipe of [build, scan]) {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] }));
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    enc.copyBufferToBuffer(buf, 0, rb, 0, bytes);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(rb.getMappedRange());
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i]! >>> 16;
    const slice = Array.from(data.slice(2200, 2204), (v) => ({ start: v & 0xffff, count: v >>> 16 }));
    rb.unmap();
    rb.destroy();
    buf.destroy();
    return sum === 57
      ? { status: "pass", summary: "wg256 barrier & prefix scan sum=57 OK", detail: { sum, slice } }
      : { status: "quirk", summary: `sum=${sum} (expected 57)`, detail: { sum, slice } };
  });
}

/** Sonda #7: ten sam GPUBuffer podpięty dwa razy z offsetem 64 KiB (gridProbe.ts). */
async function probeSplitBuffer64k(device: GPUDevice): Promise<QuirkProbeResult> {
  return runTimedProbe("split_buffer_64k", "Same GPUBuffer bound at 0 & +64 KiB", "bindgroup", async () => {
    const code = `
      @group(0) @binding(0) var<storage, read_write> first: array<u32, 16384>;
      @group(0) @binding(1) var<storage, read_write> second: array<u32, 1>;
      @group(0) @binding(2) var<storage, read_write> result: array<u32, 2>;
      @compute @workgroup_size(1)
      fn main() { result[0] = first[0]; result[1] = second[0]; second[0] = 777u; }`;
    const pipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ label: "probe-split", code }), entryPoint: "main" },
    });
    const init = new Uint32Array(16385);
    init[0] = 101;
    init[16384] = 301;
    const buf = device.createBuffer({ size: init.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const resBuf = device.createBuffer({ size: 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const rb = device.createBuffer({ size: init.byteLength + 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, init);
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: buf, offset: 0, size: 65536 } },
          { binding: 1, resource: { buffer: buf, offset: 65536, size: 4 } },
          { binding: 2, resource: { buffer: resBuf } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(buf, 0, rb, 0, init.byteLength);
    enc.copyBufferToBuffer(resBuf, 0, rb, init.byteLength, 8);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const w = new Uint32Array(rb.getMappedRange());
    const detail = { readFirst: w[init.length], readSecond: w[init.length + 1], low: w[0], high: w[16384] };
    rb.unmap();
    rb.destroy();
    buf.destroy();
    resBuf.destroy();
    const ok = detail.readFirst === 101 && detail.readSecond === 301 && detail.low === 101 && detail.high === 777;
    return ok
      ? { status: "pass", summary: "Dual non-overlapping binding OK", detail }
      : { status: "quirk", summary: `Mismatch (${JSON.stringify(detail)})`, detail };
  });
}

/** Sonda #8: dostępność storage bufferów w vertex shaderze i kluczowych limitów dla Saliny. */
function probeLimitsSummary(adapter: GPUAdapter, device: GPUDevice, hasTimestampQuery: boolean): QuirkProbeResult[] {
  const al = adapter.limits as unknown as Record<string, number>;
  const dl = device.limits as unknown as Record<string, number>;
  const vsStorage = al.maxStorageBuffersInVertexStage ?? dl.maxStorageBuffersPerShaderStage ?? 0;
  const stageStorage = dl.maxStorageBuffersPerShaderStage ?? 0;
  return [
    {
      id: "vertex_storage_buffers",
      label: "Storage buffers in vertex stage",
      category: "limits",
      status: vsStorage >= 4 ? "pass" : "quirk",
      summary: `vertex=${vsStorage}, stage=${stageStorage} (adapter=${al.maxStorageBuffersPerShaderStage ?? "?"})`,
      detail: { vertex: vsStorage, deviceStage: stageStorage, adapterStage: al.maxStorageBuffersPerShaderStage },
      ms: 0,
    },
    {
      id: "timestamp_query",
      label: "WebGPU timestamp-query",
      category: "limits",
      status: hasTimestampQuery ? "pass" : "unsupported",
      summary: hasTimestampQuery ? "supported (per-pass GPU timing ON)" : "not exposed (wall-clock timing only)",
      ms: 0,
    },
  ];
}

export async function runDeviceProbes(): Promise<ProbeSuiteResult> {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const [clientHints, webgl] = await Promise.all([collectClientHints(), Promise.resolve(probeWebGlGpu())]);
  const webgpuPresent = typeof navigator !== "undefined" && "gpu" in navigator && Boolean(navigator.gpu);
  const preferredCanvasFormat = webgpuPresent ? navigator.gpu.getPreferredCanvasFormat?.() ?? null : null;

  let coreAdapter: GPUAdapter | null = null;
  let compatAdapter: GPUAdapter | null = null;
  let fallbackAdapter: GPUAdapter | null = null;
  let coreError: string | null = null;

  if (webgpuPresent) {
    try {
      coreAdapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!coreAdapter) coreAdapter = await navigator.gpu.requestAdapter();
    } catch (err) {
      coreError = err instanceof Error ? err.message : String(err);
    }
    // Sprawdź compatibility adapter (np. Adreno 630 na Android 9 daje tylko compatibility!).
    try {
      compatAdapter = await navigator.gpu.requestAdapter({
        featureLevel: "compatibility",
      } as GPURequestAdapterOptions);
    } catch {
      compatAdapter = null;
    }
    if (!coreAdapter) {
      try {
        fallbackAdapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
      } catch {
        fallbackAdapter = null;
      }
    }
  } else {
    coreError = "navigator.gpu niedostępne w tej przeglądarce (wymagany Chrome/Edge/Safari przez HTTPS lub localhost).";
  }

  let device: GPUDevice | null = null;
  let hasTimestampQuery = false;
  let requestedFeatures: string[] = [];
  let deviceDefaultLimits: Record<string, number> | null = null;
  const quirks: QuirkProbeResult[] = [];
  const uncapturedGpuErrors: string[] = [];
  const shaderErrors: ShaderCompileError[] = [];
  let deviceLost: DeviceLostInfo | null = null;
  const lostListeners: ((info: DeviceLostInfo) => void)[] = [];
  const gpuErrListeners: ((msg: string) => void)[] = [];

  if (coreAdapter) {
    hasTimestampQuery = coreAdapter.features.has("timestamp-query");
    const req: GPUFeatureName[] = hasTimestampQuery ? ["timestamp-query"] : [];
    requestedFeatures = [...req];
    try {
      device = await coreAdapter.requestDevice({ requiredFeatures: req });
      deviceDefaultLimits = collectAllLimits(device.limits);
      // Przechwytujemy błędy GPU od ms 0 (jeszcze przed sondami i kompilacją Saliny).
      device.addEventListener("uncapturederror", (ev) => {
        const msg = (ev as GPUUncapturedErrorEvent).error.message;
        if (uncapturedGpuErrors.length < 60) uncapturedGpuErrors.push(msg);
        for (const fn of gpuErrListeners) fn(msg);
      });
      void device.lost.then((info) => {
        deviceLost = { reason: info.reason, message: info.message, at: new Date().toISOString() };
        for (const fn of lostListeners) fn(deviceLost);
      });
      // Przechwyć błędy kompilacji WGSL (np. Safari iOS MSL / błędny driver Vulkan) z nazwą shadera i linią.
      const origCreateShader = device.createShaderModule.bind(device);
      device.createShaderModule = ((desc: GPUShaderModuleDescriptor) => {
        const mod = origCreateShader(desc);
        if (!desc.label?.startsWith("probe-cas-")) {
          void mod
            .getCompilationInfo()
            .then((info) => {
              for (const m of info.messages) {
                if (m.type !== "error") continue;
                if (shaderErrors.length < 40) {
                  shaderErrors.push({
                    shader: desc.label ?? "unknown",
                    line: m.lineNum,
                    column: m.linePos,
                    message: m.message.slice(0, 1200),
                  });
                }
              }
            })
            .catch(() => {});
        }
        return mod;
      }) as typeof device.createShaderModule;
    } catch (err) {
      coreError = err instanceof Error ? err.message : String(err);
    }
  } else if (!coreError) {
    coreError = compatAdapter
      ? "Brak rdzeniowego adaptera WebGPU (dostępny wyłącznie tryb compatibility — patrz Adreno 630 / Android < 12)."
      : "Nie znaleziono żadnego adaptera WebGPU.";
  }

  if (device && coreAdapter) {
    quirks.push(await probeStructOffset32k(device));
    quirks.push(await probeFlatArray64k(device));
    quirks.push(await probeSparseArrayLength(device));
    quirks.push(await probeAtomicAdd(device));
    quirks.push(await probeCasVariants(device));
    quirks.push(await probeWorkgroupScan(device));
    quirks.push(await probeSplitBuffer64k(device));
    quirks.push(...probeLimitsSummary(coreAdapter, device, hasTimestampQuery));
  } else {
    quirks.push({
      id: "core_adapter",
      label: "Core WebGPU adapter",
      category: "limits",
      status: compatAdapter ? "quirk" : "fail",
      summary: compatAdapter
        ? `Only compatibility adapter (${compatAdapter.info.vendor || "?"} · ${compatAdapter.info.architecture || "?"})`
        : coreError ?? "No WebGPU adapter",
      ms: 0,
    });
  }

  const capabilities: DeviceCapabilities = {
    timestamp: new Date().toISOString(),
    url: location.origin + location.pathname,
    userAgent: navigator.userAgent,
    clientHints,
    hardwareConcurrency: navigator.hardwareConcurrency || 0,
    deviceMemoryGb: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    maxTouchPoints: navigator.maxTouchPoints || 0,
    screen: `${window.screen.width}×${window.screen.height}`,
    dpr: +(window.devicePixelRatio || 1).toFixed(2),
    webgl,
    webgpuPresent,
    preferredCanvasFormat,
    coreAdapter: coreAdapter ? summarizeAdapter(coreAdapter) : null,
    compatibilityAdapter: compatAdapter ? summarizeAdapter(compatAdapter) : null,
    fallbackAdapter: fallbackAdapter ? summarizeAdapter(fallbackAdapter) : null,
    deviceDefaultLimits,
    deviceRequestedFeatures: requestedFeatures,
    hasTimestampQuery,
  };

  return {
    capabilities,
    quirks,
    device,
    adapter: coreAdapter,
    coreError,
    diagnostics: {
      uncapturedGpuErrors,
      shaderErrors,
      deviceLost,
      onDeviceLost: (cb) => {
        if (deviceLost) cb(deviceLost);
        else lostListeners.push(cb);
      },
      onUncapturedError: (cb) => {
        gpuErrListeners.push(cb);
      },
    },
  };
}
