# Salina — zmiany

Wersja dotyczy całego monorepo (`package.json` w korzeniu) i jest tagiem w gicie (`v0.1.0`). Gry
trzymają salinę obok siebie (`../salina`, alias `@salina`) i importują tylko z publicznego API:
`@salina/runtime` (`packages/runtime/index.ts`). Wersje pakietów wewnątrz (`@sandblaster/engine`…)
to liczniki wewnętrzne, nie wersja saliny.

Numeracja (semver, przed 1.0):

- **0.x.0** — zmiana publicznego API (coś znika, zmienia sygnaturę albo znaczenie) albo zmiana
  zachowania fizyki, którą gra musi uwzględnić (np. stare zapisy stanu przestają pasować).
- **0.x.y** — poprawki i nowe rzeczy, które nie psują gier.

Salina zależy od `@sandblaster/core` (`../sandblaster`, `link:`) — każde wydanie zapisuje, z jakim
commitem sandblastera było sprawdzone.

## Niewydane (0.3.0)

Nowe (wstecznie zgodne):

- Profile jakości fizyki i tryby MPM (`PHYSICS_PROFILES`, `physics.applyProfile(name | config, overrides?)`,
  `physics.getProfile()`, eksportowane z `@salina/runtime`). Każdy profil zachowuje pełne XPBD oraz
  zrywanie więzów/pękanie brył; na słabszych GPU można ograniczyć MPM do roli efektu wizualnego bez
  oddziaływania zwrotnego na bryły XPBD:
  - `mpmMode: "full" | "effect" | "ballistic"` — `"effect"` zostawia siatkę i kolizje MPM z bryłami,
    ale pomija reakcje chemiczne, declump i siły/ciepło/kwas/kontakt zwrotny na XPBD; `"ballistic"`
    pomija całą siatkę i sortowanie MPM (zostawia grawitację/strefy, adwekcję `mpmBallistic`, CCD
    i odbicia od brył oraz wygasanie po `mpmIsolatedLifetime`).
  - `mpmEveryN` — uruchamia MPM co N-ty podkrok XPBD z proporcjonalnie powiększonym `dt` (osobny
    bufor stanu `mpmStateBuffer`).
  - `mpmMaxParticles` — miękki limit aktywnych cząstek MPM (pierścień nadpisujący najstarsze).
  - Gotowe presety: `desktop` (`4/2/8, full`), `balanced` (`3/1/8, full, cap 4096`), `mobile`
    (`3/1/8, effect, every2, cap 1500`), `mobileLite` (`2/1/8, ballistic, every1, cap 1000`).
  - Lekki shader `solveMpmXpbdCollisionsLite` dla trybów `"effect"` i `"ballistic"` (`xpbd_acc` jako
    `read-only-storage`, bez kwasu/ciepła/raportu/sił zwrotnych — mniejsze zużycie rejestrów na GPU
    mobilnych: w `bosho-trash` na Redmi 10C `38,8 ms → 2,8 ms`/substep).
  - Akcesory pól i wczesny reject po grupie/AABB w `tearCrossedConstraints` (w `bosho-trash` na
    Adreno 610: `8,5 ms → 1,7 ms`) i `resolvePenetrations` (`5,3 ms → 3,0 ms`).
  - Na Redmi 10C (Adreno 610) `mixed-s` (360 P / 2032 zrywalnych C + 2000 MPM): `137,7 ms` (`4/3/16`)
    → `62,8 ms` (`mobile`) → `22,5 ms` / ~44 FPS (`mobileLite`); `mpm-3k`: `79,1 ms` → `2,88 ms`.

Zmiana API (stąd 0.x.0):

