import {
  DEFAULT_FLUID_MATERIALS,
  DEFAULT_GAS_MATERIALS,
  DEFAULT_SOLID_MATERIALS,
  type FluidType,
  type GasType,
  type SolidType,
} from "../../../engine/src/util";

export const SALINA_CUSTOM_DATA_VERSION = 1;

export type SalinaKind =
  | "gamearea"
  | "solid"
  | "fluid"
  | "gas"
  | "force"
  | "fan"
  | "hole"
  | "heater"
  | "absorber"
  | "emitter";

export interface SalinaCustomData<K extends SalinaKind = SalinaKind> {
  version: 1;
  kind: K;
  props: Record<string, unknown>;
}

// Wspólne opcjonalne pola każdego wariantu SalinaField.
type SalinaFieldBase = {
  /** Warunkowa widoczność w panelu — np. buoyancy tylko dla field="gravity". */
  visibleIf?: (props: Record<string, unknown>) => boolean;
};

export type SalinaField = SalinaFieldBase &
  (
  | {
      type: "number";
      label?: string;
      description?: string;
      default?: number;
      min?: number;
      max?: number;
      step?: number;
      integer?: boolean;
    }
  | {
      type: "boolean";
      label?: string;
      description?: string;
      default?: boolean;
    }
  | {
      type: "string";
      label?: string;
      description?: string;
      default?: string;
    }
  | {
      type: "enum";
      label?: string;
      description?: string;
      default?: string;
      options: readonly { label: string; value: string }[];
    }
  | {
      type: "object";
      label?: string;
      description?: string;
      fields: SalinaObjectSchema;
    }
  );

export type SalinaObjectSchema = Record<string, SalinaField>;

export const SALINA_KIND_LABELS: Record<SalinaKind, string> = {
  gamearea: "Game Area",
  solid: "XPBD Solid",
  fluid: "MPM Fluid",
  gas: "MPM Gas",
  force: "Force Zone",
  fan: "Fan",
  hole: "Hole (cut solid)",
  heater: "Heater",
  absorber: "Absorber",
  emitter: "Emitter",
};

export const SALINA_KIND_OPTIONS = (Object.keys(SALINA_KIND_LABELS) as SalinaKind[]).map((kind) => ({
  label: SALINA_KIND_LABELS[kind],
  value: kind,
}));

const enumOptions = <T extends string>(values: readonly T[]) =>
  values.map((value) => ({ label: value, value }));

const solidMaterialOptions = enumOptions(Object.keys(DEFAULT_SOLID_MATERIALS) as SolidType[]);
const fluidMaterialOptions = enumOptions(Object.keys(DEFAULT_FLUID_MATERIALS) as FluidType[]);
const gasMaterialOptions = enumOptions(Object.keys(DEFAULT_GAS_MATERIALS) as GasType[]);
// Emitter emituje dowolny materiał MPM (płyn lub gaz).
const mpmMaterialOptions = [...fluidMaterialOptions, ...gasMaterialOptions];

// Kształt stref nie jest polem — bierze się z typu narysowanego elementu
// (rectangle→box, ellipse→circle/ellipse, diamond→rhombus). Patrz elementSdf w excalidraw.ts.

// Wspólne pola schedulingu (jednorazowe progi klatek; -1 = off). Dołączane do kindów z `enabled`.
const scheduleFields: SalinaObjectSchema = {
  enableOnFrame: { type: "number", label: "Enable on frame #", default: -1, min: -1, max: 1000000, step: 1, integer: true },
  disableOnFrame: { type: "number", label: "Disable on frame #", default: -1, min: -1, max: 1000000, step: 1, integer: true },
};

