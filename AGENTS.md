# salina — notatki dla agentów

Fizyka 2D na GPU (XPBD: bryły, liny, więzy; MPM: sypkie, ciecze; gaz/powietrze), renderer,
edytor sandbox i kit wejścia/UI dla gier. Zmiany i migracje dla gier: `CHANGELOG.md`.

## Miejsce w łańcuchu

```text
schema-pop ──► sandblaster (@sandblaster/core, jako dist/) ──► salina ──► gry, pirapitinga/web
```

- **Gry importują tylko publiczne API**: `@salina/runtime` (`packages/runtime/index.ts`) i
  `@salina/kit` (`packages/kit/index.ts`). Gry mają w vite alias `@salina` → `packages/` (źródła),
  więc zmiana działa w nich od razu. Konsumenci: bosho-rush, bosho-trash, mniam, powidok,
  redecathlon, theminer, zyzio (`~/Projects/games/*`), oraz `pirapitinga/packages/web`.
- Zmiana albo usunięcie czegoś z `runtime/index.ts` lub `kit/index.ts` wymaga wpisu w
  `CHANGELOG.md` (z migracją dla gier) i podbicia wersji. Zmiana zachowania fizyki, którą gra
  musi uwzględnić, też.
- Nazwy `@sandblaster/engine`, `/renderer`, `/sandbox`… w `package.json` są wewnętrzne.
  Dla gier istnieje tylko `@salina/*`.
- `@sandblaster/core` przychodzi jako zbudowany `dist/`. Gdy poprawka w sandblasterze „nie działa”,
  zrób najpierw `bun run build` w `~/Projects/sandblaster`.

## Artefakty WGSL (ważne)

Fizyka i renderer nie linkują shaderów w runtime. Ładują `engine/src/physics.artifact.generated.ts`
i `renderer/src/render.artifact.generated.ts` przez `Sandblaster.fromArtifact()`.
**Po zmianie `.wgsl`, `engine/src/definition.ts`, layoutu albo sandblastera uruchom `bun run build`**
(schema + artefakty), inaczej gra liczy starymi shaderami. Raporty artefaktów:
`engine/dist/physics.report.html`, `renderer/dist/render.report.html`.

## Pakiety

| pakiet | rola |
|---|---|
| `engine` | solver fizyki: `src/physics/`, shadery `src/shaders/*.wgsl`, definicja `src/definition.ts` |
| `renderer` | renderer WebGPU (renderables, kamera, warstwy) |
| `runtime` | publiczne API dla gier (na razie reeksporty z sandboxa, silnika i renderera) |
| `kit` | wejście (pady, klawiatura, rebind), ikony przycisków, ekrany UI; bez fizyki |
| `sandbox` | edytor scen (Vue) + `AppEngine`, ECS, systemy, loadery, czyli runtime gry |
| `schema` | schemat danych fizyki (codegen) |
| `toy` | zabawka/gra testowa na salinie |

## Komendy (z roota)

```sh
bun run test [fragment…]     # testy fizyki bez przeglądarki: Node + Dawn, prawdziwe GPU
bun run test --suite engine  # jedna suite (engine | sandbox | bench)
bun run check                # ABI + walidacja shaderów engine i renderera
bun run typecheck
bun run build                # schema + artefakty WGSL
bun run dev                  # sandbox (edytor) w vite
```

Testy mają numery (np. 10.17, 5.39), CHANGELOG się do nich odwołuje. Solver z env:
`SALINA_ITERATIONS`, `SALINA_JACOBI_GAMMA`… (`engine/src/testing/solverEnv.ts`).

## Podgląd obrazu

`AppEngine` wystawia `window.engine` (`isPaused`, `stepOnce()`, `alive`); renderer rysuje
co rAF także w pauzie. Zrzuty i sekwencje klatek w headless robi
`bun ~/Projects/sandblaster/tools/frames.ts` (przewodnik: `sandblaster/docs/headless.md`). Starsze
`sandbox/scripts/shot.ts` i `canvas-shot.ts` wymagają okna (playwright, headed).
