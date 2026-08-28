// Browserowa mapa kodu shaderów (endpoint → pełny WGSL) budowana przez Vite `?raw`.
// Źródło prawdy dla konsumentów w przeglądarce (sandbox, test-app) — headless/nix używa
// `physics.ts` (readFileSync). Przekazywane do `Physics.init(device, shaderCodeMap)`.
import "./wgsl.d.ts";
import applyMeshDeltasRaw from "./applyMeshDeltas.wgsl?raw";
import applyZonesMpmRaw from "./applyZonesMpm.wgsl?raw";
import applyZonesXpbdRaw from "./applyZonesXpbd.wgsl?raw";
import buildConstraintGridRaw from "./buildConstraintGrid.wgsl?raw";
import buildMeshTopologyRaw from "./buildMeshTopology.wgsl?raw";
import attachMeshTopologyConstraintsRaw from "./attachMeshTopologyConstraints.wgsl?raw";
import buildGridSnapRaw from "./buildGridSnap.wgsl?raw";
import scanGridSnapRaw from "./scanGridSnap.wgsl?raw";
import scatterGridSnapRaw from "./scatterGridSnap.wgsl?raw";
import finalizeGridSnapRadixRaw from "./finalizeGridSnapRadix.wgsl?raw";
import clearConstraintGridRaw from "./clearConstraintGrid.wgsl?raw";
import finalizeConstraintGridRaw from "./finalizeConstraintGrid.wgsl?raw";
import clearGridRaw from "./clearGrid.wgsl?raw";
import clearMeshDeltasRaw from "./clearMeshDeltas.wgsl?raw";
import clearStructuralDegreeRaw from "./clearStructuralDegree.wgsl?raw";
import constantsRaw from "./includes/constants.wgsl?raw";
import codecRaw from "./includes/codec.wgsl?raw";
import helpersRaw from "./includes/helpers.wgsl?raw";
import xpbdHelpersRaw from "./includes/xpbdHelpers.wgsl?raw";
import reactionsRaw from "./includes/reactions.wgsl?raw";
import schemaRaw from "./includes/schema.wgsl?raw";
import sdfRaw from "./includes/sdf.wgsl?raw";
import integrateRaw from "./integrate.wgsl?raw";
import initFaceComponentsRaw from "./initFaceComponents.wgsl?raw";
import initVertexSplitRaw from "./initVertexSplit.wgsl?raw";
import findPrimaryFaceComponentsRaw from "./findPrimaryFaceComponents.wgsl?raw";
import claimVertexSplitsRaw from "./claimVertexSplits.wgsl?raw";
import planVertexSplitRaw from "./planVertexSplit.wgsl?raw";
import rewriteSplitConstraintsRaw from "./rewriteSplitConstraints.wgsl?raw";
import applyVertexSplitRaw from "./applyVertexSplit.wgsl?raw";
import mpmClearGridRaw from "./mpmClearGrid.wgsl?raw";
import buildMpmSortKeysRaw from "./buildMpmSortKeys.wgsl?raw";
import finalizeMpmSortRangesRaw from "./finalizeMpmSortRanges.wgsl?raw";
import compactMpmActiveCellsRaw from "./compactMpmActiveCells.wgsl?raw";
import mpmEraseRaw from "./mpmErase.wgsl?raw";
import mpmG2pRaw from "./mpmG2p.wgsl?raw";
import mpmGridSolveRaw from "./mpmGridSolve.wgsl?raw";
import mpmP2gRaw from "./mpmP2g.wgsl?raw";
import markDeadFacesRaw from "./markDeadFaces.wgsl?raw";
import processQueriesMpmRaw from "./processQueriesMpm.wgsl?raw";
import processQueriesXpbdRaw from "./processQueriesXpbd.wgsl?raw";
import peelDanglingMeshConstraintsRaw from "./peelDanglingMeshConstraints.wgsl?raw";
import solveConstraintsRaw from "./solveConstraints.wgsl?raw";
import countConstraintRefsRaw from "./countConstraintRefs.wgsl?raw";
import solveMeshCollisionsRaw from "./solveMeshCollisions.wgsl?raw";
import solveMpmXpbdCollisionsRaw from "./solveMpmXpbdCollisions.wgsl?raw";
import solveXpbdHeatConductionRaw from "./solveXpbdHeatConduction.wgsl?raw";
import updateMeshBoundariesRaw from "./updateMeshBoundaries.wgsl?raw";
import unionFaceComponentsRaw from "./unionFaceComponents.wgsl?raw";
import compressFaceComponentsRaw from "./compressFaceComponents.wgsl?raw";
import snapshotStructuralDegreeRaw from "./snapshotStructuralDegree.wgsl?raw";
import radixSortRaw from "./radixSort.wgsl?raw";
import { PHYSICS_PIPELINE_BIND_GROUPS, PHYSICS_PIPELINE_BINDINGS, WGSL_BINDINGS } from "../util/metadata";
import { PHYSICS_BINDINGS } from "../util/buffers";

