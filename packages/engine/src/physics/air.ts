import * as S from "../util";
import { ENGINE } from "../util";
import type { GpuResources, PhysicsRuntime } from "../physics.runtime";
import { AirField, type AirGrid } from "./airField";
import { readStaged } from "./readback";

/** Konfiguracja pola powietrza — opis pól i wartości domyślne przy AirConfig w schema/api.ts. */
export type AirConfig = S.AirConfig;

/** Port pola powietrza bez działania (domyślne pól jak w schemacie). */
export const emptyAirPort = (): S.AirPort => ({ fixed: false, pressure: 0, source: 0, maxPressure: 20, pair: 0 });

/** To, czego pole powietrza potrzebuje od Physics. GPU jest dostępne dopiero po Physics.init. */
export interface AirHost {
  gpu(): { device: GPUDevice; buffers: GpuResources; runtime: PhysicsRuntime };
  /** Siatka MPM: rozdzielczość, krok i położenie węzła (0, 0). */
  mpmDomain(): { res: number; dx: number; origin: [number, number] };
  worldBounds(): readonly number[];
  /** Gęstość wody MPM — skala fluidBlocking. */
  waterDensity(): number;
  ambientTemp(): number;
  /** clear(): siatka MPM do zera (trwałe pola węzła air_*), dopisane do tego enkodera. */
  clearMpmGrid(enc: GPUCommandEncoder): void;
}

export interface Air extends AirConfig {}

/**
 * Pole powietrza (wentylacja): przepływ potencjalny na węzłach siatki MPM — patrz S.AirPort. Gra opisuje
 * węzły przez setCells (przewodność, port) i porty przez setPort; prędkość i stężenia czyta read. Liczy się
 * raz na krok po podkrokach, gdy enabled. Pola konfiguracji (enabled, iterations…) — S.AirConfig.
 */
export class Air {
  /** Porty na CPU (indeks = bajt portu w węźle; 0 nieużywany). */
  private ports: S.AirPort[] = Array.from({ length: ENGINE.AIR_PORTS }, () => emptyAirPort());
  /** Źródła gazów (setSources) — idą z AirPass co krok. */
  private sources: S.AirSource[] = [];
  /** AirPass parzystości 1 (parzystość 0 to bufor air_pass z artefaktu). */
  private passOdd: GPUBuffer | null = null;
  private passCpu = new ArrayBuffer(S.SIZEOF_AirPass);

  constructor(private readonly host: AirHost) {
    this.resetConfig();
  }

  /** Konfiguracja z powrotem domyślna (wartości domyślne S.api.AirConfig); węzłów, portów i stężeń nie rusza. */
  resetConfig() {
    Object.assign(this, S.api.AirConfig.assert({}));
  }

  /** Siatka pola: siatka MPM i prostokąt węzłów pokrywający worldBounds (szerokość parzysta, bo red-black dzieli
   * wiersz na pary). Zależy od mpmCellSize i worldBounds. */
  get grid(): AirGrid {
    const { res, dx, origin } = this.host.mpmDomain();
    const wb = this.host.worldBounds();
    const clampNode = (v: number) => Math.min(res - 1, Math.max(0, v));
    const x0 = clampNode(Math.floor((wb[0]! - origin[0]) / dx));
    const y0 = clampNode(Math.floor((wb[1]! - origin[1]) / dx));
    const x1 = clampNode(Math.ceil((wb[2]! - origin[0]) / dx));
    const y1 = clampNode(Math.ceil((wb[3]! - origin[1]) / dx));
    let w = x1 - x0 + 1;
    if (w % 2 === 1) w = x0 + w < res ? w + 1 : w - 1;
    return { res, dx, origin, x0, y0, w, h: y1 - y0 + 1 };
  }

  /**
   * Węzły w prostokącie [x0, x0 + w) × [y0, y0 + h) siatki (grid), wiersz po wierszu od dołu: bity 0–7
   * przewodność (0 — ściana, 255 — wolne powietrze), 8–15 port (0 — bez portu). Zostaje do następnego
   * wywołania na tych węzłach; gra pisze cały świat na starcie, potem przekopane kawałki.
   */
  setCells(x0: number, y0: number, w: number, h: number, cells: Uint32Array<ArrayBuffer>) {
    const { device, buffers } = this.host.gpu();
    const { res } = this.host.mpmDomain();
    if (x0 < 0 || y0 < 0 || x0 + w > res || y0 + h > res) {
      throw new Error(`air.setCells: prostokąt ${x0},${y0} ${w}×${h} poza siatką ${res}².`);
    }
    if (cells.length < w * h) throw new Error(`air.setCells: ${cells.length} węzłów na prostokąt ${w}×${h}.`);
    const bytes = Uint32Array.BYTES_PER_ELEMENT;
    if (x0 === 0 && w === res) {
      device.queue.writeBuffer(buffers.airCellsBuffer, y0 * res * bytes, cells, 0, w * h);
      return;
    }
    for (let j = 0; j < h; j++) {
      device.queue.writeBuffer(buffers.airCellsBuffer, ((y0 + j) * res + x0) * bytes, cells, j * w, w);
    }
  }

