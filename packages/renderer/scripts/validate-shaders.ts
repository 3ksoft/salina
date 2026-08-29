import { runShaderCheck } from "../../engine/scripts/shaderCheck";
import { renderArtifact } from "../src/render.artifact.generated";

await runShaderCheck(renderArtifact, import.meta.path);
