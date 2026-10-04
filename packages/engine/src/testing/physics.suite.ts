// Suite silnika dla `bun run test` (Node + Dawn, patrz node.ts).
import { ALL_TESTS } from "./cases";
import { registerSuite } from "./node";

registerSuite(ALL_TESTS);