  /** Port o numerze id (1..ENGINE.AIR_PORTS − 1) — bajt portu w setCells. */
  setPort(id: number, port: Partial<S.AirPort>) {
    if (!(id >= 1 && id < ENGINE.AIR_PORTS)) throw new Error(`air.setPort: port ${id} poza 1..${ENGINE.AIR_PORTS - 1}.`);
    const { device, buffers } = this.host.gpu();
    this.ports[id] = { ...emptyAirPort(), ...port };
    const raw = new ArrayBuffer(S.SIZEOF_AirPort);
    S.serializeAirPort(this.ports[id], new DataView(raw), 0);
    device.queue.writeBuffer(buffers.airPortsBuffer, id * S.SIZEOF_AirPort, raw);
  }

  /** Źródła gazów (oddech, kaganek) — zastępuje cały zestaw, do ENGINE.AIR_SOURCES. Gra woła co klatkę
   * z bieżącymi pozycjami. */
  setSources(list: readonly S.AirSource[]) {
    if (list.length > ENGINE.AIR_SOURCES) {
      throw new Error(`air.setSources: ${list.length} źródeł ponad ENGINE.AIR_SOURCES=${ENGINE.AIR_SOURCES}.`);
    }
    this.sources = list.map((s) => ({ pos: [s.pos[0], s.pos[1]], radius: s.radius, rate: [...s.rate] as S.AirSource["rate"] }));
  }

  /** Węzły, porty, źródła, ciśnienie i stężenia do zera (bez portów cały świat to ściana). Konfiguracja zostaje. */
  clear() {
    for (let id = 1; id < ENGINE.AIR_PORTS; id++) this.ports[id] = emptyAirPort();
    this.sources = [];
    const { device, buffers: b } = this.host.gpu();
    const enc = device.createCommandEncoder();
    for (const buf of [b.airCellsBuffer, b.airKBuffer, b.airPhiBuffer, b.airPortsBuffer, b.airGasBuffer, b.airGasTmpBuffer]) {
      enc.clearBuffer(buf);
    }
    // Pole powietrza w węzłach MPM (air_*) i pozostałe pola siatki.
    this.host.clearMpmGrid(enc);
    device.queue.submit([enc.finish()]);
  }

  /**
   * Odczyt pola z ostatniego kroku (wiersze prostokąta grid): przewodność zawsze, φ (prędkość) i stężenia
   * na życzenie — φ to 4 B, stężenia 16 B na węzeł.
   */
  async read(o: { flow?: boolean; gas?: boolean } = {}): Promise<AirField> {
    const flow = o.flow ?? true;
    const gas = o.gas ?? true;
    const { device, buffers: b } = this.host.gpu();
    const grid = this.grid;
    const nodes = grid.res * grid.h;
    const scalar = nodes * 4;
    const offset = grid.y0 * grid.res;
    const size = scalar * (1 + (flow ? 1 : 0)) + (gas ? scalar * 4 : 0);
    const raw = await readStaged(device, size, "air_field_staging", (enc, staging) => {
      enc.copyBufferToBuffer(b.airKBuffer, offset * 4, staging, 0, scalar);
      if (flow) enc.copyBufferToBuffer(b.airPhiBuffer, offset * 4, staging, scalar, scalar);
      if (gas) enc.copyBufferToBuffer(b.airGasBuffer, offset * 16, staging, scalar * (flow ? 2 : 1), scalar * 4);
    }, (mapped) => mapped.slice(0));
    return new AirField(
      grid,
      flow ? new Float32Array(raw, scalar, nodes) : new Float32Array(0),
      new Float32Array(raw, 0, nodes),
      gas ? new Float32Array(raw, scalar * (flow ? 2 : 1), nodes * 4) : new Float32Array(0),
      this.buoyancy,
      this.lift,
    );
  }

  /** Stężenia do zapisu gry: cztery kanały na węzeł prostokąta grid (wiersz po wierszu, w × h). */
  async exportGas(): Promise<Float32Array> {
    const f = await this.read({ flow: false, gas: true });
    const { res, x0, w, h } = f.grid;
    const out = new Float32Array(w * h * 4);
    for (let j = 0; j < h; j++) out.set(f.gas.subarray((j * res + x0) * 4, (j * res + x0 + w) * 4), j * w * 4);
    return out;
  }

