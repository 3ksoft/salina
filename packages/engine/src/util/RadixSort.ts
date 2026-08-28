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
  private scatterBindGroups: GPUBindGroup[] = []; // [pass 0..7 ping/pong]

  constructor(device: GPUDevice, maxElements: number) {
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
   * satisfy the device's storage-buffer alignment (normally 256 bytes). */
  public encodeSortBindings(
    enc: GPUCommandEncoder,
    keysIn: GPUBufferBinding,
    valuesIn: GPUBufferBinding,
    count: number,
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

    // Count and active workgroup count vary per invocation, while bitShift is fixed
    // per buffer. Writes are queued before the command buffer and remain pass-local.
    for (let pass = 0; pass < RadixSort.PASS_COUNT; pass++) {
      this.device.queue.writeBuffer(
        this.sortParamsBuffers[pass]!,
        0,
        new Uint32Array([count, pass * RadixSort.RADIX_BITS, activeWg, 0]),
      );
    }

    // 8 passes for 32 bits (4 bits per pass)
    let srcKeys = keysIn;
    let srcValues = valuesIn;
    let dstKeys: GPUBufferBinding = { buffer: this.pingPongKeysBuffer };
    let dstValues: GPUBufferBinding = { buffer: this.pingPongValuesBuffer };

    for (let pass = 0; pass < RadixSort.PASS_COUNT; pass++) {
      // Create bind groups for histogram & scatter passes dynamically or cached
      const histogramBg = this.device.createBindGroup({
        layout: this.histogramPipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: srcKeys },
          { binding: 1, resource: { buffer: this.histogramsBuffer } },
        ],
      });

      const scatterBg = this.device.createBindGroup({
        layout: this.scatterPipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: srcKeys },
          { binding: 1, resource: srcValues },
          { binding: 2, resource: { buffer: this.scannedOffsetsBuffer } },
          { binding: 3, resource: dstKeys },
          { binding: 4, resource: dstValues },
        ],
      });

      // 1. Histogram pass
      const pass1 = enc.beginComputePass({ label: `radix_histogram_pass_${pass}` });
      pass1.setPipeline(this.histogramPipeline);
      pass1.setBindGroup(0, this.uniformBindGroups[pass]);
      pass1.setBindGroup(1, histogramBg);
      pass1.dispatchWorkgroups(activeWg);
      pass1.end();

      // 2. Scan pass
      const pass2 = enc.beginComputePass({ label: `radix_scan_pass_${pass}` });
      pass2.setPipeline(this.scanPipeline);
      pass2.setBindGroup(0, this.uniformBindGroups[pass]);
      pass2.setBindGroup(1, this.scanBindGroup);
      pass2.dispatchWorkgroups(1);
      pass2.end();

      // 3. Scatter pass
      const pass3 = enc.beginComputePass({ label: `radix_scatter_pass_${pass}` });
      pass3.setPipeline(this.scatterPipeline);
      pass3.setBindGroup(0, this.uniformBindGroups[pass]);
      pass3.setBindGroup(1, scatterBg);
      pass3.dispatchWorkgroups(activeWg);
      pass3.end();

      // Swap src and dst for next pass
      const tmpK = srcKeys;
      const tmpV = srcValues;
      srcKeys = dstKeys;
      srcValues = dstValues;
      dstKeys = tmpK;
      dstValues = tmpV;
    }

    return { keys: srcKeys, values: srcValues };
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
