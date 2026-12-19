import * as S from "../util";

/** Nazwa materiału MPM po numerze (MpmBurn.material) — dekoder enumu z kodeka. */
export const MPM_TYPE_BY_ID: S.MpmType[] = Array.from({ length: S.SIMULATION_MATERIALS_LEN }, (_, v) =>
  S.deserializeMpmType(new DataView(Uint8Array.of(v).buffer), 0),
);
/** Nazwa materiału XPBD po numerze (FaceDeath.material). */
export const SOLID_TYPE_BY_ID: S.SolidType[] = Array.from({ length: S.SIMULATION_XPBD_MATERIALS_LEN }, (_, v) =>
  S.deserializeSolidType(new DataView(Uint8Array.of(v).buffer), 0),
);
/** Wysyp cząstki (ENGINE.PARTICLE_SPILL_SHIFT): MPM, którym sypie zamiast gruzu swojego materiału, albo undefined. */
export function particleSpill(flags: number): S.MpmType | undefined {
  const v = (flags & S.ENGINE.PARTICLE_SPILL_MASK) >>> S.ENGINE.PARTICLE_SPILL_SHIFT;
  return v > 0 ? MPM_TYPE_BY_ID[v - 1] : undefined;
}

/** Flagi cząstki z sondą kontaktu w kanale `channel` (1..127, Physics.reserveContactGroups; 0 — bez sondy):
 * kontakt cząstki liczy się do raportu jej grupy i do raportu kanału (ENGINE.PARTICLE_CONTACT_SHIFT). */
export function withContactChannel(flags: number, channel: number): number {
  if (!Number.isInteger(channel) || channel < 0 || channel > 127) throw new Error(`withContactChannel: kanał ${channel} poza 0..127`);
  return ((flags & ~S.ENGINE.PARTICLE_CONTACT_MASK) | (channel << S.ENGINE.PARTICLE_CONTACT_SHIFT)) >>> 0;
}

/** Flagi cząstki z wysypem `spill` (undefined — gruz wg materiału, Physics.fractureMaterials). */
export function withParticleSpill(flags: number, spill: S.MpmType | undefined): number {
  let v = 0;
  if (spill) {
    const view = new DataView(new ArrayBuffer(1));
    S.serializeMpmType(spill, view, 0);
    v = view.getUint8(0) + 1;
  }
  return ((flags & ~S.ENGINE.PARTICLE_SPILL_MASK) | (v << S.ENGINE.PARTICLE_SPILL_SHIFT)) >>> 0;
}

export const emptyCollider = (): S.Collider => ({
  shape: "box",
  size: [0, 0, 0, 0],
  pos: [0, 0],
  rotation: 0,
  enabled: false,
  oneWay: false,
  passMpm: false,
  passMask: 0,
  passXpbd: false,
  attachA: 0,
  attachB: 0,
  friction: 0.5,
  surfaceSpeed: 0,
  onlyGroup: 0,
});

/** Port pola powietrza bez działania (domyślne pól jak w schemacie). */
export const emptyAirPort = (): S.AirPort => ({ fixed: false, pressure: 0, source: 0, maxPressure: 20, pair: 0 });

export const emptyTransfer = (): S.Transfer => ({
  shape: "box",
  size: [0, 0, 0, 0],
  pos: [0, 0],
  rotation: 0,
  enabled: false,
  outlet: [0, 0],
  outletRadius: 0,
  outletVel: [0, 0],
  filterMaterials: 0,
  rate: 0,
  maxPacking: 0,
  tally: 0,
});

/** Bajt params.focusFrozen w serializacji Simulation. Codec nie wystawia offsetów pól, więc
 * szukamy go sondą: serializujemy domyślną symulację z charakterystyczną wartością w tym polu. */
export function focusFrozenOffset(): number {
  const probe = 0x5eedf0c5;
  const sim = createDefaultSimulation();
  sim.params.focusFrozen = probe;
  const view = new DataView(new ArrayBuffer(S.SIZEOF_Simulation));
  S.serializeSimulation(sim, view, 0);
  for (let o = 0; o + 4 <= view.byteLength; o += 4) if (view.getUint32(o, true) === probe) return o;
  throw new Error("Physics: params.focusFrozen not found in Simulation layout");
}

export const createDefaultSimulation = (): S.Simulation => {
  const emptyArray = (length: number): (typeof S.none)[] => Array(length).fill({ kind: "none" });

  const mpmMaterials = { ...S.DEFAULT_FLUID_MATERIALS, ...S.DEFAULT_GAS_MATERIALS };

  // Kopie: parametry i materiały zmienia się w biegu (gra, sandbox, testy), a bez kopii zmiana
  // nadpisywała po cichu domyślne (wspólne obiekty) — kolejny świat startował z cudzymi.
  return S.Simulation.assert({
    absorbers: emptyArray(S.SIMULATION_ABSORBERS_LEN),
    heaters: emptyArray(S.SIMULATION_HEATERS_LEN),
    forces: emptyArray(S.SIMULATION_FORCES_LEN),
    colliders: Array.from({ length: S.SIMULATION_COLLIDERS_LEN }, emptyCollider),
    colliderCount: 0,
    transfers: Array.from({ length: S.SIMULATION_TRANSFERS_LEN }, emptyTransfer),
    transferCount: 0,
    params: { ...S.SimulationParamsDefaults, worldBounds: [...S.SimulationParamsDefaults.worldBounds] },
    materials: MPM_TYPE_BY_ID.map((name) => ({ ...mpmMaterials[name] })),
    xpbd_materials: SOLID_TYPE_BY_ID.map((name) => ({ ...S.DEFAULT_SOLID_MATERIALS[name] })),
    xpbd_particles: 0,
  });
};
