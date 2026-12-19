import * as S from "../util";
import { MPM_TYPE_BY_ID } from "./simulation";

// Pełny dekoder struktury tworzyłby wszystkie rekordy nawet przy pustym pierścieniu.
// Kursor GPU może przekroczyć pojemność. Zachowujemy nadmiar do diagnostyki.
function decodeRing<T>(
  raw: ArrayBuffer, layout: { cursor: S.LayoutSpan; events: S.LayoutSpan },
  stride: number, decode: (view: DataView, offset: number) => T,
) {
  const view = new DataView(raw);
  const total = view.getUint32(layout.cursor.offset, true);
  const count = Math.min(total, layout.events.size / stride);
  const events: T[] = [];
  for (let i = 0; i < count; i++) events.push(decode(view, layout.events.offset + i * stride));
  return { events, overflow: total - count };
}

export function decodeFaceDeaths(raw: ArrayBuffer) {
  return decodeRing(raw, S.LAYOUT.FaceDeaths, S.SIZEOF_FaceDeath, S.deserializeFaceDeath);
}

/** Indeksy zerwanych więzów z kopii pierścienia; kopia CPU każdego dostaje broken = true. */
export function ingestBreaks(raw: ArrayBuffer, constraints: S.Constraint[]): number[] {
  const view = new DataView(raw);
  const { cursor, ids } = S.LAYOUT.ConstraintBreaks;
  const count = Math.min(view.getUint32(cursor.offset, true), S.CONSTRAINT_BREAKS_IDS_LEN);
  const out: number[] = [];
  for (let k = 0; k < count; k++) {
    const id = view.getUint32(ids.offset + k * Uint32Array.BYTES_PER_ELEMENT, true);
    const c = constraints[id];
    if (c && c.kind !== "none" && "broken" in c) c.broken = true;
    out.push(id);
  }
  return out;
}

/** Solanka z tego samego pierścienia wyznacza miejsca dosypania soli po odparowaniu. */
export function decodeBurns(raw: ArrayBuffer) {
  const burns = decodeRing(raw, S.LAYOUT.MpmBurns, S.SIZEOF_MpmBurn, S.deserializeMpmBurn);
  const events: S.CombustionEvent[] = [];
  const brine: [number, number][] = [];
  for (const e of burns.events) {
    const material = MPM_TYPE_BY_ID[e.material] ?? "methane";
    if (material === "brine") brine.push([e.x, e.y]);
    else events.push({ pos: [e.x, e.y], mass: e.mass, material });
  }
  return { events, brine, overflow: burns.overflow };
}

export class AudioImpacts {
  private readonly cooldown = new Map<number, number>();

  reset() {
    this.cooldown.clear();
  }

  decode(
    raw: ArrayBuffer, frame: number, config: Pick<S.PhysicsConfig, "audioEnergyReference" | "audioMinEnergy">,
  ): S.PhysicsAudioImpact[] {
    const view = new DataView(raw);
    const { cursor, impacts } = S.LAYOUT.AudioSignals;
    const count = Math.min(view.getUint32(cursor.offset, true), S.AUDIO_SIGNALS_IMPACTS_LEN);
    if (count === 0) return [];

    // GPU emituje SUROWĄ energię kinetyczną kontaktu (m·v² per cząstka). Sumujemy wkłady
    // per materiał:grupa — suma skaluje się z masą obiektu i szerokością strefy kontaktu
    // (głaz głośniej niż kamyk, styropian ledwo słyszalny) — i normalizujemy percepcyjnie
    // 1−exp(−E/E₀): miękkie nasycenie zamiast twardego clampu. E₀ = audioEnergyReference.
    const merged = new Map<string, { sum: number; best: number; impact: S.PhysicsAudioImpact }>();
    for (let i = 0; i < count; i++) {
      const impact = S.deserializeAudioImpact(view, impacts.offset + i * S.SIZEOF_AudioImpact);
      if (impact.energy <= 0) continue;
      const key = `${impact.material}:${impact.groupId}`;
      const entry = merged.get(key);
      if (!entry) {
        merged.set(key, {
          sum: impact.energy,
          best: impact.energy,
          impact: {
            pos: [impact.pos[0], impact.pos[1]],
            energy: 0,
            material: impact.material,
            groupId: impact.groupId,
          },
        });
      } else {
        entry.sum += impact.energy;
        if (impact.energy > entry.best) {
          entry.best = impact.energy;
          entry.impact.pos = [impact.pos[0], impact.pos[1]];
        }
      }
    }
    const reference = Math.max(config.audioEnergyReference, 1e-3);
    return [...merged.values()]
      .map(({ sum, impact }) => {
        impact.energy = 1 - Math.exp(-sum / reference);
        return impact;
      })
      .sort((a, b) => b.energy - a.energy)
      .filter((impact) => {
        if (impact.energy < config.audioMinEnergy) return false;
        const until = this.cooldown.get(impact.groupId) ?? 0;
        if (frame < until && impact.energy < 0.85) return false;
        // Ciche impacty rzadziej — resztkowe piki osiadania nie mogą pykać co 0.15 s.
        this.cooldown.set(impact.groupId, frame + (impact.energy < 0.15 ? 36 : 9));
        return true;
      })
      .slice(0, 4);
  }
}
