import type { Entity } from "../types";
import { BaseSystem } from "./BaseSystem";

// CPU: jednorazowe progi enable/disable per klatka. Gdy physics.frameCount == enableOnFrame →
// cel.enabled = true; == disableOnFrame → false. Cel:
//  • strefa/emitter (encja ECS) → component.enabled (ZoneSystem/EmitterSystem re-syncują GPU),
// Musi biec PRZED ZoneSystem/EmitterSystem, żeby zmiana enabled trafiła w tym samym kroku.
export class SchedulerSystem extends BaseSystem {
  private query = this.world.with("schedule");
  // Ostatnia widziana klatka fizyki. Systemy biegną raz na rAF, a physics.frameCount potrafi
  // skoczyć o kilka kroków naraz (pętla akumulatora robi do 5 stepów fizyki na klatkę renderu)
  // — próg musi łapać PRZEKROCZENIE (lastFrame < próg ≤ frame). Dawne `===` gubiło progi
  // przy każdym dropie FPS ("czasem disable on frame nie łapie").
  private lastFrame = -1;

  update(_dt: number) {
    const frame = this.physics.frameCount;
    if (frame < this.lastFrame) this.lastFrame = -1; // reset fizyki (reload sceny) → od zera
    const crossed = (threshold: number): boolean =>
      threshold >= 0 && this.lastFrame < threshold && frame >= threshold;
    for (const e of this.query) {
      const s = e.schedule;
      let target: boolean | null = null;
      if (crossed(s.enableOnFrame)) target = true;
      if (crossed(s.disableOnFrame)) target = false; // disable wygrywa, gdy oba w tym samym oknie
      if (target === null) continue;
      this.applyEnabled(e, target);
    }
    this.lastFrame = frame;
  }

  private applyEnabled(e: Entity, value: boolean) {
    if (e.absorber) e.absorber.enabled = value;
    else if (e.heater) e.heater.enabled = value;
    else if (e.force) e.force.enabled = value;
    else if (e.emitter) e.emitter.enabled = value;
  }
}
