// Ławka lin i cienkich przeszkód (`bun run bench`): przypadki, w których solver i kolizje saliny
// dziś zawodzą — rozciąganie długiej liny pod obciążeniem, nić napięta na rogu terenu albo kolidera
// i przeciągana po nim (oba końce jadą), nić na nici, bryła spadająca na nić, szybka bryła przez
// cienką płytę. Każda rodzina przechodzi po kilku kątach i prędkościach. Nic tu nie oblewa (poza
// nieskończonościami): przypadek dopisuje wiersz z miarami, suite drukuje tabele na końcu. Punkt
// odniesienia dla zmian solvera (Jacobi + Czebyszew) i kontaktu odcinek–odcinek dla lin.
import type { Physics } from "../physics/Physics";
import * as S from "../util";
import { assert, assertFinite, resetState, test, type UnitTest } from "./harness";
import { DEFAULT_SOLID_MATERIALS } from "../../../schema/src/materials";
import { mkAnchor, mkDistance, mkGridMesh, mkMpmParticle, mkParticle, pointInPolygon, setForce, setGlobalForce, setParams, spawnMesh, stepN } from "./helpers";
import { applySolverEnv, solverName } from "./solverEnv";

type V2 = [number, number];

/** Wiersz tabeli: rodzina, przypadek i miary (już sformatowane). */
export type BenchRow = { family: string; case: string; metrics: Record<string, string> };
export const BENCH_ROWS: BenchRow[] = [];

const DT = 0.016;
/** Jak w grach: 4 podkroki, 8 iteracji więzów (domyślne), 3 iteracje kolizji (mniam); solver z env.
 * damping to mnożnik prędkości w integrate (1 — bez tłumienia; 0 zerowało prędkość co podkrok). */
const SUBSTEPS = 4;
const PARAMS = { substeps: SUBSTEPS, collisionIterations: 3, damping: 1, worldBounds: [-30, -30, 30, 30] as [number, number, number, number] };
/** Nagłówek tabel: solver (z env, solverEnv.ts) i krok — uzupełnia pierwszy przypadek. */
export const BENCH_PARAMS = { text: "" };
const G = 9.81;

/** Liny z gier: nić zyzia (web.ts), wąż pompy mniam (pump.ts) i ten sam wąż gęściej (dawny odcinek
 * 0.25). Masa na cząstkę, compliance na odcinek. Segmenty jak w grach: isRope + isBoundary, luz do
 * długości (maxRatio 1). */
type RopeKind = { name: string; seg: number; radius: number; mass: number; compliance: number };
const ZYZIO: RopeKind = { name: "nić zyzia", seg: 0.5, radius: 0.1, mass: 0.01, compliance: 1e-5 };
const HOSE: RopeKind = { name: "wąż mniam", seg: 0.5, radius: 0.05, mass: 0.04, compliance: 4e-7 };
const DENSE: RopeKind = { name: "wąż gęsty", seg: 0.25, radius: 0.05, mass: 0.02, compliance: 4e-7 };
const ROPES = [ZYZIO, HOSE, DENSE];

/** Koniec liny: wolny, nieruchomy albo na kotwicy (cel, opcjonalny limit siły). */
type End = "free" | "static" | { anchor: V2; maxForce?: number };
type Rope = { start: number; count: number; rest: number; kind: RopeKind; anchors: [number, number] };

const sub = (a: V2, b: V2): V2 => [a[0] - b[0], a[1] - b[1]];
const add = (a: V2, b: V2): V2 => [a[0] + b[0], a[1] + b[1]];
const mul = (a: V2, k: number): V2 => [a[0] * k, a[1] * k];
const len = (a: V2): number => Math.hypot(a[0], a[1]);
const dir = (deg: number): V2 => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
const rot = (a: V2, deg: number): V2 => {
  const [c, s] = dir(deg);
  return [a[0] * c - a[1] * s, a[0] * s + a[1] * c];
};
const posOf = (ps: S.Particle[], i: number): V2 => [ps[i]!.pos[0]!, ps[i]!.pos[1]!];
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const fmt = (x: number, d = 3) => x.toFixed(d);

function row(family: string, kase: string, metrics: Record<string, string>) {
  BENCH_ROWS.push({ family, case: kase, metrics });
}

/** Lina wzdłuż łamanej: wierzchołki łamanej są cząstkami (cięciwa nie ścina rogu, który łamana
 * obchodzi), między nimi równo, odcinek najbliższy kind.seg; rest = taut × odcinek (< 1 — napięta).
 * `endMass` — masa ostatniej cząstki (ciężarek). */
function spawnRope(p: Physics, path: V2[], kind: RopeKind, ends: { a: End; b: End }, taut = 1, endMass = kind.mass): Rope {
  const pts: V2[] = [path[0]!];
  const rests: number[] = [];
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    const l = len(sub(b, a));
    if (l < 1e-6) continue;
    const k = Math.max(1, Math.round(l / kind.seg));
    for (let j = 1; j <= k; j++) {
      pts.push(add(a, mul(sub(b, a), j / k)));
      rests.push((l / k) * taut);
    }
  }
  const n = pts.length - 1;
  const start = p.particleCount;
  const endOf = (i: number): End => (i === 0 ? ends.a : i === n ? ends.b : "free");
  const particles = pts.map((q, i) => mkParticle(q, { mass: i === n ? endMass : kind.mass, radius: kind.radius, isStatic: endOf(i) === "static" }));
  const constraints: S.Constraint[] = rests.map((r, i) => mkDistance(i, i + 1, r, { isRope: true, isBoundary: true, maxRatio: 1, compliance: kind.compliance }));
  for (const i of [0, n]) {
    const e = endOf(i);
    if (typeof e === "object") constraints.push(mkAnchor(i, e.anchor, { compliance: 1e-9, maxForce: e.maxForce ?? 0 }));
  }
  spawnMesh(p, particles, constraints);
  const anchorOf = (local: number) => p.constraints.findIndex((c) => c.kind === "anchor_constraint" && c.idxA === start + local);
  return { start, count: n + 1, rest: rests.reduce((s, r) => s + r, 0), kind, anchors: [anchorOf(0), anchorOf(n)] };
}

/** Teren jak w grach: statyczny obrys wielokąta CCW (bryła po lewej krawędzi — solidSide 1), cząstki
 * co ≤ 0.5 wu, krawędzie brzegowe. */
function spawnTerrain(p: Physics, poly: V2[], re = 0.1) {
  const pts: V2[] = [];
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]!;
    const k = Math.max(1, Math.ceil(len(sub(b, a)) / 0.5));
    for (let j = 0; j < k; j++) pts.push(add(a, mul(sub(b, a), j / k)));
  });
  const particles = pts.map((q) => mkParticle(q, { isStatic: true, radius: re }));
  const edges = pts.map((q, i) => {
    const j = (i + 1) % pts.length;
    return mkDistance(i, j, len(sub(pts[j]!, q)), { isBoundary: true, solidSide: 1 });
  });
  spawnMesh(p, particles, edges);
}