  /** Stężenia z exportGas (ta sama siatka: mpmCellSize i worldBounds). */
  importGas(data: Float32Array) {
    const { x0, y0, w, h } = this.grid;
    if (data.length !== w * h * 4) throw new Error(`air.importGas: ${data.length} liczb na prostokąt ${w}×${h}×4.`);
    this.patchGas(x0, y0, w, h, data);
  }

  /** Stężenia w prostokącie [x0, x0 + w) × [y0, y0 + h) węzłów siatki (grid), cztery kanały na węzeł, wiersz po
   * wierszu od dołu — np. wybuch zeruje metan tam, gdzie się spalił. Reszta pola bez zmian. */
  patchGas(x0: number, y0: number, w: number, h: number, data: Float32Array) {
    const { res } = this.grid;
    if (x0 < 0 || y0 < 0 || x0 + w > res || y0 + h > res) throw new Error(`air.patchGas: prostokąt ${x0},${y0} ${w}×${h} poza siatką ${res}².`);
    if (data.length < w * h * 4) throw new Error(`air.patchGas: ${data.length} liczb na prostokąt ${w}×${h}×4.`);
    const { device, buffers } = this.host.gpu();
    const copy = new Float32Array(data);
    for (let j = 0; j < h; j++) {
      device.queue.writeBuffer(buffers.airGasBuffer, ((y0 + j) * res + x0) * 16, copy, j * w * 4, w * 4);
    }
  }

  /** @internal Przebieg kroku (Physics): airPrepare, iterations × (parzystość 0, 1) airSolve, airGas i kopia
   * stężeń z powrotem. */
  encode(enc: GPUCommandEncoder, dt: number) {
    const { device, buffers, runtime } = this.host.gpu();
    const prepare = runtime.programs.airPrepare;
    const solve = runtime.programs.airSolve;
    const gas = runtime.programs.airGas;
    if (!prepare || !solve || !gas) return;
    const grid = this.grid;
    if (grid.w < 2 || grid.h < 1) return;
    const fluidBlocking = this.fluidBlocking / (grid.dx * grid.dx * this.host.waterDensity());
    this.passOdd ??= device.createBuffer({
      label: "air_pass_odd",
      size: S.SIZEOF_AirPass,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const odd = this.passOdd;
    const even = buffers.airPassBuffer;
    const sources = Array.from({ length: ENGINE.AIR_SOURCES }, (_, i) => this.sources[i] ?? { pos: [0, 0], radius: 0, rate: [0, 0, 0, 0] });
    const view = new DataView(this.passCpu);
    for (const parity of [0, 1]) {
      S.serializeAirPass(
        {
          parity,
          res: grid.res,
          x0: grid.x0,
          y0: grid.y0,
          w: grid.w,
          h: grid.h,
          omega: this.omega,
          fluidBlocking,
          grainBlocking: this.grainBlocking,
          dt,
          dx: grid.dx,
          origin: [grid.origin[0], grid.origin[1]],
          diffusion: [...this.diffusion],
          drift: [...this.drift],
          buoyancy: this.buoyancy,
          lift: [...this.lift],
          ambient: this.host.ambientTemp(),
          fireHeat: this.fireHeat,
          heatCap: this.heatCap,
          wallCooling: this.wallCooling,
          airCooling: this.airCooling,
          burnGas: [...this.burnGas],
          burnStarved: [...this.burnStarved],
          chokeAt: this.chokeAt,
          smokeGas: [...this.smokeGas],
          sourceCount: this.sources.length,
          sources: sources as S.AirPass["sources"],
        },
        view,
        0,
      );
      device.queue.writeBuffer(parity === 0 ? even : odd, 0, this.passCpu);
    }
    const nodes = grid.w * grid.h;
    runtime.engine.encodeComputePass(
      enc,
      (pass) => {
        pass.run(prepare, { workgroups: [Math.ceil(nodes / 64)] }, { resources: { air_pass: even } });
        const half = Math.ceil(nodes / 2 / 64);
        for (let it = 0; it < this.iterations; it++) {
          pass.run(solve, { workgroups: [half] }, { resources: { air_pass: even } });
          pass.run(solve, { workgroups: [half] }, { resources: { air_pass: odd } });
        }
        pass.run(gas, { workgroups: [Math.ceil(nodes / 64)] }, { resources: { air_pass: even } });
      },
      { label: "pass_air" },
    );
    const rows = grid.y0 * grid.res * 16;
    enc.copyBufferToBuffer(buffers.airGasTmpBuffer, rows, buffers.airGasBuffer, rows, grid.h * grid.res * 16);
  }
}
