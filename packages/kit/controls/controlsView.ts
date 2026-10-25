// Ekran sterowania: strony (konteksty gry — chód, narzędzia, menu…) z wierszami akcji, pokazane na
// rysunku pada (padDiagram) albo jako lista klawiszy i myszy dla układu klawiatury gracza. Treść
// z przypisań (Bindings), więc pokazuje to, co naprawdę działa, także po zmianie sterowania.
// Komponent jest bierny: gra (albo stos ekranów) woła step / toggleDevice / render i umieszcza el.
import { type ActionMap, type Bindings, isAxis, type MouseSource } from "../input/actions";
import type { PlayerInput } from "../input/input";
import type { PadFamily } from "../input/pad";
import { installGlyphStyles, keyGlyph, mouseGlyph } from "../glyphs/glyphs";
import { type ControlsRow, PAD_DIAGRAM_CSS, padDiagramSvg } from "./padDiagram";

export type { ControlsRow } from "./padDiagram";

export type ControlsPage = {
  title: string;
  rows: readonly ControlsRow[];
  /** Krótka podpowiedź pod stroną (HTML od gry). */
  note?: string;
};

/** Dla jakiego urządzenia pokazać: pad danej rodziny albo układ klawiatury n (z myszą albo bez). */
export type ControlsDevice = { kind: "pad"; family: PadFamily } | { kind: "keyboard"; layout: number; mouse?: boolean };

const FAMILY_NAME: Record<PadFamily, string> = {
  xbox: "Xbox controller",
  playstation: "PlayStation controller",
  nintendo: "Switch controller",
  generic: "Controller",
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export class ControlsView {
  readonly el: HTMLDivElement;
  page = 0;
  device: ControlsDevice = { kind: "pad", family: "generic" };
  /** Ostatnio pokazana rodzina pada (przełączanie klawiatura ↔ pad wraca do niej). */
  private family: PadFamily = "generic";
  private keyboard: { layout: number; mouse?: boolean } | null = null;
  private who = "";
  private shown = "";

  constructor(
    private bindings: Bindings<ActionMap>,
    private pages: readonly ControlsPage[],
    private opts: { title?: string; /** HTML pod spodem (np. podpowiedzi przycisków). */ hint?: () => string } = {},
  ) {
    installControlsStyles();
    this.el = document.createElement("div");
    this.el.className = "kit-controls";
    this.el.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-page],[data-device]");
      if (!t) return;
      if (t.dataset.page !== undefined) this.page = Number(t.dataset.page);
      else this.toggleDevice();
      this.render();
    });
  }

  /** Urządzenie gracza: to, którego ostatnio używał (pad — jego rodzina). `who` — kto (w nagłówku,
   * gdy ekran jest wspólny). */
  showFor(player: PlayerInput, who?: string) {
    this.who = who ?? "";
    this.keyboard = player.slot.keyboard !== undefined ? { layout: player.slot.keyboard, mouse: player.slot.mouse } : null;
    if (player.pad) this.family = player.pad.family;
    const usePad = player.last === "pad" ? !!player.pad || !this.keyboard : !this.keyboard;
    this.device = usePad ? { kind: "pad", family: this.family } : { kind: "keyboard", ...this.keyboard! };
    this.render();
  }

  /** Klawiatura ↔ pad (gracz chce zobaczyć drugie urządzenie). */
  toggleDevice() {
    if (this.device.kind === "pad" && this.keyboard) this.device = { kind: "keyboard", ...this.keyboard };
    else this.device = { kind: "pad", family: this.family };
  }

  step(d: number) {
    this.page = (this.page + d + this.pages.length) % this.pages.length;
  }

  render() {
    const page = this.pages[this.page];
    if (!page) return;
    const dev = this.device;
    const tabs = this.pages.map((p, i) => `<span data-page="${i}" class="${i === this.page ? "on" : ""}">${esc(p.title)}</span>`).join("");
    const device = dev.kind === "pad" ? FAMILY_NAME[dev.family] : dev.mouse ? "Keyboard + mouse" : "Keyboard";
    const name = this.who ? `${this.who} · ${device}` : device;
    const other = dev.kind === "pad" ? (this.keyboard ? "Keyboard" : "") : "Controller";
    const head =
      `<div class="kit-c-head"><b>${esc(this.opts.title ?? "Controls")}</b><span class="kit-c-dev">${esc(name)}</span>` +
      (other ? `<span class="kit-c-switch" data-device="1">show ${esc(other)}</span>` : "") +
      `</div><div class="kit-c-tabs">${tabs}</div>`;
    const body = dev.kind === "pad" ? padDiagramSvg(this.bindings, page.rows, dev.family) : this.keyboardHtml(page.rows, dev.layout, !!dev.mouse);
    const note = page.note ? `<div class="kit-c-note">${page.note}</div>` : "";
    const hint = this.opts.hint ? `<div class="kit-c-hint">${this.opts.hint()}</div>` : "";
    const html = `${head}<div class="kit-c-body ${dev.kind}">${body}</div>${note}${hint}`;
    if (html === this.shown) return;
    this.shown = html;
    this.el.innerHTML = html;
  }

  /** Lista: opis i klawisze (oś: wszystkie kierunki, ←→ potem ↑↓). Wiersze z tym samym opisem razem
   * (poprzedni / następny), bez klawiszy — pominięte. */
  private keyboardHtml(rows: readonly ControlsRow[], layout: number, mouse: boolean): string {
    const byLabel = new Map<string, string[]>();
    for (const row of rows) {
      const def = this.bindings.actions[row.action];
      if (!def) continue;
      const label = row.label ?? def.label;
      const glyphs = byLabel.get(label) ?? [];
      const text = typeof row.keysText === "string" ? row.keysText : row.keysText?.[layout];
      if (text) glyphs.push(`<span class="kit-c-text">${esc(text)}</span>`);
      else {
        const parts = isAxis(def) ? (row.part ? [row.part] : (["left", "right", "up", "down"] as const)) : [undefined];
        for (const part of parts) {
          const slot = { action: row.action, part };
          // Mysz przed klawiszami (jak w podpowiedziach).
          if (mouse) for (const m of this.bindings.sources(slot, "mouse")) glyphs.push(mouseGlyph(m as MouseSource));
          for (const c of this.bindings.sources(slot, layout)) glyphs.push(keyGlyph(c));
        }
      }
      byLabel.set(label, glyphs);
    }
    const out: string[] = [];
    for (const [label, glyphs] of byLabel) {
      const unique = [...new Set(glyphs)];
      if (unique.length) out.push(`<div class="kit-c-row"><span class="kit-c-keys">${unique.join("")}</span><span class="kit-c-label">${esc(label)}</span></div>`);
    }
    return out.length ? out.join("") : `<div class="kit-c-empty">Nothing on the keyboard here.</div>`;
  }
}

