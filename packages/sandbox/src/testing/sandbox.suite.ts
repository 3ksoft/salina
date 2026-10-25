// Suite sandboxa (loader sceny, benchmarki, renderer) dla `bun run test` (Node + Dawn, patrz engine/src/testing/node.ts).
import { registerSuite } from "../../../engine/src/testing/node";
import { BENCHMARK_TESTS } from "./benchmarkCases";
import { CUSTOM_DATA_TESTS } from "./customDataCases";
import { RENDERER_TESTS } from "./rendererCases";

registerSuite([...CUSTOM_DATA_TESTS, ...BENCHMARK_TESTS, ...RENDERER_TESTS]);
