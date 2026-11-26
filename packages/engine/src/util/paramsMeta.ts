// Metadane pól SimulationParams do panelu strojenia (F1) w sandboxie.
//
// ŹRÓDŁO PRAWDY dla ZBIORU pól = `SimulationParamsDefaults` w packages/schema/src/schema.ts
// (dokładnie te pola serializuje codec). Dzięki temu KAŻDY nowy param dodany do schematu
// pojawia się w panelu automatycznie — nie trzeba go dopisywać tutaj.
//
// Ten plik dokłada tylko cienki OVERLAY czysto-UI (kategoria, min/max/step, editor:"bool"),
// której goły schemat ("f32"/"u32") nie niesie. Pole bez wpisu w overlayu i tak się renderuje
// (kategoria "Other", typ zgadnięty z nazwy) — brak wpisu = brak polotu UI, nie znikające pole.

import { SimulationParamsDefaults } from "../../../schema/src/schema";

export interface FieldMeta {
  /** Nazwa pola == klucz w SimulationParams. */
  name: string;
  /** Grupa w UI. */
  category?: string;
  /** Typ schematu (f32/u32/...) — steruje wyborem kontrolki w SchemaField. */
  type: string;
  /** Override kontrolki (np. u32 wystawione jako "bool" → checkbox). */
  editor?: string;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  default?: unknown;
}

/** Wpis overlayu: wszystko poza `name` (name bierzemy z klucza schematu). */
type Hint = Omit<FieldMeta, "name">;

const f32 = (category: string, extra: Partial<Hint> = {}): Hint => ({
  category,
  type: "f32",
  ...extra,
});
const u32 = (category: string, extra: Partial<Hint> = {}): Hint => ({
  category,
  type: "u32",
  ...extra,
});
const bool = (category: string): Hint => ({ category, type: "u32", editor: "bool" });

// Pola wewnętrzne / plumbing — nie pokazujemy ich w panelu strojenia.
// mpmAir* ustawia Physics z Physics.air przy każdym uploadzie (sprzężenie z polem powietrza),
// collisionGrid{Origin,Width,Height} — z worldBounds (Physics.collisionGrid).
const HIDDEN = new Set([
  "worldBounds", "isPaused", "phase", "maxParticleRadius", "mpmAirField", "mpmAirChoke", "mpmAirDrag",
  "collisionGridOrigin", "collisionGridWidth", "collisionGridHeight",
]);

