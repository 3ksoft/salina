# TODO

## Firefox: naga przyjmuje już shadery, nie sprawdzono w przeglądarce

Firefox liczy WebGPU na wgpu, czyli kompiluje WGSL nagą. Naga (29.0.1, gfx-rs/wgpu#5158) odrzuca funkcje
z parametrem `ptr<storage, atomic<u32>, read_write>`. Takie były helpery stałego przecinka w
`engine/src/shaders/includes/helpers.wgsl`, a linker wkleja ten plik do każdego programu, więc padała ponad
połowa fizyki. Od 2026-12-21 helpery działają na wartościach, a pola siatki MPM sumują się w stałym przecinku
(przy okazji krok MPM jest deterministyczny, CHANGELOG). `bun run check` pod `nix develop` przepuszcza każdy
program przez nagę: fizyka 61/61, renderer 17/17.

Zostało:

- uruchomić sandbox albo grę w Firefoksie: walidacja nagi to nie wszystko (limity urządzenia, formaty tekstur,
  `timestamp-query`, zachowanie atomików na innym backendzie);
- nowy helper ze wskaźnikiem `ptr<storage>` w parametrze znowu zepsuje Firefoksa; wyłapie go `bun run check`
  pod `nix develop` (bez nagi w PATH check sprawdza tylko Dawn i to wypisuje) oraz `build:godot`, który
  kompiluje wszystko nagą.

## Godot: zones rozjeżdża się z TS po ~10 krokach

Godot kompiluje wszystkie programy nagą i glslangiem (Tint wyleciał z buildu i z flake'a). Dwa przebiegi TS
dają te same bity, więc różnica C# ↔ TS to zaokrąglenia kompilatorów: Dawn (Tint) i naga z glslang inaczej
skracają niektóre wyrażenia (FMA). W ParityTest `water` jest bit w bit przez 60 kroków (`J` różni się
o 1.2e-7 na 60. kroku), a `zones` przez 10. Progi wrzenia i spalania wzmacniają różnicę i wybierają inne
cząstki, więc dalej porównuje się statystyki (`mpmTolerance` w `godot/parity/dump.suite.ts`). Do zbadania,
jeśli kiedyś będzie potrzebny dłuższy bit w bit: który kernel (najpewniej `mpmG2p`, reakcje) i czy da się
wymusić ten sam kształt wyrażeń w WGSL.
