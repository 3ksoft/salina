// Akcje gry i ich przypisania. Gra deklaruje mapę akcji (przycisk, analogowy spust, oś) z domyślnymi
// przypisaniami: przyciski pada, klawisze dla każdego układu klawiatury (gracz 1 WASD, gracz 2
// strzałki…) i mysz. Bindings trzyma nadpisania gracza (rebind) i zapisuje je w localStorage.
//
// Warstwy: akcja z `layer` działa tylko wtedy, gdy gra włączy tę warstwę graczowi (menu, budowa…).
// Warstwy gracza mają kolejność — źródło przypisane w ważniejszej warstwie przesłania to samo źródło
// w słabszej (d-pad przewija katalog budowy zamiast chodzić). Akcje bez warstwy działają zawsze
// i są najważniejsze.
import type { PadSource } from "./pad";

export type MouseSource = "MouseLeft" | "MouseMiddle" | "MouseRight" | "WheelUp" | "WheelDown";

/** Przypisania akcji albo kierunku osi. `keys[n]` — kody KeyboardEvent.code dla układu klawiatury n. */
export type Binds = {
  pad?: readonly PadSource[];
  keys?: readonly (readonly string[])[];
  mouse?: readonly MouseSource[];
};

type Common = {
  /** Nazwa dla gracza (ekran sterowania, rebind). */
  label: string;
  layer?: string;
};
/** Przycisk: wciśnięcie (zbocze) i przytrzymanie. `threshold` — próg wartości analogowego przycisku
 * pada (spust), bez niego flaga pada albo wartość > PRESS_VALUE. */
export type ButtonDef = Common & Binds & { kind?: "button"; threshold?: number };
/** Spust 0..1: na padzie analogowo (poniżej `dead` zero, od `full` jeden), klawisz i mysz — 1. */
export type TriggerDef = Common & Binds & { kind: "trigger"; dead?: number; full?: number };
/** Oś 2D: klawisze, potem cyfrowe źródła pada (d-pad), potem gałka z martwą strefą `deadzone`. */
export type AxisDef = Common & {
  kind: "axis";
  stick?: "LS" | "RS";
  deadzone?: number;
  left?: Binds;
  right?: Binds;
  down?: Binds;
  up?: Binds;
};
export type ActionDef = ButtonDef | TriggerDef | AxisDef;
export type ActionMap = Record<string, ActionDef>;

export type AxisPart = "left" | "right" | "down" | "up";
export const AXIS_PARTS: readonly AxisPart[] = ["left", "right", "down", "up"];

/** Miejsce przypisania: akcja albo kierunek osi („move.left"). */
export type Slot = { action: string; part?: AxisPart };
const slotKey = (s: Slot) => (s.part ? `${s.action}.${s.part}` : s.action);

/** Urządzenie, którego przypisanie się zmienia: pad, mysz albo układ klawiatury n. */
export type BindDevice = "pad" | "mouse" | number;

export function isAxis(d: ActionDef): d is AxisDef {
  return d.kind === "axis";
}

/** Domyślne przypisania miejsca (z mapy akcji). */
function defaultBinds(def: ActionDef, part?: AxisPart): Binds {
  if (isAxis(def)) return (part && def[part]) || {};
  return def;
}

type Override = { pad?: PadSource[]; mouse?: MouseSource[]; keys?: Record<number, string[]> };

export class Bindings<M extends ActionMap = ActionMap> {
  private overrides: Record<string, Override> = {};
  /** Rośnie przy każdej zmianie — Input przelicza wtedy swoje tablice. */
  version = 0;

  /** `storageKey` — klucz localStorage na nadpisania (bez niego tylko do przeładowania strony). */
  constructor(
    readonly actions: M,
    private storageKey?: string,
  ) {
    this.load();
  }

  /** Przypisania miejsca z nadpisaniami gracza. */
  binds(slot: Slot): Binds {
    const def = this.actions[slot.action];
    if (!def) return {};
    const base = defaultBinds(def, slot.part);
    const o = this.overrides[slotKey(slot)];
    if (!o) return base;
    const keys = [...(base.keys ?? [])];
    for (const [n, codes] of Object.entries(o.keys ?? {})) keys[Number(n)] = codes;
    return { pad: o.pad ?? base.pad, mouse: o.mouse ?? base.mouse, keys: keys.map((k) => k ?? []) };
  }

  /** Źródła miejsca na danym urządzeniu. */
  sources(slot: Slot, device: BindDevice): readonly string[] {
    const b = this.binds(slot);
    return device === "pad" ? (b.pad ?? []) : device === "mouse" ? (b.mouse ?? []) : (b.keys?.[device] ?? []);
  }

  /** Nowe przypisanie miejsca na urządzeniu (rebind). */
  set(slot: Slot, device: BindDevice, sources: readonly string[]) {
    const k = slotKey(slot);
    const o = (this.overrides[k] ??= {});
    if (device === "pad") o.pad = [...sources] as PadSource[];
    else if (device === "mouse") o.mouse = [...sources] as MouseSource[];
    else (o.keys ??= {})[device] = [...sources];
    this.changed();
  }

  /** Powrót do domyślnych: jednego miejsca albo (bez argumentu) wszystkich. */
  reset(slot?: Slot) {
    if (slot) delete this.overrides[slotKey(slot)];
    else this.overrides = {};
    this.changed();
  }

  /** Czy miejsce ma nadpisanie gracza. */
  isChanged(slot: Slot): boolean {
    return slotKey(slot) in this.overrides;
  }

  /** Miejsca w tej samej warstwie, które już używają źródła na tym urządzeniu (konflikt przy rebind). */
  conflicts(slot: Slot, device: BindDevice, source: string): Slot[] {
    const layer = this.actions[slot.action]?.layer;
    const out: Slot[] = [];
    for (const s of this.slots()) {
      if (slotKey(s) === slotKey(slot) || this.actions[s.action]!.layer !== layer) continue;
      if (this.sources(s, device).includes(source)) out.push(s);
    }
    return out;
  }

  /** Wszystkie miejsca: akcje, a osie — każdy kierunek osobno. */
  slots(): Slot[] {
    const out: Slot[] = [];
    for (const [action, def] of Object.entries(this.actions)) {
      if (isAxis(def)) for (const part of AXIS_PARTS) out.push({ action, part });
      else out.push({ action });
    }
    return out;
  }

  /** Każdy klawisz z jakiegokolwiek przypisania (Input blokuje im domyślną akcję przeglądarki). */
  allKeys(): Set<string> {
    const out = new Set<string>();
    for (const s of this.slots()) for (const codes of this.binds(s).keys ?? []) for (const c of codes) out.add(c);
    return out;
  }

  private changed() {
    this.version++;
    this.save();
  }

  private save() {
    if (!this.storageKey) return;
    try {
      if (Object.keys(this.overrides).length) localStorage.setItem(this.storageKey, JSON.stringify(this.overrides));
      else localStorage.removeItem(this.storageKey);
    } catch {
      // Prywatne okno albo zablokowany storage — zmiany działają do przeładowania.
    }
  }

  private load() {
    if (!this.storageKey) return;
    try {
      const raw = localStorage.getItem(this.storageKey);
      const data = raw ? (JSON.parse(raw) as Record<string, Override>) : {};
      // Miejsca, których mapa akcji już nie ma (nowa wersja gry), przepadają.
      const known = new Set(this.slots().map(slotKey));
      this.overrides = Object.fromEntries(Object.entries(data).filter(([k]) => known.has(k)));
    } catch {
      this.overrides = {};
    }
  }
}
