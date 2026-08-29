import { physicsArtifact } from "../src/physics.artifact.generated";
import { runShaderCheck } from "./shaderCheck";

await runShaderCheck(physicsArtifact, import.meta.path);
