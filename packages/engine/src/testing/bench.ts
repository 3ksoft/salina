// Ławka lin i cienkich przeszkód (`bun run bench`): przypadki, w których solver i kolizje saliny
// dziś zawodzą — rozciąganie długiej liny pod obciążeniem, nić napięta na rogu terenu albo kolidera
// i przeciągana po nim (oba końce jadą), nić na nici, bryła spadająca na nić, szybka bryła przez
// cienką płytę. Każda rodzina przechodzi po kilku kątach i prędkościach. Nic tu nie oblewa (poza
// nieskończonościami): przypadek dopisuje wiersz z miarami, suite drukuje tabele na końcu. Punkt
// odniesienia dla zmian solvera (Jacobi + Czebyszew) i kontaktu odcinek–odcinek dla lin.
import type { Physics } from "../physics/Physics";
import * as S from "../util";
import { assert, assertFinite, resetState, test, type UnitTest } from "./harness";
import { mkAnchor, mkDistance, mkGridMesh, mkParticle, setGlobalForce, setParams, spawnMesh, stepN } from "./helpers";
import { applySolverEnv, solverName } from "./solverEnv";

type V2 = [number, number];

/** Wiersz tabeli: rodzina, przypadek i miary (już sformatowane). */
export type BenchRow = { family: string; case: string; metrics: Record<string, string> };
export const BENCH_ROWS: BenchRow[] = [];

const DT = 0.016;
/** Jak w grach: 4 podkroki, 8 iteracji więzów (domyślne), 3 iteracje kolizji (mniam); solver z env. */
const SUBSTEPS = 4;
const PARAMS = { substeps: SUBSTEPS, collisionIterations: 3, damping: 0, worldBounds: [-30, -30, 30, 30] as [number, number, number, number] };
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
    enabled: true,
    oneWay: false,
    passMpm: false,
    passMask: 0,
    passXpbd: false,
    attachA: 0,
    attachB: 0,
    friction: 0.5,
    surfaceSpeed: 0,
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
    const colors = p.maxColor + 1;
    const dispatches = s.substeps * s.constraintIterations * (s.jacobi ? 2 : colors);
    assertFinite((await p.readParticlesBack()).slice(0, p.particleCount), "ławka koszt");
    row("0 koszt", `${p.particleCount} cząstek, ${p.constraintCount} więzów, ${colors} kolorów`, { "ms/krok": ms.toFixed(2), "dispatche więzów/krok": `${dispatches}` });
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
    // przez słupki i wciska się w pierwszą. Potem oba końce jadą w bok o 0.8 wu z prędkością v (końce
    // zostają poza słupkami). Przejście: odcinki się przecinają albo środek drugiej jest pod pierwszą.
    for (const kind of ROPES) {
      for (const h of [0.5, 2]) {
        for (const v of [0.6, 2]) {
          fresh(p);
          const bar = spawnRope(p, [[-2, 0], [2, 0]], kind, { a: "static", b: "static" });
          const A0: V2 = [-3, 0.6];
          const B0: V2 = [3, 0.6];
          const rope = spawnRope(p, [A0, B0], kind, { a: { anchor: A0 }, b: { anchor: B0 } }, 1.1);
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
          row("4 nić na nici", `${kind.name}, końce ${h} pod nicią, ${v} wu/s`, { "przecięcia max": `${peak}`, "przecięcia na końcu": `${crossed}`, "środek": below ? "POD NICIĄ" : "ok" });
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
];