/** Kolider-prostokąt (Physics.setColliders) i jego narożniki CCW. */
function collider(pos: V2, hx: number, hy: number, rotation = 0): S.Collider {
  return {
    shape: "box",
    size: [hx, hy, 0, 0],
    pos,
    rotation,
    angVel: 0,
    enabled: true,
    oneWay: false,
    passMpm: false,
    passMask: 0,
    passXpbd: false,
    attachA: 0,
    attachB: 0,
    friction: 0.5,
    surfaceSpeed: 0,
    onlyGroup: 0,
    vel: [0, 0],
  } as S.Collider;
}
const boxPoly = (pos: V2, hx: number, hy: number, deg: number): V2[] =>
  ([[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]] as V2[]).map((q) => add(pos, rot(q, deg)));

/** Głębokość punktu w wypukłym wielokącie CCW: > 0 — w środku (odległość do najbliższej krawędzi). */
function depthIn(poly: V2[], q: V2): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const e = sub(poly[(i + 1) % poly.length]!, a);
    d = Math.min(d, (e[0] * (q[1] - a[1]) - e[1] * (q[0] - a[0])) / len(e));
  }
  return d;
}

/** Najgłębszy punkt osi liny w przeszkodzie (próbki co 0.01 wu wzdłuż każdego odcinka). */
function ropeDepth(ps: S.Particle[], r: Rope, poly: V2[]): number {
  let d = -Infinity;
  for (let i = r.start; i + 1 < r.start + r.count; i++) {
    const a = posOf(ps, i);
    const b = posOf(ps, i + 1);
    const k = Math.max(2, Math.ceil(len(sub(b, a)) / 0.01));
    for (let j = 0; j <= k; j++) d = Math.max(d, depthIn(poly, add(a, mul(sub(b, a), j / k))));
  }
  return d;
}

function ropeLength(ps: S.Particle[], r: Rope): number {
  let l = 0;
  for (let i = r.start; i + 1 < r.start + r.count; i++) l += len(sub(posOf(ps, i + 1), posOf(ps, i)));
  return l;
}

/** Odcinki dwóch lin, które się przecinają (w 2D lina nie ma prawa przejść przez linę). */
function crossings(ps: S.Particle[], a: Rope, b: Rope): number {
  const cross = (o: V2, p1: V2, p2: V2) => (p1[0] - o[0]) * (p2[1] - o[1]) - (p1[1] - o[1]) * (p2[0] - o[0]);
  let n = 0;
  for (let i = a.start; i + 1 < a.start + a.count; i++) {
    const p1 = posOf(ps, i);
    const p2 = posOf(ps, i + 1);
    for (let j = b.start; j + 1 < b.start + b.count; j++) {
      const q1 = posOf(ps, j);
      const q2 = posOf(ps, j + 1);
      if (cross(p1, p2, q1) * cross(p1, p2, q2) < 0 && cross(q1, q2, p1) * cross(q1, q2, p2) < 0) n++;
    }
  }
  return n;
}

/** `steps` kroków; przed każdym `move(t)` (t w s), co `every` kroków odczyt cząstek i `sample(ps)`. */
async function run(p: Physics, steps: number, every: number, move: ((t: number) => void) | null, sample: (ps: S.Particle[]) => void) {
  for (let k = 0; k < steps; k++) {
    move?.((k + 1) * DT);
    p.step(DT, false);
    if ((k + 1) % every === 0 || k + 1 === steps) {
      const ps = await p.readParticlesBack();
      assertFinite(ps.slice(0, p.particleCount), "ławka");
      sample(ps);
    }
  }
}

function fresh(p: Physics, gravity = true) {
  resetState(p);
  setParams(p, PARAMS);
  applySolverEnv(p);
  BENCH_PARAMS.text ||= `${solverName(p)}; dt ${DT}, ${SUBSTEPS} podkroki, 3 iteracje kolizji`;
  setGlobalForce(p, [0, gravity ? -G : 0]);
}

/** Przeszkoda z rogiem u góry (wierzchołek w (0, 0)): `poly` do pomiaru przebicia, `spawn` stawia ją
 * w świecie, `flanks` — kierunki boków od wierzchołka w dół (stopnie), `top` — pół szerokości wierzchu
 * (ściana; klin i róg — 0), `pad` — promień cząstek obrysu (teren; kolider — 0). */
type Corner = { name: string; poly: V2[]; flanks: [number, number]; top: number; pad: number; spawn: (p: Physics) => void };

function wedge(phi: number): Corner {
  const a1 = -90 - phi / 2;
  const a2 = -90 + phi / 2;
  const poly: V2[] = [[0, 0], mul(dir(a1), 4), mul(dir(a2), 4)];
  return { name: `klin ${phi}°`, poly, flanks: [a1, a2], top: 0, pad: 0.1, spawn: (p) => spawnTerrain(p, poly) };
}

function terrainWall(t: number): Corner {
  const poly: V2[] = [[-t / 2, -3], [t / 2, -3], [t / 2, 0], [-t / 2, 0]];
  return { name: `ściana terenu ${t}`, poly, flanks: [-90, -90], top: t / 2, pad: 0.1, spawn: (p) => spawnTerrain(p, poly) };
}

function colliderCorner(): Corner {
  // Kwadrat obrócony o 45°: róg 90° w (0, 0).
  const pos: V2 = [0, -Math.SQRT2];
  return { name: "kolider róg 90°", poly: boxPoly(pos, 1, 1, 45), flanks: [-135, -45], top: 0, pad: 0, spawn: (p) => p.setColliders([collider(pos, 1, 1, Math.PI / 4)]) };
}

function colliderWall(t: number): Corner {
  const pos: V2 = [0, -1.5];
  return { name: `kolider ściana ${t}`, poly: boxPoly(pos, t / 2, 1.5, 0), flanks: [-90, -90], top: t / 2, pad: 0, spawn: (p) => p.setColliders([collider(pos, t / 2, 1.5)]) };
}

/** Nić napięta na rogu i przeciągana przez niego: końce 2.5 wu od wierzchołka, odchylone o δ od boków
 * (małe δ — nić mocno owinięta), lina na 97% długości drogi. Startuje 0.6 wu nad rogiem (z dala od
 * przeszkody) i przez 0.5 s sama się na nim układa; potem lewy koniec odjeżdża wzdłuż swojego
 * kierunku, a prawy dojeżdża do rogu (droga stała), na końcu 0.5 s postoju. Miary: przebicie osi liny
 * w bryłę (> 0 — oś w środku), odsetek próbek z przebiciem, czy oś jest w bryle na końcu, wydłużenie. */
