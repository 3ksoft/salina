// Pad w SVG z liniami do opisów: rysunek ogólnego pada (bez logotypów) w układzie danej rodziny —
// Xbox / Switch / nieznany: lewa gałka u góry, d-pad niżej; PlayStation: d-pad u góry, obie gałki na
// dole — z napisami przycisków tej rodziny. Opisy z przypisań (Bindings), więc po zmianie sterowania
// rysunek sam się zgadza. Opisy lewej połowy pada w lewej kolumnie, prawej — w prawej, przycisków
// środkowych (Select, Start) — nad padem; w kolumnie w kolejności punktów, rozsunięte bez nakładania.
import { type ActionMap, type AxisPart, type Bindings, isAxis } from "../input/actions";
import type { Dir, PadButton, PadFamily, PadSource } from "../input/pad";
import { FACE_COLORS, PAD_GLYPHS, padText, STICK_GLYPHS } from "../glyphs/glyphs";

/** Wiersz arkusza sterowania: akcja (albo kierunek osi) i opcjonalnie inny opis na tej stronie.
 * `keysText` — tekst zamiast klawiszy na liście klawiatury (np. „Mouse"), osobno dla każdego układu.
 * `stickOnly` — oś na padzie tylko jako gałka (d-pad pokazuje na tej stronie co innego). */
export type ControlsRow = { action: string; part?: AxisPart; label?: string; keysText?: string | readonly string[]; stickOnly?: boolean };

type V = [number, number];
type Cluster = PadButton | "Dpad" | "LS" | "RS";

const VIEW_W = 1000;
const VIEW_H = 480;
/** Pad (układ lokalny 0..400 × −45..262) przesunięty na środek. */
const OX = 300;
const OY = 118;
const COL_L = 272;
const COL_R = 728;
const ELBOW_L = 288;
const ELBOW_R = 712;
/** Odstęp opisów w kolumnie i wysokość dodatkowej linii zawiniętego opisu. */
const LINE_GAP = 31;
const WRAP_LINE = 19;
const TOP = 70;
const BOTTOM = VIEW_H - 16;
/** Opisy przycisków środkowych — nad padem. */
const LANE_Y = 30;
const LABEL_MAX_W = 262;
const LANE_MAX_W = 230;
/** Średnia szerokość znaku opisu (font 17 w jednostkach rysunku) — do zawijania. */
const CHAR_W = 8.4;

type Geometry = { ls: V; dpad: V; rs: V; face: V; select: V; start: V; home: V; touchpad: boolean };

const GEOMETRY: Record<"offset" | "symmetric", Geometry> = {
  offset: { ls: [105, 92], dpad: [150, 156], rs: [250, 156], face: [295, 92], select: [172, 92], start: [228, 92], home: [200, 58], touchpad: false },
  symmetric: { ls: [150, 166], dpad: [105, 96], rs: [250, 166], face: [295, 96], select: [156, 52], start: [244, 52], home: [200, 140], touchpad: true },
};

const BODY =
  "M95 28C150 18 250 18 305 28C350 34 378 60 392 110C404 150 410 200 392 236C378 262 340 262 322 240" +
  "C304 218 290 192 262 184C230 176 170 176 138 184C110 192 96 218 78 240C60 262 22 262 8 236" +
  "C-10 200 -4 150 8 110C22 60 50 34 95 28Z";

const ARM = 21;
const FACE_R = 13;
const FACE_D = 28;
/** Spusty i bumpery: [lewo, góra, szerokość, wysokość] lewego; prawy — lustrzanie. */
const TRIGGER = [70, -42, 65, 34] as const;
const BUMPER = [55, 4, 95, 22] as const;

function geometry(family: PadFamily): Geometry {
  return GEOMETRY[family === "playstation" ? "symmetric" : "offset"];
}

