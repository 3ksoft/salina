import "./wgsl.d.ts";
// Assembly shadera renderującego. Struktury (Particle/Constraint/MpmParticle/
// XpbdMaterial/MeshTriangle) i funkcje unpack_* bierzemy z auto-generowanych include'ów
// silnika (jedno źródło prawdy — schema), a samą logikę renderu z lokalnego render.wgsl.
import codec from "../../../engine/src/shaders/includes/codec.wgsl?raw";
import schema from "../../../engine/src/shaders/includes/schema.wgsl?raw";
import render from "./render.wgsl?raw";

const directives = "requires unrestricted_pointer_parameters;\n\n";

export const renderer = directives + schema + codec + render;
