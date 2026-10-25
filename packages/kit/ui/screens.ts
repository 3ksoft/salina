// Stos ekranów UI (pauza, ekran startowy, sterowanie, ustawienia…): nakładka na środku okna, na
// wierzchu jeden ekran. Nawigacja to zdarzenia UiNav od dowolnego gracza — gra tłumaczy na nie swoje
// akcje (warstwa menu) — a mysz klika wprost. Wstecz na ekranie, który go nie obsłuży, zdejmuje ten
// ekran; ostatniego nie (pauza zamyka się wznowieniem).
import type { PlayerInput } from "../input/input";
import { ControlsView } from "../controls/controlsView";

/** Zdarzenia nawigacji; `close` i `skip` — tylko dla ekranów, które je obsługują (karta postaci). */
export type UiNav = "up" | "down" | "left" | "right" | "confirm" | "back" | "alt" | "tabPrev" | "tabNext" | "close" | "skip";

export interface Screen {
  readonly el: HTMLElement;
  /** Zdarzenie nawigacji od gracza `player`; true — obsłużone. */
  nav(n: UiNav, player: number): boolean;
  /** Na wierzchu stosu (pierwszy raz albo po zdjęciu ekranu nad nim). */
  shown?(): void;
  /** Co klatkę, gdy na wierzchu (treść tylko przy zmianie). */
  render(): void;
  /** Szerokość panelu (px CSS); domyślnie 440. */
  width?: number;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export class ScreenStack {
  readonly el: HTMLDivElement;
  private panel: HTMLDivElement;
  private stack: Screen[] = [];

  constructor(parent: HTMLElement = document.body) {
    installScreenStyles();
    this.el = document.createElement("div");
    this.el.className = "kit-stack";
    this.el.dataset.ui = "1";
    this.panel = document.createElement("div");
    this.panel.className = "kit-panel";
    this.el.appendChild(this.panel);
    parent.appendChild(this.el);
  }

  get open(): boolean {
    return this.stack.length > 0;
  }

  get top(): Screen | undefined {
    return this.stack[this.stack.length - 1];
  }

  /** Ile ekranów na stosie (1 — sam ekran główny). */
  get depth(): number {
    return this.stack.length;
  }

  push(s: Screen) {
    this.stack.push(s);
    this.mount();
  }

  pop() {
    this.stack.pop();
    this.mount();
  }

  clear() {
    this.stack = [];
    this.mount();
  }

  /** Nawigacja do ekranu na wierzchu; nieobsłużone wstecz zdejmuje go (ostatni zostaje). */
  nav(n: UiNav, player: number) {
    const top = this.top;
    if (!top) return;
    if (!top.nav(n, player) && n === "back" && this.stack.length > 1) this.pop();
  }

  render() {
    this.top?.render();
  }

  private mount() {
    const top = this.top;
    this.el.classList.toggle("open", !!top);
    if (!top) return this.panel.replaceChildren();
    // Szerokość przed skalą (--kit-scale) — po przeskalowaniu panel dalej mieści się w oknie.
    this.panel.style.width = `min(${top.width ?? 440}px, calc((100vw - 32px) / var(--kit-scale, 1)))`;
    this.panel.replaceChildren(top.el);
    top.shown?.();
    top.render();
  }
}

export type MenuItem = {
  id: string;
  label: string;
  sub?: string;
  disabled?: boolean;
  /** Wymaga drugiego potwierdzenia (restart…): napis w czasie oczekiwania. */
  confirm?: string;
  action?: () => void;
  /** Ustawienie: wartość po prawej, ←→ zmienia (`adjust(±1)`); potwierdź bez `action` — krok w przód. */
  value?: string;
  adjust?: (d: -1 | 1) => void;
  /** Pasek 0..1 przy wartości (głośność…). */
  bar?: number;
};

/** Ekran-lista: tytuł, opcjonalny nagłówek i stopka (HTML od gry), wiersze do wyboru i ustawienia.
 * Góra / dół wybiera (pomija wyłączone), potwierdź uruchamia, ←→ zmienia ustawienie; mysz — wybór
 * idzie za kursorem (najechanie), klik uruchamia (na strzałkach wartości: krok w tył / w przód). */
export class MenuScreen implements Screen {
  readonly el: HTMLDivElement;
  width?: number;
  private cursor = 0;
  private armed: string | null = null;
  private shownHtml = "";