// Overlay UI-hintów. Klucz == nazwa pola w SimulationParams.
const HINTS: Record<string, Hint> = {
  // Solver
  substeps: u32("Solver", { min: 1, max: 32, step: 1 }),
  constraintIterations: u32("Solver", { min: 1, max: 32, step: 1 }),
  collisionIterations: u32("Solver", { min: 1, max: 32, step: 1 }),
  dt: f32("Solver", { min: 0.001, max: 0.05, step: 0.001 }),
  globalDamping: f32("Solver", { min: 0, max: 1, step: 0.01 }),
  depenetrationSpeed: f32("Solver", {
    min: 0,
    max: 30,
    step: 0.5,
    description: "Max speed (wu/s) at which a particle is pulled out of another body",
  }),
  collisionGridCellSize: f32("Solver", {
    min: 0.5,
    max: 8,
    step: 0.1,
    description: "XPBD collision grid cell (wu), at least 2 × the particle radius; the grid covers worldBounds",
  }),
  contactFriction: f32("Solver", {
    min: 0,
    max: 2,
    step: 0.05,
    description: "Friction multiplier for XPBD contacts with edges and colliders (0 = frictionless)",
  }),

  // MPM
  mpmDamping: f32("MPM", { min: 0, max: 1, step: 0.01 }),
  mpmGasDamping: f32("MPM", { min: 0, max: 1, step: 0.01 }),
  mpmDrag: f32("MPM", { min: 0, max: 5, step: 0.01 }),
  mpmPorousDrag: f32("MPM", {
    min: 0,
    max: 100,
    step: 0.5,
    description: "Seepage drag between liquid and granular phases in a node (1/s): relative velocity decays as exp(-value·dt). Steady relative flow ≈ g/value; 0 = phases ignore each other",
  }),
  mpmGasJitter: f32("MPM", {
    min: 0,
    max: 10,
    step: 0.1,
    description: "Thermal jitter of gas particles (random velocity kick ∝ √T per substep); scale with world size",
  }),
  mpmAmbientTemp: f32("MPM", {
    min: -100,
    max: 200,
    step: 1,
    description: "Ambient temperature (°C) that MPM relaxes to when ambient cooling is on",
  }),
  mpmAmbientCooling: f32("MPM", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Newton cooling to ambient: rate = value / (density × specific heat) per second; 0 = off (steam never cools on its own)",
  }),
  mpmIsolatedLifetime: f32("MPM", {
    min: 0,
    max: 30,
    step: 0.5,
    description: "Seconds a lone fluid or granular particle (local packing below mpmIsolatedPacking) survives before it is removed; 0 = never",
  }),
  mpmIsolatedPacking: f32("MPM", {
    min: 0,
    max: 1,
    step: 0.01,
    description: "Packing of OTHER MPM particles around a particle (3×3 kernel mass minus its own / cell area · density; one neighbour ≈ 0.015–0.03) below which it counts as isolated",
  }),
  mpmFluidDiffusion: f32("MPM", {
    min: 0,
    max: 2,
    step: 0.01,
    description: "Density-gradient particle shifting for fluids; redistributes samples without adding velocity",
  }),
  jMin: f32("MPM Volume", {
    min: 0.01,
    max: 1,
    step: 0.01,
    description: "Minimum relative volume J; lower values allow stronger compression",
  }),
  jMax: f32("MPM Volume", {
    min: 1,
    max: 5,
    step: 0.01,
    description: "Maximum relative volume J; limits expansion",
  }),
  jRelaxationRate: f32("MPM Volume", {
    min: 0,
    max: 20,
    step: 0.1,
    description: "Gas volume recovery, granular compaction and fluid density-anchor rate (J pulled down to measured grid density when over-packed)",
  }),

  // MPM ↔ XPBD coupling (twardość reakcji cząstka MPM ↔ krawędź mesh XPBD)
  mpmXpbdStiffness: f32("MPM ↔ XPBD", {
    min: 0,
    max: 500,
    step: 1,
    description: "Contact response per unit penetration",
  }),
  mpmXpbdMaxForce: f32("MPM ↔ XPBD", {
    min: 0,
    max: 2000,
    step: 10,
    description: "Safety cap for force transferred from one MPM contact to XPBD",
  }),
  mpmXpbdGasResponse: f32("MPM ↔ XPBD", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Penetration recovery scale for gas contacts",
  }),
  mpmSparseFluid: f32("MPM", {
    min: 0,
    max: 1,
    step: 0.01,
    description: "Packing below which a liquid particle (lone drop) moves ballistically instead of taking grid velocity (fades in from 0.4× this value); stops drops hovering on a pressure cushion above other liquid; 0 = off",
  }),
  mpmFluidJitter: f32("MPM", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Brownian jitter of liquid particles (random velocity kick ∝ √dt per substep); the grid averages it out in bulk, it breaks up clumps and beads on the surface; 0 = off",
  }),
  mpmFluidJitterVertical: f32("MPM", {
    min: 0,
    max: 1,
    step: 0.05,
    description: "Vertical share of the liquid Brownian jitter (1 = random direction, 0 = horizontal only)",
  }),
  mpmDeclumpSpacing: f32("MPM", {
    min: 0,
    max: 1,
    step: 0.05,
    description: "MPM particles closer than this fraction of their rest spacing (√(mass/density)) are pushed apart; the grid cannot see sub-cell clumps and coincident particles never separate on their own; 0 = off",
  }),
  mpmAmbientAir: f32("Reactions", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Oxygen density of open air for combustion without oxygen particles: gas fuel away from liquid and granular, liquid fuel on its surface; flooded or buried fuel does not burn; 0 = oxygen particles only",
  }),
  mpmBurnRate: f32("Reactions", {
    min: 0,
    max: 40,
    step: 0.5,
    description: "Multiplier of methane burn speed and oxygen consumption (chance per step that fuel turns into combustion products); 1 = sandbox default",
  }),
  mpmMethaneSteamMax: f32("Reactions", {
    min: 0.1,
    max: 1,
    step: 0.01,
    description: "Largest share of steam (complete combustion) among methane products with plenty of oxygen; the rest is smoke (co); 0.85 = sandbox default",
  }),
  mpmOilBurnRate: f32("Reactions", {
    min: 0,
    max: 40,
    step: 0.1,
    description: "Multiplier of oil burn speed, separate from methane: a methane blast is fast, a burning oil puddle lasts; 1 = sandbox default",
  }),
  mpmSplinterBurnRate: f32("Reactions", {
    min: 0,
    max: 40,
    step: 0.05,
    description: "Multiplier of splinter (wood shavings) burn speed: burns like oil, from the top of the pile where there is air, but smoulders much longer; 0.15 = sandbox default",
  }),
  mpmSmotherDensity: f32("Reactions", {
    min: 0,
    max: 4,
    step: 0.05,
    description: "Smoke and steam smother fire: ambient air at the fuel fades from half this density of co + steam to none at it (a fire in a closed room dies in its own smoke); 0 = off",
  }),
  mpmBoilHeat: f32("Reactions", {
    min: 0,
    max: 4000,
    step: 10,
    description: "Latent heat of boiling water (kJ/kg, real ~2257): boiling water stays at 100° and turns to steam with chance (T − 100)·cp / this, so water in a fire keeps cooling its surroundings; 0 = instant steam at 100°",
  }),
  mpmQuenchWater: f32("Reactions", {
    min: 0,
    max: 1,
    step: 0.01,
    description: "Wet fuel does not burn: oil, splinter and methane with at least this water density around (3×3 kernel, water alone = 1) get no air and stay at ≤ 100°; 0 = off",
  }),
  mpmDissolveRate: f32("Reactions", {
    min: 0,
    max: 1,
    step: 0.005,
    description: "Salt dissolving per water–grain neighbour pair: water next to grains turns to brine with probability value · (grains around) · dt per step, a grain next to water vanishes mpmBrineGrains times as often, so each brine particle takes mpmBrineGrains grains; brine does not dissolve more; 0 = off",
  }),
  mpmAcidRate: f32("Reactions", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Acid eats debris per acid–grain neighbour pair: a grain (gravel, junk, splinter, crumbs, scrap, salt, gunpowder) next to acid vanishes with probability value · (acid around) · dt per step, acid next to grains turns to brine mpmAcidGrains times less often; 0 = off",
  }),
  mpmAcidGrains: f32("Reactions", {
    min: 1,
    max: 20,
    step: 0.5,
    description: "Grains one acid particle dissolves on average before it is neutralised into brine",
  }),
  mpmBrineGrains: f32("Reactions", {
    min: 1,
    max: 10,
    step: 0.1,
    description: "Salt grains in one brine particle (1 water + value salt = 1 brine): evaporating or boiling brine becomes a grain (size from mpmGrainSpacing) and Physics spawns the other value − 1 next to it; its water vanishes without steam",
  }),
  mpmGrainSpacing: f32("Reactions", {
    min: 0.02,
    max: 0.5,
    step: 0.005,
    description: "Spacing of grains made by shader reactions (brine → salt): mass density · value², radius 1.4 · value; Physics sets it from degradeGrainSpacing on every upload",
  }),
  mpmStickSkin: f32("MPM", {
    min: 0,
    max: 0.5,
    step: 0.01,
    description: "Sticky material (foam) sticks within this distance (wu) beyond the contact radius of a static XPBD edge or a still collider; the grid keeps grains ~1.3 cells off an edge, so the contact radius alone misses them. 0 = only crossing and contact radius",
  }),
  mpmStickNeighbors: f32("MPM", {
    min: 0,
    max: 2,
    step: 0.01,
    description: "Sticky material sticks next to stuck particles when the 3×3-kernel sum of their weights exceeds this (~0.35 = one stuck particle at the same spot); foam grows out from the wall. 0 = any stuck neighbour",
  }),
  mpmStickSpeed: f32("MPM", {
    min: 0,
    max: 10,
    step: 0.1,
    description: "Sticky material sticks only when slower than this (wu/s): a stream splats on the wall before it stops instead of freezing back along its path to the nozzle. 0 = no limit",
  }),
  mpmFluidRadius: f32("Reactions", {
    min: 0,
    max: 0.3,
    step: 0.005,
    description: "Radius given to a grain (splinter, crumbs, scrap, gunpowder) burnt into gas and to steam condensed into water; set it to the fluid particle radius of the game. 0 = keep the radius (a condensed splinter stays grain-sized)",
  }),
  mpmSmokeFade: f32("Reactions", {
    min: 0,
    max: 2,
    step: 0.01,
    description: "Smoke (co) dissipation: a particle vanishes with probability value·dt per step, so fires do not fill the MPM budget; 0 = off",
  }),
  mpmFlameCooling: f32("Reactions", {
    min: 0,
    max: 10000,
    step: 100,
    description: "Radiative cooling of gas hotter than 200°C, in °C/s × ((T/1000 K)⁴ − (0.473)⁴); hot combustion products stop expanding once the flame dies; 0 = off",
  }),
  mpmEdgeSkin: f32("MPM ↔ XPBD", {
    min: 0,
    max: 2,
    step: 0.05,
    description: "Grid contact skin around XPBD boundary edges, in MPM cells beyond the edge radius; 1 = default stand-off (~1 cell), smaller lets fluid rest closer to edges",
  }),
  mpmWallDrag: f32("MPM ↔ XPBD", {
    min: 0,
    max: 60,
    step: 0.5,
    description: "Liquid drag along walls (XPBD edges, colliders): tangential velocity in contact decays as exp(-value·dt), independent of contact pressure; 0 = free slip",
  }),
  mpmXpbdFluidResponse: f32("MPM ↔ XPBD", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Penetration recovery scale for liquid contacts",
  }),
  mpmXpbdSolidResponse: f32("MPM ↔ XPBD", {
    min: 0,
    max: 5,
    step: 0.05,
    description: "Penetration recovery scale for solid and frozen MPM contacts",
  }),

  // Toggles
  enableReactions: bool("Toggles"),
  enableDistanceConstraints: bool("Toggles"),
  enableBendingConstraints: bool("Toggles"),
  enableAreaConstraints: bool("Toggles"),
  enableAnchorConstraints: bool("Toggles"),
};

// Zgadywanie typu dla pól spoza overlayu: enable* → checkbox, reszta → liczba.
const inferHint = (name: string): Hint =>
  name.startsWith("enable")
    ? { category: "Other", type: "u32", editor: "bool" }
    : { category: "Other", type: "f32" };

// Zbiór + kolejność pól bierzemy ze schematu (klucze defaultów). Overlay dokłada polot UI.
export const SimulationParamsMeta: { fields: FieldMeta[] } = {
  fields: Object.keys(SimulationParamsDefaults)
    .filter((name) => !HIDDEN.has(name))
    .map((name) => ({ name, ...(HINTS[name] ?? inferHint(name)) })),
};
