import type { GameObject } from "../../../engine/src/util";
import { BaseSystem } from "./BaseSystem";

// Zbiera aktywne encje stref (Absorber/Heater/Force) z ECS i wpisuje je jako GameObject
// do tablic `physics.simulation.{absorbers,heaters,forces}`, po czym oznacza
// symulację jako "dirty" (re-upload do GPU w najbliższym step()). Compute pass'y
// applyZonesMpm/Xpbd skanują te tablice.
//
// Każdy `field` (force/gravity/cone/vortex) to jedna strefa Force — semantykę rozróżnia
// GPU w applyForceField (vortex = styczny wir wokół środka strefy).
const NONE: GameObject = { kind: "none" };

export class ZoneSystem extends BaseSystem {
  private absorbers = this.world.with("transform", "absorber");
  private heaters = this.world.with("transform", "heater");
  private forces = this.world.with("transform", "force");

  update(_dt: number) {
    const sim = this.physics.simulation;
    const absorbers = sim.absorbers as GameObject[];
    const heaters = sim.heaters as GameObject[];
    const forceZones = sim.forces as GameObject[];

    absorbers.fill(NONE);
    heaters.fill(NONE);
    forceZones.fill(NONE);

    let ai = 0;
    for (const e of this.absorbers) {
      if (!e.absorber.enabled || ai >= absorbers.length) continue;
      absorbers[ai++] = {
        kind: "absorber",
        shape: e.absorber.shape,
        size: e.absorber.size,
        rotation: e.absorber.rotation,
        pos: [e.transform.pos.x, e.transform.pos.y],
        // 0xFFFFFFFF = pochłaniaj KAŻDY materiał (shader: filterGas==0xFFFFFFFF || ==material).
        // Bez tego default 0 znaczyłby "tylko material 0 (CO)" → absorber przepuszczał wodę itd.
        filterGas: e.absorber.filterGas ?? 0xffffffff,
        enabled: true,
        tally: e.absorber.tally ?? 0,
      };
    }

    let hi = 0;
    for (const e of this.heaters) {
      if (!e.heater.enabled || hi >= heaters.length) continue;
      heaters[hi++] = {
        kind: "heater",
        shape: e.heater.shape,
        size: e.heater.size,
        rotation: e.heater.rotation,
        pos: [e.transform.pos.x, e.transform.pos.y],
        targetTemp: e.heater.targetTemp,
        power: e.heater.power,
        affectMpm: e.heater.affectMpm,
        affectXpbd: e.heater.affectXpbd,
        enabled: true,
      };
    }

    let fi = 0;
    for (const e of this.forces) {
      if (!e.force.enabled || fi >= forceZones.length) continue;
      const f = e.force;
      forceZones[fi++] = {
        kind: "force",
        field: f.field,
        shape: f.shape,
        size: f.size,
        rotation: f.rotation,
        pos: [e.transform.pos.x, e.transform.pos.y],
        force: [f.force.x, f.force.y],
        affectMpm: f.affectMpm,
        affectXpbd: f.affectXpbd,
        buoyancy: f.buoyancy ?? f.field === "gravity",
        enabled: true,
        objectId: f.objectId ?? 0,
        driveGain: f.driveGain ?? 0,
        driveMaxAccel: f.driveMaxAccel ?? 0,
        // Maska materiałów MPM (1 << MpmType), brak = każdy.
        filterMaterials: f.filterMaterials ?? 0,
      };
    }

    this.physics.zoneCount = ai + hi + fi;
    this.physics.markSimulationDirty();
  }
}
