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

Fizyka jest w `Physics/`:

- `XpbdWorld` to pętla kroku XPBD z `Physics.ts` w tej samej kolejności przebiegów: strefy, kolidery, kolizje brył, przewodzenie ciepła, kotwice i focus. Świat zmienia się w trakcie gry przez `SpawnMeshObject`, `AddConstraints`, `RemoveConstraint`, `SetAnchorPos`, `PinParticle`, `AddForce` i `ReserveContactGroups`. Brakuje jeszcze MPM i powietrza.
- Pękanie (`XpbdWorld.Fracture`, domyślnie włączone) działa jak w `Physics.ts`. Więzy pękają od przeciążenia, a krawędzie od przecięcia (`TearOnCrossing`). Wiszące krawędzie się odrywają, a ścianki z pękniętym bokiem giną. Co 16 klatek wierzchołki między rozłączonymi grupami ścianek rozszczepiają się na nowe cząstki. Liczby cząstek i więzów po rozszczepieniu wracają odczytem asynchronicznym, a `SynchronousSplitReadback` czeka na nie w tej samej klatce. `ConstraintsBroken` podaje indeksy więzów pękniętych w kroku, kilka klatek później. Z martwych ścianek nie powstają jeszcze ziarna MPM, nie ma też przenoszenia osieroconych cząstek do MPM (`scanAndConvertOrphanParticles`).
- `GroupMasks` (`XpbdWorld.Groups`) to port `groupMasks.ts`: kolizje między grupami, duch, przelatywanie przez półki, raport kontaktów, napęd stopy i sprzężenie z MPM.
- `MeshPrep` to port `mesh.ts`. Spawn używa go do UV, nawinięcia ścianek, pola spoczynkowego i strony bryły krawędzi brzegowych.
- `PositionTexture` kopiuje pozycje cząstek do tekstury dla shaderów CanvasItem.

Budowa brył jest w `Mesh/` i działa bez GPU:

- `SolidMesh` to port `sandbox/src/loader/solidMesh.ts`. `Build` tworzy pełną bryłę z wielokąta z dziurami albo pętlę obrysu (`SolidFill.Outline`). `BuildTriangles` przyjmuje gotową triangulację, a `BuildRope` linę lub drut z łamanej. `Rectangle`, `Diamond` i `Ellipse` dają wielokąty kształtów z loadera. Masa, rodzaje więzów, cross-brace i progi pękania są jak w loaderze. Wynik (`BuiltMesh`) idzie do `XpbdWorld.SpawnMeshObject`.
- `GridMesh` to port `engine/src/core/Mesh.ts`: obrys podzielony co krok, siatka wnętrza i triangulacja Delaunaya z `Geometry2D` zamiast d3-delaunay.
- `ImageOutline` wycina obrys największej wyspy obrazka z dziurami przez `BitMap.OpaqueToPolygons`. Puste są piksele przezroczyste i w kolorze klucza (cyjan), jak w `imageMesh.ts`. Godot zwraca tylko zewnętrzne obrysy, więc dziury pochodzą z odwróconej maski.
- `XpbdWorld.RopeEnds` i `AttachRopeEnds` przypinają końce lin do najbliższej bryły, jak przebieg mocowania w loaderze excalidraw.
- Materiały i domyślne parametry `Simulation` pochodzą z `SalinaDefaults.g.cs`, który `bun run build:godot` generuje z `createDefaultSimulation()`.

`ParityTest.tscn` porównuje `XpbdWorld` z `Physics.ts`. Najpierw `bun run test --suite godot` zapisuje do `generated/parity/` stan i pozycje po 1, 10 i 60 krokach. Scenariusze `spawns` i `built` zapisują też surowe siatki i operacje na świecie, które C# powtarza swoim kodem. Na tym samym GPU wyniki zgadzają się bit w bit. Scenariusz `fracture` zrzuca pozycje i więzy w 15 punktach wokół rozszczepień. Pozycje zgadzają się bit w bit, a więzy pole w pole poza `lambda` i `damage`. Tint (Dawn) i naga z glslang inaczej skracają wyrażenia zmiennoprzecinkowe, a uszkodzenie rośnie z różnicy bliskich liczb. Na końcu scena porównuje liczby cząstek, więzów i ścianek, liczbę pękniętych więzów i martwych ścianek oraz zdarzenia `ConstraintsBroken`. Ta sama scena porównuje buildery z `generated/mesh-parity/`. Lina, pętla obrysu i gotowa triangulacja zgadzają się rekord w rekord. Siatka z Delaunaya ma te same punkty, masę, ścianki i liczby więzów. Scena sprawdza też `ImageOutline` na narysowanym obrazku.

Całego rdzenia używaj tylko na wątku renderowania. `XpbdSimulation` przekazuje tam polecenia przez `RenderingServer.CallOnRenderThread`. To uchwyt do `XpbdWorld` z jedną bryłą, z którego korzystają dema.