async function dragOverCorner(p: Physics, family: string, corner: Corner, kind: RopeKind, delta: number, v: number) {
  fresh(p);
  corner.spawn(p);
  const uA = dir(corner.flanks[0] - delta);
  const uB = dir(corner.flanks[1] + delta);
  const A0 = mul(uA, 2.5);
  const B0 = mul(uB, 2.5);
  // Wysoko nad wierzchem (ściana: obejście obu górnych rogów, inaczej prosta do środka je ścina).
  const h = 0.6;
  const w = corner.top > 0 ? corner.top + kind.radius + corner.pad + 0.1 : 0;
  const rope = spawnRope(p, [A0, [-w, h], [w, h], B0], kind, { a: { anchor: A0 }, b: { anchor: B0 } }, 0.97);
  const clear = ropeDepth(await p.readParticlesBack(), rope, corner.poly);
  assert(clear < -(kind.radius + corner.pad), `ławka: lina startuje w przeszkodzie (${corner.name}, ${kind.name}, δ ${delta}°: ${clear.toFixed(3)})`);
  const settle = 31;
  const travel = 1.6;
  const moving = Math.ceil(travel / v / DT);
  let peak = -Infinity;
  let inside = 0;
  let samples = 0;
  let last = -Infinity;
  let stretch = 0;
  await run(p, settle + moving + 31, 3, (t) => {
    const s = Math.min(travel, v * Math.max(0, t - settle * DT));
    p.setAnchorPos(rope.anchors[0], add(A0, mul(uA, s)));
    p.setAnchorPos(rope.anchors[1], sub(B0, mul(uB, s)));
  }, (ps) => {
    last = ropeDepth(ps, rope, corner.poly);
    peak = Math.max(peak, last);
    if (last > 0) inside++;
    samples++;
    stretch = Math.max(stretch, ropeLength(ps, rope) / rope.rest - 1);
  });
  row(family, `${corner.name}, ${kind.name}, δ ${delta}°, ${v} wu/s`, {
    "przebicie": fmt(Math.max(0, peak)),
    "próbki w bryle": pct(inside / samples),
    "na końcu": last > 0 ? "W BRYLE" : "ok",
    "wydłużenie": pct(stretch),
  });
}

// --- 7: bryły z gry przy mniejszej liczbie cząstek ------------------------------------------------
// Pierścienie jak w mniam (ringBody.ts): obwód (brzeg, solidSide 1), rozpórki do cząstki naprzeciwko,
// łączniki co drugą cząstkę (od 5 cząstek), bez zginania. Jednostki i podatności mniam (WORLD_SCALE
// 0.5: krawędź 1e-3, rozpórka 1e-4, dzielone przez sztywność bryły; na GPU razy skala materiału),
// grawitacja 15, 3 podkroki, 3 iteracje kolizji, komórka MPM 0.25, woda co 0.07.
type BodyKind = { name: string; shape: "box" | "round"; w: number; h: number; material: S.SolidType; radius: number; stiffness: number; counts: number[] };
const CAN: BodyKind = { name: "puszka", shape: "box", w: 0.38, h: 0.48, material: "metal", radius: 0.05, stiffness: 1, counts: [4, 8, 14] };
const NOZZLE: BodyKind = { name: "końcówka", shape: "box", w: 0.34, h: 0.22, material: "metal", radius: 0.045, stiffness: 1, counts: [4, 12] };
const FRUIT: BodyKind = { name: "owoc", shape: "round", w: 0.55, h: 0.55, material: "jello", radius: 0.06, stiffness: 12, counts: [5, 6, 8, 12] };
const BEAST: BodyKind = { name: "Hopbrute", shape: "round", w: 1.04, h: 1.04, material: "jello", radius: 0.07, stiffness: 42, counts: [6, 8, 12, 23] };
const BODY_KINDS = [CAN, NOZZLE, FRUIT, BEAST];
const GAME_G = 15;
type Body = { start: number; count: number; area: number; kind: BodyKind };

/** Obrys bryły z n wierzchołkami (CCW): pudełko — rogi zawsze, reszta po bokach proporcjonalnie do
 * długości; okrągła — n punktów na okręgu. */
function bodyOutline(kind: BodyKind, n: number, at: V2): V2[] {
  if (kind.shape === "round") return Array.from({ length: n }, (_, k) => add(at, mul(dir((360 * k) / n - 90), kind.w / 2)));
  const [hw, hh] = [kind.w / 2, kind.h / 2];
  const corners: V2[] = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]];
  const per = corners.map((c, i) => len(sub(corners[(i + 1) % 4]!, c)) / (2 * (kind.w + kind.h)));
  const extra = per.map((f) => Math.round(f * (n - 4)));
  const out: V2[] = [];
  corners.forEach((c, i) => {
    const d = sub(corners[(i + 1) % 4]!, c);
    for (let j = 0; j <= extra[i]!; j++) out.push(add(at, add(c, mul(d, j / (extra[i]! + 1)))));
  });
  return out;
}

function polyArea(poly: V2[]): number {
  let a = 0;
  poly.forEach((q, i) => {
    const r = poly[(i + 1) % poly.length]!;
    a += q[0] * r[1] - r[0] * q[1];
  });
  return a / 2;
}

function spawnBody(p: Physics, kind: BodyKind, n: number, at: V2, vel: V2 = [0, 0]): Body {
  const pts = bodyOutline(kind, n, at);
  const m = pts.length;
  const mat = DEFAULT_SOLID_MATERIALS[kind.material];
  const area = polyArea(pts);
  const sv: V2 = [(vel[0] * DT) / 3, (vel[1] * DT) / 3];
  const particles = pts.map((q) => ({ ...mkParticle(q, { mass: (mat.density * area) / m, radius: kind.radius, material: kind.material, vel: sv }), friction: mat.friction }));
  const constraints: S.Constraint[] = [];
  const seen = new Set<string>();
  const link = (i: number, j: number, compliance: number, boundary: boolean) => {
    const key = `${Math.min(i, j)}:${Math.max(i, j)}`;
    if (seen.has(key)) return;
    seen.add(key);
    constraints.push(mkDistance(i, j, len(sub(pts[j]!, pts[i]!)), { compliance, isBoundary: boundary, solidSide: boundary ? 1 : 0 }));
  };
  const ce = 1e-3 / kind.stiffness;
  for (let i = 0; i < m; i++) link(i, (i + 1) % m, ce, true);
  for (let i = 0; i < m; i++) link(i, (i + Math.floor(m / 2)) % m, 1e-4 / kind.stiffness, false);
  if (m >= 5) for (let i = 0; i < m; i++) link(i, (i + 2) % m, ce, false);
  const start = p.particleCount;
  spawnMesh(p, particles, constraints);
  return { start, count: m, area, kind };
}

