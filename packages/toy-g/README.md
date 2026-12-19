# Salina w Godocie

Otwórz `PolygonDemo.tscn`, wybierz `Solid`, zmień obrys narzędziami Polygon2D i uruchom scenę klawiszem F6. W Inspectorze w sekcji Salina ustawisz gęstość, podatność więzów i unieruchomienie. Dodawaj kolejne `XpbdSolid` bezpośrednio pod `SalinaWorld2D`.

Przy starcie każdy wierzchołek obrysu staje się cząstką, a krawędzie triangulacji tworzą więzy odległościowe. Chwyć biały punkt lewym przyciskiem myszy i przeciągnij go. Spacja przywraca początkowe położenie brył. Demo obsługuje pojedyncze proste obrysy i kontakt z granicami widoku. Bryły przenikają przez siebie.

Domyślna scena `Main.tscn` uruchamia linę XPBD. Strzałki lewo i prawo popychają koniec liny, a Spacja przywraca pozycję początkową.

Wymagane są Godot 4.8 .NET, SDK .NET 10, Bun, Vulkan oraz kompilatory `naga` i `glslangValidator` w `PATH`. Build sprawdzono z Naga 31.0.1 (`cargo install naga-cli --version 31.0.1 --locked`) i glslang 16.6.

Na NixOS `nix develop` z katalogu głównego repozytorium udostępnia Godota 4.8 .NET, SDK .NET 10, Bun, glslang 16.4 i naga 29.0.1 (z `wgpu-utils`), z którymi build i smoke testy przechodzą. Nixpkgs ma tylko Godota 4.7.2, więc flake pakuje oficjalną binarkę 4.8 z GitHuba (`nix build .#godot-mono`). Przy zmianie wersji podmień `godotVersion` i `hash` w `flake.nix`, a w `ToyG.csproj` wersję `Godot.NET.Sdk`.

Z katalogu głównego repozytorium wykonaj poniższe polecenia.

```sh
bun run build:godot
dotnet build packages/toy-g/ToyG.csproj
godot-mono --path packages/toy-g res://PolygonDemo.tscn
```

Jeśli lokalny cache NuGet zawiera pakiety Godota bez bibliotek DLL, można odtworzyć zależności w osobnym cache.

```sh
export NUGET_PACKAGES="$(mktemp -d)"
dotnet build packages/toy-g/ToyG.csproj --source https://api.nuget.org/v3/index.json
```

W edytorze można też otworzyć `packages/toy-g/project.godot` po wygenerowaniu shaderów. Test uruchomieniowy korzysta z Vulkan i kończy proces po sprawdzeniu kotwy, ruchu i długości więzów na podstawie odczytu z GPU.

```sh
godot-mono --path packages/toy-g -- --smoke-test
godot-mono --path packages/toy-g res://PolygonDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://RuntimeTest.tscn
```

`RuntimeTest.tscn` sprawdza sam runtime GPU bez fizyki. Porównuje radix sort wycinków bufora z sortem na CPU, sprawdza kolejność kopii, czyszczenia i aktualizacji w jednym nagraniu oraz sloty i epoki `ReadbackRing`.

## Biblioteka

Host fizyki jest w `packages/godot/Salina.Godot.csproj`, a `ToyG.csproj` dołącza go przez `ProjectReference`. Biblioteka nie zawiera węzłów sceny. Składa się z kodeków ze schematu (`SalinaGpu.g.cs`, `SalinaEngine.g.cs`) i z rdzenia w `Runtime/`:

- `GpuManifest` czyta `physics.json`. Zna bufory, programy i pominięte programy razem z powodem.
- `GpuRuntime` tworzy bufory manifestu przy pierwszym użyciu w pojemności z artefaktu i kompiluje programy. Uniform sety trzyma w cache według programu, grupy i obiektu `Bindings`. `Bindings` podstawia własny bufor pod nazwę wiązania, np. osobny `state_raw` dla każdej iteracji Jacobiego. Twórz go raz i używaj ponownie.
- `CommandRecorder` nagrywa krok w kolejności wywołań. Kolejne dispatche trafiają do jednej compute listy z barierą po każdym. Godot zabrania `buffer_clear`, `buffer_copy` i `buffer_update` przy otwartej liście, więc te operacje najpierw ją zamykają. Tak samo działa `batchCompute` w `Physics.ts`.
- `ReadbackRing` odpowiada pierścieniowi z `readback.ts`. Krok kopiuje dane do wolnego slotu staging, może zaraz potem wyczyścić źródło, a `BufferGetDataAsync` oddaje kopię po kilku klatkach. `Invalidate` unieważnia odczyty w locie.
- `RadixSort` to port `RadixSort.ts`. Godot wiąże tylko całe bufory, więc sort kopiuje wycinki wejścia do własnych buforów, a wynik kopiuje z powrotem.

Całego rdzenia używaj tylko na wątku renderowania. `XpbdSimulation` przekazuje tam polecenia przez `RenderingServer.CallOnRenderThread`.