export function installControlsStyles(doc: Document = document) {
  installGlyphStyles(doc);
  if (doc.getElementById("kit-controls-style")) return;
  const style = doc.createElement("style");
  style.id = "kit-controls-style";
  style.textContent =
    PAD_DIAGRAM_CSS +
    `
.kit-controls { color: var(--kit-fg, #f4eef8); font-size: 14px; line-height: 1.4; user-select: none; }
.kit-c-head { display: flex; align-items: baseline; gap: 10px; padding: 12px 16px 4px; }
.kit-c-head b { font-size: 16px; }
.kit-c-dev { opacity: 0.6; font-size: 12px; }
.kit-c-switch { margin-left: auto; font-size: 12px; padding: 2px 10px; border-radius: 999px; background: rgba(255,255,255,0.1); cursor: pointer; }
.kit-c-switch:hover { background: rgba(255,255,255,0.18); }
.kit-c-tabs { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 12px 6px; }
.kit-c-tabs span { padding: 4px 12px; border-radius: 999px; cursor: pointer; opacity: 0.6; }
.kit-c-tabs span.on { background: rgba(255,255,255,0.14); opacity: 1; }
.kit-c-body { padding: 0 12px; }
.kit-c-body.keyboard { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; padding: 8px 20px 4px; align-items: center; }
.kit-c-row { display: contents; }
.kit-c-keys { justify-self: end; display: flex; flex-wrap: wrap; gap: 4px; justify-content: flex-end; }
.kit-c-text { opacity: 0.85; font-size: 13px; }
.kit-c-empty { grid-column: 1 / -1; opacity: 0.6; padding: 12px 0; }
.kit-c-note { padding: 6px 18px 0; font-size: 12.5px; opacity: 0.75; }
.kit-c-hint { padding: 8px 16px 12px; font-size: 11px; opacity: 0.55; }
`;
  doc.head.appendChild(style);
}
