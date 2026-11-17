export class RadixSort {
  private static readonly RADIX_BITS = 4;
  private static readonly PASS_COUNT = 32 / RadixSort.RADIX_BITS;
  private static readonly WORKGROUP_SIZE = 128;

  private device: GPUDevice;
  private maxElements: number;
  private numWorkgroups: number;

  private sortParamsBuffers: GPUBuffer[] = [];
  private histogramsBuffer: GPUBuffer;
  private scannedOffsetsBuffer: GPUBuffer;
  private pingPongKeysBuffer: GPUBuffer;
  private pingPongValuesBuffer: GPUBuffer;

  private histogramPipeline!: GPUComputePipeline;
  private scanPipeline!: GPUComputePipeline;
  private scatterPipeline!: GPUComputePipeline;

  private uniformBindGroups: GPUBindGroup[] = [];
  private scanBindGroup!: GPUBindGroup;
  /** Bind groupy histogramu i scattera dla ostatnich wejść: [0] czyta wejście (zapis do
   * ping-pongu), [1] ping-pong (zapis do wejścia). Każdy sorter pracuje na stałych wycinkach
   * buforów, więc tworzenie ich od nowa w każdym przebiegu (po 16 na sort, kilka sortów na
   * substep) było czystym kosztem CPU. */
  private boundTo: { keys: GPUBufferBinding; values: GPUBufferBinding } | null = null;
  private histogramBgs: [GPUBindGroup, GPUBindGroup] | null = null;
  private scatterBgs: [GPUBindGroup, GPUBindGroup] | null = null;
  /** count, dla którego parametry przebiegów są już w buforach uniform. */
  private paramsCount = -1;
  /** Kto koduje compute pass sortu. Domyślnie surowy beginComputePass; Physics podaje tu
   * engine.encodeComputePass Sandblastera, żeby sonda (Sandometer) widziała sort jak każdy inny pass. */
  public encodePass: ((enc: GPUCommandEncoder, label: string, body: (cp: GPUComputePassEncoder) => void) => void) | null = null;

  constructor(device: GPUDevice, maxElements: number, readonly label = "radix_sort") {
    if (!Number.isSafeInteger(maxElements) || maxElements <= 0) {
      throw new RangeError(`RadixSort maxElements must be a positive integer, got ${maxElements}`);
    }
    this.device = device;
    this.maxElements = maxElements;
    this.numWorkgroups = Math.ceil(maxElements / RadixSort.WORKGROUP_SIZE);

    // queue.writeBuffer calls happen before the encoded command buffer is submitted.
    // A single params buffer would therefore expose the final bitShift to every pass.
    // Immutable per-pass uniforms keep all eight dispatches correct in one submission.
    for (let pass = 0; pass < RadixSort.PASS_COUNT; pass++) {
      const buffer = device.createBuffer({
        label: `radix_sort_params_${pass}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, new Uint32Array([0, pass * RadixSort.RADIX_BITS, 0, 0]));
      this.sortParamsBuffers.push(buffer);
    }

    this.histogramsBuffer = device.createBuffer({
      label: "radix_sort_histograms",
      size: this.numWorkgroups * 16 * 4,
      usage: GPUBufferUsage.STORAGE,
    });

    this.scannedOffsetsBuffer = device.createBuffer({
      label: "radix_sort_scanned_offsets",
      size: this.numWorkgroups * 16 * 4,
      usage: GPUBufferUsage.STORAGE,
    });

    this.pingPongKeysBuffer = device.createBuffer({
      label: "radix_sort_pingpong_keys",
      size: maxElements * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });

    this.pingPongValuesBuffer = device.createBuffer({
      label: "radix_sort_pingpong_values",
      size: maxElements * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
  }

  public async init(wgslCode: string) {
    const module = this.device.createShaderModule({
      label: "radix_sort_module",
      code: wgslCode,
    });
    const compilation = await module.getCompilationInfo();
    const errors = compilation.messages.filter((message) => message.type === "error");
    if (errors.length > 0) {
      const details = errors
        .map((message) => `${message.lineNum}:${message.linePos} ${message.message}`)
        .join("\n");
      throw new Error(`Radix sort WGSL failed:\n${details}`);
    }

    const uniformBgl = this.device.createBindGroupLayout({
      label: "radix_sort_uniform_bgl",
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }],
    });

    const histogramBgl = this.device.createBindGroupLayout({
      label: "radix_sort_histogram_bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });

    const scanBgl = this.device.createBindGroupLayout({
      label: "radix_sort_scan_bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });

    const scatterBgl = this.device.createBindGroupLayout({
      label: "radix_sort_scatter_bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });

    const layout = this.device.createPipelineLayout({
      label: "radix_sort_layout",
      bindGroupLayouts: [uniformBgl, histogramBgl],
    });

    const scanLayout = this.device.createPipelineLayout({
      label: "radix_sort_scan_layout",
      bindGroupLayouts: [uniformBgl, scanBgl],
    });

    const scatterLayout = this.device.createPipelineLayout({
      label: "radix_sort_scatter_layout",
      bindGroupLayouts: [uniformBgl, scatterBgl],
    });

    this.histogramPipeline = await this.device.createComputePipelineAsync({
      label: "radix_sort_histogram_pipeline",
      layout,
      compute: { module, entryPoint: "radixHistogram" },
    });

    this.scanPipeline = await this.device.createComputePipelineAsync({
      label: "radix_sort_scan_pipeline",
      layout: scanLayout,
      compute: { module, entryPoint: "radixScanGlobal" },
    });

    this.scatterPipeline = await this.device.createComputePipelineAsync({
      label: "radix_sort_scatter_pipeline",
      layout: scatterLayout,
      compute: { module, entryPoint: "radixScatter" },
    });

    this.uniformBindGroups = this.sortParamsBuffers.map((buffer, pass) =>
      this.device.createBindGroup({
        label: `radix_sort_uniform_bg_${pass}`,
        layout: uniformBgl,
        entries: [{ binding: 0, resource: { buffer } }],
      }),
    );

    this.scanBindGroup = this.device.createBindGroup({
      label: "radix_sort_scan_bg",
      layout: scanBgl,
      entries: [
        { binding: 0, resource: { buffer: this.histogramsBuffer } },
        { binding: 1, resource: { buffer: this.scannedOffsetsBuffer } },
      ],
    });
  }

  /**
   * Sorts `keysIn` and `valuesIn` in-place or into output buffers.
   * Returns `{ keys: GPUBuffer, values: GPUBuffer }` containing sorted elements.
   */
  public encodeSort(
    enc: GPUCommandEncoder,
    keysIn: GPUBuffer,
    valuesIn: GPUBuffer,
    count: number,
  ): { keys: GPUBuffer; values: GPUBuffer } {
    const sorted = this.encodeSortBindings(enc, { buffer: keysIn }, { buffer: valuesIn }, count);
    return { keys: sorted.keys.buffer, values: sorted.values.buffer };
  }

  /** Sorts slices of larger storage buffers without staging copies. Offsets must
   * satisfy the device's storage-buffer alignment (normally 256 bytes).
   *
   * `keyBits`: only the low bits are sorted (4 per pass). Valid keys must stay below
   * 2^keyBits − 1; 0xffffffff (unused slot) then still sorts last. The result is always back in
   * `keysIn`/`valuesIn` — an odd pass count ends with a copy from the ping-pong buffers. */
  public encodeSortBindings(
    enc: GPUCommandEncoder,
    keysIn: GPUBufferBinding,
    valuesIn: GPUBufferBinding,
    count: number,
    keyBits = 32,
  ): { keys: GPUBufferBinding; values: GPUBufferBinding } {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.maxElements) {
      throw new RangeError(
        `RadixSort count must be an integer in [0, ${this.maxElements}], got ${count}`,
      );
    }
    if (count === 0) return { keys: keysIn, values: valuesIn };
    if (keysIn.buffer === this.pingPongKeysBuffer || valuesIn.buffer === this.pingPongValuesBuffer) {
      throw new Error("RadixSort input buffers cannot be its internal ping-pong buffers");
    }
    this.validateBinding("keys", keysIn, count);
    this.validateBinding("values", valuesIn, count);
    const activeWg = Math.ceil(count / RadixSort.WORKGROUP_SIZE);
    const passes = Math.min(RadixSort.PASS_COUNT, Math.max(1, Math.ceil(keyBits / RadixSort.RADIX_BITS)));

    // Count and active workgroup count vary per invocation, while bitShift is fixed
    // per buffer. Writes are queued before the command buffer and remain pass-local
    // (every call encoded before one submit must therefore use the same count).
    if (count !== this.paramsCount) {
      this.paramsCount = count;
      for (let pass = 0; pass < RadixSort.PASS_COUNT; pass++) {
        this.device.queue.writeBuffer(
          this.sortParamsBuffers[pass]!,
          0,
          new Uint32Array([count, pass * RadixSort.RADIX_BITS, activeWg, 0]),
        );
      }
    }
    const [histogramBgs, scatterBgs] = this.bindGroupsFor(keysIn, valuesIn);

    // Wszystkie przebiegi (histogram → skan → rozrzut na każdą cyfrę) w JEDNYM compute passie:
    // kolejny dispatch widzi zapisy poprzedniego jak przy osobnych passach, a 3 passy na cyfrę
    // kosztowały begin/end i osobny zakres synchronizacji (kilkadziesiąt passów na krok).
    const body = (cp: GPUComputePassEncoder) => {
      for (let pass = 0; pass < passes; pass++) {
        const histogramBg = histogramBgs[pass & 1]!;
        const scatterBg = scatterBgs[pass & 1]!;

        // 1. Histogram
        cp.setPipeline(this.histogramPipeline);
        cp.setBindGroup(0, this.uniformBindGroups[pass]);
        cp.setBindGroup(1, histogramBg);
        cp.dispatchWorkgroups(activeWg);

        // 2. Skan
        cp.setPipeline(this.scanPipeline);
        cp.setBindGroup(0, this.uniformBindGroups[pass]);
        cp.setBindGroup(1, this.scanBindGroup);
        cp.dispatchWorkgroups(1);

        // 3. Rozrzut
        cp.setPipeline(this.scatterPipeline);
        cp.setBindGroup(0, this.uniformBindGroups[pass]);
        cp.setBindGroup(1, scatterBg);
        cp.dispatchWorkgroups(activeWg);
      }
    };
    if (this.encodePass) {
      this.encodePass(enc, this.label, body);
    } else {
      const cp = enc.beginComputePass({ label: this.label });
      body(cp);
      cp.end();
    }

    if (passes % 2 === 1) {
      // Wynik w ping-pongu — z powrotem do wejścia (wołający czytają posortowane w miejscu).
      enc.copyBufferToBuffer(this.pingPongKeysBuffer, 0, keysIn.buffer, keysIn.offset ?? 0, count * 4);
      enc.copyBufferToBuffer(this.pingPongValuesBuffer, 0, valuesIn.buffer, valuesIn.offset ?? 0, count * 4);
    }
    return { keys: keysIn, values: valuesIn };
  }

  private bindGroupsFor(
    keysIn: GPUBufferBinding,
    valuesIn: GPUBufferBinding,
  ): [[GPUBindGroup, GPUBindGroup], [GPUBindGroup, GPUBindGroup]] {
    const same = (a: GPUBufferBinding, b: GPUBufferBinding) =>
      a.buffer === b.buffer && (a.offset ?? 0) === (b.offset ?? 0) && a.size === b.size;
    const bound = this.boundTo;
    if (bound && this.histogramBgs && this.scatterBgs && same(bound.keys, keysIn) && same(bound.values, valuesIn)) {
      return [this.histogramBgs, this.scatterBgs];
    }
    const pingKeys: GPUBufferBinding = { buffer: this.pingPongKeysBuffer };
    const pingValues: GPUBufferBinding = { buffer: this.pingPongValuesBuffer };
    const histogram = (keys: GPUBufferBinding) =>
      this.device.createBindGroup({
        layout: this.histogramPipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: keys },
          { binding: 1, resource: { buffer: this.histogramsBuffer } },
        ],
      });
    const scatter = (srcK: GPUBufferBinding, srcV: GPUBufferBinding, dstK: GPUBufferBinding, dstV: GPUBufferBinding) =>
      this.device.createBindGroup({
        layout: this.scatterPipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: srcK },
          { binding: 1, resource: srcV },
          { binding: 2, resource: { buffer: this.scannedOffsetsBuffer } },
          { binding: 3, resource: dstK },
          { binding: 4, resource: dstV },
        ],
      });
    this.boundTo = { keys: { ...keysIn }, values: { ...valuesIn } };
    this.histogramBgs = [histogram(keysIn), histogram(pingKeys)];
    this.scatterBgs = [scatter(keysIn, valuesIn, pingKeys, pingValues), scatter(pingKeys, pingValues, keysIn, valuesIn)];
    return [this.histogramBgs, this.scatterBgs];
  }

  private validateBinding(label: string, binding: GPUBufferBinding, count: number) {
    const offset = binding.offset ?? 0;
    const available = binding.size ?? binding.buffer.size - offset;
    const alignment = this.device.limits.minStorageBufferOffsetAlignment;
    if (offset % alignment !== 0 || available < count * 4) {
      throw new RangeError(
        `RadixSort ${label} binding needs ${count * 4} bytes and ${alignment}-byte offset alignment, got offset=${offset}, size=${available}`,
      );
    }
  }

  public destroy() {
    for (const buffer of this.sortParamsBuffers) buffer.destroy();
    this.histogramsBuffer.destroy();
    this.scannedOffsetsBuffer.destroy();
    this.pingPongKeysBuffer.destroy();
    this.pingPongValuesBuffer.destroy();
  }
}
