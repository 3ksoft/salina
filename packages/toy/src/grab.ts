// Grab (TOOLS.md #1): palec łapie najbliższą cząstkę XPBD miękkim anchorem i prowadzi ją;
// gdy pod palcem nie ma XPBD, palec staje się ruchomą strefą siły mieszającą MPM.
// Pozycje cząstek bierzemy jednorazowym readParticlesBack na touchstart (CPU trzyma tylko
// pozycje spawnu; przy ≤2k cząstek readback jest tani), potem anchor prowadzi sam.
import type { AppEngine } from "../../sandbox/src/core/AppEngine";
import type { Entity } from "../../sandbox/src/types";
import type * as S from "../../engine/src/util";
import { TUNING } from "./tuning";

// Stałe strojenia w tuning.ts.
const { radius: GRAB_RADIUS, anchorCompliance: ANCHOR_COMPLIANCE, mpmForceRadius: MPM_FORCE_RADIUS, mpmForceGain: MPM_FORCE_GAIN } = TUNING.grab;

export type GrabHandle = {
  /** Co złapaliśmy: anchor na bryle XPBD czy mieszanie MPM — host różnicuje np. dźwięk
   * (drag-emitter tylko dla MPM; feedback bryły dadzą docelowo impacty z GPU). */
  mode: "xpbd" | "mpm";
  /** Wołane per frame przez pętlę inputu: pozycja palca (world) + wygładzona prędkość. */
  update(pos: [number, number], vel: [number, number]): void;
  release(): void;
};

export async function startGrab(
  engine: AppEngine,
  pos: [number, number],
  /** Mnożnik promienia z rozmiaru kontaktu palca (1 = domyślny; patrz TUNING.touch). */
  radiusScale = 1,
  /** Skonfigurowane |g| (wu/s²) — limit siły anchora się z nim skaluje (TUNING.grab.maxForceG). */
  gravity: number = TUNING.gravity,
): Promise<GrabHandle> {
  const physics = engine.physics;

  const grabR = GRAB_RADIUS * radiusScale;
  let best = -1;
  let bestD2 = grabR * grabR;
  // Masa złapanej bryły (suma po objectId) — limit siły anchora jest względem niej.
  let bodyMass = 0;
  if (physics.particleCount > 0) {
    const parts = await physics.readParticlesBack();
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p || p.isStatic || p.mass <= 0) continue;
      const dx = p.pos[0] - pos[0];
      const dy = p.pos[1] - pos[1];
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = i;
      }
    }
    if (best >= 0) {
      const obj = parts[best]!.objectId;
      if (obj === 0) bodyMass = parts[best]!.mass;
      else for (const p of parts) if (p && p.objectId === obj && !p.isStatic) bodyMass += p.mass;
    }
  }

  if (best >= 0) {
    const anchor: S.Constraint = {
      kind: "anchor_constraint",
      maxForce: TUNING.grab.maxForceG * gravity * bodyMass,
      idxA: best,
      pos: [pos[0], pos[1]],
      compliance: ANCHOR_COMPLIANCE,
      damping: 0,
      vel: [0, 0],
      lambda: 0,
      color: 0,
      broken: false,
    } as S.Constraint;
    physics.addConstraints([anchor]);
    const idx = physics.constraintCount - 1;
    return {
      mode: "xpbd",
      update: (p) => physics.setAnchorPos(idx, p),
      release: () => physics.removeConstraint(idx),
    };
  }

  // Brak XPBD pod palcem → mieszanie MPM ruchomą strefą siły (encja world → ZoneSystem).
  const entity = engine.world.add({
    transform: { pos: { x: pos[0], y: pos[1] } },
    force: {
      enabled: true,
      field: "force",
      shape: "circle",
      size: [MPM_FORCE_RADIUS * radiusScale, MPM_FORCE_RADIUS * radiusScale, 0, 0],
      rotation: 0,
      force: { x: 0, y: 0 },
      affectMpm: true,
      affectXpbd: false,
    },
  } as Entity);
  return {
    mode: "mpm",
    update: (p, v) => {
      entity.transform!.pos.x = p[0];
      entity.transform!.pos.y = p[1];
      entity.force!.force.x = v[0] * MPM_FORCE_GAIN;
      entity.force!.force.y = v[1] * MPM_FORCE_GAIN;
    },
    release: () => {
      engine.world.remove(entity);
    },
  };
}
