// Ikony przycisków: napisy i kolory przycisków pada dla każdej rodziny (Xbox, PlayStation, Switch,
// nieznany) i nazwy klawiszy. Rysujemy sami — bez logotypów i znaków firmowych. Klawisze w układzie
// gracza: KeyboardEvent.code to fizyczne miejsce (KeyQ na AZERTY to „A"), więc gdy przeglądarka daje
// mapę układu (navigator.keyboard.getLayoutMap, Chrome), napis jest z niej.
import { type Bindings, type Binds, isAxis, type MouseSource, type Slot } from "../input/actions";
import type { PlayerInput } from "../input/input";
import type { PadButton, PadFamily, PadSource, Stick } from "../input/pad";

type FamilyGlyphs = Record<PadButton, string>;

const DIRS = { Up: "↑", Down: "↓", Left: "←", Right: "→" } as const;
const BASE = { Up: DIRS.Up, Down: DIRS.Down, Left: DIRS.Left, Right: DIRS.Right, Home: "⌂" };

export const PAD_GLYPHS: Record<PadFamily, FamilyGlyphs> = {
  xbox: { ...BASE, South: "A", East: "B", West: "X", North: "Y", LB: "LB", RB: "RB", LT: "LT", RT: "RT", Select: "View", Start: "Menu", L3: "LS click", R3: "RS click" },
  playstation: { ...BASE, South: "✕", East: "○", West: "□", North: "△", LB: "L1", RB: "R1", LT: "L2", RT: "R2", Select: "Create", Start: "Options", L3: "L3", R3: "R3" },
  nintendo: { ...BASE, South: "B", East: "A", West: "Y", North: "X", LB: "L", RB: "R", LT: "ZL", RT: "ZR", Select: "−", Start: "+", L3: "LS click", R3: "RS click" },
  generic: { ...BASE, South: "A", East: "B", West: "X", North: "Y", LB: "LB", RB: "RB", LT: "LT", RT: "RT", Select: "Back", Start: "Start", L3: "L3", R3: "R3" },
};

/** Same gałki (wychylenie) — L3 / R3 to ich wciśnięcie, nie one. */
export const STICK_GLYPHS: Record<PadFamily, Record<Stick, string>> = {
  xbox: { LS: "LS", RS: "RS" },
  playstation: { LS: "L stick", RS: "R stick" },
  nintendo: { LS: "L stick", RS: "R stick" },
  generic: { LS: "LS", RS: "RS" },
};

/** Kolory przycisków twarzy (czytelne na ciemnym tle); Switch i nieznany — bez kolorów. */
export const FACE_COLORS: Partial<Record<PadFamily, Partial<Record<PadButton, string>>>> = {
  xbox: { South: "#6cc24a", East: "#e5534b", West: "#4a8fe7", North: "#f2c94c" },
  playstation: { South: "#8fb2f0", East: "#f08a92", West: "#e0a3dc", North: "#62d1ab" },
};

/** Napis źródła pada: przycisk albo kierunek gałki („LS ↑"). */
export function padText(src: PadSource, family: PadFamily): string {
  const g = PAD_GLYPHS[family];
  if (src in g) return g[src as PadButton];
  const stick = src.slice(0, 2) as "LS" | "RS";
  const dir = src.slice(2) as keyof typeof DIRS;
  return `${STICK_GLYPHS[family][stick]} ${DIRS[dir]}`;
}

