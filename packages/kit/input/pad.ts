// Pad w układzie „standard" Gamepad API. Przyciski nazwane według położenia, nie napisu: South to
// dolny przycisk prawej grupy (A na Xboksie, ✕ na PlayStation, B na Switchu) — napis zależy od
// rodziny pada (glyphs.ts). Gałki: LS (osie 0, 1) i RS (osie 2, 3); oś Y pada rośnie w dół, tu w górę.

/** Przyciski w kolejności indeksów układu „standard". */
export const PAD_BUTTONS = ["South", "East", "West", "North", "LB", "RB", "LT", "RT", "Select", "Start", "L3", "R3", "Up", "Down", "Left", "Right", "Home"] as const;
export type PadButton = (typeof PAD_BUTTONS)[number];

export type Stick = "LS" | "RS";
export const STICK_AXES: Record<Stick, [number, number]> = { LS: [0, 1], RS: [2, 3] };

export type Dir = "Up" | "Down" | "Left" | "Right";
/** Wychylenie gałki w jedną stronę jako przycisk (menu: krok na zboczu wychylenia). */
export type StickDir = `${Stick}${Dir}`;
export const STICK_DIRS: readonly StickDir[] = ["LSUp", "LSDown", "LSLeft", "LSRight", "RSUp", "RSDown", "RSLeft", "RSRight"];

/** Źródło na padzie: przycisk albo kierunek gałki. */
export type PadSource = PadButton | StickDir;

/** Przycisk wciśnięty bez progu akcji: flaga pada albo wartość powyżej połowy (spusty analogowe). */
export const PRESS_VALUE = 0.5;
/** Kierunek gałki jako przycisk: wciśnięty powyżej NAV_ON na jednej osi, puszczony poniżej NAV_OFF
 * (histereza — drgająca gałka przy progu nie daje serii kroków). */
export const NAV_ON = 0.6;
export const NAV_OFF = 0.35;

export type PadFamily = "xbox" | "playstation" | "nintendo" | "generic";

const VENDORS: Record<number, PadFamily> = { 0x045e: "xbox", 0x054c: "playstation", 0x057e: "nintendo" };

/** Rodzina pada z `Gamepad.id` — po producencie (Chrome: „Vendor: 054c", Firefox: „54c-ce6-…"),
 * a bez niego po nazwie. Nieznany: generic (napisy jak na Xboksie, najczęstszy układ). */
export function padFamily(id: string): PadFamily {
  const s = id.toLowerCase();
  const v = /vendor:\s*([0-9a-f]{1,4})/.exec(s) ?? /^([0-9a-f]{1,4})-[0-9a-f]{1,4}-/.exec(s);
  const byVendor = v ? VENDORS[parseInt(v[1]!, 16)] : undefined;
  if (byVendor) return byVendor;
  if (/playstation|dualshock|dualsense|wireless controller/.test(s)) return "playstation";
  if (/nintendo|pro controller|joy-con/.test(s)) return "nintendo";
  if (/xbox|xinput/.test(s)) return "xbox";
  return "generic";
}

/** Gałka z martwą strefą promieniową: poniżej `dz` zero, dalej przeskalowane do 0..1 (bez skoku
 * na brzegu strefy). Y w górę. */
export function readStick(pad: Gamepad, stick: Stick, dz: number): [number, number] {
  const [ax, ay] = STICK_AXES[stick];
  const x = pad.axes[ax] ?? 0;
  const y = -(pad.axes[ay] ?? 0);
  const m = Math.hypot(x, y);
  if (m < dz) return [0, 0];
  const k = Math.min(1, (m - dz) / (1 - dz)) / m;
  return [x * k, y * k];
}

/** Kierunek gałki jako przycisk z histerezą: oś pionowa ma pierwszeństwo, w strefie między progami
 * zostaje poprzedni kierunek. */
export function stickDir(pad: Gamepad, stick: Stick, prev: Dir | null): Dir | null {
  const [ax, ay] = STICK_AXES[stick];
  const x = pad.axes[ax] ?? 0;
  const y = pad.axes[ay] ?? 0;
  if (Math.abs(y) > NAV_ON) return y < 0 ? "Up" : "Down";
  if (Math.abs(x) > NAV_ON) return x < 0 ? "Left" : "Right";
  return Math.hypot(x, y) < NAV_OFF ? null : prev;
}
