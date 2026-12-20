// Ragdoll — drewniany manekin z przegubami.
//
// Budowa: każda część ciała (głowa, tułów, ramię, przedramię, udo, łydka) to OSOBNY mały
// mesh, ale wszystkie siedzą w JEDNYM MeshObject:
//   - jeden objectId = jedna grupa kolizji, więc własne kończyny nie gryzą się z tułowiem,
//   - części NIE dzielą wierzchołków. To celowe: komponenty ścian łączą się tylko przez
//     wspólną krawędź (unionFaceComponents), a wierzchołek wspólny dla dwóch komponentów
//     vertex-split rozszczepia, gdy w świecie jest cokolwiek łamliwego — staw zrobiony ze
//     wspólnego wierzchołka rozpadłby się sam,
//   - każda część ma własny obrys (isBoundary), więc manekin ma czytelne segmenty.
//
// Staw = dwie warstwy:
//   1. szpilka: distance o długości 0 między czubkami sąsiednich części (oś obrotu),
//   2. AngleConstraint A→B→C: limit zakresu ruchu + słaby motor do pozy spoczynkowej
//      („napięcie mięśni"). Moment motoru jest ograniczony ułamkiem momentu grawitacji
//      łańcucha kończyny, więc figura trzyma luźną pozę, ale nie wystrzeli się sama.
import type * as S from "../../engine/src/util";
import { DEFAULT_SOLID_MATERIALS, type SolidType } from "../../engine/src/util";
import {
  AREA_CONSTRAINT_BASE_COMPLIANCE,
  CONSTRAINT_BASE_COMPLIANCE,
} from "../../sandbox/src/loader/xpbdMaterialPhysics";
import { TUNING } from "./tuning";

type V2 = [number, number];
type Tri = [number, number, number];

/** Część ciała: wielokąt z własną triangulacją. */
interface Part {
  verts: V2[];
  tris: Tri[];
  /** Obwód w kolejności — krawędzie brzegowe (kolizje, kontur). */
  perimeter: number[];
  /** Usztywnienia: więzy distance spoza krawędzi trójkątów. */
  braces: [number, number][];
}

// Kończyna: wydłużony sześciokąt z czubkami na osiach stawów.
// Wierzchołki: 0 = czubek bliższy (T), 1–2 = bok, 3 = czubek dalszy (B), 4–5 = drugi bok.
function limb(from: V2, to: V2, width: number): Part {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  const nx = (-dy / len) * (width / 2);
  const ny = (dx / len) * (width / 2);
  const at = (t: number, side: number): V2 => [from[0] + dx * t + nx * side, from[1] + dy * t + ny * side];
  return {
    verts: [from, at(0.22, 1), at(0.78, 1), to, at(0.78, -1), at(0.22, -1)],
    tris: [[0, 1, 5], [1, 2, 4], [1, 4, 5], [2, 3, 4]],
    perimeter: [0, 1, 2, 3, 4, 5],
    // Druga przekątna środka i oś czubek–czubek: kończyna się nie składa ani nie zgina.
    braces: [[5, 2], [0, 3]],
  };
}

// Wielokąt z wierzchołkiem środkowym (wachlarz trójkątów) — tułów i głowa.
function fan(ring: V2[], center: V2): Part {
  const n = ring.length;
  return {
    verts: [...ring, center],
    tris: ring.map((_, i) => [n, i, (i + 1) % n] as Tri),
    perimeter: ring.map((_, i) => i),
    braces: [],
  };
}

// --- Poza spoczynkowa w jednostkach bazowych (figura ~12.6 wu, widok z przodu) ---
const ARM = [Math.sin(0.44), -Math.cos(0.44)] as const; // ramiona 25° od pionu („A-poza")
const LEG = [Math.sin(0.09), -Math.cos(0.09)] as const;
const add = (p: V2, d: readonly number[], k: number): V2 => [p[0] + d[0]! * k, p[1] + d[1]! * k];

