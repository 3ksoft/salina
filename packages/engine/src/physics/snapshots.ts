import * as S from "../util";
import { counterClockwise, withRestArea } from "./mesh";

/** Pola bez wartości domyślnej w schemacie — zapas, gdy w starym zapisie ich brak. */
const PARTICLE_FALLBACK = { kind: "particle", friction: 0.5, radius: 0.05, material: "rock", objectId: 0, collisionGroupId: 0 };
const CONSTRAINT_FALLBACK = { idxA: 0, idxB: 0, idxC: 0 };
const FACE_FALLBACK = { idxA: 0, idxB: 0, idxC: 0, objectId: 0 };
const MPM_FALLBACK = { kind: "mpm_particle", material: "water" };

/** Rekord z zapisu → struktura schematu (brakujące pola domyślne), null gdy się nie da. */
function restoreRecord<T>(type: { assert(v: unknown): T }, record: unknown, fallback: object): T | null {
  try {
    return type.assert({ ...fallback, ...(record as object) });
  } catch {
    return null;
  }
}

export function snapshotXpbd(
  particles: S.Particle[], constraints: S.Constraint[], faces: S.MeshFace[], faceAlive: Uint32Array,
  state: Pick<S.XpbdSnapshot, "groups" | "breakable" | "nextObjectId" | "maxParticleRadius" | "removedBreakables">,
): S.XpbdSnapshot {
  return {
    version: 1,
    particles: particles as unknown as Record<string, unknown>[],
    constraints: constraints as unknown as Record<string, unknown>[],
    // Ścianka martwa w topologii (markDeadFaces) też martwa w zapisie.
    faces: faces.map((f, i) => ({ ...f, alive: f.alive && (faceAlive[i] ?? 1) !== 0 })),
    ...state,
  };
}

export function restoreXpbd(snap: S.XpbdSnapshot) {
  const dead = (): S.Particle => S.Particle.assert({ ...PARTICLE_FALLBACK, mass: 0 }) as S.Particle;
  const particles = snap.particles.map((r) => restoreRecord<S.Particle>(S.Particle, r, PARTICLE_FALLBACK) ?? dead());
  const n = particles.length;
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < n;
  const constraints = snap.constraints.map((r): S.Constraint => {
    const c = restoreRecord<S.Constraint>(S.Constraint, r, CONSTRAINT_FALLBACK);
    if (!c || c.kind === "none") return { kind: "none" } as S.none;
    const ids = [c.idxA, "idxB" in c ? c.idxB : 0, "idxC" in c ? c.idxC : 0];
    return ids.every(inRange) ? c : ({ kind: "none" } as S.none);
  });
  const faces = snap.faces.map((r) => {
    const f = restoreRecord<S.MeshFace>(S.MeshFace, r, FACE_FALLBACK);
    if (!f || ![f.idxA, f.idxB, f.idxC].every(inRange)) return S.MeshFace.assert({ ...FACE_FALLBACK, alive: false }) as S.MeshFace;
    // Zapisy sprzed ujednolicenia nawinięcia i sprzed restArea — wg położeń z chwili zapisu.
    return withRestArea(counterClockwise(f, (i) => particles[i]?.pos), (i) => particles[i]?.pos);
  });
  if (n > S.ENGINE.MAX_PARTICLES || constraints.length > S.ENGINE.MAX_CONSTRAINTS || faces.length > S.ENGINE.MAX_CONSTRAINTS) {
    throw new Error("importXpbd: snapshot larger than engine buffers");
  }
  return { particles, constraints, faces };
}

export function snapshotMpm(list: S.MpmParticle[]): S.MpmSnapshot {
  return { version: 1, particles: list.filter((q) => q.mass > 0) as unknown as Record<string, unknown>[] };
}

export function restoreMpm(snap: S.MpmSnapshot): S.MpmParticle[] {
  const list: S.MpmParticle[] = [];
  for (const r of snap.particles) {
    const q = restoreRecord<S.MpmParticle>(S.MpmParticle, r, MPM_FALLBACK);
    if (q && q.mass > 0) list.push(q);
  }
  return list;
}