`packages/godot/build-shaders.ts` czyta sklejony WGSL, wymiary grup roboczych, layouty i bindingi z artefaktu Sandblastera. Generuje SPIR-V przez tymczasowy GLSL oraz manifest buforów w `generated/`. Buduje wszystkie programy artefaktu i trzy przebiegi radix sortu (`engine/src/shaders/radixSort.wgsl`). Wyjątki z powodami są w `skipped` w skrypcie i w manifeście: przebiegi MPM z helperami `ptr<storage, atomic>`, których naga nie przyjmuje. Stałe `ENGINE` trafiają do C# jako `Salina.Gpu.ENGINE` (`godot/SalinaEngine.g.cs`, generuje `bun run schema`). Po zmianie schematu lub WGSL ponownie uruchom `bun run build:godot`.

## Wspólne urządzenie GPU

Obie sceny używają głównego `RenderingDevice` Godota. `XpbdSimulation` przekazuje polecenia przez `RenderingServer.CallOnRenderThread`. Tam `XpbdWorld` tworzy zasoby, nagrywa obliczenia i zwalnia własne RID-y. Godot zarządza wysyłaniem klatek i czasem życia urządzenia. Zostaw domyślny tryb wątków `Safe`. W Godocie 4.7.2 na NixOS (na 4.8 nie sprawdzano) eksperymentalny `--render-thread separate` powodował awarię przy wyjściu nawet z pustej sceny.

W `PolygonDemo` po kroku XPBD shader `packages/godot/positions.comp` kopiuje pozycje z bufora cząstek do tekstury RG32F na GPU. Po zmianie tego pliku uruchom `bun run build:godot`. Shader `Xpbd.gdshader` odczytuje tę samą teksturę przez `Texture2DRD` dla wierzchołków bryły (`VERTEX_ID`) i uchwytów (`INSTANCE_ID`). Test sceny sprawdza także piksele viewportu po przypięciu, upadku i resecie.

Dynamiczny `XpbdSolid` dostaje przy starcie materiał shadera. Zachowuje teksturę, UV i początkową triangulację. Właściwość `Polygon` nadal zawiera obrys z edytora. Transformację bryły względem świata ustaw przed startem symulacji.

Zwykły krok brył używa `Step(readback: false)`. Kliknięcie zleca jednorazowy odczyt cząstek przez `BufferGetDataAsync`, więc złapanie uchwytu może potrwać kilka klatek. Testy i demo liny korzystają z `Step()` z odczytem i pobierają wynik przez `TryReadParticles`. Przy resecie odrzucamy starsze wyniki.

Podkrok `XpbdWorld` liczy siatkę więzów, strefy, całkowanie, iteracje Jacobiego (`solveConstraints` i `applyJacobi`) i kolizje, jak `Physics.ts`. Numer iteracji w `SimulationState.phase` steruje przyspieszeniem Czebyszewa. Parametry solvera trafiają ze schematu TypeScript do manifestu podczas budowania. Rekordy zapisują wygenerowane kodeki C#.

## Przeszkody

Dodaj `SalinaCollider2D` bezpośrednio pod `SalinaWorld2D`. Pod nim utwórz jeden lub więcej węzłów `CollisionShape2D` z zasobem `RectangleShape2D` albo `CircleShape2D`. Ustaw rozmiar i położenie w edytorze. Koło wymaga jednakowej skali na obu osiach. Parametr `Friction` określa tarcie przeszkody. Przykład znajdziesz w `PolygonDemo.tscn` pod `Obstacles`.

Przy starcie sceny świat pobiera do 256 aktywnych kształtów. W każdym podkroku po więzach shader Saliny `solveColliders` rozwiązuje kontakt cząstek z tymi przeszkodami. Uwzględnia promień wierzchołka (3 px w demie). Długa krawędź może przeciąć przeszkodę między wierzchołkami. Ruch przeszkód w trakcie gry, platformy jednostronne i wzajemne kolizje brył XPBD pozostają poza tym etapem.

## Budowa bryły

`SalinaWorld2D` trianguluje obrys przez `Geometry2D` i przelicza współrzędne na jednostki symulacji. `XpbdMesh` rozdziela masę każdego trójkąta równo na trzy wierzchołki. Wspólna krawędź sąsiednich trójkątów dostaje jeden więz odległościowy.

W Inspectorze `Compliance` steruje rozciągliwością krawędzi. Włączone domyślnie `Area Constraints` dodaje więz pola do każdego trójkąta. `Area Compliance` określa, jak łatwo zmienia się pole. W obu przypadkach mniejsze wartości dają sztywniejszą bryłę. Zmiany parametrów działają od następnego uruchomienia sceny.

Kod gry i sterowanie symulacją działają w C#. Bun służy wyłącznie do przygotowania shaderów i kodeków przed uruchomieniem.
