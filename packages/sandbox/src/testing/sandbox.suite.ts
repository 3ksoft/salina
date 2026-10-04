// Suite sandboxa (loader sceny, benchmarki) dla `bun run test` (Node + Dawn, patrz engine/src/testing/node.ts).
import { registerSuite } from "../../../engine/src/testing/node";
import { BENCHMARK_TESTS } from "./benchmarkCases";
import { CUSTOM_DATA_TESTS } from "./customDataCases";

registerSuite([...CUSTOM_DATA_TESTS, ...BENCHMARK_TESTS]);