// Tułów: 0 szyja, 1/6 barki, 2/5 talia, 3/4 biodra, 7 środek.
const TORSO_RING: V2[] = [[0, 4.4], [1.6, 4.0], [1.05, 2.0], [1.2, 0], [-1.2, 0], [-1.05, 2.0], [-1.6, 4.0]];
const T_NECK = 0, T_SHOULDER_R = 1, T_HIP_R = 3, T_HIP_L = 4, T_SHOULDER_L = 6, T_CENTER = 7;
const HEAD_R = 1.1;
// Głowa: wierzchołek 0 = dół (na szyi), 4 = czubek, 8 = środek.
const HEAD_RING: V2[] = Array.from({ length: 8 }, (_, k) => {
  const a = -Math.PI / 2 + (k * Math.PI) / 4;
  return [Math.cos(a) * HEAD_R, 4.4 + HEAD_R + Math.sin(a) * HEAD_R] as V2;
});

const mirror = (p: V2): V2 => [-p[0], p[1]];
const shoulderR = TORSO_RING[T_SHOULDER_R]!;
const elbowR = add(shoulderR, ARM, 2.5);
const handR = add(elbowR, ARM, 2.3);
const hipR = TORSO_RING[T_HIP_R]!;
const kneeR = add(hipR, LEG, 3.0);
const footR = add(kneeR, LEG, 3.0);

// Kolejność części = kolejność rysowania: nogi za tułowiem, ręce przed nim.
const PARTS = {
  thighR: limb(hipR, kneeR, 1.1),
  shinR: limb(kneeR, footR, 0.95),
  thighL: limb(mirror(hipR), mirror(kneeR), 1.1),
  shinL: limb(mirror(kneeR), mirror(footR), 0.95),
  torso: fan(TORSO_RING, [0, 2.2]),
  head: fan(HEAD_RING, [0, 4.4 + HEAD_R]),
  upperArmR: limb(shoulderR, elbowR, 0.85),
  forearmR: limb(elbowR, handR, 0.75),
  upperArmL: limb(mirror(shoulderR), mirror(elbowR), 0.85),
  forearmL: limb(mirror(elbowR), mirror(handR), 0.75),
} satisfies Record<string, Part>;
type PartName = keyof typeof PARTS;
type Ref = [PartName, number];

const LIMB_T = 0, LIMB_B = 3, HEAD_BOTTOM = 0, HEAD_TOP = 4;

/** Szpilki: pary punktów, które mają się pokrywać (oś stawu). */
const PINS: [Ref, Ref][] = [
  [["head", HEAD_BOTTOM], ["torso", T_NECK]],
  [["upperArmR", LIMB_T], ["torso", T_SHOULDER_R]],
  [["upperArmL", LIMB_T], ["torso", T_SHOULDER_L]],
  [["forearmR", LIMB_T], ["upperArmR", LIMB_B]],
  [["forearmL", LIMB_T], ["upperArmL", LIMB_B]],
  [["thighR", LIMB_T], ["torso", T_HIP_R]],
  [["thighL", LIMB_T], ["torso", T_HIP_L]],
  [["shinR", LIMB_T], ["thighR", LIMB_B]],
  [["shinL", LIMB_T], ["thighL", LIMB_B]],
];

/** Stawy: kąt A→B→C, zakres ±range (rad) od pozy, łańcuch części poruszany przez staw
 * (do limitu momentu motoru) i jego długość od stawu (wu bazowe). Zakresy symetryczne
 * (widok z przodu nie ma „przodu" kolana), ale ciasne — szersze pozwalały figurze złożyć
 * się w kłębek, a kolano zgięte w bok o >90° czyta się jak złamane. */
interface JointDef {
  a: Ref;
  b: Ref;
  c: Ref;
  range: number;
  chain: PartName[];
  reach: number;
}
const JOINTS: JointDef[] = [
  { a: ["torso", T_CENTER], b: ["head", HEAD_BOTTOM], c: ["head", HEAD_TOP], range: 0.45, chain: ["head"], reach: 2 * HEAD_R },
  ...(["R", "L"] as const).flatMap((s): JointDef[] => [
    { a: ["torso", T_CENTER], b: [`upperArm${s}`, LIMB_T], c: [`upperArm${s}`, LIMB_B], range: 2.6, chain: [`upperArm${s}`, `forearm${s}`], reach: 4.8 },
    { a: [`upperArm${s}`, LIMB_T], b: [`upperArm${s}`, LIMB_B], c: [`forearm${s}`, LIMB_B], range: 1.9, chain: [`forearm${s}`], reach: 2.3 },
    { a: ["torso", T_CENTER], b: [`thigh${s}`, LIMB_T], c: [`thigh${s}`, LIMB_B], range: 1.2, chain: [`thigh${s}`, `shin${s}`], reach: 6 },
    { a: [`thigh${s}`, LIMB_T], b: [`thigh${s}`, LIMB_B], c: [`shin${s}`, LIMB_B], range: 1.5, chain: [`shin${s}`], reach: 3 },
  ]),
];

