import { DEFAULT_FLUID_MATERIALS, DEFAULT_GAS_MATERIALS, type MpmParticle } from "../../../engine/src/util";
import { BaseSystem } from "./BaseSystem";

// Gęstości MPM (płyny + gazy) do wyliczenia masy emitowanej cząstki = density·r².
const MPM_DENSITY = { ...DEFAULT_FLUID_MATERIALS, ...DEFAULT_GAS_MATERIALS };

// CPU-side: spawnuje cząstki MPM z każdego włączonego emittera proporcjonalnie do `rate`.
// Akumulator subkrokowy żeby ułamkowe rate (np. 0.5 cz/s) miał działanie.
export class EmitterSystem extends BaseSystem {
  private query = this.world.with("transform", "emitter");
  private acc = new WeakMap<object, number>();

  update(dt: number) {
    for (const e of this.query) {
      if (!e.emitter.enabled) continue;
      const need = (this.acc.get(e) ?? 0) + dt * e.emitter.rate;
      const n = Math.floor(need);
      this.acc.set(e, need - n);
      const batch: MpmParticle[] = [];
      // Promień cząstki z propa (fallback do dawnej stałej 0.15); masa spójnie z resztą loadera:
      // density·r² (dla wody density=1, r=0.15 → 0.0225 jak dotychczas).
      const pr = e.emitter.particleRadius || 0.15;
      const mass = MPM_DENSITY[e.emitter.material].density * pr * pr;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * e.emitter.radius;
        batch.push({
          kind: "mpm_particle",
          pos: [e.transform.pos.x + Math.cos(a) * r, e.transform.pos.y + Math.sin(a) * r],
          vel: e.emitter.velocity ? [e.emitter.velocity.x, e.emitter.velocity.y] : [0, 0],
          C0: [0, 0],
          C1: [0, 0],
          F0: [1, 0],
          F1: [0, 1],
          mass,
          radius: pr,
          material: e.emitter.material,
          J: 1,
          solidFraction: 0,
          idle: 0,
          stuck: false,
          temp: e.emitter.temp ?? 20,
        });
      }
      if (batch.length) this.physics.spawnMpm(batch);
    }
  }
}