- ArkType 3.0.11 (schema-pop `4ef88ad4`, sandblaster `0a2ec7e`). Gry podbijają `arktype` do
  3.0.11, a `scope`, `type` i `binary` importują z `@schema-pop/schema` zamiast z `arktype`
  (`import type` może zostać). Druga instalacja ArkType psuje analizę układu (arktype#1827).
  Aliasy o identycznej budowie są w ArkType 3 jedną instancją typu: bufor nosi w WGSL nazwę
  podaną w `engine.type("Nazwa")`, a struktura nazwę aliasu, który ją deklaruje.
  Enumy `MaterialPhase` i `SolidType` są numerowane w kolejności deklaracji (`rock = 0`), a nie
  alfabetycznie. Pola struktur ze spreadem `"..."` zmieniły kolejność w buforach. Kod po nazwach
  i kodeku Saliny działa bez zmian. Binarne zapisy stanu wymagają odtworzenia.
- Szkło sypie odłamkami `glass_shard`. Doszedł materiał MPM, więc zapisane binarne bufory MPM,
  maski materiałów i tablice indeksowane `MpmType` wymagają odtworzenia z nazw aktualnym kodekiem.
- `ENGINE.PARTICLE_FLAG_NO_DEBRIS` oznacza cząstki konstrukcyjne bez własnego gruzu. Przy pęknięciu
  zmniejszają pole sypiącej ścianki i same nie przechodzą w MPM, np. podpory w pustym akwarium.
- `SolidType` ma dwa nowe materiały XPBD: pływającą tkankę `flesh` i miękkie, kruszące się `food`.
  Indeksy enuma i układ bufora `Simulation` się zmieniły. W kodzie gier używaj nazw materiałów i kodeka
  Saliny. Binarne bufory zapisane ze starszym schematem wymagają ponownego wygenerowania.
- Absorber: `filterGas` (jeden materiał albo 0xFFFFFFFF) zastępuje maska `filterMaterials` — bity
  `1 << MpmType`, 0 = każdy, jak w Force i Transfer. Gry: `filterGas: mpmIndex(m)` →
  `filterMaterials: 1 << mpmIndex(m)`, a `0xFFFFFFFF` → 0 (domyślne). Uwaga: dawne 0 znaczyło „tylko
  MpmType 0”, nowe 0 to każdy materiał. Test 10.17.
- Pole powietrza wydzielone z Physics do `physics.air` (klasa `Air`). Konfiguracja bez zmian
  (`physics.air.enabled`, `iterations`…), metody przeniesione: `setAirCells` → `air.setCells`,
  `setAirPort` → `air.setPort`, `setAirSources` → `air.setSources`, `readAirField` → `air.read`,
  `exportAirGas`/`importAirGas`/`patchAirGas` → `air.exportGas`/`importGas`/`patchGas`,
  `clearAir` → `air.clear`, `airGrid` → `air.grid`. `Physics.DEFAULT_AIR` znika — wartości domyślne
  daje `util.api.AirConfig.assert({})`, powrót do nich: `air.resetConfig()`. theminer zmigrowany.
- Typy API fizyki opisane w ArkType (`schema/src/api.ts`, scope `$api`, w grach `util.api`): zdarzenia,
  odczyty, zapisy stanu (`XpbdSnapshot`, `MpmSnapshot`), `GroupContacts`, siatki, `AirConfig` i
  `PhysicsConfig`. Nazwy typów w `@salina/runtime` bez zmian. `util.api.X.assert({})` daje obiekt
  z wartościami domyślnymi (np. pusty `MpmSnapshot`).
- Konfiguracja CPU Physics (`mpmCellSize`, `degradeGrainSpacing`, `fractureGrains`, `objectReports`,
  `combustionEvents`…) zostaje polami instancji, ale definicje i wartości domyślne są w
  `PhysicsConfig`. Nowe `physics.resetConfig()` przywraca je razem z konfiguracją powietrza.
  Znikają `Physics.DEFAULT_MPM_CELL_SIZE` i `DEFAULT_DEGRADE_GRAIN_SPACING` (zamiast nich
  `util.api.PhysicsConfig.assert({})`).
- Gauss-Seidel po kolorach grafu usunięty — solver więzów to zawsze Jacobi. Ze schematu znikają
  `SimulationParams.jacobi` i `Constraint.color` (unia Constraint ma 4 B więcej zapasu, układ
  buforów więzów i parametrów się zmienił — binarne zapisy wymagają odtworzenia). Gry: usuń
  `color: 0` z literałów więzów i `params.jacobi = …` / `world.jacobi` z tuningu (gry w
  `~/Projects/games` i pirapitinga/web już zmigrowane). Znikają też `Physics.maxColor`,
  `debugFlushBetweenColorDispatches`, env `SALINA_JACOBI`, test 3.9; `ENGINE.MAX_COLORS` →
  `ENGINE.MAX_SOLVER_ITERATIONS` (limit buforów stanu na iteracje podkroku). Widok więzów w
  rendererze koloruje po indeksie więzu, sandbox pokazuje liczbę więzów per typ.
- Domyślny solver więzów to Jacobi z Czebyszewem: `jacobi: 1`, `chebyshevRho: 0.95`, `chebyshevDelay: 1`,
  `constraintIterations: 16` (było: Gauss-Seidel po kolorach, 8 iteracji). Gra, która chce kolorów, ustawia
  `jacobi: 0`. Kolorowanie nie rzuca już wyjątku po przekroczeniu MAX_COLORS (32) — nadmiar idzie do
  ostatniego koloru (Gauss-Seidel liczy go z wyścigami i ostrzega raz), więc liczba więzów na cząstkę
  nie ma już twardego limitu. Testy 5.39, 5.63 i 6.5e poprawione tak, żeby mierzyły to, co mają
  (6.5e: belka zaczynała wbita w słupki; 5.39: przechylona bryła oparta o czubek liczyła się jako
  nadziana; 5.63: odczyt co krok, limit 15 wu/s przy wybuchu ~2000) — przechodzą na obu solverach.

Poprawka, którą widać w grach:

- Gaz MPM nie ucieka przez krawędzie zamkniętych brył. CCD w `solveMpmXpbdCollisions` odtwarzało początek toru
  cząstki z `pos − vel·dt`, a szum gazu (`mpmGasJitter`) zmienia prędkość już po adwekcji, więc przy ściance
  początek wypadał po jej drugiej stronie. Z pudła 3 × 2 wu bez `solidSide` po 300 krokach wychodziło 76–95 ze
  170 cząstek pary albo metanu, teraz 0. Tak samo działał szum płynu (`mpmFluidJitter`) i `mpmFluidDiffusion`,
  domyślnie wyłączone. `mpmG2p` zapisuje teraz początek podkroku w `SpatialSortWorkspace.mpmStart` (nowe pole na
  końcu bufora, 128 KiB). Gra, która liczyła na to, że gaz sam się ulatnia z zamkniętej bryły, musi go wypuścić
  absorberem albo otworem. Testy 5.4g i 5.4h (para skraplająca się w zamkniętym pudle). Test 5.4f (losowy, bo
  para z parowania uciekała ze zbiornika) liczy samą wodę i mierzy jej odstęp od ścian.
- Fizyka kompiluje się w Chromium 159. Tint odrzucał prawie wszystkie programy („result type size (58624)
  exceeds maximum allowed (32768)”), bo codec miał nieużywane `pack_simulation` / `unpack_simulation`, które
  przenoszą całą strukturę `Simulation` przez wartość. Eksporter WGSL w schema-pop pomija teraz helpery, które
  potrzebują ponad 8192 B. Helpery `pack_*` nie zerują też `out` w pętli, bo WGSL zeruje `var` sam. Układ
  buforów i wyniki bez zmian. Kopia saliny ze starym artefaktem wymaga `bun run build`.
- Lina uwiązana do statycznej bryły nie rozciąga się pod ciężarem. Loader (`attachChainEndpoints`) dodaje
  od statycznej cząstki, do której przywiązał koniec liny, tethery (long-range attachments, `ropeTethers`):
  jednostronne distance (`maxRatio` 1) do każdego węzła liny i przez złącze drugiego końca do bryły,
  którą lina trzyma. Długość tetheru to długość drogi, a compliance to suma compliance po drodze, więc luźna
  lina rusza się jak dotąd, a miękki materiał (`fabric` przy `stiffness` 1) dalej jest gumą. Dotąd 16
  iteracji Jacobiego nie przenosiło ciężaru przez kilkanaście ogniw: metalowy ciężarek 4×4 na 12 ogniwach
  wyciągał linę 1.52×, teraz 1.04×. Lina ma o tyle więcej więzów, ile ma węzłów. Liny między ruchomymi
  bryłami bez zmian. Test 6.6c.
- Sensor zerwań (`break_sensor`) nie traci odczytu po kompaktowaniu. Kompaktowanie (skan sierot,
  `degradeXpbd*`) usuwa zerwane więzy i więzy usuwanych cząstek, a sensor liczył tylko więzy, które zostały
  w buforze, więc ułamek zerwanych spadał (np. z 0.5 do 0, a `triggered` gasł). `Physics.ts` liczy teraz
  usunięte zrywalne więzy (distance, bending, area) po objectId właściciela i wpisuje je w
  `BreakSensor.removed` (pole i shader już były, wypełniał je tylko host w C#). Usunięte liczą się jako
  zerwane: do `count` i do populacji. Licznik ma `setSensors`, zapis gry (`XpbdSnapshot.removedBreakables`,
  nowe pole, stare zapisy wczytują się z zerami) i zeruje go objectId wzięty ponownie z puli. Test 10.6b.
- Wysyp z pękniętej bryły (`fractureGrains`) dostaje `solidFraction` wg materiału: sypkie 1, ciecz i gaz 0.
  Dotąd zawsze 1, więc woda z zawartości przedmiotu startowała w `mpmG2p` jako lód w ¾ przy 0° (entalpia:
  cp·20 < ciepło topnienia) i topniała dopiero od otoczenia. Teraz wylewa się od razu jako woda. Wysyp
  (`PARTICLE_SPILL`) bierze też temperaturę ścianki bez dolnego progu 20°: gra może schłodzić wnętrze
  bryły poniżej zera (woda wysypie się jako lód, `solidFraction` 1) albo je rozgrzać (gorąca lawa). Gruz
  skorupy jak dotąd najmniej 20°. Test 5.75. Używa tego bosho-trash (kula śnieżna, lampa z lawą).
- MPM nie zależy od kolejności wątków, także z ciepłem, wrzeniem i spalaniem. Dwa przebiegi tej samej sceny
  dają zwykle te same bity, ale nie jest to gwarancja: zmierzone na NVIDII, że ten sam `mpmG2p` z identycznych
  danych daje czasem inny ostatni bit, najczęściej w pierwszych ~10 s procesu (prawdopodobnie sterownik
  podmienia w tle skompilowany shader). Ruch jest chaotyczny, więc po kilkuset krokach różnicę widać. Test ma porównywać wynik
  z tolerancją, nie co do bitu (test 5.4h). P2G sumuje do siatki w stałym przecinku (`atomicAdd` na i32) także gaz (masa, pęd), energię
  cieplną, pojemność cieplną, masy pary, tlenu, metanu, CO i wody oraz sumy wag (`water_n`, `saltgrain`,
  `acid`, `debris`, `stuck`). Dotąd sumowała je pętla CAS na f32, której wynik zależał od kolejności wątków.
  Schemat `MpmGridNode` bez zmian (pola dalej `au32`). Skale są w `constants.wgsl`. Masy, pędy i wagi
  mieszczą się w ±8192 na węzeł, z krokiem 3.8e-6 (`MPM_GRID_FP_SCALE`, jak ciecz i sypkie). Energia
  Σ w·m·c·(T − 20°) mieści się w ±131072 na węzeł, z krokiem 6.1e-5 (`MPM_HEAT_FP_SCALE`). Lawa 1500°C
  przy komórce 1 wu to ok. 25 tys. Gra z bardzo dużą komórką MPM albo ekstremalnymi temperaturami musi
  się w tym zmieścić, bo suma przepełniona się zawija. Masa węzła jest teraz albo 0, albo ≥ 3.8e-6, więc
  zniknął też wyścig grid solve o węzły lżejsze niż 1e-6. Wyniki testów bez zmian (208/208).
- Shadery fizyki przechodzą przez nagę (Firefox, wgpu). Helpery `atomicAddF32`, `atomicAddFixedClamped`,
  `atomicAddGridFixed` i `loadGridFixed` brały wskaźnik `ptr<storage, atomic>`, którego naga nie przyjmuje.
  Helpery działają teraz na wartościach (`toGridFixed`, `fromGridFixed`, `toHeatFixed`, `fromHeatFixed`,
  `fixedClampLimit`, `fixedClampedSum`). Kod gry, który wołał stare helpery w swoich shaderach
  (`extension.ts`), przechodzi na wzór z komentarza w `helpers.wgsl`. Żadna gra w `~/Projects/games` ich
  nie wołała. `bun run check` pod `nix develop` waliduje też każdy program nagą. Fizyka: 61/61 (dotąd 30/61),
  renderer: 17/17.
- Fizyka liczy się w Firefoksie znacznie szybciej (RTX 3060, `--suite stress`): `mixed-heavy` 45 → 17 ms
  na krok, `xpbd-m` 14 → 9 ms. Generowane `unpack_*` kopiowały słowa w pętli, której Firefox nie usuwał.
  W Dawnie (kompilator WGSL Chromium) bez zmian. Gra z własnymi shaderami na `createPhysicsExtension`
  dostaje to samo po `bun run build` w sandblasterze.
- Bufory `simulation`, `spatials`, `xpbd_acc`, `mesh_topology` i `spatial_sort` są w WGSL płaskimi tablicami
  słów (`array<u32>` / `array<atomic<u32>>`), a nie structami, bo Adreno 610 źle adresuje pola structa
  `storage` od 32 KiB w górę. Bajty i API po stronie CPU bez zmian; build wymusza teraz limit
  `maxStructMemberOffset: 32768` dla fizyki i renderera. Kod gry, który wiąże któryś z tych buforów przez
  `createPhysicsExtension`, zamienia pola na akcesory (np. `xpbd_acc.groupTraction[k] = v` →
  `xpbd_acc_set_groupTraction(k, v)`, `atomicLoad(&xpbd_acc.substepContacts[i])` →
  `xpbd_acc_substepContacts(i)`). `bosho-rush` i `mniam` są już zmigrowane. Godot wymaga `bun run build:godot`.
- Szybszy MPM na słabych i zintegrowanych GPU bez zmiany fizyki:
  - `mpmGridSolve` odpala się przez `dispatchWorkgroupsIndirect` wyłącznie po aktywnych kaflach 8×8
    (nowy wewnętrzny bufor `MpmGridTiles`, 16,9 KiB, wypełniany przez `finalizeMpmSortRanges`) zamiast po całej
    siatce 256²: `mpmGridSolve(×4)` spadło z ~37 do **2,1–2,3 ms** na Adreno 610 (Redmi 10C) i z ~4,7 do
    **0,17 ms** na AMD Vega 7.
  - Przemiany i reakcje chemiczne MPM wydzielone z `mpmG2p` do osobnego przebiegu `mpmReactions`
    (a `reactions.wgsl` nie jest już dołączane do ~30 innych shaderów; artefakt fizyki skurczył się o 352 KiB).
    Dzięki temu `mpmG2p` wiąże `spatials` jako `read-only-storage` i ma niższy register pressure: na Adreno 610
    `mpmG2p` spadło ponad 2× (40 → 19 ms w `mpm-3k`, 26,5 → 12,7 ms w `mixed-s`), a cały krok GPU w `mpm-3k`
    spadł z 89,6 do **49,3 ms** (na Vega 7 z 8,4 do **3,40 ms**).
  - `mpmP2g` pomija zerowe `atomicAdd` przy zrzucie ze shared memory; `buildMpmSortKeys` stosuje ten sam clamp
    brzegu domeny co `mpmP2g`.
  - Workgroupy `compactMpmActiveCells`, `scanGridSnap` i `radixScanGlobal` obniżone do ≤ 128 (`maxComputeInvocationsPerWorkgroup: 128`).
  - Gęste numery `@group` (`compactGroups: true`, `denseBindGroups: true`) obchodzą błąd `OpArrayLength` na
    Adreno 610 przy nieciągłych grupach (naprawiło `buildMpmSortKeys` w `mixed-s`, gdzie `solveMpmXpbdCollisions`
    spadło z 1040 do 5,3 ms).

Nowe (bez zmian dla gier, które ich nie włączą):

- Optymalizacja kolizji XPBD/MPM i pomijanie pustych passów (`Physics.ts`, `XpbdWorld.cs`): przy `particleCount == 0`
  albo `constraintCount == 0` nie odpalają się puste przebiegi XPBD (`empty` 1.51 → 0.25 ms, czyste MPM −20–46%);
  `solveMeshCollisions` wynosi niezmienniki poza pętle i chroni `edgeCrossing` nierównością trójkąta;
  `resolvePenetrations`, `mpmG2p`, `mpmGridSolve` i `solveMpmXpbdCollisions` skanują `constraint_grid` po promieniu
  w jednostkach świata zamiast stałego `5×5`, a `mpmG2p` liczy dystans do brzegu tylko w gałęzi rozprężającej
  (`mixed-heavy` 22.5 → 16.7 ms). Nowa suite `bun run test --suite stress` profiluje passy i luki GPU przez Sandometer.
- Godot (`addons/salina`, 0.2.1): `XpbdHost.CompactionCount` i `EnqueueAtEpoch` chronią komendy z indeksami cząstek/więzów
  przed wyścigiem z kompaktowaniem na wątku renderowania; `XpbdHost.Publish` kopiuje `Positions` z zapasem ponad
  `ParticleCount`, eliminując przejściowe kolce z `applyVertexSplit` przed powrotem `SyncSplitAllocator`;
  `SalinaDebug2D` ciągnie bryły miękką kotwicą (`GrabCompliance`, `GrabMaxForceG`, jak `packages/toy`);
  w `toy-g` dodany pasek i skróty przełączania dem (`1`–`9`, `0`, `[`/`]`).

- Silnik obrotowy stawu: `AngleConstraint.motorSpin` (u8, domyślnie 0). Przy 1 GPU co podkrok przesuwa cel
  (`restValue`) o `motorRate·dt` od rzeczywistego kąta stawu, z wyprzedzeniem najwyżej π/2 (`countConstraintRefs`).
  Gra ustawia tylko `motorRate` i `motorTorque` i nie musi obracać celu co klatkę. Zablokowany silnik pcha
  w swoją stronę z momentem ≤ `motorTorque`, zamiast nawinąć cel za ±π i zawrócić. Limity `minAngle`/`maxAngle` liczą
  się od celu, więc jadą razem z nim, a limit obrotu daje osobny staw. Gdy silnik działa, nie zapisuj całego rekordu
  z CPU: stara kopia `restValue` szarpnie stawem wstecz (do π/2). Pisz tylko pola silnika. Rozmiar `Constraint` bez
  zmian (pole w paddingu). Gry, które składają `AngleConstraint` z `as S.Constraint`, dostają 0. Test 10.4f.
  Uwaga do momentu: uśrednianie Jacobiego dzieli korektę cząstki przez liczbę jej więzów, więc efektywny moment silnika
  na cząstce siatki jest kilka razy mniejszy od `motorTorque`.
- Ruchomy kolider: `Collider.vel` (wu/s) to prędkość kolidera przesuwanego przez grę. Tarcie XPBD (`solveColliders`)
  liczy poślizg względem niej, więc platforma niesie to, co na niej leży, a MPM (`colliderVelocity`) widzi ruchomą
  ścianę. Pole nie przesuwa kolidera: `pos` ustawia gra, najlepiej w każdym podkroku (`onSubstep`), bo skok raz na
  klatkę wypycha bryłę w jednym podkroku. Obrót niesie przez `angVel` (niżej). Przypięty kolider (`attachA`) w XPBD dalej bez prędkości.
  Rozmiar bez zmian (80 B, pole w paddingu), ale pola `Collider` w buforze przesunęły się (`vel` za `pos`) — binarne
  zapisy `Simulation` wymagają odtworzenia. `setColliders` dopełnia brakujące pola wartościami domyślnymi (serializer
  czytał `vel[0]` z literału gry bez pola). Literały typowane `S.Collider` potrzebują `vel: [0, 0]` (mniam
  `colliders.ts` uzupełnione, niezacommitowane). Godot: `XpbdWorld.MoveCollider` przesuwa kolider po podkrokach. Test 5.24b.
- Obracany kolider niesie: `Collider.angVel` (rad/s, + = przeciwnie do zegara, jak `rotation`). Brzeg w punkcie p jedzie
  z `vel + angVel × (p − pos)` w tarciu XPBD (`solveColliders`) i w MPM (`colliderVelocity`, siatka, G2P, kontakt
  z XPBD), więc wiatrak, bęben albo huśtawka niosą bryły i wodę. Jak `vel` samo nie obraca: `rotation` ustawia gra
  (w `onSubstep`), a `angVel` podaje prędkość. `Collider` rośnie z 80 do 96 B, pola za `rotation` przesunęły się
  (binarne zapisy `Simulation` do odtworzenia). Literały typowane `S.Collider` potrzebują `angVel: 0` (bosho-rush,
  bosho-trash, mniam, powidok, redecathlon, theminer — `surfaceSpeed` w tych plikach pokazuje miejsca); literały
  bez typu dopełnia `setColliders`. Godot: `MoveCollider` liczy `angVel` z obrotu. Test 5.24c.
- `Force.tear` ma zakres 0–2. Gdy `tear` pomnożone przez lokalny spadek siły wynosi co najmniej 1,
  łamliwe więzy odległości pękają również bez wydłużenia. Wartości do 0,9 działają jak wcześniej.
- Zamknięty wielokąt oznaczony jako `fluid` lub `gas` w sandboxie wypełnia swój obrys. Gry mogą użyć
  `sampleMpmPolygon` z `@salina/runtime`, także na obrysie odczytanym z maski obrazka.
- `buildSolidMesh` przyjmuje opcjonalne `boundarySpacing`. Krok próbkowania obwodu pełnej siatki
  można ustawić niezależnie od kroku `polyDensity` we wnętrzu. Bez opcji obydwa kroki wciąż są takie same.
- `Renderer.showBackgroundMeshes` włącza warstwę pod płynem MPM. Do niej trafiają trójkąty,
  których cząstki mają flagę `ENGINE.PARTICLE_FLAG_BEHIND_FLUID` (np. szkło za wodą w akwarium).
  Druga mapa przekazana do `Renderer.setObjectImages` może nadać tym samym bryłom przezroczysty
  detal rysowany przed wodą, np. przedni rant szkła.

- Obrazki na bryłach (`setObjectImageAtlas`) bez schodków: przy pomniejszaniu shader uśrednia do 4×4 próbek
  po śladzie piksela w atlasie (atlas nie ma mipmap, a kafelek 256 px na bryle ~100 px gubił cienkie kontury),
  a pas siatki poza rysunkiem (promień cząstek za konturem) jest przezroczysty zamiast w kolorze obiektu —
  sylwetka bryły to sylwetka rysunku z krawędzią wygładzoną alfą, bez jasnej obwódki. Przy powiększeniu jedna
  próbka, jak dotąd (`render.image.wgsl`). Używają tego bosho-rush i bosho-trash.
- Wybuch rwie bryły: strefa siły ma `tear` (0..0.9, domyślnie 0, `ForceComp.tear`). Łamliwe więzy odległości
  w strefie pękają od razu przy (1 − tear·fade) swojego progu, fade liniowo od 1 w środku do 0 przy brzegu
  (`solveConstraints.wgsl`: `tearScale`). Z odpychaniem (radial, `force.x < 0`) wybuch rozrywa bryłę przy
  środku zamiast tylko ją pchać. Layout bez zmian (Force wciąż 80 B). Test 5.81. Używa tego bosho-trash
  (rakieta z prochem).
- Kwas żre metal: `XpbdMaterial.acidRate` (metal 1, reszta 0). Cząstka bryły w pasie kontaktu z kwasem
  (`solveMpmXpbdCollisions`) rdzewieje — `Particle.salinity` (dawniej martwe, nazwa została, bo gry tworzą
  cząstki z `salinity: 0`) rośnie do 255. Korozja osłabia więzy odległości do 20% progu, przy 255 wszystkie
  łamliwe więzy cząstki pękają, a gruz rozpuszcza dalej `mpmAcidRate`. Kwas zobojętnia się w solankę średnio
  po `mpmAcidGrains` przeżartych cząstkach; `mpmAcidRate` 0 wyłącza też to. Renderer barwi korozję jak
  uszkodzenie. XpbdMaterial 64 → 68 B — gry z własną tabelą materiałów dopisują `acidRate`. Test 5.82.
- `Physics.degradeXpbdFragments(pick, { toMpm })`: małe kawałki brył znikają (albo idą w MPM). Kawałek to spójna
  składowa po niezerwanych więzach z migawki GPU; `pick` dostaje jego objectId, liczbę cząstek i środek, kawałki
  ze statyczną cząstką pomija. Używa tego bosho-trash („usuń gruz” zabiera też odłamki). Test 0.11.
- Pusty świat MPM bez pola powietrza, pomp i statystyk siatki pomija przebiegi MPM w podkrokach.
  Siatka MPM jest czyszczona raz po zakończeniu pracy. Siatka krawędzi nadal obsługuje kolizje XPBD.
- Duchy (`setGroupGhost`) nie skanują ruchomych sąsiadów: krawędź ducha w `solveMeshCollisions` i cząstka
  ducha w `resolvePenetrations` przeglądają tylko komórki siatki z czymś nieruchomym (nowa maska
  `xpbd_acc.staticCells`, pisana przez `buildGridSnap` i `buildConstraintGrid`). Wynik bez zmian (duch i tak
  pomijał ruchome pary), ale kopie bryły nałożone w jednym miejscu — np. gałęzie symulacji do pochodnych
  w powidoku — kosztują prawie tylko więzy: postać 144 cząstek + 14 kopii, wszystkie duchami, 134 → 20 ms
  GPU na krok, 40 kopii 33 ms. Bryła-duch na terenie z koliderów nie płaci też za kontakt z samą sobą (sama
  postać 19.6 → 13.4 ms). Ruchoma bryła, która nie jest duchem, dalej skanuje wszystko obok siebie. Test 5.80.
- Siatka kolizji XPBD (collision_grid, constraint_grid — kontakty, rozplątywanie, krawędzie XPBD widziane przez
  MPM) jest prostokątem z `worldBounds`, a nie stałym kwadratem 64 × 64 po 1.6 wu na ±51.2: wszystko za
  |x| > 51.2 wpadało dotąd do skrajnej kolumny. Grze wystarczy ustawić `worldBounds` — bieżnia
  [-500, -10, 500, 50] dostaje 625 × 64 komórek. Prostokąt to `worldBounds` rozszerzone do co najmniej
  [-51.2, 51.2]², więc świat w tym kwadracie (domyślny i prawie każda gra) ma dokładnie dawną siatkę. Nowe pola
  SimulationParams: `collisionGridCellSize` (gra może zmienić, domyślnie 1.6, ≥ 2 × promień cząstki) oraz
  `collisionGridOrigin`, `collisionGridWidth`, `collisionGridHeight` (liczy Physics, nie ustawiać);
  `Physics.collisionGrid` i `collisionGridFor(worldBounds)` pokazują wynik. Pojemność `ENGINE.COLLISION_GRID_SIZE`
  64² → 64 · 1024 komórek (Spatials +0.5 MB); co się nie mieści, jest przycinane w dłuższej osi z ostrzeżeniem
  w konsoli. Czyszczenie, skan (scanGridSnap) i bity klucza radixa idą po używanej części, więc mały świat płaci
  tyle co dotąd. `GRID_CELL_SIZE` znika z constants.wgsl (`PHYSICS_CONSTANTS_WGSL`) — shadery siatki biorą
  wymiary z `grid.wgsl` (`getCellIDClamp`, `gridCellKey`, `gridCellKeyAt`). Test 5.79.
- Tłumienie XPBD (Macklin 2016) kotwicy i silnika kąta: `AnchorConstraint.damping` + `vel` (prędkość celu)
  i `AngleConstraint.motorDamping` + `motorRate` (tempo obracania celu). Tłumi tylko ruch względem celu, więc
  podatna kotwica nie buja się jak sprężyna, a ruch celu nie jest hamowany. `Physics.setAnchorPos(idx, pos, vel?)`.
  Rozmiar więzu bez zmian, stare zapisy dostają 0. Literały kotwic w grze (`as S.Constraint`) potrzebują
  `damping: 0, vel: [0, 0]` — serializacja czyta `vel`. Testy 10.2c, 10.4c.
- Tłumienie XPBD więzu odległości: `DistanceConstraint.damping` (jak w kotwicy: γ = α·damping/dt) — tłumi względny
  ruch końców wzdłuż więzu, więc podatny więz (miękka podeszwa, guma, sprężysta lina) nie sprężynuje, a ruchu
  i obrotu bryły jako całości nie hamuje. Przy compliance 0 nie działa. Unia więzów bez zmian (DistanceConstraint
  68 → 72 B z 80), stare zapisy dostają 0. Literały bez pola dostają 0 w `spawnMeshObject` i `addConstraints`
  (serializer zapisałby NaN). Typ wymaga pola: literały w loaderach i toyu uzupełnione, w grach literał bez
  rzutowania `as S.Constraint` potrzebuje `damping: 0`. Test 10.2d.
- `AngleConstraint.worldAxis`: kąt kierunku B→C względem osi x świata zamiast stawu A→B→C (idxA = idxB,
  nieużywane). Silnik i limity działają jak w stawie, ale gradient trafia tylko w B i C jako para sił —
  obraca bryłę bez przesuwania jej (chwyt i obrót trzymanego przedmiotu). Test 10.4b.
- Skupienie czasu `Physics.focus = { objectId, timeScale }`: obiekt żyje w pełnym czasie kroku, reszta świata
  w `timeScale` (0..1]. Ten sam dt podkroku — świat robi podkrok co 1/timeScale podkroków obiektu, a w pozostałych
  stoi z masą odwrotną 0 (bez MPM, ciepła i pękania; więzy bez dynamicznego końca są pomijane, żeby zamrożone
  odkształcenie nie zbierało uszkodzeń). Kontakt: geometria (CCD) widzi faktyczne przesunięcie w podkroku, a tarcie
  i napęd stopy obiektu — prędkość świata × timeScale, więc gruz niesie obiekt 1:1. Nowe pola SimulationParams:
  `focusObjectId`, `focusTimeScale`, `focusFrozen` (to ostatnie przełącza GPU, na CPU zawsze 0).
- Zaczep na kod gry w GPU: `Physics.onSubstep(enc, { substep, substeps, world, dt })`, wołany na końcu każdego
  podkroku (po kolizjach) z enkoderem kroku. `xpbd_acc.substepContacts` — raport kontaktów grupy z jednego podkroku
  (układ jak `groupContacts`, ta sama bramka `setGroupContactReport`).
- `@salina/runtime/extension` (osobne wejście, ciągnie arktype i schemat): `createPhysicsExtension(physics, names)`
  — silnik Sandblastera gry na scope saliny z adoptowanymi buforami fizyki (`ext.use("particles")` jako zasób
  programu), `PHYSICS_CONSTANTS_WGSL` (constants.wgsl jako include), `PHYSICS_SCHEMA_OPTIONS`, `TRACTION_WORDS`.
  Typy fizyki trzeba deklarować w TYM silniku: przeniesione do innego scope (`$.import()`) tracą nazwę i mają pola
  ułożone alfabetycznie — inne offsety niż w salinie. Pierwszy użytkownik: kontroler postaci bosho-rush.
  `ext.types("Constraint", "DistanceConstraint")` — typy schematu do `types`/`codecs` programu gry, gdy jej WGSL
  czyta unię więzów (`get_constraint_tag`, `unpack_constraint_as_*`, `constraints_set_*`).
- `Renderer.cameraSource = { buffer, offset }`: kamera z GPU. render() kopiuje 64 bajty viewProj (mat4 kolumnami,
  jak `mat4.ortho(l, r, b, t, -1, 1)`) z bufora gry w parametry renderu na początku swojej komendy — kamerę może
  liczyć shader gry z pozycji postaci na GPU, bez odczytu na CPU. Bufor źródła potrzebuje COPY_SRC.
  `updateCamera` dalej ustawia zoom i viewport; `canvasToWorld` liczy z ostatniej pozycji z CPU.
- `degradeXpbdObjects(ids, { toMpm: false })`: obiekty XPBD znikają bez zamiany w MPM (gruz poza areną) — sloty
  cząstek i więzów oraz objectId wracają do puli po kompaktowaniu.
- `Collider.onlyGroup` (u32, 0 = wszyscy): kolider zatrzymuje tylko cząstki XPBD tej grupy kolizji (także rogi
  przeciw krawędziom brył); inne bryły przez niego przelatują. MPM bez zmian (przepuszczanie: passMpm / passMask).
  Np. podłoga, która trzyma gracza, a gruz spada dalej. Nowe pole w schemacie (układ Collider +4 bajty) — kod, który
  buduje kolidery literałem, musi je dopisać. Test 5.62.
- Liczniki tally po materiale: `Spatials.absorbed` ma ENGINE.ABSORB_TALLIES (64) × ENGINE.MPM_MATERIALS
  (13) komórek, AbsorbSensor oddaje `counts[MpmType]` obok `count` (sumy) — jeden absorber z maską
  i jeden sensor wiedzą, ile czego wessały. `counts` to odczyt: `Physics.setSensors` przyjmuje
  `SensorSpec` (eksport `@salina/runtime`) bez niego. Test 10.18.
- `Transfer.tally`: pompa dolicza przeniesione cząstki do tych samych liczników (po materiale), np. do
  animacji koła. Test 10.19.
- Pole powietrza (`Physics.air`, domyślnie wyłączone): przepływ potencjalny v = −k·∇φ na węzłach siatki
  MPM, raz na krok po podkrokach (airPrepare + red-black SOR airSolve, start od poprzedniego kroku).
  Gra opisuje węzły przez `setAirCells` (przewodność, port) i porty przez `setAirPort` (stałe ciśnienie:
  niebo, łapacz; albo źródło z charakterystyką `maxPressure`: miech); ciecz i szkielet ziaren w węźle
  przymykają przewodność. Odczyt `readAirField()` → `AirField` (eksport `@salina/runtime`: φ, k,
  prędkość, wydatek przez odcinek), siatka `airGrid`. Testy 12.1–12.4.
- Stężenia w polu powietrza (`air_gas`, cztery kanały na węzeł; kanał 0 to zużyte powietrze): airGas po
  airSolve przenosi je z przepływem (pod wiatr na ściankach), z dyfuzją i dryfem w pionie
  (`Physics.air.diffusion`, `drift`) i ze źródłami punktowymi `setAirSources` (oddech). Niebo i łapacz
  trzymają świeże powietrze, miech je wdmuchuje. `readAirField({ flow, gas })` oddaje je w `AirField`
  (`gasAt`, `sample`), zapis gry przez `exportAirGas` i `importAirGas`. Testy 12.5–12.7.
- Temperatura w polu powietrza (kanał 3 `air_gas`, °C ponad `mpmAmbientTemp`): wypór `air.buoyancy`
  w solverze i w przenoszeniu (ciąg kominowy). Ogień, czyli cząstki MPM ponad progiem reakcji (`temp_max`
  węzła), grzeje powietrze (`fireHeat`, `heatCap`), a powietrze stygnie przy skale (`wallCooling`)
  i wszędzie (`airCooling`). Źródła ciepła także przez `setAirSources` (`rate[3]`). Testy 12.8–12.9.
- Skład powietrza w wyporze: `air.lift` (°C ciepła równoważnego na jednostkę każdego kanału). Domyślnie proporcje
  fizyczne: zużyte powietrze −32, metan 132, CO 9, temperatura 1. Warstwa metanu rozpływa się pod stropem, a zużyte
  powietrze spływa po spągu. Metan (kanał 1) domyślnie unosi się (`drift[1]` −0.06). `patchAirGas` zapisuje
  prostokąt stężeń, na przykład przy wybuchu. Testy 12.10–12.11.
- Sprzężenie MPM z polem powietrza (gdy `Physics.air.enabled`):
  - Ogień bierze tlen z pola. Powietrze z otoczenia (`mpmAmbientAir`) i tempo spalania oleju i trocin maleją liniowo
    do zera przy zużytym powietrzu `air.chokeAt` w węźle paliwa. Wierzch plamy w zamkniętym węźle oddycha powietrzem
    sąsiada.
  - Spalone paliwo i rozwiany dym (`mpmSmokeFade`) trafiają do pola: `air.burnGas` i `air.smokeGas`, stężenie na
    kanał na jednostkę masy.
  - Gaz MPM (dym, para, metan) dochodzi do prędkości powietrza z oporem `air.gasDrag`, więc leci z przeciągiem.
    Tłumienie gazu (`mpmGasDamping`) liczy się w polu względem wiatru, nie względem nieruchomego tła, bo inaczej
    trzymało dym na ~1/3 prędkości powietrza. Poza polem bez zmian.
  - `MpmGridNode` ma trwałe pola `air_*`. Z polem powietrza siatkę MPM czyści shader `mpmClearGrid` zamiast
    memsetu, bez pola wszystko zostaje po staremu. Parametry `mpmAirField`, `mpmAirChoke` i `mpmAirDrag` ustawia
    Physics z `air`.
  - Testy 12.12–12.14.
- Miech z dwóch portów: `AirPort.pair` to węzeł drugiej strony (wlot ssie, wylot wdmuchuje). Charakterystyka liczy się
  od różnicy ciśnień między stronami, więc w kopalni pod ciśnieniem łapacza wylot nie zaczyna ssać. Wylot wdmuchuje
  powietrze o składzie węzła `pair`, czyli tym, co zassał wlot, a nie świeże. Rozcieńczanie przy wylocie idzie
  z wydatku po charakterystyce (zdławiony miech wdmuchuje mniej). Test 12.16.
- Niedotleniony ogień dymi czadem: `air.burnStarved` to produkty spalania przy zużyciu `air.chokeAt` w węźle paliwa,
  między świeżym powietrzem (`air.burnGas`) a nim liniowo. Domyślnie takie same jak `burnGas`. Test 12.15.
- `BreakSensor.removed` (domyślnie 0): kruszalne więzy celu usunięte przez kompaktowanie, które sensor liczy jako
  zerwane. Wypełnia host (`Physics.ts` i `XpbdWorld.Compaction.cs`; gra go nie ustawia). Bez niego odczyt sensora
  pęknięć spada po kompaktowaniu, bo zerwane więzy znikają z bufora. Układ `Sensor` bez zmian (112 B).

Poprawki:

- Sypkie MPM (μ materiału > 0: żwir, piasek, gruz…) mają tarcie o kolidery (`Physics.setColliders`), jak dotąd
  o ściany świata i krawędzie XPBD: warstwa przy koliderze hamuje styczną prędkość względem niego o μ·p·dt/(ρ·dx),
  μ = materiał × `Collider.friction` (jak w kontakcie cząstki). Dotąd grid robił przy koliderze tylko poślizg,
  a kontakt cząstki z tarciem prawie nie zachodził — sypkie leżały na lodzie: kupka na koliderze rozlewała się
  w placek, a piaskownica z koliderów (redecathlon) odjeżdżała cała po lądowaniu zawodnika o ~40 cm (teraz ≤ 4 cm).
  Gry ze żwirem na koliderach zobaczą kupki zamiast placków. Woda (μ 0) bez zmian. Testy 5.28b, 5.28c.
- Bryły przebite na krzyż (np. cienkie deski, jedna przez drugą — spawn w zajęte miejsce, przebicie z rozpędu)
  wybuchały: przy docisku (podłoga) rozpędzały się do tysięcy wu/s, a na ekranie zostawały ścianki rozciągnięte
  przez pół świata. Kontakt cofał „świeże przejście przez krawędź” w całości, bez limitu depenetrationSpeed,
  także w parze przeplecionych ruchomych brył (tangled), którą jednocześnie rozplątywał resolvePenetrations —
  oba pchały te same cząstki w przeciwne strony. Para tangled milknie teraz w kontakcie w całości (rozplątuje
  ją sam resolver, z limitem prędkości). Przejścia przez nieruchome bryły i liny bez zmian. Test 5.63.
- Po rozszczepieniu wierzchołków kopia CPU `Physics.particles` zostawała krótsza niż `particleCount` (kopie
  z rozszczepienia powstają tylko na GPU). Bryła zespawnowana potem stała w tej tablicy pod indeksami o tyle
  przesuniętymi: `setParticleCollisionGroup` i `setParticleRopeEndpointAttached` wysyłały na GPU cudzą cząstkę,
  a kolejność więzów oceniała ich ruchomość po złych cząstkach. Odczyt licznika po rozszczepieniu doczytuje
  teraz kopie z GPU, zanim `xpbdSpawnSafe` znów pozwoli spawnować. Gry nic nie zmieniają. Test 5.65.
- Więzy odległości i kąta z `Physics.addConstraints` między cząstkami siatek dwóch różnych obiektów (złącza: spaw,
  sprężyna, staw przez dwie bryły) pękały po cichu, bez zdarzenia, przy pierwszym przebiegu rozszczepiania
  wierzchołków, czyli co 16 klatek, gdy w świecie jest jakakolwiek łamliwa bryła z siatką. `rewriteSplitConstraints`
  brał je za przekątne siatki, których końce trafiły do różnych komponentów. Teraz więz między różnymi obiektami
  zostaje na swoich indeksach. Przekątne i stawy wewnątrz jednego obiektu działają jak dotąd. Gry, które łączyły
  bryły takimi więzami, zobaczą, że złącza trzymają. Test 5.83.
- To samo w obrębie jednego obiektu: szpilki i stawy ragdolla toya (części bez wspólnych wierzchołków w jednym
  `MeshObject`) pękały co 16 klatek, gdy w świecie była łamliwa bryła. Nowe pole `isJoint` (`u8`, domyślnie 0)
  w `DistanceConstraint` i `AngleConstraint` oznacza więz, którego końce celowo leżą w różnych komponentach ścianek.
  Rozszczepianie zostawia taki więz na jego indeksach. Bez flagi więz spoza krawędzi ścianek z końcami w różnych
  komponentach to przekątna przez pęknięcie i dalej pęka. Unia więzów bez zmian (pole w wolnym bajcie ostatniego
  słowa). Typ wymaga pola: literały bez rzutowania `as S.Constraint` potrzebują `isJoint: 0` (mniam `ringBody.ts`,
  bosho-trash `labGrip.ts` uzupełnione, niezacommitowane). Brak pola w runtime daje 0. Ragdoll toya, wiązanie
  końców liny w loaderze i złącza Godota (`Joints`, `AttachRopeEnds`) ustawiają 1. Test 5.84.

## 0.2.0 — 2026-10-27

Sprawdzona z sandblasterem `d9a03a7` (jak 0.1.0). Wydanie pod pierwsze demo mniam (0.1.0).

Zmiany zachowania fizyki, które gra może zauważyć (stąd 0.x.0):

- Kontakt z CCD: punkt–odcinek i róg kolidera–krawędź rozwiązują przejście przez krawędź w czasie
  podkroku (edgeCrossing), szybka cząstka staje przed wejściem w kolider — napięta lina, szybka bryła
  i rzut w cienką ściankę nie przeskakują już na drugą stronę. Test 5.49, ławka (rodzina 7: bryły
  z gry).
- Półka (Collider.oneWay) łapie bryłę w swoim układzie (xpbd_acc.shelfBelow zamiast groupLow) —
  pochyła rampa nie przepuszcza leżącej bryły. Test 5.48.
- MPM nie zbiega się w punkty: kolider, grunt i ściany świata wypychają na losowy ułamek (½–1)
  odległości kontaktu, nowy przebieg mpmDeclump rozsuwa pary bliżej niż params.mpmDeclumpSpacing
  odstępu spoczynkowego. Testy 5.50, 5.51.
- Losowanie reakcji (spalanie, tlen) z numerem kroku (SimulationState.tick): cząstka stojąca w miejscu
  ze stałą temperaturą losowała co krok to samo. Inna sekwencja losowa wszystkich reakcji.
- Siatka MPM ma kanały co i water (MpmGridNode) — pod duszenie i mokre paliwo.

Nowe (bez zmian dla gier, które ich nie włączą):

- Reakcje: trociny płoną jak olej, tylko wolniej (mpmSplinterBurnRate, domyślnie 0.15); dym i para
  duszą ogień (mpmSmotherDensity), ciepło parowania wody (mpmBoilHeat), mokre paliwo nie płonie
  (mpmQuenchWater) — trzy ostatnie domyślnie wyłączone. Testy 2.26b–e.
- Solver więzów Jacobiego z przyspieszeniem Czebyszewa (params.jacobi; od 0.3.0
  domyślny) i ławka lin (`bun run bench`).
- Render: sypkie jako osobne ziarna (kamyczek, wiór), gaz jako miękka chmura (krycie Beer–Lambert,
  samocień) zamiast izolinii; Renderer.compositeGases / gasField jak compositeFluids / fluidField.
  W trybie obiektów cząstka ma prawdziwy promień.
- Nowy pakiet `@salina/kit` (bez zależności od fizyki): wejście kilku graczy (pady w układzie
  „standard", klawiatura z osobnym układem na gracza, mysz), mapa akcji z warstwami (ważniejsza
  przesłania źródła słabszej), przyciski, spusty i osie, zbocza bez gubienia tapnięć między odczytami;
  przypisania z nadpisaniami gracza w localStorage i wykrywaniem konfliktów (pod rebind). Rodzina pada
  z `Gamepad.id`, napisy i kolory przycisków (Xbox, PlayStation, Switch, nieznany), nazwy klawiszy
  w układzie gracza (Keyboard API). Ekran sterowania: rysunek pada w SVG z opisami z przypisań albo
  lista klawiszy, strony według kontekstu gry.
- Kit: stos ekranów UI (ScreenStack), ekran-lista (MenuScreen) z wierszami-ustawieniami (wartość,
  pasek, ←→) i sterowanie na stosie (ControlsScreen) — pauza, ekran startowy, ustawienia.
- Soundblaster.setVolume: głośność gracza 0..1 warstwy dźwięków fizyki (ustawienia gry).
- Kit: postacie mówią do graczy — CardScreen (karta na stosie ekranów, kilka stron, A dalej, Y
  pomiń), Barks (dymki w rogu, znikają po czasie czytania, czekają w pauzie), Checklist (lista zadań),
  style tekstu (kit-shout, kit-aside, kit-thing) i fillTokens ({akcja} → ikona przycisku). promptGlyph
  dla całej osi: gałka na padzie, klawisze kierunków na klawiaturze.
- Renderer.setOffscreen({ width, height }) i `output`: render do własnej tekstury zamiast na kanwę
  (null — z powrotem na kanwę); rozmiar, proporcje kamery, pole płynów i canvasToWorld idą wtedy
  z tekstury. Gra może złożyć kilka widoków i warstw na jednej kanwie — każda kanwa WebGPU
  odświeżana w klatce kosztuje w Chromium stałe ~3 ms głównego wątku procesu GPU. Test 12.1.
- Kit, wejście: pad gracza w slocie — stały numer, „auto" (ostatnio używany wolny) albo żaden,
  sloty zmienne w trakcie gry; padPressed / keyPressed / connectedPads (dołączanie wolnym
  urządzeniem); kółko myszy spowolnione (wheelStep px na krok, wheelGap ms między krokami).
- Kit, UI: karta postaci przewija strony (←→, tabPrev / tabNext), zamyka „close" albo potwierdzenie
  na ostatniej; Barks.note (komunikat bez postaci), dymki i lista zadań w prawym albo lewym rogu,
  portret na tle dymka; skala przez zmienne CSS --kit-scale (stos ekranów) i --kit-note-scale
  (dymki, lista zadań); ikony myszy jako klawisz z napisem (LMB, RMB) i przed klawiszami.
- Kit, UI: w MenuScreen wybór idzie za myszą (najechanie, tylko przy ruchu myszy); cienki, ciemny
  pasek przewijania paneli.

## 0.1.0 — 2026-10-25

Pierwsza wersjonowana wersja. Sprawdzona z sandblasterem `d9a03a7`.

- Publiczne API dla gier: `@salina/runtime` — AppEngine i ZoneSystem, typ Entity, siatki brył
  (`buildSolidMesh`, `resamplePerimeter`), masy i bazowe podatności materiałów XPBD, wielokąty,
  fizyka (zapis i wczytanie stanu, raport obiektów, kontakty grup, uderzenia i spalanie), Soundblaster,
  renderer i stałe silnika (`util`).
- Stan na to wydanie: XPBD (bryły, liny, kolidery bez cząstek w trybach passMpm / passXpbd, przypięte
  do cząstek), MPM (płyny, sypkie, gazy, parowanie, wsiąkanie, spalanie z dymem), strefy siły (64 sloty),
  raport obiektów z redukcji na GPU, renderables jako instancje SDF, zapis i wczytanie stanu silnika.