const ALL_VERTS = Object.values(PARTS).flatMap((p) => p.verts);
const BASE_TOP = Math.max(...ALL_VERTS.map((v) => v[1]));
const BASE_BOTTOM = Math.min(...ALL_VERTS.map((v) => v[1]));
const BASE_HALF_W = Math.max(...ALL_VERTS.map((v) => Math.abs(v[0]))) + 0.5;
const BASE_HEIGHT = BASE_TOP - BASE_BOTTOM;
const BASE_MID_Y = (BASE_TOP + BASE_BOTTOM) / 2;
/** Szerokość / wysokość figury w pozie spoczynkowej (ghost spawnera). */
export const RAGDOLL_ASPECT = (2 * BASE_HALF_W) / BASE_HEIGHT;

/** Kąt A→B→C tym samym atan2 co solver (angle_constraint). */
const jointAngle = (a: V2, b: V2, c: V2): number => {
  const dx0 = a[0] - b[0];
  const dy0 = a[1] - b[1];
  const dx1 = c[0] - b[0];
  const dy1 = c[1] - b[1];
  return Math.atan2(dx0 * dy1 - dy0 * dx1, dx0 * dx1 + dy0 * dy1);
};

const triArea = (a: V2, b: V2, c: V2) =>
  0.5 * ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));

const place = (x: number, y: number, scale: number) => (v: V2): V2 => [
  x + v[0] * scale,
  y + (v[1] - BASE_MID_Y) * scale,
];

/** Obrysy części w pozie spoczynkowej — ghost spawnera. */
export function ragdollOutlines(x: number, y: number, height: number): V2[][] {
  const tf = place(x, y, height / BASE_HEIGHT);
  return Object.values(PARTS).map((p) => p.perimeter.map((i) => tf(p.verts[i]!)));
}

export interface RagdollJoint {
  a: number;
  b: number;
  c: number;
  rest: number;
  min: number;
  max: number;
}

export interface RagdollBuild {
  mesh: S.MeshObject;
  /** Indeksy lokalne (względem pierwszej cząstki meshu). */
  pins: [number, number][];
  joints: RagdollJoint[];
}