const KEY_NAMES: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Num Enter",
  Escape: "Esc",
  Backspace: "Backspace",
  Tab: "Tab",
  ShiftLeft: "Shift",
  ShiftRight: "Right Shift",
  ControlLeft: "Ctrl",
  ControlRight: "Right Ctrl",
  AltLeft: "Alt",
  AltRight: "Right Alt",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  NumpadDecimal: "Num .",
  NumpadAdd: "Num +",
  NumpadSubtract: "Num −",
  NumpadMultiply: "Num *",
  NumpadDivide: "Num /",
};
/** Znaki na US QWERTY — gdy przeglądarka nie da mapy układu. */
const US_CHARS: Record<string, string> = {
  Slash: "/",
  Backslash: "\\",
  Period: ".",
  Comma: ",",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

let layoutMap: Map<string, string> | null = null;

/** Wczytuje mapę układu klawiatury (raz; bez niej napisy jak na US QWERTY). */
export async function loadKeyboardLayout(): Promise<void> {
  try {
    const kb = (navigator as Navigator & { keyboard?: { getLayoutMap(): Promise<Map<string, string>> } }).keyboard;
    if (kb) layoutMap = await kb.getLayoutMap();
  } catch {
    // Ramka bez uprawnień (iframe) albo przeglądarka bez Keyboard API.
  }
}

/** Napis klawisza (kod KeyboardEvent.code) w układzie gracza. */
export function keyText(code: string): string {
  const fixed = KEY_NAMES[code];
  if (fixed) return fixed;
  const mapped = layoutMap?.get(code);
  if (mapped && mapped.trim()) return mapped.toUpperCase();
  const us = US_CHARS[code];
  if (us) return us;
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  if (code.startsWith("Numpad")) return `Num ${code.slice(6)}`;
  return code;
}

export const MOUSE_TEXT: Record<MouseSource, string> = {
  MouseLeft: "Left click",
  MouseMiddle: "Middle click",
  MouseRight: "Right click",
  WheelUp: "Wheel up",
  WheelDown: "Wheel down",
};

/** Krótki napis na klawiszu myszy (obok ikonki). */
export const MOUSE_SHORT: Record<MouseSource, string> = {
  MouseLeft: "LMB",
  MouseMiddle: "MMB",
  MouseRight: "RMB",
  WheelUp: "Wheel",
  WheelDown: "Wheel",
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Ikona przycisku pada jako HTML (klasa kit-pad, kolor przycisku twarzy w stylu). */
export function padGlyph(src: PadSource, family: PadFamily): string {
  const color = FACE_COLORS[family]?.[src as PadButton];
  const kind = ["South", "East", "West", "North"].includes(src) ? "face" : ["LT", "RT"].includes(src) ? "trigger" : "";
  return `<span class="kit-pad ${kind}"${color ? ` style="--kit-face:${color}"` : ""}>${esc(padText(src, family))}</span>`;
}

/** Klawisz jako HTML (klasa kit-key). */
export function keyGlyph(code: string): string {
  return `<span class="kit-key">${esc(keyText(code))}</span>`;
}

/** Mysz jako HTML: klawisz z ikonką (zaznaczony przycisk albo kółko) i krótkim napisem („LMB"). */
export function mouseGlyph(src: MouseSource): string {
  const hl = (on: boolean) => (on ? "var(--kit-accent, #ffd36b)" : "none");
  const wheel = src === "WheelUp" || src === "WheelDown" || src === "MouseMiddle";
  const arrow = src === "WheelUp" ? "↑" : src === "WheelDown" ? "↓" : "";
  const svg =
    `<svg viewBox="0 0 16 22" width="11" height="15" aria-hidden="true"><rect x="1" y="1" width="14" height="20" rx="7" fill="none" stroke="currentColor" stroke-width="1.5"/>` +
    `<path d="M1.75 9V8a6.25 6.25 0 0 1 5.5-6.2V9z" fill="${hl(src === "MouseLeft")}"/><path d="M14.25 9V8a6.25 6.25 0 0 0-5.5-6.2V9z" fill="${hl(src === "MouseRight")}"/>` +
    `<line x1="1" y1="9" x2="15" y2="9" stroke="currentColor" stroke-width="1.2"/><rect x="6.6" y="3.5" width="2.8" height="4" rx="1.4" fill="${wheel ? "var(--kit-accent, #ffd36b)" : "currentColor"}"/></svg>`;
  return `<span class="kit-key kit-mouse" title="${esc(MOUSE_TEXT[src])}">${svg}${esc(MOUSE_SHORT[src])}${arrow}</span>`;
}

/** Ikony przypisań na danym urządzeniu (pierwsze `max`), np. do podpowiedzi „[A] Launch". */
export function bindGlyphs(b: Binds, device: { pad: PadFamily } | { keyboard: number; mouse?: boolean }, max = 1): string {
  const out: string[] = [];
  if ("pad" in device) for (const s of b.pad ?? []) out.push(padGlyph(s, device.pad));
  else {
    // Gracz z myszą: najpierw jej przycisk (LMB zamiast J), potem klawisze.
    if (device.mouse) for (const m of b.mouse ?? []) out.push(mouseGlyph(m));
    for (const c of b.keys?.[device.keyboard] ?? []) out.push(keyGlyph(c));
  }
  return out.slice(0, max).join(" ");
}

/** Ikona akcji dla gracza — na urządzeniu, którego ostatnio używał. Pusty napis, gdy akcja nie ma tam
 * przypisania. */
export function promptGlyph(bindings: Bindings, player: PlayerInput, slot: Slot | string, max = 1): string {
  const s = typeof slot === "string" ? { action: slot } : slot;
  const usePad = player.last === "pad" ? !!player.pad : player.slot.keyboard === undefined && !!player.pad;
  const def = bindings.actions[s.action];
  // Cała oś: na padzie jej gałka, na klawiaturze klawisze kierunków (←→, potem ↑↓).
  if (def && isAxis(def) && !s.part) {
    if (usePad) return def.stick ? `<span class="kit-pad">${esc(STICK_GLYPHS[player.pad!.family][def.stick])}</span>` : "";
    if (player.slot.keyboard === undefined) return "";
    const kb = { keyboard: player.slot.keyboard, mouse: player.slot.mouse };
    return AXIS_ORDER.map((part) => bindGlyphs(bindings.binds({ action: s.action, part }), kb, 1)).filter(Boolean).join("");
  }
  const b = bindings.binds(s);
  if (usePad) return bindGlyphs(b, { pad: player.pad!.family }, max);
  if (player.slot.keyboard !== undefined) return bindGlyphs(b, { keyboard: player.slot.keyboard, mouse: player.slot.mouse }, max);
  return "";
}

const AXIS_ORDER = ["left", "right", "up", "down"] as const;

/** Style ikon (raz na dokument). Kolory z zmiennych CSS gry: --kit-fg, --kit-accent, --kit-cap. */
export function installGlyphStyles(doc: Document = document) {
  if (doc.getElementById("kit-glyph-style")) return;
  const style = doc.createElement("style");
  style.id = "kit-glyph-style";
  style.textContent = `
.kit-pad, .kit-key { display: inline-flex; align-items: center; justify-content: center; min-width: 1.6em; height: 1.6em;
  padding: 0 0.35em; border-radius: 0.45em; font-size: 0.85em; font-weight: 700; line-height: 1; vertical-align: -0.2em;
  color: var(--kit-fg, #f4eef8); background: var(--kit-cap, rgba(255,255,255,0.14)); box-shadow: inset 0 -0.12em 0 rgba(0,0,0,0.35);
  white-space: nowrap; font-variant-numeric: normal; }
.kit-pad.face { border-radius: 50%; padding: 0; width: 1.6em; color: var(--kit-face, var(--kit-fg, #f4eef8));
  background: rgba(0,0,0,0.35); box-shadow: inset 0 0 0 0.12em var(--kit-face, rgba(255,255,255,0.35)); }
.kit-pad.trigger { border-radius: 0.6em 0.6em 0.3em 0.3em; }
.kit-key.kit-mouse { gap: 0.25em; }
.kit-key.kit-mouse svg { width: 0.75em; height: 1em; flex: none; }
`;
  doc.head.appendChild(style);
}
