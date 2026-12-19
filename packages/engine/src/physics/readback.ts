/**
 * Jednorazowy odczyt: `encode` nagrywa kopie do świeżego bufora staging (i ewentualnie czyści źródła),
 * a `decode` dostaje zmapowaną pamięć. Dekoder musi skopiować dane przed odmapowaniem bufora.
 */
export async function readStaged<T>(
  device: GPUDevice, size: number, label: string,
  encode: (enc: GPUCommandEncoder, staging: GPUBuffer) => void,
  decode: (raw: ArrayBuffer) => T,
): Promise<T> {
  const staging = device.createBuffer({
    label, size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const enc = device.createCommandEncoder({ label });
    encode(enc, staging);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    return decode(staging.getMappedRange());
  } finally {
    staging.destroy();
  }
}

/** Jednorazowy odczyt jednego zakresu bufora. */
export function readBuffer<T>(
  device: GPUDevice, source: GPUBuffer, offset: number, size: number,
  label: string, decode: (raw: ArrayBuffer) => T,
): Promise<T> {
  return readStaged(device, size, label, (enc, staging) => enc.copyBufferToBuffer(source, offset, staging, 0, size), decode);
}

export function readWords(
  device: GPUDevice, source: GPUBuffer, offset: number, count: number, label: string,
): Promise<Uint32Array> {
  if (count === 0) return Promise.resolve(new Uint32Array());
  return readBuffer(device, source, offset, count * Uint32Array.BYTES_PER_ELEMENT, label,
    raw => new Uint32Array(raw.slice(0)));
}

export function readRecords<T>(
  device: GPUDevice, source: GPUBuffer, count: number, stride: number,
  label: string, deserialize: (view: DataView, offset: number) => T,
): Promise<T[]> {
  if (count === 0) return Promise.resolve([]);
  return readBuffer(device, source, 0, count * stride, label, raw => {
    const view = new DataView(raw);
    const records: T[] = [];
    for (let i = 0; i < count; i++) records.push(deserialize(view, i * stride));
    return records;
  });
}

/** Slot pierścienia: bufor staging w locie i epoka pierścienia z chwili, gdy go zajęto. */
export interface ReadbackSlot {
  readonly buffer: GPUBuffer;
  pending: boolean;
  epoch: number;
}

/**
 * Pierścień odczytów co krok (zdarzenia, raporty, sensory): krok bierze wolny slot (`acquire`), koduje do
 * niego kopię, a po submit `take` czeka na mapAsync i oddaje kopię danych. Bez wolnego slotu krok odczyt
 * pomija — źródło na GPU zbiera dalej albo kolejny krok poda świeższy stan. `invalidate` (reset, nowy
 * układ indeksów) sprawia, że odczyty w locie oddają null zamiast danych o starym świecie.
 */
export class ReadbackRing {
  private readonly slots: ReadbackSlot[];
  private epoch = 0;

  constructor(device: GPUDevice, label: string, readonly size: number, count: number) {
    this.slots = Array.from({ length: count }, (_, i) => ({
      buffer: device.createBuffer({
        label: `${label}_${i}`,
        size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
      pending: false,
      epoch: 0,
    }));
  }

  /** Wolny slot (od teraz zajęty) albo undefined. */
  acquire(): ReadbackSlot | undefined {
    const slot = this.slots.find((s) => !s.pending);
    if (!slot) return undefined;
    slot.pending = true;
    slot.epoch = this.epoch;
    return slot;
  }

  invalidate() {
    this.epoch++;
  }

  /** Kopia `size` pierwszych bajtów slotu po zakończeniu kroku na GPU; zwalnia slot. null — pierścień
   * unieważniony w międzyczasie albo odczyt się nie udał (urządzenie zniknęło). */
  async take(slot: ReadbackSlot, size = this.size): Promise<ArrayBuffer | null> {
    try {
      await slot.buffer.mapAsync(GPUMapMode.READ);
      const copy = slot.buffer.getMappedRange(0, size).slice(0);
      slot.buffer.unmap();
      return slot.epoch === this.epoch ? copy : null;
    } catch (error) {
      if (slot.buffer.mapState === "mapped") slot.buffer.unmap();
      console.warn(`[PHYS] readback ${slot.buffer.label} failed`, error);
      return null;
    } finally {
      slot.pending = false;
    }
  }
}
