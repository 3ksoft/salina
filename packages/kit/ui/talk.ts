// Postacie mówią do graczy: karta (CardScreen — na stosie ekranów, gra stoi, strony ←→, zamyka
// `close` albo potwierdzenie na ostatniej, `skip` pomija),
// dymek (Barks — w rogu, gra leci, znika sam) i lista zadań (Checklist — odhaczana przez grę).
// Treść to krótkie fragmenty HTML z gotowymi stylami tekstu (TEXT_CSS: kit-shout, kit-aside, kit-thing)
// i znacznikami {akcja} albo {akcja|zapasowa} — fillTokens wstawia w nie ikony przycisków gracza.
// Portret to SVG (HTML) od gry. Kolory ze zmiennych CSS gry.
import type { Screen, UiNav } from "./screens";

/** Kto mówi: portret (SVG jako HTML), imię i podpis pod nim. */
export type Speaker = { name: string; role?: string; portrait: string };

/** {akcja} / {akcja|zapasowa} → HTML z `glyph` (pierwsza akcja, która coś zwróci). */
export function fillTokens(html: string, glyph: (action: string) => string): string {
  return html.replace(/\{([a-zA-Z0-9_|]+)\}/g, (_, list: string) => list.split("|").map(glyph).find(Boolean) ?? "");
}

/** Czas czytania (s): od długości tekstu bez znaczników, w granicach [min, max]. */
export function readTime(html: string, min = 3, max = 9): number {
  const chars = html.replace(/<[^>]*>/g, "").length;
  return Math.min(max, Math.max(min, 1.5 + chars / 18));
}

/** Karta postaci na stosie ekranów (gra w tym czasie stoi): kilka stron — ←→ / tabPrev tabNext
 * przewija, `close` zamyka od razu (`onDone`), `skip` pomija (gdy `onSkip`), potwierdź — dalej, na
 * ostatniej zamyka. Gra, która nie chce zamykania przypadkiem (A to skok), po prostu nie wysyła
 * potwierdzenia. */
export class CardScreen implements Screen {
  readonly el: HTMLDivElement;
  width = 640;
  private page = 0;
  private shownHtml = "";

  constructor(
    private opts: {
      speaker: Speaker;
      title?: string;
      /** Strony (HTML, już z ikonami przycisków albo z {akcja} — `fill` je wstawi). */
      pages: readonly string[];
      fill?: (html: string) => string;
      /** Podpowiedź pod kartą: dalej / pomiń (HTML od gry, np. z ikonami). */
      hint?: (state: { page: number; pages: number; last: boolean }) => string;
      onDone: () => void;
      onSkip?: () => void;
    },
  ) {
    installTalkStyles();
    this.el = document.createElement("div");
    this.el.className = "kit-card";
    this.el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-skip]")) this.opts.onSkip?.();
      else this.next();
    });
  }

  shown() {
    this.page = 0;
  }

  /** Na ostatniej stronie (gra może dopiero wtedy przyjąć zamknięcie). */
  get last(): boolean {
    return this.page >= this.opts.pages.length - 1;
  }

  nav(n: UiNav): boolean {
    if (n === "left" || n === "tabPrev") this.turn(-1);
    else if (n === "right" || n === "tabNext") this.turn(1);
    else if (n === "confirm") this.next();
    else if (n === "close") this.opts.onDone();
    else if (n === "skip" && this.opts.onSkip) this.opts.onSkip();
    else return false;
    return true;
  }

  /** Strona w tył / w przód (bez zawijania; zamyka tylko `close` albo potwierdzenie). */
  private turn(d: number) {
    this.page = Math.min(this.opts.pages.length - 1, Math.max(0, this.page + d));
    this.render();
  }

  private next() {
    if (this.page < this.opts.pages.length - 1) this.page++;
    else this.opts.onDone();
    this.render();
  }

  render() {
    const o = this.opts;
    const fill = o.fill ?? ((s: string) => s);
    const last = this.page >= o.pages.length - 1;
    const dots = o.pages.length > 1 ? `<div class="kit-card-dots">${o.pages.map((_, i) => `<i class="${i === this.page ? "on" : ""}"></i>`).join("")}</div>` : "";
    const html =
      `<div class="kit-card-portrait">${o.speaker.portrait}</div>` +
      `<div class="kit-card-main">` +
      `<div class="kit-card-who"><b>${o.speaker.name}</b>${o.speaker.role ? `<span>${o.speaker.role}</span>` : ""}</div>` +
      (o.title ? `<div class="kit-card-title">${o.title}</div>` : "") +
      `<div class="kit-card-text kit-say">${fill(o.pages[this.page] ?? "")}</div>` +
      `<div class="kit-card-foot">${dots}<span class="kit-card-hint">${o.hint ? o.hint({ page: this.page, pages: o.pages.length, last }) : ""}</span></div>` +
      `</div>`;
    if (html === this.shownHtml) return;
    this.shownHtml = html;
    this.el.innerHTML = html;
  }
}

