import { TUNING } from "./tuning";
import { RAGDOLL_ASPECT } from "./ragdoll";

// Prefaby zabawki: gołe obiekty elementów w formacie, który rozumie loadExcalidrawScene
// (ten sam customData.salina co stampy z excalidraw library) — ale budowane literałami,
// bez pakietu @excalidraw/excalidraw, więc w bundlu nie ma Reacta ani edytora.
//
// Konwencja współrzędnych: prefaby przyjmują WORLD units (środek elementu), a element
// dostaje px excalidrawowe (scale 10 px = 1 unit, oś Y w dół) — dokładnie odwrotność
// toWorld z loadera, żeby gamearea wycentrowana w (0,0) dawała world 1:1.

export const SCALE = 10;
export const WORLD_HALF_W = 18;
export const WORLD_HALF_H = 32;

export type ToyElement = {
  id: string;
  type: "rectangle" | "ellipse" | "diamond" | "line" | "arrow";
  x: number;
  y: number;
  width: number;
  height: number;
  angle?: number;
  points?: number[][];
  customData?: unknown;
};

export type ToyScene = { elements: ToyElement[] };

let nextId = 1;
const uid = (prefix: string) => `toy-${prefix}-${nextId++}`;

const salina = (kind: string, props: Record<string, unknown> = {}) => ({
  salina: { version: 1, kind, props },
});

// Element o środku w world (wx, wy) i rozmiarze world w×h.
const worldEl = (
  type: ToyElement["type"],
  prefix: string,
  wx: number,
  wy: number,
  w: number,
  h: number,
  customData: unknown,
): ToyElement => ({
  id: uid(prefix),
  type,
  x: wx * SCALE - (w * SCALE) / 2,
  y: -wy * SCALE - (h * SCALE) / 2,
  width: w * SCALE,
  height: h * SCALE,
  customData,
});

export const gameareaElement = (): ToyElement =>
  worldEl("rectangle", "gamearea", 0, 0, WORLD_HALF_W * 2, WORLD_HALF_H * 2, salina("gamearea"));

// Globalna grawitacja jako force zone na całą planszę (jak stamp "G" w sandboxie).
// Trzymana jako encja world → ZoneSystem; tryby grawitacji (tilt/zero) mutują jej wektor.
const gravityElement = (g: number): ToyElement =>
  worldEl(
    "rectangle",
    "gravity",
    0,
    0,
    WORLD_HALF_W * 2,
    WORLD_HALF_H * 2,
    salina("force", {
      field: "gravity",
      accelerationX: 0,
      accelerationY: -g,
      buoyancy: true,
    }),
  );

/** Scena startowa: pusta plansza + grawitacja. Ściany daje worldBounds (kontakt "rock"). */
export const initialScene = (gravity: number): ToyScene => ({
  elements: [gameareaElement(), gravityElement(gravity)],
});

const rand = (a: number, b: number) => a + Math.random() * (b - a);

// --- Prefaby rzucane w runtime (jeden element + gamearea jako mini-scena) ---
// breakThreshold: 0 = niezniszczalne. Celowo: na Androidzie constrainty potrafią strzelać
// same (solver/driver — w trakcie diagnozy), a duże kształty do multi-toucha muszą przeżyć
// łapanie dwoma palcami. Zrywanie wróci jako opcja, jak solver będzie stabilny na mobile.

// Koło/kwadrat/deska + ragdoll. Balloon+rope wrócą w innej formie (osobna obsługa),
// diamond wykopany na rzecz planka (decyzja 2026-07-21). Ragdoll nie jest elementem
// excalidraw — spawnuje go spawnRagdoll (spawn.ts), tu ma tylko wymiary do ghosta.
export type SpawnShape = "circle" | "square" | "plank" | "ragdoll";

/** Wymiary prefaba w world units (rope: w = długość). Losowane RAZ na gest spawnu —
 * ghost-podgląd i faktyczny spawn muszą pokazywać te same wymiary. */
export type PrefabDims = { w: number; h: number };

export const rollDims = (shape: SpawnShape, mpm = false): PrefabDims => {
  const D = TUNING.spawn.dims;
  switch (shape) {
    case "circle": {
      if (mpm) return { w: D.mpmBlobDiameter, h: D.mpmBlobDiameter }; // promień = w/2
      const d = rand(...D.circle);
      return { w: d, h: d * rand(...D.circleAspect) };
    }
    case "square": {
      const d = rand(...D.square);
      return { w: d, h: d };
    }
    case "plank":
      return { w: rand(...D.plank), h: rand(...D.plankThickness) };
    case "ragdoll": {
      const h = rand(...TUNING.ragdoll.height);
      return { w: h * RAGDOLL_ASPECT, h };
    }
  }
};

export const spawnPrefab = (
  shape: SpawnShape,
  material: string,
  wx: number,
  wy: number,
  dims: PrefabDims = rollDims(shape),
  /** Próg zrywania w % (jak panel sandboxa; 0 = niezniszczalne — default toya). */
  breakPercent = 0,
): ToyElement => {
  const solid = (extra: Record<string, unknown> = {}) =>
    salina("solid", { material, breakThreshold: breakPercent, ...extra });
  switch (shape) {
    case "circle":
      return worldEl("ellipse", "circle", wx, wy, dims.w, dims.h, solid());
    case "square":
      return worldEl("rectangle", "square", wx, wy, dims.w, dims.h, solid());
    case "plank":
      return worldEl("rectangle", "plank", wx, wy, dims.w, dims.h, solid());
    case "ragdoll":
      throw new Error("ragdoll nie jest elementem excalidraw — spawnuje go spawnRagdoll");
  }
};

/** Mini-scena do runtime'owego spawnu: gamearea (wymagana przez loader) + prefab. */
export const spawnScene = (element: ToyElement): ToyScene => ({
  elements: [gameareaElement(), element],
});

/** Clamp pozycji spawnu do wnętrza planszy (margines = pół prefaba). */
export const clampToWorld = (wx: number, wy: number, margin = 2.5): [number, number] => [
  Math.min(Math.max(wx, -WORLD_HALF_W + margin), WORLD_HALF_W - margin),
  Math.min(Math.max(wy, -WORLD_HALF_H + margin), WORLD_HALF_H - margin),
];
