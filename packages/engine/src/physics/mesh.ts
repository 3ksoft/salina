import * as S from "../util";

/** UV tekstury bryły względem rogu bboxa (patrz ENGINE.PARTICLE_FLAG_UV). Stała skala w
 * świecie — wzór ma tę samą gęstość na każdej bryle i jedzie razem z nią. */
export function packMeshUvs(particles: S.Particle[]) {
  let minX = Infinity;
  let minY = Infinity;
  for (const p of particles) {
    minX = Math.min(minX, p.pos[0]);
    minY = Math.min(minY, p.pos[1]);
  }
  const quant = (d: number) =>
    Math.max(0, Math.min(255, Math.round((d / S.ENGINE.PARTICLE_UV_RANGE) * 255)));
  for (const p of particles) {
    const u = quant(p.pos[0] - minX);
    const v = quant(p.pos[1] - minY);
    p.flags = (p.flags & ~0x1ffff00) | (u << 8) | (v << 16) | S.ENGINE.PARTICLE_FLAG_UV;
  }
}

/** Ścianka nawinięta przeciwnie do ruchu wskazówek zegara (y w górę) przy podanych położeniach:
 * loadery oddają nawinięcie dowolne, a raport obiektów (reportObjectFaces) uznaje ściankę za
 * odwróconą po znaku jej pola — więc przy spawnie i imporcie każda dostaje to samo nawinięcie. */
export function counterClockwise<F extends { idxA: number; idxB: number; idxC: number }>(
  face: F,
  pos: (i: number) => readonly number[] | undefined,
): F {
  const a = pos(face.idxA);
  const b = pos(face.idxB);
  const c = pos(face.idxC);
  if (!a || !b || !c) return face;
  const cross = (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
  if (cross >= 0) return face;
  const flipped = { ...face, idxB: face.idxC, idxC: face.idxB };
  // MeshFace.brokenEdges (bity AB, BC, CA): po zamianie B↔C dawne AB to CA, a dawne CA to AB.
  const mask = (face as { brokenEdges?: number }).brokenEdges;
  if (mask) Object.assign(flipped, { brokenEdges: (mask & 2) | ((mask & 1) << 2) | ((mask & 4) >> 2) });
  return flipped;
}

/** MeshFace.restArea z położeń, gdy loader go nie podał (0): pole, z którego Physics.fractureGrains sypie MPM. */
export function withRestArea(face: S.MeshFace, pos: (i: number) => readonly number[] | undefined): S.MeshFace {
  if (face.restArea > 0) return face;
  const a = pos(face.idxA);
  const b = pos(face.idxB);
  const c = pos(face.idxC);
  if (!a || !b || !c) return face;
  const restArea = Math.abs((b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!)) / 2;
  return { ...face, restArea };
}

/** Strona bryły (solidSide) krawędzi brzegowych z trójkątów meshu: krawędź jednego żywego
 * trójkąta ma bryłę po stronie jego trzeciego wierzchołka. Z geometrii spawnu, więc kierunek
 * A→B i nawinięcie trójkątów są dowolne; strony podanej przez loader nie ruszamy. Więzy mają
 * indeksy już przesunięte o `offset`, cząstki i trójkąty — lokalne. */
export function assignSolidSides(
  particles: S.Particle[],
  constraints: S.Constraint[],
  faces: S.MeshFace[],
  offset: number,
) {
  if (faces.length === 0) return;
  const key = (a: number, b: number) => (a < b ? a * 65536 + b : b * 65536 + a);
  // Krawędź → trzeci wierzchołek jej trójkąta; −1 = dwa trójkąty (krawędź wewnętrzna).
  const third = new Map<number, number>();
  const add = (a: number, b: number, c: number) => {
    const k = key(a, b);
    third.set(k, third.has(k) ? -1 : c);
  };
  for (const f of faces) {
    if (f.alive === false) continue;
    add(f.idxA, f.idxB, f.idxC);
    add(f.idxB, f.idxC, f.idxA);
    add(f.idxC, f.idxA, f.idxB);
  }
  for (const c of constraints) {
    if (c.kind !== "distance_constraint" || !c.isBoundary || c.isRope || c.solidSide) continue;
    const a = c.idxA - offset;
    const b = c.idxB - offset;
    const t = third.get(key(a, b));
    if (t === undefined || t < 0) continue;
    const pa = particles[a]!.pos;
    const pb = particles[b]!.pos;
    const pc = particles[t]!.pos;
    const cross = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
    c.solidSide = cross > 0 ? 1 : 2;
  }
}

/** Pola dodane do więzów później niż literały w grach (np. DistanceConstraint.damping) — brakujące dostają
 * domyślną wartość, zanim serializer zapisze je jako NaN. Zmienia obiekt w miejscu i go zwraca. */
export function withConstraintDefaults(c: S.Constraint): S.Constraint {
  if (c.kind === "distance_constraint") c.damping ??= 0;
  return c;
}
