import "./wgsl.d.ts";
import helpers from "./includes/helpers.wgsl?raw";
import constants from "./includes/constants.wgsl?raw";
import xpbdHelpers from "./includes/xpbdHelpers.wgsl?raw";
import codec from "./includes/codec.wgsl?raw";
import schema from "./includes/schema.wgsl?raw";
import sdf from "./includes/sdf.wgsl?raw";
import reactions from "./includes/reactions.wgsl?raw";
import { PHYSICS_PIPELINE_BIND_GROUPS, PHYSICS_PIPELINE_BINDINGS, WGSL_BINDINGS} from "../util/metadata";
import { PHYSICS_BINDINGS } from "../util/buffers";
import path from "node:path";
import { readFileSync } from "node:fs";

const SHADER_PATH = path.join(process.cwd(), "src/shaders/");

const directives = "requires unrestricted_pointer_parameters;\n\n";

// Access mode zgodny z layoutem z buffers.ts (read-only-storage → storage, read) —
// to samo mapowanie co w shaderCodeMap.ts (browser).
const isReadOnlyBinding = (group: number, binding: number): boolean => {
  const entries = (PHYSICS_BINDINGS as Record<string, readonly { binding: number; buffer?: { type?: string } }[]>)[`group${group}`];
  return entries?.find((e) => e.binding === binding)?.buffer?.type === "read-only-storage";
};

const generatedBindings = (endpoint:string) => WGSL_BINDINGS.filter(b => {
  const selected = PHYSICS_PIPELINE_BINDINGS[endpoint as keyof typeof PHYSICS_PIPELINE_BINDINGS]
  if(!selected) {
    throw new Error(`Binding for endpoint ${endpoint} not found`);
  }
  return selected.some(([group, binding]) => group === b.group && binding === b.binding);
}).map(b => {
  const name = b.name === "state" ? "state_raw" : b.name;
  const bindingType = (b.type as string) === "uniform"
    ? "uniform"
    : isReadOnlyBinding(b.group, b.binding) ? "storage, read" : "storage, read_write";
  // Jak w shaderCodeMap.ts: storage-owy widok raw → typowany struct Simulation.
  const object = b.name === "simulation" ? "Simulation" : b.object;
  return `@group(${b.group}) @binding(${b.binding}) var<${bindingType}> ${name}: ${object};`;
}).join("\n") + "\n\n";

export const physicsShaderCode = (endpoint:string) => {
  const shader = readFileSync(path.join(SHADER_PATH, endpoint + ".wgsl"), "utf8");
  if(!shader) {
    throw new Error(`Shader for endpoint ${endpoint} not found`);
  }
  const groups = PHYSICS_PIPELINE_BIND_GROUPS[endpoint] ?? [];
  const selected = PHYSICS_PIPELINE_BINDINGS[endpoint as keyof typeof PHYSICS_PIPELINE_BINDINGS] ?? [];
  const usesSimulationHelpers = selected.some(([group, binding]) => group === 0 && binding < 2);
  const commonHelpers = usesSimulationHelpers ? helpers + reactions : "";
  const xpbdGlobalHelpers = usesSimulationHelpers && selected.some(([group, binding]) => group === 1 && binding === 0) ? xpbdHelpers : "";
  return directives + schema + constants + commonHelpers + xpbdGlobalHelpers + sdf + codec + generatedBindings(endpoint) + shader;
}
  
