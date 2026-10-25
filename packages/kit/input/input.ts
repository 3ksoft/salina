// Wejście kilku graczy: pady (Gamepad API, układ „standard"), klawiatura (każdy gracz swój układ
// klawiszy) i mysz. Pad gracza: stały (numer pada), „auto" (ostatnio używany z tych, których nikt nie
// ma na stałe — gracz solo gra dowolnym), brak, albo — gdy slot nic nie mówi — w kolejności indeksów
// (pierwszy podłączony = pierwszy gracz bez przydziału). Sloty można zmieniać w trakcie gry (dołączenie
// drugiego gracza zabiera mu urządzenie).
// Wynik liczy poll(), wołane raz na krok gry (pady są pollowane, nie eventowe). Wciśnięcia klawiszy
// i myszy między odczytami nie przepadają: zdarzenie zapamiętuje zbocze do najbliższego poll().
import { type ActionDef, type ActionMap, AXIS_PARTS, type Bindings, type Binds, isAxis, type MouseSource } from "./actions";
import { type Dir, PAD_BUTTONS, type PadButton, type PadFamily, padFamily, PRESS_VALUE, readStick, type Stick, stickDir } from "./pad";

export type V2 = [number, number];

export type PlayerSlot = {
  /** Układ klawiatury gracza (indeks `keys` w przypisaniach); brak — gracz bez klawiatury. */
  keyboard?: number;
  /** Mysz (przyciski i kółko) — zwykle ma ją jeden gracz. */
  mouse?: boolean;
  /** Pad: numer (Gamepad.index), „auto" — ostatnio używany wolny, null — żaden; brak — kolejno. */
  pad?: number | "auto" | null;
};

export type InputOptions<M extends ActionMap> = {
  bindings: Bindings<M>;
  players: readonly PlayerSlot[];
  /** Skąd zdarzenia klawiatury i myszy (domyślnie window). */
  target?: EventTarget;
  /** Pady (domyślnie navigator.getGamepads()). */
  pads?: () => readonly (Gamepad | null)[];
  /** Zdarzenie wskaźnika nad nakładką UI — nie idzie do gry. */
  ignorePointer?: (e: Event) => boolean;
  /** Kółko myszy: ile px przewinięcia to jeden krok (WheelUp / WheelDown) i najmniejszy odstęp kroków
   * (ms) — jedno przekręcenie to jeden krok, nie seria (gładkie przewijanie, touchpad). */
  wheelStep?: number;
  wheelGap?: number;
};

export type PadInfo = { index: number; id: string; family: PadFamily };
export type Device = "pad" | "keyboard";

/** Wychylenie gałki, od którego gracz „coś robi" (aktywność, ostatnie urządzenie). */
const STICK_ACTIVE = 0.25;
const DEFAULT_DEADZONE = 0.2;
const DEFAULT_DEAD = 0.15;
const DEFAULT_FULL = 0.75;
const MOUSE_BUTTONS: MouseSource[] = ["MouseLeft", "MouseMiddle", "MouseRight"];
const ZERO: V2 = [0, 0];

const typing = (e: Event) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable === true);
};

const norm = (v: V2): V2 => {
  const m = Math.hypot(v[0], v[1]);
  return m > 1 ? [v[0] / m, v[1] / m] : v;
};

/** Stan pada między odczytami: przyciski z poprzedniego poll(), kierunki gałek (histereza) i czy
 * gałki były wychylone (aktywność). */
type PadState = {
  prev: boolean[];
  /** Przyciski wciśnięte w tym odczycie (zbocze) — też dla padów bez gracza (dołączanie). */
  edge: boolean[];
  dir: Record<Stick, Dir | null>;
  dirEdge: Record<Stick, Dir | null>;
  tilted: boolean;
  tiltedNow: boolean;
  /** Numer odczytu, w którym pad był ostatnio używany (wybór „auto"). */
  usedAt: number;
};

/** Wynik jednego gracza z ostatniego poll(). */
export class PlayerInput<M extends ActionMap = ActionMap> {
  /** Aktywne warstwy od najważniejszej (ustawia gra przed poll(): menu, budowa…). */
  layers: string[] = [];
  /** Przydzielony pad albo null. */
  pad: PadInfo | null = null;
  /** Ostatnio użyte urządzenie (ikony przycisków). */
  last: Device | null = null;
  /** Gracz użył któregoś ze swoich urządzeń w tej sesji. */
  active = false;
  /** …w ostatnim odczycie. */
  usedNow = false;