const directives = "requires unrestricted_pointer_parameters;\n\n";

// Access mode musi zgadzać się z layoutem z buffers.ts (read-only-storage → storage, read),
// bo WGSL_BINDINGS.type nie rozróżnia storage-read od storage-write (oba to "storage").
const isReadOnlyBinding = (group: number, binding: number): boolean => {
  const entries = (PHYSICS_BINDINGS as Record<string, readonly { binding: number; buffer?: { type?: string } }[]>)[`group${group}`];
  return entries?.find((e) => e.binding === binding)?.buffer?.type === "read-only-storage";
};

const generatedBindings = (endpoint: string) => {
  const selected = PHYSICS_PIPELINE_BINDINGS[endpoint as keyof typeof PHYSICS_PIPELINE_BINDINGS];
  if (!selected) throw new Error(`Bindings for endpoint ${endpoint} not found`);
  return WGSL_BINDINGS.filter((b) => selected.some(([group, binding]) => group === b.group && binding === b.binding)).map((b) => {
    const name = b.name === "state" ? "state_raw" : b.name;
    const bindingType = (b.type as string) === "uniform"
      ? "uniform"
      : isReadOnlyBinding(b.group, b.binding) ? "storage, read" : "storage, read_write";
    // Exporter dla storage podaje surowy widok (array<u32,N>), ale shadery czytają
    // simulation.params.* — deklarujemy typowany struct (layout packed == struct, jak
    // robi to render.wgsl na tym samym buforze).
    const object = b.name === "simulation" ? "Simulation" : b.object;
    return `@group(${b.group}) @binding(${b.binding}) var<${bindingType}> ${name}: ${object};`;
  }).join("\n") + "\n\n";
};

const compileShader = (endpoint: string, shaderBody: string) => {
  const groups = PHYSICS_PIPELINE_BIND_GROUPS[endpoint] ?? [];
  const selected = PHYSICS_PIPELINE_BINDINGS[endpoint as keyof typeof PHYSICS_PIPELINE_BINDINGS] ?? [];
  const usesSimulationHelpers = selected.some(([group, binding]) => group === 0 && binding < 2);
  const commonHelpers = usesSimulationHelpers ? helpersRaw + reactionsRaw : "";
  const xpbdHelpers = usesSimulationHelpers && selected.some(([group, binding]) => group === 1 && binding === 0) ? xpbdHelpersRaw : "";
  return directives + schemaRaw + constantsRaw + commonHelpers + xpbdHelpers + sdfRaw + codecRaw + generatedBindings(endpoint) + shaderBody;
};

