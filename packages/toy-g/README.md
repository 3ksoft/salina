# Salina w Godocie

Otwórz `PolygonDemo.tscn`, wybierz `Solid`, zmień obrys narzędziami Polygon2D i uruchom scenę klawiszem F6. W Inspectorze w sekcji Salina ustawisz gęstość, podatność więzów i unieruchomienie. Dodawaj kolejne `XpbdSolid` bezpośrednio pod `SalinaWorld2D`.

Przy starcie każdy wierzchołek obrysu staje się cząstką, a krawędzie triangulacji tworzą więzy odległościowe. Demo obsługuje pojedyncze proste obrysy i kontakt z granicami widoku. Bryły przenikają przez siebie.

Demo uruchamia linę XPBD na lokalnym `RenderingDevice` Godota. Strzałki lewo i prawo popychają koniec liny, a Spacja przywraca pozycję początkową.

Wymagane są Godot 4.7.2 .NET, SDK .NET 8, Bun, Vulkan oraz kompilatory `naga` i `glslangValidator` w `PATH`. Build sprawdzono z Naga 31.0.1 (`cargo install naga-cli --version 31.0.1 --locked`) i glslang 16.6.

Na NixOS `nix develop` z katalogu głównego repozytorium udostępnia SDK .NET 8.

Z katalogu głównego repozytorium wykonaj poniższe polecenia.

```sh
bun run build:godot
dotnet build packages/toy-g/ToyG.csproj
godot-mono --path packages/toy-g
```

Jeśli lokalny cache NuGet zawiera pakiety Godota bez bibliotek DLL, można odtworzyć zależności w osobnym cache.

```sh
export NUGET_PACKAGES="$(mktemp -d)"
dotnet build packages/toy-g/ToyG.csproj --source https://api.nuget.org/v3/index.json
```

W edytorze można też otworzyć `packages/toy-g/project.godot` po wygenerowaniu shaderów. Test uruchomieniowy korzysta z Vulkan i kończy proces po sprawdzeniu kotwy, ruchu i długości więzów na podstawie odczytu z GPU.

```sh
godot-mono --path packages/toy-g -- --smoke-test
```

`packages/godot/build-shaders.ts` czyta sklejony WGSL, wymiary grup roboczych, layouty i bindingi z artefaktu Sandblastera. Generuje SPIR-V przez tymczasowy GLSL oraz manifest buforów w `generated/`. Po zmianie schematu lub WGSL ponownie uruchom `bun run build:godot`.

`packages/godot/XpbdSimulation.cs` przenosi fragment ścieżki z `Physics.ts`. W podkroku uruchamia `applyZonesXpbd`, `integrate`, `countConstraintRefs` i iteracje `solveConstraints` metodą Gaussa–Seidla. Każdy kolor więzów ma własny `SimulationState`. Rekordy zapisują wygenerowane kodeki C#. Scena rysuje pozycje odczytane synchronicznie po kroku. Zakres portu obejmuje cząstki, więzy odległościowe, grawitację i granice świata.