const bodyPoly = (ps: S.Particle[], b: Body): V2[] => Array.from({ length: b.count }, (_, k) => posOf(ps, b.start + k));

/** Odległość punktu do obwodu wielokąta. */
function edgeDistance(poly: V2[], q: V2): number {
  let d = Infinity;
  poly.forEach((a, i) => {
    const e = sub(poly[(i + 1) % poly.length]!, a);
    const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * e[0] + (q[1] - a[1]) * e[1]) / Math.max(1e-12, e[0] * e[0] + e[1] * e[1])));
    d = Math.min(d, len(sub(q, add(a, mul(e, t)))));
  });
  return d;
}

/** Stan stosu: najgłębszy wierzchołek bryły w innej bryle, bryły przeplecione (wierzchołek głębiej niż
 * promień cząstki), wywinięte (pole ujemne) i średnie pole względem spawnu. */
function pileState(ps: S.Particle[], bodies: Body[]) {
  const polys = bodies.map((b) => bodyPoly(ps, b));
  let deepest = 0;
  const tangled = new Set<number>();
  polys.forEach((pa, a) => {
    polys.forEach((pb, b) => {
      if (a === b || len(sub(pa[0]!, pb[0]!)) > bodies[a]!.kind.w + bodies[b]!.kind.w + 0.5) return;
      for (const q of pa) {
        if (!pointInPolygon(q, pb)) continue;
        const d = edgeDistance(pb, q);
        deepest = Math.max(deepest, d);
        if (d > bodies[a]!.kind.radius) tangled.add(a);
      }
    });
  });
  const ratios = polys.map((poly, k) => polyArea(poly) / bodies[k]!.area);
  return { deepest, tangled: tangled.size, inverted: ratios.filter((r) => r < 0).length, area: ratios.reduce((s, r) => s + r, 0) / ratios.length };
}

/** Świat gry: parametry mniam, grawitacja na XPBD i MPM, woda jak w mniam. */
function freshGame(p: Physics) {
  resetState(p);
  setParams(p, { substeps: 3, collisionIterations: 3, damping: 1, worldBounds: [-30, -30, 30, 30] });
  applySolverEnv(p);
  p.mpmCellSize = 0.25;
  const water = (() => {
    const v = new DataView(new ArrayBuffer(1));
    S.serializeMpmType("water", v, 0);
    return v.getUint8(0);
  })();
  p.simulation.materials[water] = { ...p.simulation.materials[water]!, bulkModulus: 300, maxSpeed: 15 };
  setForce(p, 0, { force: [0, -GAME_G], size: [1e4, 1e4, 0, 0], affectMpm: true, affectXpbd: true });
  BENCH_PARAMS.text ||= `${solverName(p)}; dt ${DT}`;
  return p.simulation.materials[water]!.density;
}

/** Pojemnik z terenu: dno y ∈ [−0.5, 0], ściany x = ±2 do y = 4. */
function spawnContainer(p: Physics) {
  spawnTerrain(p, [[-2.3, -0.5], [2.3, -0.5], [2.3, 0], [-2.3, 0]]);
  spawnTerrain(p, [[-2.3, 0], [-2, 0], [-2, 4], [-2.3, 4]]);
  spawnTerrain(p, [[2, 0], [2.3, 0], [2.3, 4], [2, 4]]);
}

/** Bryły wrzucane siatką nad pojemnikiem (rzędy przesunięte o pół kolumny). */
function dropPile(p: Physics, kind: BodyKind, n: number, count: number, y0: number): Body[] {
  const step = kind.w + 0.25;
  const cols = Math.max(1, Math.floor(3.6 / step));
  return Array.from({ length: count }, (_, k) => {
    const row = Math.floor(k / cols);
    const col = k % cols;
    const x = -1.8 + step / 2 + col * step + (row % 2 ? step / 4 : 0);
    return spawnBody(p, kind, n, [x, y0 + row * (kind.h + 0.3)]);
  });
}

/** Średni czas kroku (ms) z GPU: `steps` kroków między dwoma onSubmittedWorkDone. */
async function timeSteps(p: Physics, device: GPUDevice, steps: number): Promise<number> {
  await device.queue.onSubmittedWorkDone();
  const t0 = performance.now();
  stepN(p, steps);
  await device.queue.onSubmittedWorkDone();
  return (performance.now() - t0) / steps;
}

// --- 8: koszt passów GPU — XPBD i MPM osobno (sonda Sandometer) ---------------------------------------
// Świat jak w bosho-trash po skalowaniu ×2: Jacobi + Czebyszew, 16 iteracji więzów, 4 podkroki, 3 iteracje
// kolizji, grawitacja 30, kosz 14 × 13 wu z koliderów (bez terenu — nie dokłada krawędzi XPBD), przedmioty
// z buildSolidMesh (cząstka 0.12, odstęp 0.44, plastik, bez pękania), olej co 0.14 (promień 0.035).
const PASS_GROUPS: [string, RegExp][] = [
  ["solver", /^solveConstraints$|^applyJacobi$/],
  ["kolizje XPBD", /Grid(Snap|SnapRadix)?$|^clearGrid$|^radix_sort_particles$|^accumulateGroupCentroids$|^resolvePenetrations$|^solveMeshCollisions$|^applyMeshDeltas$|^solveColliders$|^tearCrossedConstraints$/],
  ["siatka więzów", /ConstraintGrid$|^radix_sort_constraints$/],
  ["MPM", /^mpm|Mpm|^radix_sort_mpm$/],
];
const passGroup = (label: string) => PASS_GROUPS.find(([, re]) => re.test(label))?.[0] ?? "inne";

function freshTrash(p: Physics) {
  resetState(p);
  const s = p.simulation.params;
  Object.assign(s, {
    substeps: 4,
    collisionIterations: 3,
    damping: 1,
    constraintIterations: 16,
    chebyshevRho: 0.95,
    chebyshevDelay: 1,
    depenetrationSpeed: 5,
    worldBounds: [-48, -40, 48, 48],
  });
  p.mpmCellSize = 0.25;
  p.markSimulationDirty();
  setForce(p, 0, { force: [0, -30], size: [1e4, 1e4, 0, 0], affectMpm: true, affectXpbd: true });
  // Kosz: wnętrze x ∈ [−7, 7], dno y = −16, ścianki do y = −3.
  p.setColliders([collider([0, -16.4], 7.8, 0.4), collider([-7.4, -9.5], 0.4, 6.9), collider([7.4, -9.5], 0.4, 6.9)]);
}

/** n przedmiotów-prostokątów ~5 × 3.5 wu (na zmianę obrócone) zrzuconych do kosza, dwa na rząd. Rzędy co 6 wu:
 * przy 4.5 obrócone przedmioty nachodziły na siebie przy spawnie i stos wybuchał (krawędzie po 100 wu). */
