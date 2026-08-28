import { defineGui } from "@schema-pop/schema";
import { tools } from "./tools";

// Overlay GUI dla typów z ./tools.ts — sidecar zamiast generyków w defach.
// Klucze ("Typ.pole") są typowane względem modułu: literówka = błąd kompilacji.
// Konsument (panel edytora) merguje to w drzewo Field przez mergeGuiOverlay.
export const toolsGui = defineGui(tools, {
  ParticlePen: { label: "Particle Pen" },
  "ParticlePen.material": { label: "materiał" },
  "ParticlePen.radius": { label: "radius" },
  "ParticlePen.spacing": { label: "spacing (stemplowanie)" },
  "ParticlePen.isStatic": { label: "statyczna" },
  World: { label: "Świat" },
  "World.gravity": { label: "g" },
});