  /** @internal */ _pressed = new Set<string>();
  /** @internal */ _down = new Set<string>();
  /** @internal */ _value = new Map<string, number>();
  /** @internal */ _axis = new Map<string, { v: V2; keys: V2; pad: V2 }>();
  private latched = new Set<string>();

  constructor(readonly slot: PlayerSlot) {}

  /** Wciśnięte w ostatnim odczycie (zbocze). */
  pressed(a: keyof M & string): boolean {
    return this._pressed.has(a);
  }

  /** Trzymane teraz. */
  down(a: keyof M & string): boolean {
    return this._down.has(a);
  }

  /** Spust 0..1 (przycisk: 0 albo 1). */
  value(a: keyof M & string): number {
    return this._value.get(a) ?? 0;
  }

  /** Oś (długość ≤ 1): klawisze, potem d-pad, potem gałka; `from` — tylko klawisze albo tylko pad. */
  axis(a: keyof M & string, from?: "keys" | "pad"): V2 {
    const r = this._axis.get(a);
    if (!r) return ZERO;
    return from === "keys" ? r.keys : from === "pad" ? r.pad : r.v;
  }

  /** Wciśnięcie trzymane do skonsumowania (krok gry może przyjść później niż odczyt). */
  consume(a: keyof M & string): boolean {
    return this.latched.delete(a);
  }

  /** Zapomina niezużyte wciśnięcia. */
  clear() {
    this.latched.clear();
  }

  /** @internal */
  _latch() {
    for (const a of this._pressed) this.latched.add(a);
  }
}

type Resolved = { id: string; def: ActionDef; binds: Binds; parts: Partial<Record<(typeof AXIS_PARTS)[number], Binds>> };

export class Input<M extends ActionMap = ActionMap> {
  readonly players: PlayerInput<M>[];
  /** Kursor w CSS px względem okna; `moved` — ruszył albo kliknął od ostatniego odczytu. */
  readonly mouse = { x: 0, y: 0, moved: false };

  private keysHeld = new Set<string>();
  private keysTapped = new Set<string>();
  /** Klawisze wciśnięte w ostatnim odczycie (keyPressed). */
  private lastTapped = new Set<string>();
  private polls = 0;
  private mouseHeld = new Set<MouseSource>();
  private mouseTapped = new Set<MouseSource>();
  private padStates = new Map<number, PadState>();
  private resolved: Resolved[] = [];
  private resolvedVersion = -1;
  private boundKeys = new Set<string>();
  private layoutKeys: Set<string>[] = [];
  private target: EventTarget;
  private getPads: () => readonly (Gamepad | null)[];
  private off: (() => void)[] = [];