async function dropItems(p: Physics, n: number) {
  const { buildSolidMesh } = await import("../../../sandbox/src/loader/solidMesh");
  for (let k = 0; k < n; k++) {
    const row = Math.floor(k / 2);
    const at: V2 = [(k % 2 ? 3.3 : -3.3) + (row % 2) * 0.4, -13 + row * 6];
    const poly = boxPoly(at, k % 3 === 0 ? 1.9 : 2.5, 1.7, (k * 23) % 40 - 20);
    const mesh = buildSolidMesh(
      poly.map(([x, y]) => ({ x, y })),
      { material: "plastic", radius: 0.12, polyDensity: 0.44, objectId: 0, isStatic: false, breakThreshold: 0 },
    );
    if (!mesh) throw new Error("bench 8: buildSolidMesh nie zbudował przedmiotu");
    p.spawnMeshObject(mesh as unknown as S.MeshObject);
  }
}

/** Olej: n cząstek siatką co 0.14 od dna kosza w górę. */
function pourOil(p: Physics, n: number) {
  const v = new DataView(new ArrayBuffer(1));
  S.serializeMpmType("oil", v, 0);
  const density = p.simulation.materials[v.getUint8(0)]!.density;
  const sp = 0.14;
  const cols = Math.floor(13.6 / sp);
  const oil: S.MpmParticle[] = [];
  for (let i = 0; i < n; i++) {
    const x = -6.8 + (i % cols) * sp;
    const y = -15.9 + Math.floor(i / cols) * sp;
    oil.push({ ...mkMpmParticle([x, y], { material: "oil", mass: density * sp * sp }), radius: 0.035 });
  }
  p.spawnMpm(oil);
}

/** Średnie czasy passów (ms na krok) z `steps` zmierzonych kroków; null — bez timestamp-query. */
async function passTimes(p: Physics, steps: number): Promise<{ total: number; byLabel: Map<string, number> } | null> {
  if (!p.attachSandometer()) return null;
  const byLabel = new Map<string, number>();
  let total = 0;
  try {
    for (let k = 0; k < steps; k++) {
      const report = await new Promise<import("@sandblaster/core").SandometerReport>((resolve) => {
        p.onSandometerReport = resolve;
        p.step(DT, false);
      });
      total += report.gpuNs;
      for (const pass of report.passes) {
        const label = pass.label.replace(/^pass_/, "");
        byLabel.set(label, (byLabel.get(label) ?? 0) + pass.durationNs);
      }
    }
  } finally {
    p.onSandometerReport = null;
    p.detachSandometer();
  }
  for (const [k, v] of byLabel) byLabel.set(k, v / steps / 1e6);
  return { total: total / steps / 1e6, byLabel };
}

