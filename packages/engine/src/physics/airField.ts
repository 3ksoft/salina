/** Siatka pola powietrza: węzeł (i, j) leży w origin + (i, j)·dx, indeks w buforach to j·res + i. Przebieg
 * idzie po prostokącie [x0, x0 + w) × [y0, y0 + h), który pokrywa worldBounds. */
export interface AirGrid {
  readonly res: number;
  readonly dx: number;
  readonly origin: readonly [number, number];
  readonly x0: number;
  readonly y0: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Odczyt pola powietrza (Physics.readAirField): przewodność k po MPM, ciśnienie φ i stężenia air_gas, wiersze
 * y0..y0 + h − 1 prostokąta przebiegu, każdy pełnej szerokości res. Prędkość liczy się z k i φ tak jak w solverze.
 */
export class AirField {
  constructor(
    readonly grid: AirGrid,
    /** φ węzłów wierszy y0..y0 + h − 1 (indeks (j − y0)·res + i); puste, gdy odczyt bez przepływu. */
    readonly phi: Float32Array,
    /** Przewodność węzłów po MPM (air_k), te same wiersze. */
    readonly k: Float32Array,
    /** Stężenia (air_gas), cztery kanały na węzeł, te same wiersze; puste, gdy odczyt bez gazów. */
    readonly gas: Float32Array = new Float32Array(0),
    /** Wypór (Physics.air.buoyancy, lift) — prędkość liczy go ze składu i temperatury, gdy odczyt ma gazy. */
    readonly buoyancy = 0,
    readonly lift: readonly number[] = [0, 0, 0, 1],
  ) {}

  /** Kanał ch stężenia w węźle (0 — zużyte powietrze). */
  gasAt(i: number, j: number, ch = 0): number {
    return this.inside(i, j) && this.gas.length > 0 ? this.gas[this.index(i, j) * 4 + ch]! : 0;
  }

  /** „Temperatura wyporu” węzła: dot(lift, air_gas) jak w airSolve. */
  liftAt(i: number, j: number): number {
    let sum = 0;
    for (let ch = 0; ch < 4; ch++) sum += (this.lift[ch] ?? 0) * this.gasAt(i, j, ch);
    return sum;
  }

  /** Kanał ch stężenia w punkcie świata: dwuliniowo po otwartych węzłach (k > 0) — ściana nie rozcieńcza odczytu
   * przy niej. Punkt w ścianie: 0. */
  sample(x: number, y: number, ch = 0): number {
    const g = this.grid;
    const fx = (x - g.origin[0]) / g.dx;
    const fy = (y - g.origin[1]) / g.dx;
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const tx = fx - i;
    const ty = fy - j;
    let sum = 0;
    let weight = 0;
    for (const [di, dj, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]] as const) {
      if (this.kAt(i + di, j + dj) <= 0 || w <= 0) continue;
      sum += w * this.gasAt(i + di, j + dj, ch);
      weight += w;
    }
    return weight > 0 ? sum / weight : 0;
  }

  /** Czy węzeł leży w prostokącie przebiegu. */
  inside(i: number, j: number): boolean {
    const g = this.grid;
    return i >= g.x0 && i < g.x0 + g.w && j >= g.y0 && j < g.y0 + g.h;
  }

  private index(i: number, j: number): number {
    return (j - this.grid.y0) * this.grid.res + i;
  }

  phiAt(i: number, j: number): number {
    return this.inside(i, j) && this.phi.length > 0 ? this.phi[this.index(i, j)]! : 0;
  }

  kAt(i: number, j: number): number {
    return this.inside(i, j) ? this.k[this.index(i, j)]! : 0;
  }

  /** Prędkość przez ściankę między węzłem (i, j) a sąsiadem w prawo (axis 0) albo w górę (axis 1), wu/s,
   * dodatnia w stronę sąsiada: −k_f·(∇φ − b), k_f — średnia harmoniczna, b — wypór z temperatury na ściance (tylko
   * pionowej i tylko z gazami w odczycie), jak w airSolve. */
  faceVelocity(i: number, j: number, axis: 0 | 1): number {
    const ni = axis === 0 ? i + 1 : i;
    const nj = axis === 1 ? j + 1 : j;
    const ka = this.kAt(i, j);
    const kb = this.kAt(ni, nj);
    if (ka <= 0 || kb <= 0) return 0;
    const kf = (2 * ka * kb) / (ka + kb);
    const lift = axis === 1 ? (this.buoyancy * (this.liftAt(i, j) + this.liftAt(ni, nj))) / 2 : 0;
    return -kf * ((this.phiAt(ni, nj) - this.phiAt(i, j)) / this.grid.dx - lift);
  }

  /** Prędkość powietrza w węźle: średnia ścianek po obu stronach w każdej osi. */
  velocity(i: number, j: number): [number, number] {
    return [
      (this.faceVelocity(i - 1, j, 0) + this.faceVelocity(i, j, 0)) / 2,
      (this.faceVelocity(i, j - 1, 1) + this.faceVelocity(i, j, 1)) / 2,
    ];
  }

  /** Węzeł najbliższy punktowi świata. */
  node(x: number, y: number): [number, number] {
    const g = this.grid;
    return [Math.round((x - g.origin[0]) / g.dx), Math.round((y - g.origin[1]) / g.dx)];
  }

  /** Wydatek (wu²/s) przez pionowy odcinek x = const od y0 do y1 (świat), dodatni w prawo — suma
   * prędkości ścianek × dx. Odcinek w poziomie (y = const, od x0 do x1) z axis 1, dodatni w górę. */
  flux(axis: 0 | 1, at: number, from: number, to: number): number {
    const g = this.grid;
    const line = Math.floor(((axis === 0 ? at - g.origin[0] : at - g.origin[1]) / g.dx));
    const lo = Math.round((Math.min(from, to) - (axis === 0 ? g.origin[1] : g.origin[0])) / g.dx);
    const hi = Math.round((Math.max(from, to) - (axis === 0 ? g.origin[1] : g.origin[0])) / g.dx);
    let sum = 0;
    for (let s = lo; s <= hi; s++) sum += axis === 0 ? this.faceVelocity(line, s, 0) : this.faceVelocity(s, line, 1);
    return sum * g.dx;
  }
}
