// Słownik lokacji shader-IO dla renderera.
//
// `@location(n)` nie jest typem tylko dekoracją typu, więc nie może mieszkać w słowniku
// wgsl schema-pop — sandblaster generuje takie aliasy do wstawienia we WŁASNY scope
// aplikacji. Muszą siedzieć w `$`, a nie w osobnym scope zbudowanym przez
// `scope({ ...$.export() })`: przepakowanie scope'a gubi tożsamość zagnieżdżonych typów
// i `Simulation` przestaje rozwiązywać `MpmMaterial`/`SimulationParams` po nazwie —
// analizator wkleja je wtedy inline i shader nie ma czego zadeklarować.
//
// Codegen (cli.ts) je pomija: to nie są typy danych, tylko dekoracje interfejsu shadera.
import { location } from "@sandblaster/core";

const IO_TYPES = ["vec2f", "vec3f", "vec4f", "vec4u", "u32", "f32"] as const;
const IO_INDICES = [0, 1, 2, 3, 4, 5, 6, 7] as const;

/** `l<i>_<typ>` — zwykły varying, `f<i>_<typ>` — z `@interpolate(flat)`. */
export const SHADER_IO: Record<string, unknown> = {};
for (const type of IO_TYPES) {
  for (const index of IO_INDICES) {
    SHADER_IO[`l${index}_${type}`] = location(index, type);
    // WGSL odrzuca interpolowany u32, więc varying niosący materiał, tag albo flagę
    // MUSI być flat.
    SHADER_IO[`f${index}_${type}`] = location(index, type, { interpolate: "flat" });
  }
}

export const isShaderIoName = (name: string): boolean => /^[lf]\d+_/.test(name);