  constructor(
    private opts: {
      title: string;
      items: () => readonly MenuItem[];
      header?: () => string;
      footer?: () => string;
      width?: number;
      /** Dodatkowa klasa (inny wygląd, np. ekran startowy). */
      className?: string;
    },
  ) {
    this.width = opts.width;
    this.el = document.createElement("div");
    this.el.className = `kit-menu${opts.className ? ` ${opts.className}` : ""}`;
    this.el.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-item]");
      if (!t) return;
      this.cursor = Number(t.dataset.item);
      const step = (e.target as HTMLElement).closest<HTMLElement>("[data-step]")?.dataset.step;
      const it = this.opts.items()[this.cursor];
      if (step && it?.adjust) it.adjust(step === "-1" ? -1 : 1);
      else this.activate();
      this.render();
    });
    // Tylko ruch myszy (nie podmiana wierszy pod stojącym kursorem) — klawiatura i pad się nie kłócą.
    this.el.addEventListener("mousemove", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-item]");
      if (!t) return;
      const k = Number(t.dataset.item);
      if (k === this.cursor || this.opts.items()[k]?.disabled) return;
      this.cursor = k;
      this.armed = null;
      this.render();
    });
  }

  shown() {
    this.armed = null;
    const items = this.opts.items();
    if (this.cursor >= items.length || items[this.cursor]?.disabled) this.cursor = Math.max(0, items.findIndex((it) => !it.disabled));
  }

  /** Kursor na wierszu (np. na „Resume" po otwarciu). */
  select(id: string) {
    const k = this.opts.items().findIndex((it) => it.id === id);
    if (k >= 0) this.cursor = k;
  }

  nav(n: UiNav): boolean {
    const items = this.opts.items();
    if (n === "up" || n === "down") {
      const d = n === "up" ? -1 : 1;
      for (let k = 1; k <= items.length; k++) {
        const j = (this.cursor + d * k + items.length * k) % items.length;
        if (!items[j]?.disabled) {
          this.cursor = j;
          break;
        }
      }
      this.armed = null;
      return true;
    }
    if (n === "confirm") {
      this.activate();
      return true;
    }
    const it = items[this.cursor];
    if ((n === "left" || n === "right") && it?.adjust && !it.disabled) {
      it.adjust(n === "left" ? -1 : 1);
      return true;
    }
    return false;
  }

  private activate() {
    const it = this.opts.items()[this.cursor];
    if (!it || it.disabled) return;
    if (it.confirm && this.armed !== it.id) {
      this.armed = it.id;
      return;
    }
    this.armed = null;
    if (it.action) it.action();
    else it.adjust?.(1);
  }

  render() {
    const items = this.opts.items();
    const rows = items
      .map((it, i) => {
        const label = this.armed === it.id && it.confirm ? it.confirm : it.label;
        const sub = it.sub && this.armed !== it.id ? `<div class="kit-menu-sub">${esc(it.sub)}</div>` : "";
        const cls = `kit-menu-item${i === this.cursor ? " sel" : ""}${it.disabled ? " off" : ""}${this.armed === it.id ? " armed" : ""}`;
        const bar = it.bar !== undefined ? `<span class="kit-menu-bar"><i style="width:${Math.round(Math.min(1, Math.max(0, it.bar)) * 100)}%"></i></span>` : "";
        const value =
          it.value !== undefined
            ? `<div class="kit-menu-value">${it.adjust ? `<span data-step="-1">◂</span>` : ""}${bar}<span class="kit-menu-v">${esc(it.value)}</span>${it.adjust ? `<span data-step="1">▸</span>` : ""}</div>`
            : "";
        return `<div data-item="${i}" class="${cls}"><div class="kit-menu-line"><div>${esc(label)}</div>${value}</div>${sub}</div>`;
      })
      .join("");
    // Pusty nagłówek (np. bez podsumowania) — bez odstępu po nim.
    const header = this.opts.header?.() ?? "";
    const html =
      `<div class="kit-menu-title">${esc(this.opts.title)}</div>` +
      (header ? `<div class="kit-menu-header">${header}</div>` : "") +
      `<div class="kit-menu-items">${rows}</div>` +
      (this.opts.footer ? `<div class="kit-menu-footer">${this.opts.footer()}</div>` : "");
    if (html === this.shownHtml) return;
    this.shownHtml = html;
    this.el.innerHTML = html;
    this.el.querySelector(".kit-menu-item.sel")?.scrollIntoView({ block: "nearest" });
  }
}