export const shaderCodeMap: Record<string, string> = {
  integrate: compileShader("integrate", integrateRaw),
  solveConstraints: compileShader("solveConstraints", solveConstraintsRaw),
  countConstraintRefs: compileShader("countConstraintRefs", countConstraintRefsRaw),
  applyZonesXpbd: compileShader("applyZonesXpbd", applyZonesXpbdRaw),
  solveMpmXpbdCollisions: compileShader("solveMpmXpbdCollisions", solveMpmXpbdCollisionsRaw),
  solveXpbdHeatConduction: compileShader("solveXpbdHeatConduction", solveXpbdHeatConductionRaw),
  mpmErase: compileShader("mpmErase", mpmEraseRaw),
  mpmClearGrid: compileShader("mpmClearGrid", mpmClearGridRaw),
  buildMpmSortKeys: compileShader("buildMpmSortKeys", buildMpmSortKeysRaw),
  finalizeMpmSortRanges: compileShader("finalizeMpmSortRanges", finalizeMpmSortRangesRaw),
  compactMpmActiveCells: compileShader("compactMpmActiveCells", compactMpmActiveCellsRaw),
  mpmP2g: compileShader("mpmP2g", mpmP2gRaw),
  mpmGridSolve: compileShader("mpmGridSolve", mpmGridSolveRaw),
  mpmG2p: compileShader("mpmG2p", mpmG2pRaw),
  applyZonesMpm: compileShader("applyZonesMpm", applyZonesMpmRaw),
  processQueriesMpm: compileShader("processQueriesMpm", processQueriesMpmRaw),
  processQueriesXpbd: compileShader("processQueriesXpbd", processQueriesXpbdRaw),
  clearGrid: compileShader("clearGrid", clearGridRaw),
  buildGridSnap: compileShader("buildGridSnap", buildGridSnapRaw),
  scanGridSnap: compileShader("scanGridSnap", scanGridSnapRaw),
  scatterGridSnap: compileShader("scatterGridSnap", scatterGridSnapRaw),
  finalizeGridSnapRadix: compileShader("finalizeGridSnapRadix", finalizeGridSnapRadixRaw),
  solveMeshCollisions: compileShader("solveMeshCollisions", solveMeshCollisionsRaw),
  clearMeshDeltas: compileShader("clearMeshDeltas", clearMeshDeltasRaw),
  applyMeshDeltas: compileShader("applyMeshDeltas", applyMeshDeltasRaw),
  clearConstraintGrid: compileShader("clearConstraintGrid", clearConstraintGridRaw),
  buildConstraintGrid: compileShader("buildConstraintGrid", buildConstraintGridRaw),
  finalizeConstraintGrid: compileShader("finalizeConstraintGrid", finalizeConstraintGridRaw),
  buildMeshTopology: compileShader("buildMeshTopology", buildMeshTopologyRaw),
  attachMeshTopologyConstraints: compileShader("attachMeshTopologyConstraints", attachMeshTopologyConstraintsRaw),
  updateMeshBoundaries: compileShader("updateMeshBoundaries", updateMeshBoundariesRaw),
  markDeadFaces: compileShader("markDeadFaces", markDeadFacesRaw),
  initFaceComponents: compileShader("initFaceComponents", initFaceComponentsRaw),
  unionFaceComponents: compileShader("unionFaceComponents", unionFaceComponentsRaw),
  compressFaceComponents: compileShader("compressFaceComponents", compressFaceComponentsRaw),
  initVertexSplit: compileShader("initVertexSplit", initVertexSplitRaw),
  findPrimaryFaceComponents: compileShader("findPrimaryFaceComponents", findPrimaryFaceComponentsRaw),
  claimVertexSplits: compileShader("claimVertexSplits", claimVertexSplitsRaw),
  planVertexSplit: compileShader("planVertexSplit", planVertexSplitRaw),
  rewriteSplitConstraints: compileShader("rewriteSplitConstraints", rewriteSplitConstraintsRaw),
  applyVertexSplit: compileShader("applyVertexSplit", applyVertexSplitRaw),
  clearStructuralDegree: compileShader("clearStructuralDegree", clearStructuralDegreeRaw),
  snapshotStructuralDegree: compileShader("snapshotStructuralDegree", snapshotStructuralDegreeRaw),
  peelDanglingMeshConstraints: compileShader("peelDanglingMeshConstraints", peelDanglingMeshConstraintsRaw),
  radixSort: radixSortRaw,
};