/** Środek kontrolki (układ lokalny pada). */
function centerOf(g: Geometry, c: Cluster, dir?: Dir): V {
  const [fx, fy] = g.face;
  const mirror = (x: number) => 400 - x;
  switch (c) {
    case "LS":
    case "L3":
      return g.ls;
    case "RS":
    case "R3":
      return g.rs;
    case "Dpad":
    case "Up":
    case "Down":
    case "Left":
    case "Right": {
      const d = c === "Dpad" ? dir : c;
      const [x, y] = g.dpad;
      return d === "Up" ? [x, y - ARM] : d === "Down" ? [x, y + ARM] : d === "Left" ? [x - ARM, y] : d === "Right" ? [x + ARM, y] : [x, y];
    }
    case "North":
      return [fx, fy - FACE_D];
    case "South":
      return [fx, fy + FACE_D];
    case "West":
      return [fx - FACE_D, fy];
    case "East":
      return [fx + FACE_D, fy];
    case "LB":
      return [BUMPER[0] + BUMPER[2] / 2, BUMPER[1] + BUMPER[3] / 2];
    case "RB":
      return [mirror(BUMPER[0] + BUMPER[2] / 2), BUMPER[1] + BUMPER[3] / 2];
    case "LT":
      return [TRIGGER[0] + TRIGGER[2] / 2, TRIGGER[1] + TRIGGER[3] / 2];
    case "RT":
      return [mirror(TRIGGER[0] + TRIGGER[2] / 2), TRIGGER[1] + TRIGGER[3] / 2];
    case "Select":
      return g.select;
    case "Start":
      return g.start;
    case "Home":
      return g.home;
  }
}

/** Punkt, z którego wychodzi linia opisu: brzeg kontrolki od strony opisu, żeby kropka nie zasłaniała
 * napisu przycisku, a linie przycisków twarzy się nie krzyżowały (zachodni schodzi pod wschodnim). */
function anchorOf(g: Geometry, c: Cluster, dirs: ReadonlySet<Dir>): V {
  const [x, y] = centerOf(g, c);
  const d = Math.SQRT1_2 * FACE_R;
  switch (c) {
    case "Dpad": {
      // Jeden kierunek — przy jego ramieniu; kilka — przy lewym albo dolnym (linie się nie nakładają).
      const pick: Dir = dirs.size === 1 ? [...dirs][0]! : dirs.has("Left") ? "Left" : dirs.has("Down") ? "Down" : dirs.has("Up") ? "Up" : "Right";
      return centerOf(g, "Dpad", pick);
    }
    case "North":
      return [x + d, y - d];
    case "East":
      return [x + FACE_R, y];
    case "South":
      return [x + d, y + d];
    case "West":
      return [x, y + FACE_R];
    case "LT":
      return [TRIGGER[0], y];
    case "LB":
      return [BUMPER[0], y];
    case "RT":
      return [400 - TRIGGER[0], y];
    case "RB":
      return [400 - BUMPER[0], y];
    default:
      return [x, y];
  }
}

type Side = "left" | "right" | "top";
const SIDE: Partial<Record<Cluster, Side>> = { LT: "left", LB: "left", LS: "left", L3: "left", Dpad: "left", Up: "left", Down: "left", Left: "left", Right: "left", Select: "top", Start: "top" };

const DIR_ARROWS: Record<Dir, string> = { Up: "↑", Down: "↓", Left: "←", Right: "→" };
function arrows(dirs: ReadonlySet<Dir>): string {
  const has = (d: Dir) => dirs.has(d);
  if (dirs.size === 4) return "↑↓←→";
  const h = has("Left") && has("Right") ? "←→" : has("Left") ? DIR_ARROWS.Left : has("Right") ? DIR_ARROWS.Right : "";
  const v = has("Up") && has("Down") ? "↑↓" : has("Up") ? DIR_ARROWS.Up : has("Down") ? DIR_ARROWS.Down : "";
  return v + h;
}

/** Gdzie na padzie siedzi źródło: kontrolka (gałka, d-pad, przycisk) i kierunek. */
function place(src: PadSource): { c: Cluster; dir?: Dir } {
  if (src === "Up" || src === "Down" || src === "Left" || src === "Right") return { c: "Dpad", dir: src };
  if (src.startsWith("LS") || src.startsWith("RS")) return { c: src.slice(0, 2) as "LS" | "RS", dir: src.slice(2) as Dir };
  return { c: src as PadButton };
}

