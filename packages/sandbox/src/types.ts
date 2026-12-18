import type { MpmType, SdfShape } from "../../engine/src/util";

// Kanoniczny model ECS sandboxa (miniplex). Encje są zagnieżdżone: `transform` + komponent
// per rodzaj strefy. Systemy odpytują `world.with("transform", "<komponent>")`, loader
// tworzy encje w tym samym kształcie. NIE mylić z GameObject silnika (payload GPU) — te
// encje to reprezentacja CPU/authoring, ZoneSystem tłumaczy je na GameObject.

export type Vec2 = { x: number; y: number };

export type Transform = {
  pos: Vec2;
  rotation?: number;
};

/** Kształt SDF strefy. Inferowany z typu
 * narysowanego elementu (rect→box, ellipse→circle/ellipse, diamond→rhombus), NIE z dropdowna.
 * `size` = półwymiary [x, y, (corner), 0] w world; circle używa size.x. */
export type ZoneSdf = {
  shape: SdfShape;
  size: [number, number, number, number];
  rotation: number;
};

export type AbsorberComp = ZoneSdf & {
  enabled: boolean;
  /** Tylko MPM tych materiałów: maska bitów 1 << MpmType; brak/0 = każdy. */
  filterMaterials?: number;
  /** Licznik skasowanych cząstek, po materiale (1..ENGINE.ABSORB_TALLIES), do odczytu AbsorbSensorem;
   * 0/brak = nie liczy. */
  tally?: number;
};

export type HeaterComp = ZoneSdf & {
  enabled: boolean;
  targetTemp: number;
  power: number;
  affectMpm: boolean;
  affectXpbd: boolean;
};

/** Pole siłowe. `field` idzie 1:1 do GameObject Force; semantykę rozróżnia GPU (applyForceField). */
export type ForceComp = ZoneSdf & {
  enabled: boolean;
  field: "cone" | "drive" | "force" | "gravity" | "radial" | "spin" | "vortex";
  /** Dla field="drive" prędkość DOCELOWA (wu/s), dla "spin" docelowa prędkość kątowa w x (rad/s,
   * + = przeciwnie do zegara; tylko z objectId), dla pozostałych przyspieszenie. */
  force: Vec2;
  affectMpm: boolean;
  affectXpbd: boolean;
  /** Odwraca kierunek siły wg gęstości (gaz lżejszy od tła unosi się). Zwykle dla field="gravity". */
  buoyancy?: boolean;
  /** Tylko cząstki tego obiektu XPBD (0/brak = wszystkie; MPM wtedy pomijany). */
  objectId?: number;
  /** field="drive": tempo dążenia do prędkości docelowej (1/s) i limit przyspieszenia (0 = brak). */
  driveGain?: number;
  driveMaxAccel?: number;
  /** Tylko MPM tych materiałów: maska bitów 1 << MpmType; brak/0 = każdy. */
  filterMaterials?: number;
  /** Rwanie brył (0..2): obniża próg wydłużenia o tear·fade, z fade od 1 w środku do 0 przy brzegu.
   * Gdy tear·fade ≥ 1, łamliwy więz pęka bez wydłużenia. */
  tear?: number;
};

export type EmitterComp = {
  enabled: boolean;
  rate: number;
  /** Promień okręgu emisji (rozrzut dyszy). */
  radius: number;
  /** Promień pojedynczej emitowanej cząstki MPM; steruje też jej masą (density·r²). */
  particleRadius: number;
  velocity?: Vec2;
  material: MpmType;
  temp?: number;
};

// Harmonogram enable/disable per klatka (jednorazowe progi; -1 = off). SchedulerSystem
// przełącza `enabled` celu gdy frameCount osiągnie próg.
export type ScheduleComp = {
  enableOnFrame: number;
  disableOnFrame: number;
};

export type Entity = {
  transform?: Transform;
  absorber?: AbsorberComp;
  heater?: HeaterComp;
  force?: ForceComp;
  emitter?: EmitterComp;
  schedule?: ScheduleComp;
};
