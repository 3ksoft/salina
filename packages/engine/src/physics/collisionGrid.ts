import * as S from "../util";

/** Siatka kolizji XPBD (collision_grid, constraint_grid): komórka (cx, cy) obejmuje
 * origin + [cx, cx + 1)·cellSize × [cy, cy + 1)·cellSize, klucz cx + cy·width. Patrz Physics.collisionGrid. */
export interface CollisionGrid {
  readonly origin: readonly [number, number];
  readonly cellSize: number;
  readonly width: number;
  readonly height: number;
  /** Prostokąt z worldBounds nie zmieścił się w ENGINE.COLLISION_GRID_SIZE i został przycięty. */
  readonly clamped: boolean;
}

/** Najmniejszy prostokąt siatki kolizji: kwadrat, który pokrywała stała siatka 64 × 64 po 1.6 wu sprzed 0.3.0. */
const COLLISION_GRID_MIN_HALF = 51.2;

/**
 * Siatka kolizji dla worldBounds: prostokąt worldBounds rozszerzony do co najmniej [-51.2, 51.2]².
 * Rozszerzenie zamiast samego worldBounds, bo świat mieszczący się w tym kwadracie (domyślne
 * [-25.6, -51.2, 25.6, 51.2] i prawie wszystkie gry) dostaje wtedy dokładnie dawną siatkę: te same
 * komórki, ta sama kolejność kontaktów, ten sam wynik. Ciaśniejsza siatka dla małego świata nic by nie
 * dała (64² komórek czyści się za grosze), a cząstki tuż za worldBounds (teren pod podłogą, kolce za
 * ścianą) straciłyby własne komórki i zbiły się w skrajnych.
 * Za duży prostokąt przycina najpierw dłuższą oś (pas zostaje pasem — krótka oś to zwykle cała
 * wysokość gry), wycentrowaną na środku świata; cząstki poza siatką lądują w skrajnych komórkach.
 */
export function collisionGridFor(
  worldBounds: readonly number[],
  cellSize: number = S.SimulationParamsDefaults.collisionGridCellSize,
  capacity: number = S.ENGINE.COLLISION_GRID_SIZE,
): CollisionGrid {
  const cs = Number.isFinite(cellSize) && cellSize > 0 ? cellSize : S.SimulationParamsDefaults.collisionGridCellSize;
  const axis = (lo: number | undefined, hi: number | undefined) => {
    const a = Math.min(lo ?? 0, -COLLISION_GRID_MIN_HALF);
    const b = Math.max(hi ?? 0, COLLISION_GRID_MIN_HALF);
    // 1e-6: 102.4 / 1.6 w double to 63.99…9 albo 64.00…1 — ma wyjść równe 64.
    const cells = Math.ceil((b - a) / cs - 1e-6);
    const center = Number.isFinite(a + b) ? (a + b) / 2 : 0;
    return { a, cells: Number.isFinite(cells) ? Math.max(1, cells) : Infinity, center };
  };
  const x = axis(worldBounds[0], worldBounds[2]);
  const y = axis(worldBounds[1], worldBounds[3]);
  let width = x.cells;
  let height = y.cells;
  const clamped = width * height > capacity;
  if (clamped) {
    const side = Math.floor(Math.sqrt(capacity));
    if (Math.min(width, height) > side) {
      width = side;
      height = side;
    } else if (width >= height) {
      width = Math.floor(capacity / height);
    } else {
      height = Math.floor(capacity / width);
    }
  }
  const origin = (ax: { a: number; cells: number; center: number }, cells: number) =>
    cells === ax.cells ? ax.a : ax.center - (cells * cs) / 2;
  return { origin: [origin(x, width), origin(y, height)], cellSize: cs, width, height, clamped };
}