export const SALINA_SCHEMAS: Record<SalinaKind, SalinaObjectSchema> = {
  gamearea: {
    // Granica gamearea jest obsługiwana przez worldBounds z kontaktem rock w shaderach.
  },
  solid: {
    material: { type: "enum", label: "Material", default: "rock", options: solidMaterialOptions },
    radius: { type: "number", label: "Particle radius", default: 0.3, min: 0.02, max: 5, step: 0.01 },
    // Odstęp punktów siatki mesh'a w world units (mniejszy = gęściej) — nazwa spójna z MPM.
    polyDensity: { type: "number", label: "Particle spacing", default: 1.5, min: 0.2, max: 8, step: 0.1 },
    // Mnożnik sztywności per obiekt: DZIELI compliance bazowe (distance/area/bending) —
    // 10 = 10× sztywniej, 0.1 = 10× miększej. Działa ponad complianceScale materiału.
    // Uwaga: powyżej sufitu zbieżności solvera dalszy wzrost nic nie daje (kręć substeps).
    stiffness: { type: "number", label: "Stiffness ×", default: 1, min: 0.01, max: 100, step: 0.1 },
    // Baza progu pęknięcia; GPU domnaża breakScale materiału (fizyczne progi per materiał,
    // patrz MESH_CONSTRAINT_DEFAULT_BREAK). 0 = niezniszczalny.
    breakThreshold: { type: "number", label: "Break strain (%, 0=off)", default: 10, min: 0, max: 100, step: 0.5 },
    // Fill: solid = pełny grid; outline = 1 warstwa, zamknięta pętla-sznurek po obwodzie
    // (skóra balonika, floppy bez gazu w środku). "shell" usunięty 2026-07-18 (skopany).
    fill: { type: "enum", label: "Fill", default: "solid", options: enumOptions(["solid", "outline"]) },
    // Per-obiekt typy więzów (model tkaninowy structural/shear/bend):
    //   structural — krótkie krawędzie siatki + obwód (trzyma długości, niesie kolizje isBoundary);
    //   shear      — diagonale triangulacji + cross-brace (odporność na ścinanie/zginanie);
    //   area       — anty-ścinanie przez pola trójkątów (rdzeń kształtu);
    //   bending    — kąty po obwodzie mesh'a; outline: pętla-sznurek; otwarta linia: drut/pręt.
    // TKANINA: structural ON, shear/area/bending OFF → nierozciągliwa, drapuje się swobodnie.
    structuralConstraints: { type: "boolean", label: "Structural (edges)", default: true },
    collidesWithMpm: { type: "boolean", label: "Collides with MPM", default: true },
    shearConstraints: { type: "boolean", label: "Shear (diagonals)", default: true },
    areaConstraints: { type: "boolean", label: "Area constraints", default: true },
    bendingConstraints: { type: "boolean", label: "Bending constraints", default: false },
    isStatic: { type: "boolean", label: "Static particles", default: false },
    temp: { type: "number", label: "Temperature", default: 20, min: -200, max: 2000, step: 1 },
  },
  fluid: {
    material: { type: "enum", label: "Material", default: "water", options: fluidMaterialOptions },
    spacing: { type: "number", label: "Spacing", default: 0.5, min: 0.03, max: 2, step: 0.01 },
    particleSize: { type: "number", label: "Particle size (0 = spacing)", default: 0, min: 0, max: 4, step: 0.01 },
    jitter: { type: "number", label: "Jitter (%)", default: 25, min: 0, max: 100, step: 1 },
    temp: { type: "number", label: "Temperature", default: 20, min: -200, max: 2000, step: 1 },
  },
  gas: {
    material: { type: "enum", label: "Material", default: "nitrogen", options: gasMaterialOptions },
    spacing: { type: "number", label: "Spacing", default: 0.7, min: 0.03, max: 2, step: 0.01 },
    particleSize: { type: "number", label: "Particle size (0 = spacing)", default: 0, min: 0, max: 4, step: 0.01 },
    jitter: { type: "number", label: "Jitter (%)", default: 25, min: 0, max: 100, step: 1 },
    temp: { type: "number", label: "Temperature", default: 20, min: -200, max: 2000, step: 1 },
  },
  // Force Zone = shape (rect/ellipse/diamond): kształt wyznacza obszar, accelerationX/Y wektor.
  // Fan (dawny field=cone) jest OSOBNYM kindem (strzałka) — patrz `fan` niżej.
  force: {
    accelerationX: { type: "number", label: "Acceleration X (m/s²)", default: 0, min: -1000, max: 1000, step: 0.1 },
    accelerationY: { type: "number", label: "Acceleration Y (m/s²)", default: -9.81, min: -1000, max: 1000, step: 0.1 },
    field: {
      type: "enum",
      label: "Field",
      default: "force",
      options: enumOptions(["force", "gravity", "radial", "vortex"]),
    },
    // Ma sens tylko dla gravity (odwraca siłę wg gęstości gazu) — ukryte przy innych polach.
    buoyancy: {
      type: "boolean",
      label: "Buoyancy (gas floats)",
      default: false,
      visibleIf: (p) => p.field === "gravity",
    },
    affectMpm: { type: "boolean", label: "Affect MPM", default: true },
    affectXpbd: { type: "boolean", label: "Affect XPBD", default: true },
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
  // Fan = STRZAŁKA jak emitter: start = apex wentylatora, kierunek+długość strzałki =
  // kierunek+siła nadmuchu (world units), `range` = zasięg stożka. GPU: Force z field=cone.
  fan: {
    range: { type: "number", label: "Range", default: 20, min: 1, max: 100, step: 0.5 },
    affectMpm: { type: "boolean", label: "Affect MPM", default: true },
    affectXpbd: { type: "boolean", label: "Affect XPBD", default: true },
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
  // Hole = spawn-time boolean cutter: kształt (rect/ellipse/diamond/closed-line) wycina
  // dziurę z KAŻDEGO solid mesha, który zahacza. Nie tworzy żadnej encji fizyki —
  // konsumowany w pre-passie loadera. Nie tnie chainów/outline/MPM.
  hole: {
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
  heater: {
    targetTemp: { type: "number", label: "Target temp", default: 100, min: -200, max: 2000, step: 1 },
    power: { type: "number", label: "Power", default: 5, min: 0, max: 100, step: 0.1 },
    affectMpm: { type: "boolean", label: "Affect MPM", default: true },
    affectXpbd: { type: "boolean", label: "Affect XPBD", default: true },
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
  absorber: {
    // Kształt/rozmiar z narysowanego elementu (jak obstacle). Pochłania każdy materiał MPM.
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
  // Emitter = strzałka: pozycja=start, kierunek+długość strzałki→velocity. Reszta w customData.
  emitter: {
    material: { type: "enum", label: "Material", default: "water", options: mpmMaterialOptions },
    rate: { type: "number", label: "Rate (cz/s)", default: 30, min: 0, max: 500, step: 1 },
    radius: { type: "number", label: "Emit radius", default: 1, min: 0.05, max: 20, step: 0.05 },
    particleRadius: { type: "number", label: "Particle radius", default: 0.15, min: 0.02, max: 4, step: 0.01 },
    temp: { type: "number", label: "Temperature", default: 20, min: -200, max: 2000, step: 1 },
    enabled: { type: "boolean", label: "Enabled", default: true },
  },
};

// Scheduling (enable/disable-on-frame) dla wszystkich kindów z `enabled`.
// SchedulerSystem toggluje ich `enabled` na progach klatek.
for (const k of ["force", "fan", "heater", "absorber", "emitter"] as const) {
  Object.assign(SALINA_SCHEMAS[k], scheduleFields);
}

export const isSalinaKind = (kind: unknown): kind is SalinaKind =>
  typeof kind === "string" && kind in SALINA_SCHEMAS;

export function getDefaultValueForField(field: SalinaField): unknown {
  if ("default" in field && field.default !== undefined) return field.default;
  if (field.type === "number") return 0;
  if (field.type === "boolean") return false;
  if (field.type === "string") return "";
  if (field.type === "enum") return field.options[0]?.value ?? "";
  if (field.type === "object") return getDefaultObject(field.fields);
  return undefined;
}

export function getDefaultObject(schema: SalinaObjectSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    out[key] = getDefaultValueForField(field);
  }
  return out;
}

export function getDefaultProps(kind: SalinaKind): Record<string, unknown> {
  return getDefaultObject(SALINA_SCHEMAS[kind]);
}

export function createSalinaData(kind: SalinaKind): SalinaCustomData {
  return {
    version: SALINA_CUSTOM_DATA_VERSION,
    kind,
    props: getDefaultProps(kind),
  };
}

export function normalizeProps(kind: SalinaKind, props: unknown): Record<string, unknown> {
  const base = getDefaultProps(kind);
  if (!props || typeof props !== "object" || Array.isArray(props)) return base;
  return { ...base, ...(props as Record<string, unknown>) };
}

export function readSalinaData(element: { customData?: unknown }): SalinaCustomData | null {
  const customData = element.customData;
  if (!customData || typeof customData !== "object") return null;
  const raw = (customData as Record<string, unknown>).salina;
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<SalinaCustomData>;
  if (data.version !== SALINA_CUSTOM_DATA_VERSION || !isSalinaKind(data.kind)) return null;
  return {
    version: SALINA_CUSTOM_DATA_VERSION,
    kind: data.kind,
    props: normalizeProps(data.kind, data.props),
  };
}

export function writeSalinaData(
  element: { customData?: unknown },
  data: SalinaCustomData,
): Record<string, unknown> {
  const customData =
    element.customData && typeof element.customData === "object" && !Array.isArray(element.customData)
      ? (element.customData as Record<string, unknown>)
      : {};
  return {
    ...customData,
    salina: {
      version: SALINA_CUSTOM_DATA_VERSION,
      kind: data.kind,
      props: normalizeProps(data.kind, data.props),
    },
  };
}

export const propString = (props: Record<string, unknown>, key: string, fallback: string): string => {
  const v = props[key];
  return typeof v === "string" ? v : fallback;
};

export const propNumber = (props: Record<string, unknown>, key: string, fallback: number): number => {
  const v = props[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
};

export const propBool = (props: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const v = props[key];
  return typeof v === "boolean" ? v : fallback;
};