type Bark = { el: HTMLDivElement; left: number };

/** Dymki postaci w rogu ekranu: gra leci, każdy znika po czasie czytania; najwyżej `max` naraz
 * (najstarszy ustępuje). Czas liczy update(dt) gry — w pauzie dymki czekają. */
export class Barks {
  readonly el: HTMLDivElement;
  private list: Bark[] = [];

  /** `side` — róg ekranu (dół lewy albo prawy). Skala: zmienna CSS --kit-note-scale. */
  constructor(
    parent: HTMLElement = document.body,
    private max = 3,
    side: "left" | "right" = "left",
  ) {
    installTalkStyles();
    this.el = document.createElement("div");
    this.el.className = `kit-barks ${side}`;
    parent.appendChild(this.el);
  }

  /** Notatka bez postaci (komunikat systemowy: zapisano, dołączył gracz…) — ten sam róg i czas. */
  note(html: string, seconds = readTime(html, 2, 6)) {
    this.add(`<div class="kit-bark-bubble"><div class="kit-say">${html}</div></div>`, html, seconds, "note");
  }

  say(speaker: Speaker, html: string, seconds = readTime(html)) {
    this.add(`<div class="kit-bark-portrait">${speaker.portrait}</div><div class="kit-bark-bubble"><b>${speaker.name}</b><div class="kit-say">${html}</div></div>`, html, seconds);
  }

  private add(inner: string, text: string, seconds: number, kind = "") {
    // Ten sam tekst jeszcze wisi — tylko odśwież czas (zdarzenia lubią się powtarzać).
    const same = this.list.find((b) => b.el.dataset.text === text);
    if (same) {
      same.left = seconds;
      return;
    }
    const el = document.createElement("div");
    el.className = `kit-bark${kind ? ` ${kind}` : ""}`;
    el.dataset.text = text;
    el.innerHTML = inner;
    this.el.appendChild(el);
    requestAnimationFrame(() => el.classList.add("in"));
    this.list.push({ el, left: seconds });
    while (this.list.length > this.max) this.drop(this.list[0]!);
  }

  update(dt: number) {
    for (const b of [...this.list]) {
      b.left -= dt;
      if (b.left <= 0) this.drop(b);
    }
  }

  clear() {
    for (const b of [...this.list]) this.drop(b);
  }

  private drop(b: Bark) {
    this.list = this.list.filter((x) => x !== b);
    b.el.classList.remove("in");
    b.el.classList.add("out");
    setTimeout(() => b.el.remove(), 400);
  }
}

export type ChecklistItem = { html: string; done: boolean };

/** Lista zadań w rogu ekranu: tytuł, etap („2 / 5"), wiersze z odhaczeniem. Treść tylko przy zmianie. */
export class Checklist {
  readonly el: HTMLDivElement;
  private shown = "";

  /** `side` — róg ekranu (góra lewy albo prawy). Skala: zmienna CSS --kit-note-scale. */
  constructor(parent: HTMLElement = document.body, side: "left" | "right" = "left") {
    installTalkStyles();
    this.el = document.createElement("div");
    this.el.className = `kit-checklist ${side}`;
    parent.appendChild(this.el);
  }

  set(title: string, items: readonly ChecklistItem[], step?: string) {
    const rows = items.map((it) => `<div class="kit-check${it.done ? " done" : ""}"><i></i><span>${it.html}</span></div>`).join("");
    const html = `<div class="kit-check-head"><b>${title}</b>${step ? `<span>${step}</span>` : ""}</div>${rows}`;
    this.el.classList.add("open");
    if (html === this.shown) return;
    this.shown = html;
    this.el.innerHTML = html;
  }

  hide() {
    this.el.classList.remove("open");
  }
}

/** Style tekstu postaci — do użycia w treści kart i dymków. */
export const TEXT_CSS = `
.kit-say { line-height: 1.45; }
.kit-shout { display: inline-block; font-weight: 900; font-size: 1.15em; letter-spacing: 0.02em; color: var(--kit-alert, #ff8a7a);
  animation: kit-shake 0.5s ease-in-out 2; }
.kit-aside { font-style: italic; opacity: 0.72; font-size: 0.93em; }
.kit-thing { color: var(--kit-accent, #ffd36b); font-weight: 700; }
@keyframes kit-shake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-2px) rotate(-1deg); } 75% { transform: translateX(2px) rotate(1deg); } }
@keyframes kit-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }
`;

