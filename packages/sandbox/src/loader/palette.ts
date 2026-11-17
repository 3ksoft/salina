import {
  DEFAULT_FLUID_MATERIALS,
  DEFAULT_GAS_MATERIALS,
  type MpmType,
  type SolidType,
} from "../../../engine/src/util";
import { COLOR_PALETTE, type Hue } from "../../../renderer/src/core/colorPalette";

// Silnik trzyma materiały MPM w dwóch tablicach (fluid + gas); tu łączymy je w jeden lookup
// keyed po MpmType, żeby sprawdzać fazę materiału (phase) niezależnie od tablicy źródłowej.
const DEFAULT_MATERIALS = { ...DEFAULT_FLUID_MATERIALS, ...DEFAULT_GAS_MATERIALS };

// Reguła (po refaktoringu na strokeStyle/roughness):
//   • XPBD (mesh / chain) → kolor stroku → materiał XPBD, default rock.
//   • MPM fluid (roughness=1)        → fillColor → fluid-phase MpmType, default water.
//   • MPM gas   (roughness=2)        → fillColor → gas-phase  MpmType, default nitrogen.
// Shade nie ma znaczenia — każdy odcień tego samego hue daje ten sam materiał.
const XPBD_BY_HUE: Partial<Record<Hue, SolidType>> = {
  gray: "rock",
  blue: "metal",
  bronze: "wood",
  grape: "plastic",
  cyan: "glass",
  violet: "rubber",
  red: "jello",
  teal: "ice",
  white: "styrofoam",
  pink: "salt",
  yellow: "ceramic",
  green: "fabric",
};

const MPM_BY_HUE: Partial<Record<Hue, MpmType>> = {
  blue: "water",
  violet: "methane",
  grape: "co",
  gray: "steam",
  green: "oxygen",
  cyan: "nitrogen",
  yellow: "oil",
};

const HEX_TO_HUE: ReadonlyMap<string, Hue> = (() => {
  const m = new Map<string, Hue>();
  for (const [hue, shades] of Object.entries(COLOR_PALETTE) as [Hue, readonly string[]][]) {
    for (const hex of shades) m.set(hex.toLowerCase(), hue);
  }
  return m;
})();

const hueOf = (color: string | null | undefined): Hue | undefined =>
  color ? HEX_TO_HUE.get(color.toLowerCase()) : undefined;

// Excalidraw normalizuje stroke przy drop z library do `#1e1e1e` (default dark) i
// nie akceptuje `#ffffff` jako stroke library itemu. Mapujemy więc explicit ten hex
// na styrofoam, żeby Styrofoam stamp (i każdy ręcznie narysowany shape z default
// strokiem) trafiał na ten materiał zamiast cichego fallbacku na rock.
const STYROFOAM_STROKE_ALIAS = "#1e1e1e";

/** Dowolny odcień hue → XPBD material. Undefined gdy poza paletą lub bez mapowania. */
export const colorToXpbd = (color: string | null | undefined): SolidType | undefined => {
  if (color && color.toLowerCase() === STYROFOAM_STROKE_ALIAS) return "styrofoam";
  const h = hueOf(color);
  return h ? XPBD_BY_HUE[h] : undefined;
};

/** Dowolny odcień hue → MPM material. Undefined gdy poza paletą lub bez mapowania. */
export const colorToMpm = (color: string | null | undefined): MpmType | undefined => {
  const h = hueOf(color);
  return h ? MPM_BY_HUE[h] : undefined;
};

// Phase-filtered lookupy do nowego excalidraw mappingu (roughness=1 → fluid, roughness=2 → gas).
// Jeśli kolor mapuje na materiał ze złej fazy (np. fluid mode + green=oxygen), wracamy do
// domyślnego — user widzi wtedy że kolor nie zadziałał i albo zmienia odcień, albo akceptuje
// default. Mud (phase: 'solid') traktowany jak fluid — spawnuje się tym samym MPM pipeline'em.
const isFluidMaterial = (m: MpmType): boolean => DEFAULT_MATERIALS[m].phase !== "gas";
const isGasMaterial = (m: MpmType): boolean => DEFAULT_MATERIALS[m].phase === "gas";

export const colorToMpmFluid = (color: string | null | undefined): MpmType => {
  const m = colorToMpm(color);
  return m && isFluidMaterial(m) ? m : "water";
};
export const colorToMpmGas = (color: string | null | undefined): MpmType => {
  const m = colorToMpm(color);
  return m && isGasMaterial(m) ? m : "nitrogen";
};