  constructor(private opts: InputOptions<M>) {
    this.players = opts.players.map((s) => new PlayerInput<M>(s));
    this.target = opts.target ?? window;
    this.getPads = opts.pads ?? (() => navigator.getGamepads?.() ?? []);
    const ignore = opts.ignorePointer ?? (() => false);
    this.on("keydown", (e: KeyboardEvent) => {
      if (typing(e)) return;
      this.refresh();
      if (this.boundKeys.has(e.code)) e.preventDefault();
      if (e.repeat) return;
      this.keysHeld.add(e.code);
      this.keysTapped.add(e.code);
    });
    this.on("keyup", (e: KeyboardEvent) => this.keysHeld.delete(e.code));
    this.on("blur", () => {
      this.keysHeld.clear();
      this.mouseHeld.clear();
    });
    this.on("pointermove", (e: PointerEvent) => {
      if (ignore(e)) return;
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
      this.mouse.moved = true;
    });
    this.on("pointerdown", (e: PointerEvent) => {
      if (ignore(e)) return;
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
      this.mouse.moved = true;
      const b = MOUSE_BUTTONS[e.button];
      if (!b) return;
      this.mouseHeld.add(b);
      this.mouseTapped.add(b);
    });
    this.on("pointerup", (e: PointerEvent) => {
      const b = MOUSE_BUTTONS[e.button];
      if (b) this.mouseHeld.delete(b);
    });
    const wheelStep = opts.wheelStep ?? 100;
    const wheelGap = opts.wheelGap ?? 150;
    let wheelAcc = 0;
    let wheelAt = -Infinity;
    this.on("wheel", (e: WheelEvent) => {
      if (e.deltaY === 0 || ignore(e)) return;
      // Linie / strony → px; zmiana kierunku zaczyna od zera.
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 800 : 1);
      if (Math.sign(dy) !== Math.sign(wheelAcc)) wheelAcc = 0;
      wheelAcc += dy;
      const now = performance.now();
      if (Math.abs(wheelAcc) < wheelStep || now - wheelAt < wheelGap) return;
      this.mouseTapped.add(wheelAcc > 0 ? "WheelDown" : "WheelUp");
      wheelAcc = 0;
      wheelAt = now;
    });
    // Prawy przycisk przypisany do akcji — bez menu kontekstowego przeglądarki.
    this.on("contextmenu", (e: Event) => {
      if (this.resolved.some((r) => r.binds.mouse?.includes("MouseRight"))) e.preventDefault();
    });
    this.refresh();
  }

  /** Klawisz trzymany teraz (kod KeyboardEvent.code) — poza mapą akcji (narzędzia deweloperskie). */
  keyHeld(code: string): boolean {
    return this.keysHeld.has(code);
  }

  /** Odczyt wszystkich graczy — raz na krok gry. */
  poll() {
    this.refresh();
    const pads = this.getPads()
      .filter((p): p is Gamepad => !!p && p.connected)
      .sort((a, b) => a.index - b.index);
    this.polls++;
    const live = new Set<number>();
    for (const pad of pads) {
      live.add(pad.index);
      this.advancePad(pad);
    }
    const assigned = this.assignPads(pads);
    this.players.forEach((pl, i) => this.pollPlayer(pl, assigned[i] ?? null));
    for (const pad of pads) {
      const st = this.padStates.get(pad.index)!;
      st.prev = PAD_BUTTONS.map((_, k) => this.padDown(pad, k));
    }
    for (const k of this.padStates.keys()) if (!live.has(k)) this.padStates.delete(k);
    this.lastTapped = new Set(this.keysTapped);
    this.keysTapped.clear();
    this.mouseTapped.clear();
    this.mouse.moved = false;
  }

  /** Pady podłączone w ostatnim odczycie (też bez gracza). */
  connectedPads(): PadInfo[] {
    return this.getPads()
      .filter((p): p is Gamepad => !!p && p.connected)
      .sort((a, b) => a.index - b.index)
      .map((p) => ({ index: p.index, id: p.id, family: padFamily(p.id) }));
  }

  /** Przycisk pada wciśnięty w ostatnim odczycie — dowolnego pada, także bez gracza (dołączanie). */
  padPressed(index: number, button: PadButton): boolean {
    return !!this.padStates.get(index)?.edge[PAD_BUTTONS.indexOf(button)];
  }

  /** Klawisz wciśnięty w ostatnim odczycie (kod KeyboardEvent.code), poza mapą akcji. */
  keyPressed(code: string): boolean {
    return this.lastTapped.has(code);
  }

  /** Pady graczy: stałe numery, potem „auto" (ostatnio używany wolny), reszta kolejno. */
  private assignPads(pads: readonly Gamepad[]): (Gamepad | null)[] {
    const out: (Gamepad | null)[] = this.players.map(() => null);
    const taken = new Set<number>();
    this.players.forEach((pl, i) => {
      const want = pl.slot.pad;
      if (typeof want !== "number") return;
      const pad = pads.find((p) => p.index === want) ?? null;
      out[i] = pad;
      if (pad) taken.add(pad.index);
    });
    this.players.forEach((pl, i) => {
      if (pl.slot.pad !== "auto") return;
      const free = pads.filter((p) => !taken.has(p.index));
      const pad = free.reduce<Gamepad | null>((best, p) => (!best || this.padStates.get(p.index)!.usedAt > this.padStates.get(best.index)!.usedAt ? p : best), null);
      out[i] = pad;
      if (pad) taken.add(pad.index);
    });
    const rest = pads.filter((p) => !taken.has(p.index));
    this.players.forEach((pl, i) => {
      if (pl.slot.pad === undefined) out[i] = rest.shift() ?? null;
    });
    return out;
  }

  /** Odpina zdarzenia. */
  dispose() {
    for (const f of this.off) f();
    this.off = [];
  }

  private on<E extends Event>(type: string, f: (e: E) => void) {
    const h = f as EventListener;
    this.target.addEventListener(type, h, type === "wheel" ? { passive: true } : undefined);
    this.off.push(() => this.target.removeEventListener(type, h));
  }

  /** Przypisania po zmianie (rebind): rozwinięte akcje, klawisze do blokowania i klawisze układów. */
  private refresh() {
    const b = this.opts.bindings;
    if (b.version === this.resolvedVersion) return;
    this.resolvedVersion = b.version;
    this.resolved = Object.entries(b.actions).map(([id, def]) => ({
      id,
      def,
      binds: isAxis(def) ? {} : b.binds({ action: id }),
      parts: isAxis(def) ? Object.fromEntries(AXIS_PARTS.map((part) => [part, b.binds({ action: id, part })])) : {},
    }));
    this.boundKeys = b.allKeys();
    this.layoutKeys = [];
    for (const r of this.resolved) {
      for (const binds of [r.binds, ...Object.values(r.parts)]) {
        (binds.keys ?? []).forEach((codes, n) => {
          const set = (this.layoutKeys[n] ??= new Set());
          for (const c of codes) set.add(c);
        });
      }
    }
  }

  private advancePad(pad: Gamepad) {
    let st = this.padStates.get(pad.index);
    if (!st) {
      st = { prev: [], edge: [], dir: { LS: null, RS: null }, dirEdge: { LS: null, RS: null }, tilted: false, tiltedNow: false, usedAt: -1 };
      this.padStates.set(pad.index, st);
    }
    for (const s of ["LS", "RS"] as const) {
      const d = stickDir(pad, s, st.dir[s]);
      st.dirEdge[s] = d && d !== st.dir[s] ? d : null;
      st.dir[s] = d;
    }
    const tilted = (["LS", "RS"] as const).some((s) => Math.hypot(...readStick(pad, s, 0)) > STICK_ACTIVE);
    st.tiltedNow = tilted && !st.tilted;
    st.tilted = tilted;
    st.edge = PAD_BUTTONS.map((_, k) => this.padDown(pad, k) && !st!.prev[k]);
    if (tilted || st.edge.some(Boolean) || PAD_BUTTONS.some((_, k) => this.padDown(pad, k))) st.usedAt = this.polls;
  }

  private padDown(pad: Gamepad, k: number, threshold?: number): boolean {
    const b = pad.buttons[k];
    if (!b) return false;
    return threshold !== undefined ? b.value > threshold : b.pressed || b.value > PRESS_VALUE;
  }

  private pollPlayer(pl: PlayerInput<M>, pad: Gamepad | null) {
    pl.pad = pad ? { index: pad.index, id: pad.id, family: padFamily(pad.id) } : null;
    pl._pressed.clear();
    pl._down.clear();
    pl._value.clear();
    pl._axis.clear();
    const st = pad ? this.padStates.get(pad.index)! : null;
    const layout = pl.slot.keyboard;
    const mouse = !!pl.slot.mouse;
    const claimed = new Set<string>();

    // Pojedyncze źródło: [trzymane, wciśnięte teraz, wartość 0..1] albo null (nie dotyczy gracza
    // albo zajęte przez ważniejszą warstwę).
    type Read = [boolean, boolean, number];
    const readPad = (src: string, threshold?: number): Read | null => {
      if (!pad || !st || claimed.has(`p:${src}`)) return null;
      const k = PAD_BUTTONS.indexOf(src as (typeof PAD_BUTTONS)[number]);
      if (k >= 0) {
        const down = this.padDown(pad, k, threshold);
        const generic = this.padDown(pad, k);
        return [down, generic && !st.prev[k], pad.buttons[k]?.value ?? 0];
      }
      const stick = src.slice(0, 2) as Stick;
      const dir = src.slice(2) as Dir;
      const down = st.dir[stick] === dir;
      return [down, st.dirEdge[stick] === dir, down ? 1 : 0];
    };
    const readKey = (code: string): Read | null => {
      if (claimed.has(`k:${code}`)) return null;
      const down = this.keysHeld.has(code);
      return [down, this.keysTapped.has(code), down ? 1 : 0];
    };
    const readMouse = (src: MouseSource): Read | null => {
      if (!mouse || claimed.has(`m:${src}`)) return null;
      const down = this.mouseHeld.has(src);
      return [down, this.mouseTapped.has(src), down ? 1 : 0];
    };
    /** Wszystkie źródła przypisań gracza: [klawiatura i mysz, pad]. */
    const reads = (b: Binds, threshold?: number): [Read[], Read[]] => {
      const kb: Read[] = [];
      const pd: Read[] = [];
      if (layout !== undefined) for (const c of b.keys?.[layout] ?? []) {
        const r = readKey(c);
        if (r) kb.push(r);
      }
      for (const m of b.mouse ?? []) {
        const r = readMouse(m);
        if (r) kb.push(r);
      }
      for (const s of b.pad ?? []) {
        const r = readPad(s, threshold);
        if (r) pd.push(r);
      }
      return [kb, pd];
    };
    const claim = (b: Binds, into: string[]) => {
      if (layout !== undefined) for (const c of b.keys?.[layout] ?? []) into.push(`k:${c}`);
      if (mouse) for (const m of b.mouse ?? []) into.push(`m:${m}`);
      if (pad) for (const s of b.pad ?? []) into.push(`p:${s}`);
    };

    const evaluate = (r: Resolved, claims: string[]) => {
      const def = r.def;
      if (isAxis(def)) {
        const on = (b: Binds | undefined): [number, number] => {
          if (!b) return [0, 0];
          const [kb, pd] = reads(b);
          claim(b, claims);
          return [kb.some((x) => x[0]) ? 1 : 0, pd.some((x) => x[0]) ? 1 : 0];
        };
        const [kl, pl_] = on(r.parts.left);
        const [kr, pr] = on(r.parts.right);
        const [kd, pdn] = on(r.parts.down);
        const [ku, pu] = on(r.parts.up);
        const keys: V2 = norm([kr - kl, ku - kd]);
        const digital: V2 = [pr - pl_, pu - pdn];
        let stick: V2 = ZERO;
        if (def.stick && pad && !claimed.has(`p:${def.stick}`)) {
          stick = readStick(pad, def.stick, def.deadzone ?? DEFAULT_DEADZONE);
          claims.push(`p:${def.stick}`);
        }
        const padV = norm(digital[0] || digital[1] ? digital : stick);
        const v = keys[0] || keys[1] ? keys : padV;
        pl._axis.set(r.id, { v, keys, pad: padV });
        return;
      }
      const threshold = def.kind === "trigger" ? undefined : def.threshold;
      const [kb, pd] = reads(r.binds, threshold);
      claim(r.binds, claims);
      const all = [...kb, ...pd];
      const pressed = all.some((x) => x[1]);
      let value = kb.some((x) => x[0]) ? 1 : 0;
      if (def.kind === "trigger") {
        const dead = def.dead ?? DEFAULT_DEAD;
        const full = def.full ?? DEFAULT_FULL;
        for (const x of pd) value = Math.max(value, x[2] > dead ? Math.min(1, (x[2] - dead) / (full - dead)) : 0);
      } else if (pd.some((x) => x[0])) value = 1;
      if (pressed) pl._pressed.add(r.id);
      if (value > 0) pl._down.add(r.id);
      pl._value.set(r.id, value);
    };

    // Akcje bez warstwy, potem warstwy gracza od najważniejszej; źródła zajęte przez ważniejszą
    // warstwę słabsza już nie widzi.
    const order: (string | undefined)[] = [undefined, ...pl.layers];
    for (const layer of order) {
      const claims: string[] = [];
      for (const r of this.resolved) if (r.def.layer === layer) evaluate(r, claims);
      for (const c of claims) claimed.add(c);
    }

    // Aktywność (cokolwiek trzymane) i ostatnie urządzenie (ikony przycisków) — to drugie zmienia
    // tylko nowe zdarzenie: trzymany przycisk pada nie zagłusza przejścia na klawiaturę.
    let usedPad = false;
    let newPad = false;
    if (pad && st) {
      usedPad = st.tilted || PAD_BUTTONS.some((_, k) => this.padDown(pad, k));
      newPad = st.tiltedNow || PAD_BUTTONS.some((_, k) => this.padDown(pad, k) && !st.prev[k]);
    }
    let usedKeys = false;
    let newKeys = false;
    if (layout !== undefined) {
      for (const c of this.layoutKeys[layout] ?? []) {
        if (this.keysTapped.has(c)) newKeys = usedKeys = true;
        else if (this.keysHeld.has(c)) usedKeys = true;
      }
    }
    if (mouse) {
      if (this.mouse.moved || this.mouseTapped.size > 0) newKeys = usedKeys = true;
      else if (this.mouseHeld.size > 0) usedKeys = true;
    }
    pl.usedNow = usedPad || usedKeys;
    if (pl.usedNow) pl.active = true;
    if (newPad) pl.last = "pad";
    else if (newKeys) pl.last = "keyboard";
    else if (!pl.last) pl.last = pad ? "pad" : layout !== undefined ? "keyboard" : null;
    pl._latch();
  }
}