export const BENCH_TESTS: UnitTest[] = [
  test("bench 0 koszt — scena z bryłami i linami: ms na krok i dispatche więzów", async (p, device) => {
    // 120 brył 4×4 cząstki (siatka z polami i krawędziami), 10 lin po 24 odcinki zwisających ze
    // słupków, podłoga z terenu. Rozgrzewka 60 kroków, pomiar 120 (czas do onSubmittedWorkDone — GPU
    // współdzielone z innymi aplikacjami, więc to orientacyjne). Dispatche więzów na krok: podkroki ×
    // iteracje × (Jacobi: 2, kolory: liczba kolorów).
    fresh(p);
    spawnTerrain(p, [[-12, -4], [12, -4], [12, -3], [-12, -3]]);
    for (let k = 0; k < 120; k++) {
      const g = mkGridMesh([-11 + (k % 20) * 1.1, -2 + Math.floor(k / 20) * 1.1], 3, 3, 0.25, { radius: 0.08, mass: 0.1 });
      spawnMesh(p, g.particles, g.constraints, g.faces);
    }
    for (let k = 0; k < 10; k++) spawnRope(p, [[-10 + k * 2.2, 8], [-10 + k * 2.2 + 0.5, 2]], { ...HOSE, seg: 0.25 }, { a: "static", b: "free" });
    stepN(p, 60);
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    stepN(p, 120);
    await device.queue.onSubmittedWorkDone();
    const ms = (performance.now() - t0) / 120;
    const s = p.simulation.params;
    // Na iterację: solveConstraints + applyJacobi dla więzów i drugi raz dla kotwic.
    const dispatches = s.substeps * s.constraintIterations * 4;
    assertFinite((await p.readParticlesBack()).slice(0, p.particleCount), "ławka koszt");
    row("0 koszt", `${p.particleCount} cząstek, ${p.constraintCount} więzów`, { "ms/krok": ms.toFixed(2), "dispatche więzów/krok": `${dispatches}` });
  }),

  test("bench 1 łańcuch — zwis z ciężarkiem i ciągnięcie z limitem siły", async (p) => {
    // Wąż mniam o długości 6 wu w 12, 24 i 48 odcinkach (masa na długość stała). Zwis: górny koniec
    // nieruchomy, na dolnym ciężarek. Ciągnięcie: lina pozioma, wolny koniec na kotwicy z limitem
    // siły (dłoń gracza w mniam) celującej daleko — ustalone wydłużenie to sztywność, jaką widzi gracz.
    for (const n of [12, 24, 48]) {
      const kind: RopeKind = { ...HOSE, seg: 6 / n, mass: (0.08 * 6) / n };
      const weight = kind.mass * (n + 1) * G;
      for (const ratio of [1, 10, 30]) {
        fresh(p);
        const rope = spawnRope(p, [[0, 4], [0, -2]], kind, { a: "static", b: "free" }, 1, ratio * kind.mass * (n + 1));
        let peak = 0;
        let last = 0;
        await run(p, 150, 10, null, (ps) => {
          last = ropeLength(ps, rope) / rope.rest - 1;
          peak = Math.max(peak, last);
        });
        row("1 łańcuch", `zwis, ${n} odc., ciężarek ${ratio}× lina`, { "wydłużenie": pct(last), "szczyt": pct(peak) });
      }
      for (const k of [10, 70]) {
        fresh(p);
        const rope = spawnRope(p, [[-3, 0], [3, 0]], kind, { a: "static", b: { anchor: [30, 0], maxForce: k * weight } });
        let peak = 0;
        let last = 0;
        await run(p, 150, 10, null, (ps) => {
          last = ropeLength(ps, rope) / rope.rest - 1;
          peak = Math.max(peak, last);
        });
        row("1 łańcuch", `ciągnięty, ${n} odc., siła ${k}× ciężar liny`, { "wydłużenie": pct(last), "szczyt": pct(peak) });
      }
    }
  }),

  test("bench 2 róg terenu — nić napięta na rogu, przeciągana przez niego", async (p) => {
    for (const corner of [wedge(45), wedge(90), wedge(135), terrainWall(0.1)])
      for (const kind of ROPES) for (const delta of [10, 40]) for (const v of [0.6, 2]) await dragOverCorner(p, "2 róg terenu", corner, kind, delta, v);
  }),

  test("bench 3 róg kolidera — nić napięta na rogu, przeciągana przez niego", async (p) => {
    for (const corner of [colliderCorner(), colliderWall(0.1), colliderWall(0.25)])
      for (const kind of ROPES) for (const delta of [10, 40]) for (const v of [0.6, 2]) await dragOverCorner(p, "3 róg kolidera", corner, kind, delta, v);
  }),

  test("bench 4 nić na nici — przewieszona przez napiętą nić i przeciągana po niej", async (p) => {
    // Napięta nić między słupkami (−2, 0) i (2, 0). Druga (6 wu, lina na 6.6), pozioma nad nią, opada
    // końcami poza słupki do y = −h przez 1 s: przy h 0.5 leży luźno, przy h 2 jest za krótka na drogę
    // przez słupki i wciska się w pierwszą — kotwice końców mają wtedy limit siły (30× albo 300×
    // ciężar nici: dłoń gracza, ciężki pająk), bo bez niego układ nie ma rozwiązania: któraś nić
    // musiałaby się rozciągnąć ponad długość albo przeciąć drugą. Potem oba końce jadą w bok o 0.8 wu z prędkością v (końce
    // zostają poza słupkami). Przejście: odcinki się przecinają albo środek drugiej jest pod pierwszą.
    for (const kind of ROPES) {
      for (const [h, force] of [[0.5, 0], [2, 30], [2, 300]] as const) {
        for (const v of [0.6, 2]) {
          fresh(p);
          const bar = spawnRope(p, [[-2, 0], [2, 0]], kind, { a: "static", b: "static" });
          const A0: V2 = [-3, 0.6];
          const B0: V2 = [3, 0.6];
          const pull = force * kind.mass * 13 * G;
          const rope = spawnRope(p, [A0, B0], kind, { a: { anchor: A0, maxForce: pull }, b: { anchor: B0, maxForce: pull } }, 1.1);
          const drop = Math.ceil(1 / DT);
          const slide = Math.ceil(0.8 / v / DT);
          let peak = 0;
          let crossed = 0;
          let below = false;
          await run(p, drop + slide + 31, 3, (t) => {
            const down = Math.min(1, t) * (0.6 + h);
            const side = Math.min(0.8, Math.max(0, t - 1) * v);
            p.setAnchorPos(rope.anchors[0], [A0[0] + side, A0[1] - down]);
            p.setAnchorPos(rope.anchors[1], [B0[0] + side, B0[1] - down]);
          }, (ps) => {
            crossed = crossings(ps, bar, rope);
            peak = Math.max(peak, crossed);
            const mid = posOf(ps, rope.start + (rope.count >> 1));
            const barMid = posOf(ps, bar.start + (bar.count >> 1));
            below = mid[1] < barMid[1] - kind.radius && Math.abs(mid[0]) < 2;
          });
          row("4 nić na nici", `${kind.name}, końce ${h} pod nicią${force ? `, siła ${force}×` : ""}, ${v} wu/s`, { "przecięcia max": `${peak}`, "przecięcia na końcu": `${crossed}`, "środek": below ? "POD NICIĄ" : "ok" });
        }
      }
    }
  }),

  test("bench 5 bryła na nici — szybki spadek na napiętą nić", async (p) => {
    // Bryła spada pionowo na nić między słupkami (−2, 0) i (2, 0), trafiając w cząstkę nici albo w środek
    // odcinka. Bryły: kula r 0.2 (ciało pająka zyzia) i obręcz 3×3 cząstki (r 0.05, co 0.15).
    for (const kind of [ZYZIO, HOSE])
      for (const body of ["kula", "obręcz"] as const)
        for (const hit of ["cząstka", "środek odcinka"] as const)
          for (const v of [5, 15, 30]) {
            fresh(p, false);
            const bar = spawnRope(p, [[-2, 0], [2, 0]], kind, { a: "static", b: "static" });
            const segLen = 4 / (bar.count - 1);
            const x = (hit === "cząstka" ? 0 : 0.5) * segLen + (bar.count % 2 === 0 ? 0.5 * segLen : 0);
            const vel: V2 = [0, (-v * DT) / SUBSTEPS];
            const start = p.particleCount;
            let count = 1;
            if (body === "kula") spawnMesh(p, [mkParticle([x, 1], { radius: 0.2, mass: 1, vel })]);
            else {
              const g = mkGridMesh([x - 0.15, 0.85], 2, 2, 0.15, { radius: 0.05, mass: 0.1, vel });
              spawnMesh(p, g.particles, g.constraints, g.faces);
              count = g.particles.length;
            }
            let through = false;
            await run(p, Math.ceil(2.5 / v / DT) + 10, 2, null, (ps) => {
              let cy = 0;
              for (let i = start; i < start + count; i++) cy += ps[i]!.pos[1]!;
              through = cy / count < -0.3;
            });
            row("5 bryła na nici", `${kind.name}, ${body}, w ${hit}, ${v} wu/s`, { "na końcu": through ? "PRZESZŁA" : "ok" });
          }
  }),

  test("bench 6 szybka bryła przez cienką płytę", async (p) => {
    // Płyta 0.1 × 3 w (0, 0), obrócona o ψ (teren albo kolider); bryła leci w +x z (−1.5, 0).
    for (const plate of ["teren", "kolider"] as const)
      for (const psi of [0, 45])
        for (const body of ["kula", "obręcz"] as const)
          for (const v of [5, 15, 30]) {
            fresh(p, false);
            const poly = boxPoly([0, 0], 0.05, 1.5, psi);
            if (plate === "teren") spawnTerrain(p, poly, 0.05);
            else p.setColliders([collider([0, 0], 0.05, 1.5, (psi * Math.PI) / 180)]);
            const vel: V2 = [(v * DT) / SUBSTEPS, 0];
            const start = p.particleCount;
            let count = 1;
            if (body === "kula") spawnMesh(p, [mkParticle([-1.5, 0], { radius: 0.1, mass: 1, vel })]);
            else {
              const g = mkGridMesh([-1.65, -0.15], 2, 2, 0.15, { radius: 0.05, mass: 0.1, vel });
              spawnMesh(p, g.particles, g.constraints, g.faces);
              count = g.particles.length;
            }
            const n = dir(psi);
            let through = false;
            await run(p, Math.ceil(3 / v / DT) + 10, 2, null, (ps) => {
              let c: V2 = [0, 0];
              for (let i = start; i < start + count; i++) c = add(c, posOf(ps, i));
              c = mul(c, 1 / count);
              through = c[0] * n[0] + c[1] * n[1] > 0.1;
            });
            row("6 płyta", `${plate}, ψ ${psi}°, ${body}, ${v} wu/s`, { "na końcu": through ? "PRZESZŁA" : "ok" });
          }
  }),

  test("bench 7a bryły z gry — stos w pojemniku", async (p, device) => {
    // 24 bryły (Hopbrute 8) wrzucone do pojemnika z terenu, 4 s na ułożenie, potem pomiar: przeplecione,
    // najgłębszy wierzchołek w cudzej bryle, wywinięte, średnie pole, drgania (średnia prędkość cząstek
    // w spoczynku) i czas kroku.
    for (const kind of BODY_KINDS)
      for (const n of kind.counts) {
        freshGame(p);
        spawnContainer(p);
        const bodies = dropPile(p, kind, n, kind === BEAST ? 8 : 24, 0.6);
        stepN(p, 240);
        const ms = await timeSteps(p, device, 30);
        const ps = await p.readParticlesBack();
        assertFinite(ps.slice(0, p.particleCount), "7a");
        const st = pileState(ps, bodies);
        let v = 0;
        for (const b of bodies) for (let i = b.start; i < b.start + b.count; i++) v += len(sub(posOf(ps, i), [ps[i]!.prevPos[0]!, ps[i]!.prevPos[1]!])) / (DT / 3);
        row("7a stos", `${kind.name}, ${bodies[0]!.count} cząstek, ${bodies.length} brył`, {
          "przeplecione": `${st.tangled}`,
          "najgłębszy": fmt(st.deepest),
          "wywinięte": `${st.inverted}`,
          "pole": pct(st.area),
          "drgania wu/s": fmt(v / bodies.reduce((s, b) => s + b.count, 0), 2),
          "ms/krok": ms.toFixed(2),
        });
      }
  }),

  test("bench 7b bryły z gry — spadek na cienki słupek kolidera", async (p) => {
    // Słupek 0.08 × 1.5 na koliderze-podłodze; bryła spada z y 2.5 na środek albo z boku (¼ szerokości).
    // Nadziana: okrakiem na słupku i spodem niżej niż jego czubek.
    for (const kind of BODY_KINDS)
      for (const n of kind.counts)
        for (const off of [0, 0.25]) {
          freshGame(p);
          p.setColliders([collider([0, -0.25], 6, 0.25), collider([0, 0.75], 0.04, 0.75)]);
          const b = spawnBody(p, kind, n, [off * kind.w, 2.5 + kind.h / 2]);
          let impaled = false;
          await run(p, 150, 5, null, (ps) => {
            const poly = bodyPoly(ps, b);
            const xs = poly.map((q) => q[0]);
            const y0 = Math.min(...poly.map((q) => q[1]));
            impaled = Math.min(...xs) < 0 && Math.max(...xs) > 0 && y0 < 1.5 - kind.radius;
          });
          row("7b słupek", `${kind.name}, ${b.count} cząstek, ${off ? "z boku" : "środkiem"}`, { "na końcu": impaled ? "NADZIANA" : "ok" });
        }
  }),

  test("bench 7c bryły z gry — stos w wodzie", async (p, device) => {
    // Pojemnik z wodą (3.9 × 1.1 wu co 0.07 — ~880 cząstek), 12 brył (Hopbrute 4) wrzuconych z góry,
    // 4 s. Miary: cząstki wody w środku brył, przeplecione, czas kroku (sprzężenie woda–krawędzie).
    for (const kind of BODY_KINDS)
      for (const n of kind.counts) {
        const density = freshGame(p);
        spawnContainer(p);
        const water: S.MpmParticle[] = [];
        for (let y = 0.05; y < 1.15; y += 0.07) for (let x = -1.95; x < 1.95; x += 0.07) water.push({ ...mkMpmParticle([x, y], { material: "water", mass: density * 0.07 * 0.07 }), radius: 0.035 });
        p.spawnMpm(water);
        const bodies = dropPile(p, kind, n, kind === BEAST ? 4 : 12, 1.6);
        stepN(p, 240);
        const ms = await timeSteps(p, device, 30);
        const ps = await p.readParticlesBack();
        const mpm = (await p.readMpmParticlesBack()).filter((q) => q.mass > 0);
        const polys = bodies.map((b) => bodyPoly(ps, b));
        const inside = mpm.filter((q) => polys.some((poly) => pointInPolygon(q.pos, poly))).length;
        const st = pileState(ps, bodies);
        row("7c woda", `${kind.name}, ${bodies[0]!.count} cząstek, ${bodies.length} brył, ${mpm.length} wody`, {
          "woda w bryłach": `${inside}`,
          "przeplecione": `${st.tangled}`,
          "wywinięte": `${st.inverted}`,
          "ms/krok": ms.toFixed(2),
        });
      }
  }),

  test("bench 7d bryły z gry — rzut o cienką ścianę", async (p) => {
    // Ściana 0.1 × 3 w x = 0 (teren albo kolider), bryła rzucona w +x z (−1.5, 1.5), bez grawitacji.
    for (const kind of BODY_KINDS)
      for (const n of kind.counts)
        for (const wall of ["teren", "kolider"] as const)
          for (const v of [15, 30]) {
            freshGame(p);
            setForce(p, 0, { force: [0, 0], size: [1e4, 1e4, 0, 0], affectMpm: true, affectXpbd: true });
            if (wall === "teren") spawnTerrain(p, boxPoly([0, 1.5], 0.05, 1.5, 0), 0.05);
            else p.setColliders([collider([0, 1.5], 0.05, 1.5)]);
            const b = spawnBody(p, kind, n, [-1.5, 1.5], [v, 0]);
            let through = false;
            await run(p, Math.ceil(3 / v / DT) + 10, 2, null, (ps) => {
              const c = bodyPoly(ps, b).reduce((s, q) => add(s, q), [0, 0] as V2);
              through = c[0] / b.count > 0.1;
            });
            row("7d rzut", `${kind.name}, ${b.count} cząstek, ${wall}, ${v} wu/s`, { "na końcu": through ? "PRZESZŁA" : "ok" });
          }
  }),
  test("bench 8 koszt passów — XPBD i MPM osobno (świat bosho-trash)", async (p, device) => {
    // Rozgrzewka 120 kroków (przedmioty opadają i leżą), potem czas zwykłego kroku (dispatche sklejone,
    // jak w grze) i 20 kroków z sondą — każdy przebieg we własnym passie, ms GPU na krok wg grup.
    const cases: { name: string; items: number; oil: number }[] = [
      { name: "pusto", items: 0, oil: 0 },
      { name: "XPBD", items: 2, oil: 0 },
      { name: "XPBD", items: 6, oil: 0 },
      { name: "XPBD", items: 12, oil: 0 },
      { name: "MPM", items: 0, oil: 300 },
      { name: "MPM", items: 0, oil: 3000 },
      { name: "MPM", items: 0, oil: 10000 },
      { name: "oba", items: 6, oil: 300 },
      { name: "oba", items: 6, oil: 3000 },
      { name: "oba", items: 12, oil: 10000 },
    ];
    for (const c of cases) {
      freshTrash(p);
      if (c.items > 0) await dropItems(p, c.items);
      if (c.oil > 0) pourOil(p, c.oil);
      stepN(p, 120);
      const ms = await timeSteps(p, device, 30);
      const t = await passTimes(p, 20);
      const ps = (await p.readParticlesBack()).slice(0, p.particleCount);
      assertFinite(ps, "bench 8");
      // Diagnostyka broad-phase solveMeshCollisions: krawędź brzegowa przegląda komórki z obrysu (+ pad 0.5+r).
      let longest = 0;
      let wide = 0;
      let cellsMax = 0;
      const grid = p.collisionGrid;
      const cellAxis = (v: number, axis: 0 | 1) =>
        Math.min((axis === 0 ? grid.width : grid.height) - 1, Math.max(0, Math.floor((v - grid.origin[axis]) / grid.cellSize)));
      for (const con of await p.readConstraintsBack()) {
        if (con.kind !== "distance_constraint" || !con.isBoundary) continue;
        const a = ps[con.idxA];
        const b = ps[con.idxB];
        if (!a || !b || a.mass <= 0 || b.mass <= 0) continue;
        longest = Math.max(longest, Math.hypot(a.pos[0]! - b.pos[0]!, a.pos[1]! - b.pos[1]!));
        const pad = Math.max(a.radius, b.radius) + 0.5;
        const nx = cellAxis(Math.max(a.pos[0]!, b.pos[0]!) + pad, 0) - cellAxis(Math.min(a.pos[0]!, b.pos[0]!) - pad, 0) + 1;
        const ny = cellAxis(Math.max(a.pos[1]!, b.pos[1]!) + pad, 1) - cellAxis(Math.min(a.pos[1]!, b.pos[1]!) - pad, 1) + 1;
        cellsMax = Math.max(cellsMax, nx * ny);
        if (nx * ny > 9) wide++;
      }
      const live = ps.filter((q) => q.mass > 0);
      const ys = live.map((q) => q.pos[1]!);
      const metrics: Record<string, string> = {
        "ms/krok (gra)": ms.toFixed(2),
        "najdł. krawędź": longest.toFixed(2),
        "komórek max": `${cellsMax}`,
        "krawędzi >3×3": `${wide}`,
        "y min..max": live.length ? `${Math.min(...ys).toFixed(1)}..${Math.max(...ys).toFixed(1)}` : "-",
      };
      if (t) {
        const groups = new Map<string, number>();
        for (const [label, v] of t.byLabel) groups.set(passGroup(label), (groups.get(passGroup(label)) ?? 0) + v);
        metrics["GPU passy"] = t.total.toFixed(2);
        for (const g of ["kolizje XPBD", "MPM", "solver", "siatka więzów", "inne"]) metrics[g] = (groups.get(g) ?? 0).toFixed(2);
        metrics["najdroższe"] = [...t.byLabel]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([k, v]) => `${k} ${v.toFixed(2)}`)
          .join(", ");
      }
      row("8 passy", `${c.name}: ${p.particleCount} cząstek, ${p.constraintCount} więzów, ${p.mpmParticleCount} MPM`, metrics);
    }
  }),

  test("bench 9 skrzynka na nici — podciąganie przez zaokrąglony róg terenu", async (p) => {
    const corner: V2[] = [[0, -6], [6, -6], [6, 0], [0.35, 0], [0.216, -0.027], [0.102, -0.102], [0.027, -0.216], [0, -0.35]];
    for (const mass of [0.1, 0.3]) {
      fresh(p, false);
      setParams(p, { ...PARAMS, collisionIterations: 5 });
      setForce(p, 0, { field: "gravity", force: [0, -30], size: [200, 200, 0, 0] });
      spawnTerrain(p, corner, 0.2);
      const from: V2 = [-0.85, -2.05];
      const to: V2 = [2, 0.31];
      const rope = spawnRope(p, [from, [-0.3, -0.3], [-0.19, 0.16], [0.17, 0.32], to], ZYZIO, { a: "free", b: { anchor: to } });
      const box = mkGridMesh([-1.22, -2.84], 2, 2, 0.36, { mass, radius: 0.1, material: "wood", friction: 0.6 });
      const boxStart = p.particleCount;
      spawnMesh(p, box.particles, box.constraints, box.faces);
      // Dwa więzy do skrajnych górnych węzłów skrzynki, jak przy chwycie krawędzi w Zyziu.
      p.addConstraints(box.particles.flatMap((q, i) =>
        q.pos[1] > -2.2 && Math.abs(q.pos[0] - from[0]) > 0.2
          ? [mkDistance(rope.start, boxStart + i, len(sub(posOf(box.particles, i), from)), { compliance: ZYZIO.compliance })]
          : [],
      ));

      let step = 0;
      let depth = 0;
      let stretch = 0;
      let peakSpeed = 0;
      let peakUp = 0;
      let speedSquares = 0;
      let samples = 0;
      await run(p, 106, 1, (t) => {
        step = Math.round(t / DT) - 1;
        const travel = Math.min(1.6, Math.max(0, (step - 25) * DT * 2));
        p.setAnchorPos(rope.anchors[1], [to[0] + travel, to[1]]);
      }, (ps) => {
        if (step < 25) return;
        depth = Math.max(depth, ropeDepth(ps, rope, corner));
        stretch = Math.max(stretch, ropeLength(ps, rope) / rope.rest - 1);
        for (let i = rope.start; i < rope.start + rope.count; i++) {
          const pos = posOf(ps, i);
          if (len(pos) > 0.8) continue;
          const prev = ps[i]!.prevPos;
          const v = mul(sub(pos, [prev[0]!, prev[1]!]), SUBSTEPS / DT);
          const speed = len(v);
          peakSpeed = Math.max(peakSpeed, speed);
          peakUp = Math.max(peakUp, v[1]);
          speedSquares += speed * speed;
          samples++;
        }
      });
      row("9 skrzynka na nici", `masa ${fmt(mass * box.particles.length, 1)}, ciągnięcie 2 wu/s, 5 iteracji kolizji`, {
        "max v przy rogu (wu/s)": fmt(peakSpeed),
        "max v w górę (wu/s)": fmt(peakUp),
        "RMS v (wu/s)": fmt(Math.sqrt(speedSquares / Math.max(1, samples))),
        "przebicie": fmt(depth),
        "wydłużenie": pct(stretch),
      });
    }
  }),
];
