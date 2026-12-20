# TODO

## Shadery fizyki nie przechodzą przez nagę (Firefox)

Firefox liczy WebGPU na wgpu, czyli kompiluje WGSL nagą. Naga (sprawdzone na 29.0.1, gfx-rs/wgpu#5158) odrzuca
funkcje z parametrem `ptr<storage, atomic<u32>, read_write>`, także z `requires unrestricted_pointer_parameters;`.
Chrome i Dawn (Tint) je przyjmują.

Takie są 4 helpery w `engine/src/shaders/includes/helpers.wgsl`: `atomicAddF32`, `atomicAddFixedClamped`,
`atomicAddGridFixed`, `loadGridFixed`. Naga waliduje cały moduł, a linker wkleja `helpers.wgsl` w całości, więc
odrzuca też programy, które tych helperów nie wołają.

Stan na 2026-12-20 (`naga plik.wgsl` na programach z artefaktów):

- fizyka: 31 z 61 programów nie przechodzi, czyli w Firefoksie fizyka nie wystartuje;
- helpery wołają tylko te programy (liczba wywołań): `mpmP2g` 37, `mpmGridSolve` 8, `mpmG2p` 5,
  `solveMpmXpbdCollisions` 2, `prepareTransfers` 1; reszta pada na samej definicji;
- renderer: 17 z 17 przechodzi.

Możliwe drogi:

- linker sandblastera wycina nieużywane funkcje; wtedy zostaje 5 programów MPM;
- helpery bez wskaźników: wkleić je w miejscach wywołań albo dać linkerowi wbudowywanie (makro);
- `bun run check` waliduje też nagą, żeby to nie wróciło.

Godot (`packages/godot/build-shaders.ts`) kompiluje te 5 programów Tintem (CLI `tint/7213` z
eliemichel/dawn-prebuilt, pakiet `tint` we `flake.nix`), a resztę dalej nagą i glslangiem.

## Tint w Godocie rozjeżdża się z Dawnem

Wszystkie programy z Tinta 7213 dawały w ParityTest pozycje różne od TS o ~1e-5 po 10 krokach (`built`: 1e-2 po
60), a szyba w PolygonDemo pękała na 148 więzach zamiast 147. Naga z glslangiem daje pozycje i `damage` bit w bit,
więc Tint został tylko tam, gdzie naga nie umie. Do sprawdzenia przy MPM (te kernele idą przez Tinta), zanim uznamy
różnicę w parity MPM za błąd hosta:

- inna wersja Tinta niż ta w Dawnie z paczki `webgpu` (testy);
- inne opcje writera SPIR-V w Dawnie (robustness, polyfille, inicjalizacja pamięci workgroup);
- można zlinkować własne CLI z `libtint_*.a` z oficjalnego wydania google/dawn tej samej wersji co testy.

Stan MPM (2026-12-20): `water` jest bit w bit przez 30 kroków, `zones` (ciepło, reakcje) przez 10. Różnica
w `J` (~1e-7) jest od pierwszych kroków, więc to zaokrąglenia Tinta, nie host. Ciepło i tak sumuje się atomikami
f32, więc dwa przebiegi TS też rozjeżdżają się po ~60 krokach.

Godot przy ładowaniu kerneli z Tinta wypisuje „OpArrayLength is not supported yet” (5 razy). To transformacja
robustness Tinta: przycina indeksy tablic storage do ich długości, jak Dawn w TS. Kernele działają (parity
przechodzi), komunikat pochodzi z refleksji SPIR-V w Godocie. `tint --disable-robustness` usunąłby go, ale wtedy
kernele różniłyby się od tych w Dawnie bardziej niż teraz.