`packages/godot/build-shaders.ts` czyta sklejony WGSL, wymiary grup roboczych, layouty i bindingi z artefaktu Sandblastera. Generuje SPIR-V przez tymczasowy GLSL oraz manifest buforów w `generated/`. Buduje wszystkie programy artefaktu i trzy przebiegi radix sortu (`engine/src/shaders/radixSort.wgsl`). Wyjątki z powodami są w `skipped` w skrypcie i w manifeście: przebiegi MPM z helperami `ptr<storage, atomic>`, których naga nie przyjmuje, oraz `claimVertexSplits`. Stałe `ENGINE` trafiają do C# jako `Salina.Gpu.ENGINE` (`godot/SalinaEngine.g.cs`, generuje `bun run schema`). Po zmianie schematu lub WGSL ponownie uruchom `bun run build:godot`.

## Wspólne urządzenie GPU

Obie sceny używają głównego `RenderingDevice` Godota. `XpbdSimulation` przekazuje polecenia przez `RenderingServer.CallOnRenderThread`. Tam `XpbdGpu` tworzy zasoby, nagrywa obliczenia i zwalnia własne RID-y. Godot zarządza wysyłaniem klatek i czasem życia urządzenia. Zostaw domyślny tryb wątków `Safe`. W Godocie 4.7.2 na NixOS (na 4.8 nie sprawdzano) eksperymentalny `--render-thread separate` powodował awarię przy wyjściu nawet z pustej sceny.

W `PolygonDemo` po kroku XPBD shader `packages/godot/positions.comp` kopiuje pozycje z bufora cząstek do tekstury RG32F na GPU. Po zmianie tego pliku uruchom `bun run build:godot`. Shader `Xpbd.gdshader` odczytuje tę samą teksturę przez `Texture2DRD` dla wierzchołków bryły (`VERTEX_ID`) i uchwytów (`INSTANCE_ID`). Test sceny sprawdza także piksele viewportu po przypięciu, upadku i resecie.

Dynamiczny `XpbdSolid` dostaje przy starcie materiał shadera. Zachowuje teksturę, UV i początkową triangulację. Właściwość `Polygon` nadal zawiera obrys z edytora. Transformację bryły względem świata ustaw przed startem symulacji.

Zwykły krok brył używa `Step(readback: false)`. Kliknięcie zleca jednorazowy odczyt cząstek przez `BufferGetDataAsync`, więc złapanie uchwytu może potrwać kilka klatek. Testy i demo liny korzystają z `Step()` z odczytem i pobierają wynik przez `TryReadParticles`. Przy resecie odrzucamy starsze wyniki.

W podkroku `XpbdGpu` wywołuje `applyZonesXpbd`, `integrate` i przy aktywnych więzach `countConstraintRefs`. Każda iteracja Jacobiego uruchamia `solveConstraints` dla więzów oraz `applyJacobi` dla cząstek. Numer iteracji w `SimulationState.phase` steruje przyspieszeniem Czebyszewa. Parametry solvera trafiają ze schematu TypeScript do manifestu podczas budowania. Rekordy zapisują wygenerowane kodeki C#.

## Przeszkody

Dodaj `SalinaCollider2D` bezpośrednio pod `SalinaWorld2D`. Pod nim utwórz jeden lub więcej węzłów `CollisionShape2D` z zasobem `RectangleShape2D` albo `CircleShape2D`. Ustaw rozmiar i położenie w edytorze. Koło wymaga jednakowej skali na obu osiach. Parametr `Friction` określa tarcie przeszkody. Przykład znajdziesz w `PolygonDemo.tscn` pod `Obstacles`.

Przy starcie sceny świat pobiera do 256 aktywnych kształtów. W każdym podkroku po więzach shader Saliny `solveColliders` rozwiązuje kontakt cząstek z tymi przeszkodami. Uwzględnia promień wierzchołka (3 px w demie). Długa krawędź może przeciąć przeszkodę między wierzchołkami. Ruch przeszkód w trakcie gry, platformy jednostronne i wzajemne kolizje brył XPBD pozostają poza tym etapem.

## Budowa bryły

`SalinaWorld2D` trianguluje obrys przez `Geometry2D` i przelicza współrzędne na jednostki symulacji. `XpbdMesh` rozdziela masę każdego trójkąta równo na trzy wierzchołki. Wspólna krawędź sąsiednich trójkątów dostaje jeden więz odległościowy.

W Inspectorze `Compliance` steruje rozciągliwością krawędzi. Włączone domyślnie `Area Constraints` dodaje więz pola do każdego trójkąta. `Area Compliance` określa, jak łatwo zmienia się pole. W obu przypadkach mniejsze wartości dają sztywniejszą bryłę. Zmiany parametrów działają od następnego uruchomienia sceny.

Kod gry i sterowanie symulacją działają w C#. Bun służy wyłącznie do przygotowania shaderów i kodeków przed uruchomieniem.