export function installTalkStyles(doc: Document = document) {
  if (doc.getElementById("kit-talk-style")) return;
  const style = doc.createElement("style");
  style.id = "kit-talk-style";
  style.textContent =
    TEXT_CSS +
    `
.kit-card { display: flex; gap: 18px; padding: 20px 22px 16px 14px; color: var(--kit-fg, #f4eef8); user-select: none; cursor: pointer; }
.kit-card-portrait { flex: none; width: 150px; height: 150px; animation: kit-bob 3.5s ease-in-out infinite; }
.kit-card-portrait svg, .kit-bark-portrait svg { width: 100%; height: 100%; overflow: visible; filter: drop-shadow(0 8px 12px rgba(0,0,0,0.4)); }
.kit-card-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.kit-card-who { display: flex; align-items: baseline; gap: 8px; }
.kit-card-who b { font-size: 18px; }
.kit-card-who span { font-size: 12px; opacity: 0.6; }
.kit-card-title { margin-top: 2px; font-size: 13px; font-weight: 700; color: var(--kit-accent, #ffd36b); text-transform: uppercase; letter-spacing: 0.06em; }
.kit-card-text { margin-top: 10px; font-size: 17px; min-height: 4.4em; }
.kit-card-foot { margin-top: auto; padding-top: 12px; display: flex; align-items: center; gap: 12px; }
.kit-card-dots { display: flex; gap: 5px; }
.kit-card-dots i { width: 7px; height: 7px; border-radius: 50%; background: rgba(255,255,255,0.25); }
.kit-card-dots i.on { background: var(--kit-accent, #ffd36b); }
.kit-card-hint { margin-left: auto; font-size: 12px; opacity: 0.7; }
.kit-barks { position: fixed; left: 14px; bottom: 50px; z-index: 25; display: flex; flex-direction: column; gap: 8px; pointer-events: none;
  max-width: min(440px, calc((100vw - 28px) / var(--kit-note-scale, 1))); transform: scale(var(--kit-note-scale, 1)); transform-origin: bottom left; }
.kit-barks.right { left: auto; right: 14px; align-items: flex-end; transform-origin: bottom right; }
/* Dymek to jedno tło z portretem w środku (portret na tle gry ginął): głowa trochę wystaje nad krawędź. */
.kit-bark { display: flex; align-items: center; gap: 6px; padding: 6px 14px 6px 6px; border-radius: 16px;
  background: var(--kit-bg, rgba(20, 16, 30, 0.88)); backdrop-filter: blur(6px); box-shadow: 0 6px 20px rgba(0,0,0,0.3);
  opacity: 0; transform: translateX(-24px); transition: opacity 0.3s, transform 0.3s; }
.kit-bark.note { padding-left: 14px; }
.kit-barks.right .kit-bark { transform: translateX(24px); }
.kit-barks .kit-bark.in { opacity: 1; transform: none; }
.kit-barks .kit-bark.out { opacity: 0; transform: translateY(8px); }
.kit-bark-portrait { flex: none; width: 56px; height: 56px; margin: -14px 0 -4px; }
.kit-bark-bubble { padding: 2px 0; font-size: 14px; color: var(--kit-fg, #f4eef8); }
.kit-bark-bubble b { display: block; font-size: 11px; opacity: 0.6; text-transform: uppercase; letter-spacing: 0.06em; }
.kit-checklist { position: fixed; left: 14px; top: 12px; z-index: 15; min-width: 230px; max-width: 320px; padding: 10px 14px 10px 12px;
  border-radius: 12px; background: var(--kit-bg, rgba(20, 16, 30, 0.78)); backdrop-filter: blur(6px); color: var(--kit-fg, #f4eef8);
  font-size: 13px; pointer-events: none; opacity: 0; transform: translateX(-20px) scale(var(--kit-note-scale, 1)); transform-origin: top left;
  transition: opacity 0.35s, transform 0.35s; }
.kit-checklist.right { left: auto; right: 14px; transform: translateX(20px) scale(var(--kit-note-scale, 1)); transform-origin: top right; }
.kit-checklist.open { opacity: 1; transform: scale(var(--kit-note-scale, 1)); }
.kit-check-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; }
.kit-check-head b { font-size: 14px; color: var(--kit-accent, #ffd36b); }
.kit-check-head span { margin-left: auto; font-size: 11px; opacity: 0.55; }
.kit-check { display: flex; align-items: flex-start; gap: 8px; padding: 2px 0; transition: opacity 0.4s; }
.kit-check i { flex: none; width: 13px; height: 13px; margin-top: 2px; border-radius: 4px; border: 2px solid rgba(255,255,255,0.45); }
.kit-check.done { opacity: 0.55; }
.kit-check.done i { border-color: var(--kit-ok, #7be08a); background: var(--kit-ok, #7be08a); }
.kit-check.done span { text-decoration: line-through; text-decoration-color: rgba(255,255,255,0.35); }
`;
  doc.head.appendChild(style);
}