/** Ekran sterowania na stosie: pokazuje urządzenie gracza, który ostatnio nawigował (drugi gracz
 * przejmuje — widzi swój pad); strony ←→ / LB RB, alt — klawiatura ↔ pad. */
export class ControlsScreen implements Screen {
  readonly el: HTMLElement;
  width = 940;
  private who = -1;

  constructor(
    readonly view: ControlsView,
    /** Gracz po indeksie (urządzenie i ostatnio użyte) i jego nazwa w nagłówku („P2"). */
    private player: (i: number) => { input: PlayerInput; name?: string } | null,
    /** Gracz, którego urządzenie pokazać na start. */
    private first = 0,
  ) {
    this.el = view.el;
  }

  /** Od kogo zacząć (ten, kto otworzył). */
  openedBy(i: number) {
    this.first = i;
  }

  shown() {
    this.who = -1;
    this.follow(this.first);
  }

  nav(n: UiNav, player: number): boolean {
    this.follow(player);
    if (n === "left" || n === "tabPrev" || n === "up") this.view.step(-1);
    else if (n === "right" || n === "tabNext" || n === "down") this.view.step(1);
    else if (n === "alt") this.view.toggleDevice();
    else return false;
    return true;
  }

  render() {
    this.view.render();
  }

  private follow(i: number) {
    if (i === this.who) return;
    const p = this.player(i);
    if (!p) return;
    this.who = i;
    this.view.showFor(p.input, p.name);
  }
}

export function installScreenStyles(doc: Document = document) {
  if (doc.getElementById("kit-screen-style")) return;
  const style = doc.createElement("style");
  style.id = "kit-screen-style";
  style.textContent = `
.kit-stack { position: fixed; inset: 0; z-index: 30; display: none; align-items: center; justify-content: center;
  background: var(--kit-dim, rgba(10, 8, 16, 0.5)); backdrop-filter: blur(3px); }
.kit-stack.open { display: flex; }
.kit-panel { max-height: calc((100vh - 48px) / var(--kit-scale, 1)); transform: scale(var(--kit-scale, 1)); overflow-y: auto; border-radius: 16px; background: var(--kit-bg, rgba(20, 16, 30, 0.94));
  scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.22) transparent;
  box-shadow: 0 14px 50px rgba(0,0,0,0.45); color: var(--kit-fg, #f4eef8); }
.kit-menu { padding: 14px 10px 10px; font-size: 15px; line-height: 1.4; user-select: none; }
.kit-menu-title { padding: 0 12px 6px; font-size: 20px; font-weight: 700; letter-spacing: 0.02em; }
.kit-menu-header { padding: 0 12px 8px; font-size: 13px; opacity: 0.8; }
.kit-menu-item { padding: 9px 12px; border-radius: 10px; cursor: pointer; border: 2px solid transparent; }
.kit-menu-item.sel { background: rgba(255,255,255,0.08); border-color: var(--kit-sel, rgba(255, 211, 107, 0.7)); }
.kit-menu-item.armed { color: var(--kit-accent, #ffd36b); }
.kit-menu-item.off { opacity: 0.4; cursor: default; }
.kit-menu-sub { font-size: 12px; opacity: 0.6; }
.kit-menu-line { display: flex; align-items: center; gap: 12px; }
.kit-menu-line > div:first-child { flex: 1; min-width: 0; }
.kit-menu-value { display: flex; align-items: center; gap: 8px; font-variant-numeric: tabular-nums; }
.kit-menu-value [data-step] { opacity: 0.5; padding: 0 2px; }
.kit-menu-item.sel .kit-menu-value [data-step] { opacity: 1; color: var(--kit-accent, #ffd36b); }
.kit-menu-v { min-width: 3.5em; text-align: center; }
.kit-menu-bar { display: inline-block; width: 90px; height: 6px; border-radius: 3px; background: rgba(255,255,255,0.15); overflow: hidden; }
.kit-menu-bar i { display: block; height: 100%; background: var(--kit-accent, #ffd36b); }
.kit-menu-footer { padding: 10px 12px 2px; font-size: 11px; opacity: 0.55; }
`;
  doc.head.appendChild(style);
}
