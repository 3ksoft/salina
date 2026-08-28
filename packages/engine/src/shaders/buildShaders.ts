import { PHYSICS_PIPELINE_BIND_GROUPS as BGS, PHYSICS_PIPELINE_BIND_GROUPS, WGSL_BINDINGS } from "../util/metadata";
import path from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { physicsShaderCode } from "./physics";


const GENERATED_PATH = path.join(process.cwd(), "dist/shaders/");

if(!existsSync(GENERATED_PATH))
  mkdirSync(GENERATED_PATH)
for(const endpoint of Object.keys(PHYSICS_PIPELINE_BIND_GROUPS)) {
  console.log(`Building shader for ${endpoint}...`);
  const code = physicsShaderCode(endpoint);
  const filename = endpoint + ".wgsl";
  const filepath = path.join(GENERATED_PATH, filename);
  console.log(`Writing ${filename}...`);
   
  writeFileSync(filepath, code);
}