type Callout = { c: Cluster; dirs: Set<Dir>; label: string; anchor: V; side: Side; y: number; lines: string[] };

/** Napis przed opisem: przycisk tej rodziny, a dla d-padu i kierunków gałki — strzałki. */
function glyphOf(co: Callout, family: PadFamily): string {
  const G = PAD_GLYPHS[family];
  if (co.c === "Dpad") return arrows(co.dirs);
  if (co.c === "LS" || co.c === "RS") return `${STICK_GLYPHS[family][co.c]}${co.dirs.size ? ` ${arrows(co.dirs)}` : ""}`;
  return padText(co.c as PadButton, family);
}

/** Opis w liniach mieszczących się w `maxW` (pierwsza zaczyna się od napisu przycisku). */
function wrap(glyph: string, label: string, maxW: number): string[] {
  const max = Math.max(8, Math.floor(maxW / CHAR_W));
  const lines: string[] = [];
  let line = "";
  let room = max - glyph.length - 2;
  for (const word of label.split(" ")) {
    if (line && line.length + 1 + word.length > room) {
      lines.push(line);
      line = word;
      room = max;
    } else line = line ? `${line} ${word}` : word;
  }
  lines.push(line);
  return lines;
}

/** Opisy wierszy na padzie: na kontrolkę i opis jeden (kierunki d-padu z tym samym opisem razem). */
function callouts(bindings: Bindings<ActionMap>, rows: readonly ControlsRow[], g: Geometry, family: PadFamily): Callout[] {
  const groups = new Map<string, Callout>();
  const add = (c: Cluster, dir: Dir | undefined, label: string) => {
    const key = `${c}|${label}`;
    let co = groups.get(key);
    if (!co) {
      co = { c, dirs: new Set(), label, anchor: [0, 0], side: SIDE[c] ?? "right", y: 0, lines: [] };
      groups.set(key, co);
    }
    if (dir) co.dirs.add(dir);
  };
  for (const row of rows) {
    const def = bindings.actions[row.action];
    if (!def) continue;
    const label = row.label ?? def.label;
    if (isAxis(def)) {
      if (def.stick && !row.part) add(def.stick, undefined, label);
      if (row.stickOnly) continue;
      for (const part of row.part ? [row.part] : (["left", "right", "down", "up"] as const)) {
        for (const s of bindings.sources({ action: row.action, part }, "pad") as PadSource[]) {
          const p = place(s);
          add(p.c, p.dir, label);
        }
      }
      continue;
    }
    for (const s of bindings.sources({ action: row.action }, "pad") as PadSource[]) {
      const p = place(s);
      add(p.c, p.dir, label);
    }
  }
  const out = [...groups.values()];
  for (const co of out) {
    co.anchor = anchorOf(g, co.c, co.dirs);
    co.lines = wrap(glyphOf(co, family), co.label, co.side === "top" ? LANE_MAX_W : LABEL_MAX_W);
  }
  return out;
}

/** Rozkład opisów w kolumnie: kolejność jak punkty kontrolek, odstęp co najmniej LINE_GAP (więcej
 * po zawiniętym), całość w pionie między TOP a BOTTOM. */