export function buildRagdoll(opts: {
  material: SolidType;
  /** Środek figury (world). */
  x: number;
  y: number;
  /** Wysokość figury (wu). */
  height: number;
  /** Aktywne |g| — moment motorów się z nim skaluje. */
  gravity: number;
  /** Próg zrywania części w % (0 = niezniszczalne). Szpilki się nie zrywają. */
  breakPercent?: number;
}): RagdollBuild {
  const mat = DEFAULT_SOLID_MATERIALS[opts.material];
  const scale = opts.height / BASE_HEIGHT;
  const tf = place(opts.x, opts.y, scale);
  const breakThreshold = (opts.breakPercent ?? 0) / 100;
  const R = TUNING.ragdoll;

  const particles: S.Particle[] = [];
  const constraints: S.Constraint[] = [];
  const faces: S.MeshFace[] = [];
  const offset = {} as Record<PartName, number>;
  const partMass = {} as Record<PartName, number>;

  const distance = (a: number, b: number, isBoundary: boolean, rest: number, compliance: number, bt: number, isJoint = 0) =>
    constraints.push({
      isJoint,
      kind: "distance_constraint",
      minRatio: 0,
      maxRatio: 0,
      idxA: a,
      idxB: b,
      isBoundary,
      collidesWithMpm: isBoundary,
      isRope: false,
      oneSided: false,
      solidSide: 0,
      restValue: rest,
      compliance,
      damping: 0,
      breakThreshold: bt,
      damage: 0,
      broken: false,
      originalRest: rest,
      lambda: 0,
    });

  for (const [name, part] of Object.entries(PARTS) as [PartName, Part][]) {
    const base = particles.length;
    offset[name] = base;
    const pts = part.verts.map(tf);
    const area = part.tris.reduce((s, [a, b, c]) => s + Math.abs(triArea(pts[a]!, pts[b]!, pts[c]!)), 0);
    partMass[name] = mat.density * area;
    // Masa części = density·pole, równo po wierzchołkach (jak kostki toya).
    const massPer = Math.max(partMass[name] / pts.length, 1e-8);
    for (const p of pts) {
      particles.push({
        kind: "particle",
        pos: [p[0], p[1]],
        prevPos: [p[0], p[1]],
        mass: massPer,
        friction: mat.friction,
        radius: TUNING.mesh.particleRadius,
        isStatic: false,
        material: opts.material,
        objectId: 0,
        collisionGroupId: 0,
        wetness: 0,
        salinity: 0,
        damage: 0,
        topoIndex: [0, 0],
        flags: 0,
        temp: 20,
      } as S.Particle);
    }

    // Krawędzie trójkątów (unikalne) + usztywnienia; brzegowe = kolejne na obwodzie.
    const boundary = new Set(
      part.perimeter.map((v, i) => {
        const w = part.perimeter[(i + 1) % part.perimeter.length]!;
        return v < w ? `${v}-${w}` : `${w}-${v}`;
      }),
    );
    const edges = new Map<string, [number, number]>();
    for (const [a, b, c] of part.tris) {
      for (const [u, v] of [[a, b], [b, c], [c, a]] as [number, number][]) {
        edges.set(u < v ? `${u}-${v}` : `${v}-${u}`, [u, v]);
      }
    }
    for (const [u, v] of part.braces) edges.set(`brace-${u}-${v}`, [u, v]);
    for (const [key, [u, v]] of edges) {
      const rest = Math.hypot(pts[u]![0] - pts[v]![0], pts[u]![1] - pts[v]![1]);
      distance(base + u, base + v, boundary.has(key), rest, CONSTRAINT_BASE_COMPLIANCE, breakThreshold);
    }
    for (const [a, b, c] of part.tris) {
      const rest = triArea(pts[a]!, pts[b]!, pts[c]!);
      constraints.push({
        kind: "area_constraint",
        idxA: base + a,
        idxB: base + b,
        idxC: base + c,
        restValue: rest,
        compliance: AREA_CONSTRAINT_BASE_COMPLIANCE,
        breakThreshold,
        damage: 0,
        broken: false,
        originalRest: rest,
        lambda: 0,
      });
      faces.push({ idxA: base + a, idxB: base + b, idxC: base + c, objectId: 0, alive: true, restArea: 0, brokenEdges: 0 });
    }
  }

  const idx = ([part, v]: Ref) => offset[part] + v;
  const pins = PINS.map(([p, q]) => [idx(p), idx(q)] as [number, number]);
  // Szpilki i stawy łączą osobne komponenty ścianek: isJoint, inaczej rozszczepianie wierzchołków (gdy w świecie jest
  // cokolwiek łamliwego) bierze je za przekątne przez pęknięcie i zrywa (test 5.84).
  for (const [a, b] of pins) distance(a, b, false, 0, R.jointCompliance, 0, 1);

  const joints: RagdollJoint[] = [];
  for (const j of JOINTS) {
    const a = idx(j.a);
    const b = idx(j.b);
    const c = idx(j.c);
    const rest = jointAngle(particles[a]!.pos as V2, particles[b]!.pos as V2, particles[c]!.pos as V2);
    // Napięcie mięśni: limit momentu = tone · m·g·L/2 łańcucha; sprężyna dobrana tak, żeby
    // przy pełnym obciążeniu staw odszedł od pozy o toneSag (patrz TUNING.ragdoll).
    const chainMass = j.chain.reduce((s, p) => s + partMass[p], 0);
    const gravityTorque = (chainMass * opts.gravity * j.reach * scale) / 2;
    joints.push({ a, b, c, rest, min: -j.range, max: j.range });
    constraints.push({
      kind: "angle_constraint",
      idxA: a,
      idxB: b,
      idxC: c,
      restValue: rest,
      originalRest: rest,
      minAngle: -j.range,
      maxAngle: j.range,
      motorTorque: R.tone * gravityTorque,
      motorCompliance: R.toneSag / Math.max(gravityTorque, 1e-6),
      motorLambda: 0,
      compliance: R.jointCompliance,
      isJoint: 1,
      broken: false,
      lambda: 0,
    } as S.Constraint);
  }

  return { mesh: { particles, constraints, faces } as S.MeshObject, pins, joints };
}