function spread(list: Callout[]) {
  list.sort((a, b) => a.anchor[1] - b.anchor[1] || a.anchor[0] - b.anchor[0]);
  const h = (co: Callout) => (co.lines.length - 1) * WRAP_LINE;
  let y = TOP;
  for (const co of list) {
    co.y = Math.max(y, OY + co.anchor[1]);
    y = co.y + h(co) + LINE_GAP;
  }
  let limit = BOTTOM;
  for (let i = list.length - 1; i >= 0; i--) {
    const co = list[i]!;
    co.y = Math.min(co.y, limit - h(co));
    limit = co.y - LINE_GAP;
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Tekst opisu: pierwsza linia z napisem przycisku w kolorze akcentu, dalsze pod spodem. */
function labelSvg(co: Callout, glyph: string, x: number, y: number, anchor: "start" | "end"): string {
  const [first, ...rest] = co.lines;
  const more = rest.map((l) => `<tspan x="${x}" dy="${WRAP_LINE}">${esc(l)}</tspan>`).join("");
  return `<text class="kit-pd-label" x="${x}" y="${y}" text-anchor="${anchor}"><tspan class="kit-pd-glyph">${esc(glyph)}</tspan>  ${esc(first ?? "")}${more}</text>`;
}

/** SVG pada z opisami wierszy `rows` (przypisania na padzie). */
export function padDiagramSvg(bindings: Bindings<ActionMap>, rows: readonly ControlsRow[], family: PadFamily): string {
  const g = geometry(family);
  const cos = callouts(bindings, rows, g, family);
  spread(cos.filter((c) => c.side === "left"));
  spread(cos.filter((c) => c.side === "right"));
  const used = new Set<string>();
  for (const co of cos) {
    used.add(co.c);
    if (co.c === "Dpad") for (const d of co.dirs) used.add(d);
  }
  const on = (...c: string[]) => (c.some((x) => used.has(x)) ? " on" : "");
  const G = PAD_GLYPHS[family];
  const P = (v: V) => `${OX + v[0]} ${OY + v[1]}`;

  const parts: string[] = [];
  // Spusty i bumpery za korpusem.
  for (const [c, box] of [["LT", TRIGGER], ["RT", TRIGGER], ["LB", BUMPER], ["RB", BUMPER]] as const) {
    const [cx, cy] = centerOf(g, c);
    const [, , w, h] = box;
    parts.push(`<rect class="kit-pd-ctl${on(c)}" x="${OX + cx - w / 2}" y="${OY + cy - h / 2}" width="${w}" height="${h}" rx="${c.endsWith("T") ? 12 : 10}"/>`);
    parts.push(`<text class="kit-pd-txt" x="${OX + cx}" y="${OY + cy + 4.5}">${esc(G[c])}</text>`);
  }
  parts.push(`<path class="kit-pd-body" transform="translate(${OX} ${OY})" d="${BODY}"/>`);
  if (g.touchpad) parts.push(`<rect class="kit-pd-well" x="${OX + 168}" y="${OY + 36}" width="64" height="54" rx="10"/>`);
  // Gałki.
  for (const [s, p] of [["LS", g.ls], ["RS", g.rs]] as const) {
    parts.push(`<circle class="kit-pd-well" cx="${OX + p[0]}" cy="${OY + p[1]}" r="30"/>`);
    parts.push(`<circle class="kit-pd-ctl${on(s, s === "LS" ? "L3" : "R3")}" cx="${OX + p[0]}" cy="${OY + p[1]}" r="21"/>`);
  }
  // D-pad: krzyż z ramion (podświetlone osobno).
  const [dx, dy] = g.dpad;
  parts.push(`<rect class="kit-pd-well" x="${OX + dx - 33}" y="${OY + dy - 33}" width="66" height="66" rx="16"/>`);
  for (const d of ["Up", "Down", "Left", "Right"] as const) {
    const [ax, ay] = centerOf(g, "Dpad", d);
    const vertical = d === "Up" || d === "Down";
    const w = vertical ? 18 : 24;
    const h = vertical ? 24 : 18;
    parts.push(`<rect class="kit-pd-ctl${on(d)}" x="${OX + ax - w / 2}" y="${OY + ay - h / 2}" width="${w}" height="${h}" rx="4"/>`);
  }
  parts.push(`<rect class="kit-pd-ctl" x="${OX + dx - 9}" y="${OY + dy - 9}" width="18" height="18"/>`);
  // Przyciski twarzy z napisami rodziny.
  for (const b of ["North", "South", "West", "East"] as const) {
    const [x, y] = centerOf(g, b);
    const color = FACE_COLORS[family]?.[b];
    const style = color ? ` style="--kit-face:${color}"` : "";
    parts.push(`<circle class="kit-pd-face${on(b)}"${style} cx="${OX + x}" cy="${OY + y}" r="${FACE_R}"/>`);
    parts.push(`<text class="kit-pd-txt face"${style} x="${OX + x}" y="${OY + y + 5}">${esc(G[b])}</text>`);
  }
  for (const b of ["Select", "Start"] as const) {
    const [x, y] = centerOf(g, b);
    parts.push(`<rect class="kit-pd-ctl${on(b)}" x="${OX + x - 10}" y="${OY + y - 6}" width="20" height="12" rx="6"/>`);
  }
  const [hx, hy] = g.home;
  parts.push(`<circle class="kit-pd-ctl${on("Home")}" cx="${OX + hx}" cy="${OY + hy}" r="8"/>`);

  // Opisy: linia od kontrolki do kolumny (łamana przy brzegu pada) albo pionowo w górę (przyciski
  // środkowe), kropka na kontrolce.
  for (const co of cos) {
    const a = co.anchor;
    const glyph = glyphOf(co, family);
    if (co.side === "top") {
      const x = OX + a[0];
      const toLeft = co.c === "Select";
      const tx = x + (toLeft ? -10 : 10);
      parts.push(`<polyline class="kit-pd-line" points="${P(a)} ${x} ${LANE_Y - 6} ${tx + (toLeft ? 4 : -4)} ${LANE_Y - 6}"/>`);
      parts.push(labelSvg(co, glyph, tx, LANE_Y, toLeft ? "end" : "start"));
    } else {
      const left = co.side === "left";
      const ex = left ? ELBOW_L : ELBOW_R;
      const tx = left ? COL_L : COL_R;
      parts.push(`<polyline class="kit-pd-line" points="${P(a)} ${ex} ${co.y} ${tx + (left ? 6 : -6)} ${co.y}"/>`);
      parts.push(labelSvg(co, glyph, tx, co.y + 6, left ? "end" : "start"));
    }
    parts.push(`<circle class="kit-pd-dot" cx="${OX + a[0]}" cy="${OY + a[1]}" r="3.5"/>`);
  }
  return `<svg class="kit-pad-diagram" viewBox="0 0 ${VIEW_W} ${VIEW_H}" role="img" aria-label="Controller layout">${parts.join("")}</svg>`;
}

/** Style rysunku (raz na dokument). Kolory ze zmiennych CSS gry. */
export const PAD_DIAGRAM_CSS = `
.kit-pad-diagram { width: 100%; height: auto; display: block; font-family: inherit; }
.kit-pd-body { fill: var(--kit-pad-body, #2b2440); stroke: var(--kit-pad-edge, rgba(255,255,255,0.22)); stroke-width: 2; }
.kit-pd-well { fill: var(--kit-pad-well, rgba(0,0,0,0.28)); }
.kit-pd-ctl { fill: var(--kit-pad-ctl, #4a4166); stroke: var(--kit-pad-edge, rgba(255,255,255,0.22)); stroke-width: 1.5; }
.kit-pd-ctl.on { stroke: var(--kit-accent, #ffd36b); stroke-width: 2.5; }
.kit-pd-face { fill: rgba(0,0,0,0.35); stroke: var(--kit-face, rgba(255,255,255,0.45)); stroke-width: 2; }
.kit-pd-face.on { stroke-width: 3; filter: drop-shadow(0 0 3px var(--kit-face, var(--kit-accent, #ffd36b))); }
.kit-pd-txt { fill: var(--kit-fg, #f4eef8); font-size: 13px; font-weight: 700; text-anchor: middle; opacity: 0.85; }
.kit-pd-txt.face { fill: var(--kit-face, var(--kit-fg, #f4eef8)); font-size: 14px; opacity: 1; }
.kit-pd-line { fill: none; stroke: var(--kit-line, rgba(255,255,255,0.35)); stroke-width: 1.5; }
.kit-pd-dot { fill: var(--kit-accent, #ffd36b); }
.kit-pd-label { fill: var(--kit-fg, #f4eef8); font-size: 17px; }
.kit-pd-glyph { fill: var(--kit-accent, #ffd36b); font-weight: 700; }
`;
