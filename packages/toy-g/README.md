# Salina w Godocie

Otwórz `PolygonDemo.tscn`, wybierz `Solid`, zmień obrys narzędziami Polygon2D i uruchom scenę klawiszem F6. Chwyć bryłę lewym przyciskiem myszy (najbliższą cząstkę) i przeciągnij. Spacja buduje świat od nowa, a F3 pokazuje statystyki i resztę klawiszy (patrz `SalinaDebug2D`).

Węzły są w `addons/salina/`:

- `SalinaWorld2D` to świat. Przy starcie gry buduje wszystkie `SalinaSolid2D`, `SalinaRope2D`, `SalinaJoint2D`, `SalinaCollider2D` i `TileMapLayer` ze swojego poddrzewa, liczy krok na takcie fizyki i rysuje wszystkie żywe ścianki jednym elementem kanwy (`faces.gdshader`), w kolorach brył. Bryła ugina się, pęka i rozpada się na ekranie tak, jak na GPU. Przestrzeń symulacji to przestrzeń węzła jako (x, −y) / `PixelsPerUnit`, czyli y w górę i grawitacja ujemna. W Inspectorze ustawisz granice świata, grawitację, podkroki, iteracje, pękanie i materiały.
- `SalinaSolid2D` to Polygon2D, z którego `SolidMesh` buduje bryłę: materiał, statyczność, pełna bryła albo sam obrys, promień cząstek i odstęp między nimi (w jednostkach świata), próg pękania, sztywność, zginanie i temperatura. Dzieci typu Polygon2D są dziurami. W grze sam wielokąt się chowa, bo bryłę rysuje świat. Bryła z teksturą (`Texture` Polygon2D) ma w grze własny renderer (`faces_textured.gdshader`). UV liczą się przy spawnie tak, jak w Polygon2D: z `UV` (interpolacja w trójkątach wielokąta) albo z pozycji, a potem z `TextureOffset`, `TextureRotation` i `TextureScale`. Zapisują się na róg ścianki, więc zostają przy ściankach, gdy bryła się zgina, pęka i rozpada. `Color` barwi teksturę, a `TextureFilter` i `TextureRepeat` działają jak w węźle.
- `SalinaRope2D` to Line2D, z którego `SolidMesh.BuildRope` buduje linę albo drut (`Bending`): materiał, promień i odstęp węzłów, sztywność, temperatura. Końce z `AttachEnds` przywiązują się do najbliższej cząstki innej bryły w zasięgu max(8 promieni, 1.5 j.), a `PinStart` i `PinEnd` przybijają je w miejscu. W grze linę rysuje świat z pozycji cząstek (`rope.gdshader`), szeroką na `Width` i w kolorze `DefaultColor`.
- `SalinaJoint2D` łączy dwie bryły lub liny (`Body A`, `Body B`) w swoim położeniu, a bez `Body B` łączy A ze światem. `Pin` to zawias z opcjonalnym limitem kąta (stopnie zgodnie z ruchem wskazówek, jak obrót w Godocie), `Weld` to sztywny spaw, a `Spring` to tłumiona sprężyna do końca leżącego `Length` pikseli w dół osi y węzła, jak w DampedSpringJoint2D. `Disable Collision` wyłącza kontakt między łączonymi bryłami. Złącza buduje `Joints.Build` (patrz niżej). Sprężynę w grze świat rysuje jako zwoje między cząstkami jej końców (`spring.gdshader`): średnica `CoilWidth`, liczba zwojów `Coils`, grubość drutu `WireWidth`, kolor `SpringColor`. Zwojów jest zawsze tyle samo, więc rozciągnięta sprężyna się rozrzedza. Gdy pękną wszystkie jej więzy, znika. `DrawSpring` wyłącza rysowanie. Edytor rysuje ten sam kształt.

  Zawias może mieć silnik (`Motor`). W obu trybach obraca B względem A, a bez B obraca A względem świata:
  - `Spin` kręci z prędkością `MotorSpeed` (stopnie/s, zgodnie z ruchem wskazówek, jak `motor_target_velocity` w PinJoint2D). Cel obraca GPU, od rzeczywistego kąta (`AngleConstraint.motorSpin`), więc zablokowany silnik pcha dalej w swoją stronę.
  - `Servo` trzyma kąt `MotorTarget` liczony od ułożenia w scenie.

  `MotorTorque` to największy moment. `MotorDamping` hamuje obrót inny niż zadany, a serwo bez tłumienia buja. Demo ma moment 200 i tłumienie 100. Prędkość, cel i moment można zmieniać w trakcie gry (setter wysyła je do świata przez `Joints.SetMotor`). Tryb ustala się przy starcie.

  Silnik to osobne stawy kątowe bez limitu, po jednym na 8 najdalszych cząstek A, ze wspólnym momentem. Limit liczy się od celu silnika, więc w tym samym stawie jechałby razem z nim. Jedna lekka cząstka ciągnąca całą bryłę przez krawędzie spóźnia się, przestrzeliwuje i sama jest hamowana. Uśrednianie Jacobiego dzieli korektę cząstki przez liczbę jej więzów, więc efektywny moment jest kilka razy mniejszy od `MotorTorque`.
- `SalinaCollider2D` to AnimatableBody2D, którego prostokąty, kapsuły i okręgi `CollisionShape2D` stają się koliderami świata. Kształt z `One Way Collision` jest półką: trzyma to, co spadło na nią z góry (lokalne −y kształtu), a przepuszcza to, co nadlatuje z dołu albo z boku. `SalinaWorld2D.SetDropThrough(bryła, true)` puszcza bryłę w dół przez półki. `SurfaceSpeed` (px/s, dodatnia zgodnie z zegarem) robi z kolidera taśmociąg. W grupie „Pass through” jest kratka dla MPM (`PassMpm`, albo `PassMaterials` dla wybranych materiałów), daszek przepuszczający bryły (`PassXpbd`) i podłoga tylko dla jednej bryły (`OnlyBody`). Można go animować jak każdy AnimatableBody2D (AnimationPlayer, skrypt). Świat co takt fizyki wysyła przesunięte kształty do `XpbdWorld.MoveCollider`, który przesuwa je po podkrokach i podaje ich prędkość (`Collider.vel`) i prędkość kątową (`Collider.angVel`), więc platforma, także obracana (wiatrak, bęben), niesie tarciem to, co na niej leży. Zmiana rozmiaru, `Disabled`, `One Way Collision` i ustawienia węzła idą w trakcie gry przez `XpbdWorld.UpdateCollider`. Duży skok rozmiaru w jednym kroku wyrzuca to, co leży na koliderze, więc rozmiar warto zmieniać płynnie (tween).
- `TileMapLayer` w poddrzewie świata staje się terenem. Wielokąty kolizji z warstwy fizyki 0 wszystkich kafelków (z odbiciami i transpozycją z mapy) scalają się w kontury (`TileOutline`), z których `SolidMesh.BuildBoundary` buduje statyczne pętle jednostronnych krawędzi brzegowych. Tarcie cząstek pochodzi z `PhysicsMaterial` warstwy fizyki 0, jeśli TileSet go ma. Warstwa nadal rysuje się sama.
- `SalinaDebug2D`, wstawiony gdziekolwiek pod światem, to narzędzia do uruchomionej gry. Klawisze można zmienić w Inspectorze:
  - P: pauza.
  - N: krok w pauzie (`SalinaWorld2D.StepOnce`).
  - Spacja: reset, czyli świat budowany od nowa ze sceny.
  - Lewy przycisk myszy: przeciąganie najbliższej cząstki (`Drag`).
  - L: lupa. Opisuje cząstkę pod kursorem: bryłę (`SalinaWorld2D.BodyOf`), materiał, masę, prędkość, temperaturę, uszkodzenie, wilgotność i korozję.
  - O: overlay. Przełącza się po kolei: cząstki kolorowane prędkością, temperaturą, uszkodzeniem albo bryłą, potem więzy odległości kolorowane napięciem (czerwone przy progu pękania, a bez progu przy 10%).
  - F3: panel statystyk z krokiem, fps, liczbą cząstek, więzów, ścianek i zerwanych więzów oraz listą klawiszy.

  Lupa i overlay biorą dane z odczytu GPU co `RefreshFrames` klatek, więc spóźniają się o kilka klatek. W pauzie odczyt jest robiony tylko po kroku albo po zmianie trybu.
- `SalinaMaterial` to zasób (`.tres`) ze strojeniem jednego typu materiału. Świat bierze je z listy `Materials`, a resztę typów zostawia z domyślnymi wartościami Saliny. Przycisk „Load defaults of Type” wczytuje domyślne wartości wybranego typu.

## Woda, para i żwir

Uruchom `MpmDemo.tscn` klawiszem F6. Drewniana skrzynka wpada do wody, a po prawej osypuje się żwir. Spacja odtwarza scenę. W edytorze wybierz `Water`, `Steam` lub `Gravel` i zmień obrys narzędziami Polygon2D.

Dodaj `SalinaMpm2D` w poddrzewie świata i narysuj prosty wielokąt, także wklęsły. Przy starcie i resecie świat wypełnia obrys w granicach `Bounds`, do wspólnego limitu 16 384 cząstek. `Material Type` określa materiał, `Temperature` temperaturę w °C, a `Velocity` prędkość w jednostkach symulacji na sekundę (Y w górę). `Spacing` i `Particle Radius` są w jednostkach symulacji. Masa to gęstość materiału razy kwadrat odstępu. Kolor wielokąta służy do podglądu w edytorze.

Do ciągłego dopływu materiału dodaj `SalinaEmitter2D` w poddrzewie świata. Przykładem jest `Inlet` w `MpmDemo`. Okrąg pokazuje obszar emisji, a strzałka odpowiada drodze przez ćwierć sekundy przy prędkości początkowej. Obróć węzeł, żeby skierować strumień. Położenie i obrót można animować w grze.

- `Rate` określa liczbę cząstek na sekundę symulacji. Ułamki przechodzą na kolejne kroki. `Enabled` pozwala zatrzymać i wznowić emisję. Pauza świata wstrzymuje dopływ, a pojedynczy krok go uwzględnia.
- `Radius` to promień źródła w jednostkach symulacji. Zero oznacza punkt. `Particle Radius` to promień cząstki. Jak w sandboxie masa emitowanej cząstki wynosi gęstość razy kwadrat jej promienia.
- `Velocity` jest lokalna względem obrotu emitera, z dodatnim Y w górę. Skala węzła nie zmienia szybkości ani promienia.
- Po zapełnieniu bufora kolejne cząstki mogą zastępować najstarsze. Restart odtwarza wypełnienia i zeruje licznik emisji.

`SalinaWorld2D` tworzy warstwę MPM przy pierwszych cząstkach. Rysuje ją pod bryłami XPBD z `ZIndex = -1`. Zmiany kamery działają także przy `Paused = true`. `XpbdHost.Mpm` udostępnia pięć tekstur `Texture2Drd`. Ich RID-y mogą się zmienić po zmianie rozdzielczości.

| Tekstura | Zawartość |
|---|---|
| `Image` | Obraz w rozmiarze viewportu z premultiplikowaną alfą, kolejno gaz, płyn i ziarna |
| `FluidField`, `GasField`, `GrainField` | Wygładzone pola RGBA16F w połowie rozdzielczości na każdej osi. RGB to suma kolorów ważonych gęstością, A to suma wag |
| `MotionField` | Ruch płynu w tej samej siatce. RG to ważona suma wektorów prędkości, B to ważona suma ich długości, A to suma wag |

Osiem programów z artefaktu renderera czyta bufor `mpm_particles` symulacji i tekstury na głównym urządzeniu Godota. `mpmSplat` zapisuje cztery pola w jednym przebiegu, następnie każde pole jest wygładzane. Kompozycja gazu i płynu oraz rysowanie ziaren trafiają do wspólnego obrazu. Odczyt pikseli na CPU służy wyłącznie testom.

## Strefy, ciepło i reakcje

Uruchom `ZonesDemo.tscn`. Po lewej grzałka zagotowuje wodę w kotle, a para skrapla się pod chłodnicą. W środku wir miesza żwir. Strefa spin obraca przypięte koło, a pompa wypompowuje basen po prawej. Odpływ na dnie zabiera tylko wodę, więc żwir zostaje.

Strefa to `Area2D` z dziećmi `CollisionShape2D`. Każdy włączony kształt zajmuje jeden slot strefy świata, a Godot daje uchwyty do zmiany rozmiaru. Prostokąt daje box. Koło daje okrąg, a przy nierównej skali elipsę. Kapsuła daje box z zaokrąglonymi rogami. Własna grawitacja, tłumienie i monitorowanie `Area2D` nie działają w Salinie. Świat co takt fizyki porównuje strefy ze stanem wysłanym w poprzednim takcie i wysyła tylko zmienione sloty (`XpbdWorld.SetZone`, pompy przez `SetTransfers`). Dlatego strefy można przesuwać i animować, a ich ustawienia zmieniać w trakcie gry.

- `SalinaForceZone2D`, pole `Field`:
  - `Force` i `Gravity` pchają stałym `Acceleration` (wu/s², Y w górę, w układzie węzła, więc obrót węzła zmienia kierunek). `Gravity` dodaje wyporność: gaz unosi się albo opada zależnie od gęstości, a ciepły płyn jest lżejszy.
  - `Cone` to wentylator z wierzchołkiem w środku kształtu, dmuchający wzdłuż `Acceleration`. Zasięgiem jest promień koła.
  - `Vortex` to wir. Dodatnie `Strength` kręci zgodnie z ruchem wskazówek zegara na ekranie, jak dodatni obrót w Godocie.
  - `Radial` przyciąga do środka przy dodatnim `Strength` i odpycha przy ujemnym.
  - `Drive` to serwo prędkości do wartości `Acceleration` czytanej jako prędkość, z szybkością `Drive Gain` i limitem `Drive Max Accel`.
  - `Spin` obraca bryłę `Target` wokół jej środka masy z prędkością `Strength` w rad/s. Dodatnia wartość oznacza obrót zgodny z ruchem wskazówek zegara.
  - `Target` ogranicza strefę do jednej bryły albo liny i wtedy MPM jej nie widzi. Slot czeka pusty, aż bryła się zespawnuje. `Materials` zawęża działanie na MPM do zaznaczonych materiałów, a `Tear` rwie więzy łamliwych brył w strefie.
- `SalinaHeater2D`: bryły i cząstki MPM w kształcie dążą do `Target Temperature` (°C) w tempie zależnym od `Power`. `Affect Solids` i `Affect Mpm` wybierają, na co strefa działa. Ujemna różnica temperatur chłodzi.
- `SalinaDrain2D`: cząstki MPM, które wejdą w kształt, znikają. `Materials` zawęża odpływ do zaznaczonych materiałów (żaden zaznaczony oznacza wszystkie).
- `SalinaPump2D`: kształty to wloty, a cząstki wychodzą w kole `Outlet Radius` wokół węzła `Outlet` z prędkością `Outlet Velocity` w układzie wylotu. `Rate` ogranicza liczbę cząstek na sekundę na wlot, a `Max Packing` zatrzymuje pompę przy zatkanym wylocie.

Grupa „Heat and reactions” w `SalinaWorld2D` ustawia `Reactions` (spalanie, wrzenie, rozpuszczanie), `Ambient Temperature` z szybkością `Ambient Cooling`, `Ambient Air` (tlen z powietrza dla ognia) i `Evaporation Rate` (parowanie z powierzchni wody). Wartości domyślne pochodzą z `createDefaultSimulation()`. Grawitacja świata (slot sił 0) ma teraz wyporność jak w sandboxie, więc para i dym się unoszą.

Sloty: 64 siły (w tym grawitacja), 16 grzałek, 32 odpływy, 256 pomp. Kształty ponad limit przepadają z ostrzeżeniem.

## Gruz i spalanie

Uruchom `DebrisDemo.tscn`. Po lewej trzy bryły spadają na kliny. Szklana tafla pęka na odłamki szkła. Papierowy worek z `Contents = Salt Grain` wysypuje sól zamiast strzępów papieru. Skalna płyta sypie okruchami, bo materiał skały w świecie ma `Debris = Crumbs`. Po prawej solanka wrze na grzałce i zostawia sól, a olej na drugiej grzałce płonie.

Martwa ścianka pękającej bryły sypie ziarna MPM na swoim trójkącie, z jego prędkością. Ziaren jest tyle, ile mieściło pole ścianki przy spawnie. Ich materiał wybiera się w tej kolejności:
1. zawartość bryły (`SalinaSolid2D.Contents`), z temperaturą bryły, także poniżej zera (woda z zimnego balonu jest lodem);
2. paliwo, gdy ścianka była gorętsza niż zapłon jej materiału: drewno, papier i tkanina dają drzazgi, a plastik, guma i styropian złom;
3. gruz materiału (`SalinaMaterial.Debris`, domyślnie wybór Saliny: skała i ceramika → żwir, szkło → odłamki, drewno i papier → drzazgi, lód → woda, sól → sól, plastik → złom, galareta i jedzenie → okruchy, reszta → złom).

`NoDebris` w bryle wyłącza ziarna całkiem (podpory, wnętrze pustej skorupy).

Grupa „Debris” w `SalinaWorld2D` ustawia `Fracture Grains` (ziarna z martwych ścianek), `Fracture Grain Fill` (jaka część pola ścianki się sypie) i `Grain Spacing` (odstęp ziaren, od niego masa gęstość · odstęp² i promień 1.4 · odstęp). W grupie „Heat and reactions” `Salt Per Brine` mówi, ile ziaren soli jest w cząstce solanki. Wyschnięta cząstka zostaje jednym ziarnem, a resztę dosypuje host obok niej. `Report Combustion` włącza sygnał `FuelBurnt(position, mass, material)` dla każdego paliwa MPM, które spłonęło do końca, kilka klatek po kroku.

## Sensory, raporty i dźwięki

Uruchom `SensorsDemo.tscn`. Drewniana kula wpada do kosza, szklana tafla pęka na klinie, woda napełnia zbiornik, a druga porcja wody spływa do odpływu. Każdą z tych rzeczy liczy inny sensor.

`SalinaSensor2D` to strefa (Area2D) z odczytem dla gameplayu. GPU liczy sensory po każdym kroku, a świat czyta je co trzeci krok, kilka klatek później. Wynik trafia do `State` (ułamek 0–1), `Count` i `IsTriggered`. Sygnał `Updated` przychodzi przy każdym odczycie, a `Triggered` i `Released` przy przejściu przez `Threshold`. Rodzaj wybiera `Kind`:
- `Region` liczy, jaka część cząstek leży w pierwszym `CollisionShape2D` sensora. Cząstki są z bryły lub liny `Target` albo, bez celu, z całego świata. `Include Mpm` dolicza wtedy cząstki MPM (wodę, gaz, ziarna). Sensor z celem czeka wyłączony, aż cel się zespawnuje.
- `Break` liczy, jaka część zrywalnych więzów `Target` (albo świata) pękła. Nie ma kształtu.
- `Absorb` liczy cząstki MPM zabrane od startu świata przez odpływy i pompy z tym samym `Tally` (1–64, nowe pole w `SalinaDrain2D` i `SalinaPump2D`). `Counts` rozbija je na materiały (indeks = `MpmType`). Nie ma kształtu.

Przesunięcie sensora albo zmiana jego ustawień w trakcie gry dociera do świata w następnym takcie. Zmienione sensory idą do świata pojedynczo (`XpbdWorld.UpdateSensor`), więc przesunięcie jednego nie gubi odczytów pozostałych. Sensorów może być najwyżej 64.

Grupa „Reports and sound” w `SalinaWorld2D`:
- `Object Reports` co klatkę robi raport wszystkich obiektów (`ObjectReport`, sygnał `ObjectReported`). Raport podaje liczbę cząstek, masę, środek masy, prędkość, punkt kotwicy, prostokąt, krawędzie brzegowe i ich rozciągnięcie, pole, ścianki i ścianki wywinięte. `Contacts(group)` podaje kontakty grupy z całego kroku: podparcie, boki, sufit, rodzaj podłoża (`ContactFlags`) i kontakt z płynem oraz ziarnami. Kontakty zbierają się tylko dla grup z `XpbdWorld.Groups.SetContactReport` i tylko z koliderów, brył i MPM, a nie ze ścian świata. Raport w danej chwili daje też `XpbdWorld.ReadObjectReport`.
- `Contact Sounds` włącza zderzenia dla dźwięku. Sygnał `Impact(position, energy, material, group)` przychodzi co trzecią klatkę, najwyżej 4 naraz. Energia to 1 − exp(−m·v² / `Audio Energy Reference`), czyli 0–1. Ciche zderzenia (poniżej `Audio Min Energy`) i powtórki tego samego materiału i grupy tuż po sobie (cooldown jak w `events.ts`) przepadają.

Bryła, która właśnie spadła, przez mniej więcej sekundę podskakuje o kilka pikseli i wtedy dotyka podłoża tylko w części kroków. Pojedynczy raport z tego czasu może więc nie mieć podparcia, dlatego lepiej patrzeć na kilka raportów z rzędu. Potem bryła cały czas dotyka podłoża. Wielokąt (np. kula z ośmiu boków) jeszcze kilka sekund kołysze się na boki coraz wolniej.

## Kompaktowanie

Uruchom `CompactionDemo.tscn`. Szyba pęka na klinie, `D` zamienia skrzynię w drzazgi, a `F` usuwa kawałki szyby. Płytka z teksturą, wahadło na zawiasie i lina spawnują się po nich, więc ich indeksy się przesuwają, a one działają dalej.

Kompaktowanie przepisuje bufory XPBD od zera bez wybranych cząstek, zerwanych więzów (poza krawędziami szczelin, z którymi zderza się MPM) i martwych ścianek. Zachodzi w trzech przypadkach:
- Skan sierot (`Compact Orphans` w grupie „Debris”, domyślnie włączony) co 15 kroków usuwa wierzchołki, które pękanie zostawiło bez żywych ścianek. Przy `Fracture Grains` ich masa wysypała się już ze ścianek, bez tego idą w MPM. Po śmierci ścianek trzy kolejne skany dzielą rozciętą siatkę na kawałki we własnych grupach kolizji, żeby kawałki zderzały się ze sobą. `Release Static Fragments` puszcza odcięty mniejszy kawałek statycznej siatki.
- `SalinaWorld2D.Degrade(body, toMpm)` zamienia bryłę albo linę w MPM: jej zawartość albo gruz materiału, kratkę ziaren co `Grain Spacing`. Z `toMpm = false` bryła po prostu znika.
- `SalinaWorld2D.DegradeFragments(pick, toMpm)` zabiera kawałki brył (spójne po niezerwanych więzach, bez cząstek statycznych), które wybierze `pick`. Ten dostaje objectId, liczbę cząstek i środek kawałka.

Kompaktowanie robi jeden blokujący odczyt na wątku renderowania, nie pauzuje kroku na kilka klatek jak `Physics.ts`. Po nim indeksy cząstek, więzów i ścianek są inne. Świat przemapowuje `Spawned` brył i lin, złącza (`Built`), sprężyny, renderery lin i tekstur oraz `Particles`, a potem wysyła sygnał `XpbdCompacted`. Mapę stary → nowy daje zdarzenie C# `Compacted`. Bryła, z której nic nie zostało, ma `Spawned == null`, a sensory nadal ją widzą pod dawnym objectId: sensor pęknięć pokazuje wtedy 1, a sensor obszaru 0. Więzy usunięte przy kompaktowaniu liczą się dla sensorów jako zerwane (`BreakSensor.removed`).

## Zapis świata

`SalinaWorld2D.SaveState(path)` zapisuje działający świat do pliku (`user://…`), a `LoadState(path)` wczytuje go z powrotem do tej samej sceny. Są też wersje na bajtach (`SaveState(Action<byte[]>)`, `LoadState(byte[])`). Zapis obejmuje XPBD (cząstki, więzy, ścianki, maski grup, liczniki usuniętych więzów dla sensorów) i MPM (żywe cząstki). Obejmuje też to, co wiedzą węzły: zakresy `Spawned`, złącza, sprężyny, UV płytek z teksturą, bryły usunięte przy kompaktowaniu i liczniki kroków. Węzły szuka się po ścieżce od świata. Węzeł, którego teraz nie ma, jest pomijany. Po wczytaniu przychodzi sygnał `StateLoaded`. Odczyty sensorów startują od zera.

Format jest binarny: rekordy są zapisane tak, jak leżą w buforach GPU. Plik ma w nagłówku skrót układu rekordów (`WorldSnapshot.Layout`, z kodeków i enumów schematu). Zapis z innego schematu (nowe pole, inna kolejność materiałów) jest odrzucany, zanim cokolwiek się zmieni. `Physics.ts` zapisuje JSON po nazwach pól, więc przenosi się między wersjami schematu, ale jest wolniejszy i większy. Zapis robi jeden blokujący odczyt na wątku renderowania. Wczytanie podmienia bufory przed następnym krokiem, także w pauzie.

## Edytor

Wtyczka `addons/salina/plugin.cfg` (włączona w `project.godot`) dodaje do paska edytora 2D przełącznik „Salina mesh” i licznik budżetu.
- **Przełącznik** rysuje nad sceną to, co zbuduje świat w grze. Bryły, liny i teren z kafelków pokazują ścianki, krawędzie brzegowe i cząstki w ich prawdziwym promieniu, a cząstki statyczne są pomarańczowe. Podgląd przebudowuje się po każdej zmianie w historii undo, więc widać, jak `Spacing` i `Radius` zmieniają siatkę. Stan przełącznika zapisuje się w metadanych projektu edytora.
- **Licznik** podaje liczbę cząstek, więzów i brył największego świata w scenie, na tle limitów świata. Po przekroczeniu robi się czerwony.

`SalinaSolid2D` ostrzega w drzewie sceny, gdy nie leży pod światem albo gdy z jego wielokąta nie da się zbudować bryły. Węzły Saliny są `[Tool]`, bo edytor buduje z nich siatki tym samym kodem co gra (`SalinaWorld2D.RefreshPreview`, rysuje `SalinaMeshPreview`).

Wtyczka jest w GDScript (`salina_plugin.gd`). Klasa dziedzicząca po `EditorPlugin` w assembly gry wymaga `GodotSharpEditor`, którego uruchomiona gra nie ładuje. Wtedy nie ładuje się żaden skrypt z assembly i gra staje.

Ścianki sięgają do środków cząstek, więc bryła na ekranie jest o promień cząstki mniejsza od tej, która się zderza. Martwe ścianki znikają z obrazu bryły, a w ich miejscu sypią się ziarna MPM (zob. „Gruz i spalanie”).

Sygnał `ConstraintsBroken` świata podaje indeksy więzów pękniętych w kroku, kilka klatek później. Zakres więzów bryły jest w `SalinaSolid2D.Spawned`.

W `materials/bosho/` są presety wszystkich 15 materiałów brył z bosho-trash. Generuje je `bun packages/toy-g/materials/bosho.ts`, a w skrypcie jest opisane, skąd pochodzą wartości. Próg pękania przedmiotu z bosho siedzi w `BreakScale`, więc bryła z domyślnym progiem 0.1 pęka przy wydłużeniu z gry, np. szkło przy 6%. `PolygonDemo` używa ich wszystkich.

Domyślna scena `Main.tscn` uruchamia linę XPBD. Strzałki lewo i prawo popychają koniec liny, a Spacja przywraca pozycję początkową.

Wymagane są Godot 4.8 .NET, SDK .NET 10, Bun, Vulkan oraz `naga`, `glslangValidator`, `spirv-opt`, `spirv-val` i `spirv-dis` w `PATH`. Shadery graficzne kompiluje Naga wprost do SPIR-V, a `spirv-dis` podaje bindingi każdego etapu. Dla etapu vertex programu `mpmParticles` skrypt wykonuje dodatkowo `spirv-opt --ssa-rewrite`, żeby uniknąć błędu walidacji Vulkan po załadowaniu przez Godota 4.8.

Na NixOS `nix develop` z katalogu głównego repozytorium udostępnia Godota 4.8 .NET, SDK .NET 10, Bun, glslang 16.4, SPIRV-Tools i naga 29.0.1 (z `wgpu-utils`), z którymi build i smoke testy przechodzą. Nixpkgs ma tylko Godota 4.7.2, więc flake pakuje oficjalną binarkę 4.8 z GitHuba (`nix build .#godot-mono`). Przy zmianie wersji podmień `godotVersion` i `hash` w `flake.nix`, a w `ToyG.csproj` wersję `Godot.NET.Sdk`.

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
godot-mono --path packages/toy-g res://MpmDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://ZonesDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://DebrisDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://SensorsDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://CompactionDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://JointsDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://LevelDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://PlatformsDemo.tscn -- --smoke-test
godot-mono --path packages/toy-g res://RuntimeTest.tscn
godot-mono --path packages/toy-g res://PerfTest.tscn
godot-mono --path packages/toy-g res://PolygonDemo.tscn -- --screenshot=/tmp/shot.png,120
godot-mono --path packages/toy-g -e res://LevelDemo.tscn -- --salina-editor-shot=/tmp/editor.png
```

`--salina-editor-shot` otwiera edytor, włącza podgląd siatki (bez zapisywania przełącznika), zapisuje obraz okna edytora i kończy proces.

Smoke test `PolygonDemo` sprawdza nowe węzły: spawn, dziurę bez cząstek, lądowanie na prostokącie i na okręgu, przypięcie cząstki, kolor ścianek i liny na ekranie oraz linę przywiązaną do ciężarka. Smoke test `JointsDemo` sprawdza każde złącze: oś zawiasu stoi w miejscu, a deska się wokół niej obraca, limit zatrzymuje klapę przy 30°, przyspawana skrzynka nie odpada od półki, a ciężarek wisi na sprężynie, której zwoje widać na ekranie w każdym przekroju. Wiatrak kręci się z prędkością 90°/s, a ramię na serwie stoi przy −45°. Po zmianie w trakcie gry wiatrak kręci się w drugą stronę, a ramię przechodzi na +30°. Smoke test `LevelDemo` sprawdza teren z kafelków i windę: liczbę konturów (podłoga z pagórkiem i półką, pierścień i jego dziura), skrzynkę na podłodze i jej teksturę (czerwona lewa i niebieska prawa połowa na ekranie, UV z interpolacji równe domyślnym), kulki staczające się z rampy i z rampy odbitej w mapie oraz skrzynkę, którą winda z AnimationPlayera wiezie razem ze sobą. Smoke test `PlatformsDemo` sprawdza, czy flagi koliderów doszły do świata. Sprawdza półkę jednostronną: trzyma skrzynkę z góry, przepuszcza tę, która zaczęła pod jej wierzchem, i po `SetDropThrough` puszcza skrzynkę w dół. Kratka zatrzymuje kamień i przepuszcza wodę, a podłoga areny trzyma tylko gracza. Taśmociąg wiezie paczkę 40 px/s, obracany bęben (`Collider.angVel`) spycha klocek ze szczytu, otwarta klapa (`Disabled`) zrzuca wieko, a rosnący słupek (rozmiar kształtu) podnosi klocek. Kulka nie wpada w słupek-kapsułę. Smoke test `ZonesDemo` sprawdza sloty stref w świecie (wir, grzałki, odpływ z filtrem, wylot pompy, pusty slot spin przed spawnem koła), obrót koła zgodny z ruchem wskazówek zegara, moment pędu żwiru w wirze, wrzenie w kotle, wypompowany basen, odpływ zabierający wodę bez żwiru oraz wyłączenie grzałki i zmianę temperatury otoczenia w trakcie gry. Smoke test `DebrisDemo` idzie jeden krok na klatkę, jak gra, żeby odczyty zdarzeń nadążały (`SalinaDemo.StepFrames`). Sprawdza odłamki szkła, sól z worka (bez strzępów papieru), okruchy zamiast żwiru ze skały, co najmniej trzy ziarna soli na wyschniętą cząstkę solanki, ubytek oleju z sygnałami `FuelBurnt` (tylko oleju) i wyłączenie ziaren w trakcie gry. Smoke test `SensorsDemo` sprawdza sensory w świecie (cel czekający na spawn kuli), kulę w koszu (jedno wyzwolenie więcej niż zwolnień), pęknięcia tafli, wodę w zbiorniku, licznik odpływu tylko z wodą, raport kuli (położenie, cząstki, ścianki, podparcie na koliderze z kolejnych raportów), dźwięki zderzeń w zakresie 0–1, świeżość raportu i zwolnienie celu po przesunięciu sensora. Smoke test `CompactionDemo` sprawdza skan sierot pękniętej szyby (kawałki w co najmniej dwóch grupach), rozpad skrzyni w drzazgi i usunięcie kawałków szyby. Po każdym kompaktowaniu sprawdza, że zakresy brył, liny i osi zawiasu zawierają ich własne cząstki, a więzy zawiasu sięgają osi. Na koniec sprawdza, że zawias trzyma wahadło, a płytka pokazuje obie połowy tekstury. Potem zapisuje świat do pliku, rozbija płytkę, puszcza sekundę ruchu i wczytuje zapis. Sprawdza, że każda cząstka XPBD i liczba cząstek MPM wracają bit w bit, węzły mają zapisane zakresy, a płytka znowu pokazuje teksturę. Sprawdza też, że świat po wczytaniu działa dalej (zawias, kompaktowanie), a trzy złe zapisy (nie zapis, inny układ, ucięty) są odrzucane bez zmiany świata. Dema dziedziczą po `SalinaDemo` (`--smoke-test`, `--screenshot`). Narzędzia daje im węzeł `SalinaDebug2D`. Po smoke teście każdego dema `SalinaDemo` sprawdza je w pauzie: jeden krok, każdy tryb overlayu z nowego odczytu i lupę, która nazywa bryłę cząstki. `--screenshot` zapisuje obraz gry po podanej liczbie klatek.

`PerfTest.tscn` to zgrubne porównanie szybkości z `Physics.ts` na tym samym GPU. Najpierw `bun run test --suite perf` buduje scenę z `bench 0` (bryły na podłodze z terenu, 10 lin) w trzech rozmiarach: około 2.4, 9 i 20 tysięcy cząstek. Każdą zapisuje do `generated/perf/` razem z czasem TS. Potem `PerfTest.tscn` wczytuje te same światy i mierzy je tak samo: 60 kroków rozgrzewki, trzy serie po 120 kroków nagrywanych bez czekania, na końcu serii czekanie na GPU (`XpbdWorld.WaitForGpu`). Wypisuje medianę ms na krok i czas samego nagrywania po obu stronach. Godot jest bez trybu headless, więc scena otwiera okno.

`RuntimeTest.tscn` sprawdza sam runtime GPU bez fizyki. Porównuje radix sort wycinków bufora z sortem na CPU, sprawdza kolejność kopii, czyszczenia i aktualizacji w jednym nagraniu oraz sloty i epoki `ReadbackRing`.

## Biblioteka

Host fizyki jest w `packages/godot/Salina.Godot.csproj`, a `ToyG.csproj` dołącza go przez `ProjectReference`. Biblioteka nie zawiera węzłów sceny (te są w `addons/salina/`, bo Godot rozpoznaje skrypty tylko w projekcie). Składa się z kodeków ze schematu (`SalinaGpu.g.cs`, `SalinaEngine.g.cs`) i z rdzenia w `Runtime/`:

- `GpuManifest` czyta `physics.json`. Zna bufory, programy i pominięte programy razem z powodem.
- `GpuRuntime` tworzy bufory manifestu przy pierwszym użyciu w pojemności z artefaktu i kompiluje programy. Uniform sety trzyma w cache według programu, grupy i obiektu `Bindings`. `Bindings` podstawia własny bufor pod nazwę wiązania, np. osobny `state_raw` dla każdej iteracji Jacobiego. Twórz go raz i używaj ponownie.
- `CommandRecorder` nagrywa krok w kolejności wywołań. Kolejne dispatche trafiają do jednej compute listy z barierą po każdym. Godot zabrania `buffer_clear`, `buffer_copy` i `buffer_update` przy otwartej liście, więc te operacje najpierw ją zamykają. Tak samo działa `batchCompute` w `Physics.ts`.
- `GpuRuntime.ReadAsync` to jedyna droga odczytów asynchronicznych. Runtime liczy odczyty w locie, a `Dispose` najpierw kończy je jednym blokującym odczytem (Godot dostarcza wtedy zaległe) i dopiero potem zwalnia zasoby. Odczyt pozostawiony w locie Godot kończy przy zamykaniu, już po .NET, i proces dostaje segfault. Odczyt do zwolnionego bufora też sięga do zwolnionej pamięci.
- `ReadbackRing` odpowiada pierścieniowi z `readback.ts`. Krok kopiuje dane do wolnego slotu staging, może zaraz potem wyczyścić źródło, a `BufferGetDataAsync` oddaje kopię po kilku klatkach. `Invalidate` unieważnia odczyty w locie.
- `RadixSort` to port `RadixSort.ts`. Godot wiąże tylko całe bufory, więc sort kopiuje wycinki wejścia do własnych buforów, a wynik kopiuje z powrotem.

Fizyka jest w `Physics/`:

- `XpbdWorld` to pętla kroku XPBD z `Physics.ts` w tej samej kolejności przebiegów: strefy, kolidery, kolizje brył, przewodzenie ciepła, kotwice i focus. Świat zmienia się w trakcie gry przez `SpawnMeshObject`, `AddConstraints`, `RemoveConstraint`, `SetAnchorPos`, `PinParticle`, `AddForce`, `MoveCollider`, `UpdateCollider` i `ReserveContactGroups`. `MoveCollider` nie ma odpowiednika w `Physics.ts` (gra TS robi to samo w `onSubstep`), a `UpdateCollider` to `setColliders` dla jednego slotu.
- Strefy zmienia w trakcie gry `XpbdWorld.SetZone(ZoneKind, slot, GameObject)`, który zapisuje do GPU tylko ten slot, a pompy zmienia `SetTransfers`. Można też zmienić `Simulation` i wywołać `MarkSimulationDirty`, wtedy cała tablica idzie przed następnym krokiem.
- MPM (ciecze, sypkie, gazy) liczy się w tym samym podkroku co w `Physics.ts`. Kolejno idą sortowanie po komórkach, P2G, siatka, G2P, rozpychanie zbitych cząstek, kolizje MPM↔XPBD (reakcja wraca do brył), pompy i strefy. Cząstki dodaje `SpawnMpm`, który najpierw zajmuje martwe sloty znane z ostatniego `ReadMpmParticles`. `ClearMpm` czyści cały bufor. Te trzy operacje udostępnia też `XpbdHost`. Brakuje jeszcze pola powietrza.
- Gruz i spalanie (`Physics/Debris.cs`): krok kopiuje pierścienie martwych ścianek (`FaceDeaths`) i spalań (`Spatials.burns`) do `ReadbackRing`. Z kopii powstają ziarna ścianek (`FractureGrains`, `FractureGrainFill`, `FractureMaterials`), dosypka soli z solanki (`mpmBrineGrains` > 1) i zdarzenia `CombustionEvents` (w `XpbdHost` zdarzenie, przy którym pierścień czyta się tylko wtedy, gdy ktoś słucha). Ziarna z odczytu spawnuje dopiero następny krok. Godot oddaje odczyt asynchroniczny na początku klatki, a `buffer_update` wydany w tym callbacku nie trafia na GPU (cząstki zostają zerami). Dlatego callback `ReadAsync` nie powinien pisać do buforów.
- Kompaktowanie (`Physics/XpbdWorld.Compaction.cs`): `DegradeObjects`, `DegradeParticles` i `DegradeFragments` jak w `Physics.ts`, ale synchronicznie: jeden blokujący odczyt alokatora, cząstek, więzów i ścianek zamiast pauzy kroku do powrotu odczytów. Skan sierot czyta stopnie strukturalne asynchronicznie co 15 kroków, a usuwa je dopiero na początku następnego kroku, bo callback odczytu nie może pisać do buforów. `Compacted` dostaje `CompactionMap` (cząstki, więzy i także ścianki, których `Physics.onXpbdCompacted` nie daje). `ParityTest` wyłącza skan (`CompactOrphans = false`).
- Zapis (`Physics/WorldSnapshot.cs`, `Physics/XpbdWorld.Snapshot.cs`): `XpbdWorld.Export()` i `Import(WorldSnapshot)`, w hoście `XpbdHost.Export(receive)` i `Import`. `WorldSnapshot.Write/Read` to format binarny ze skrótem układu rekordów. Odpowiednik `exportXpbd`/`importXpbd` i `exportMpm`/`importMpm` z `Physics.ts`, ale bez nazw pól.
- Sensory i raporty (`Physics/Reports.cs`): `XpbdWorld.SetSensors` zapisuje cały zestaw (do 64), a `UpdateSensor` jeden slot bez gubienia odczytów pozostałych (tego nie ma w `Physics.ts`). Odczyty przychodzą w `SensorsUpdated` co trzeci krok. `ObjectReported` dostaje `ObjectReportSnapshot` (raport obiektów razem z kontaktami grup) co krok, a starszy odczyt nigdy nie nadpisuje nowszego. `ReadObjectReport` robi raport od razu. `AudioImpacts` włącza zderzenia na GPU i oddaje `ContactSound[]` z `AudioImpactDecoder`. W `XpbdHost` wszystkie trzy to zdarzenia, a odczyt działa tylko wtedy, gdy ktoś słucha.
- Pękanie (`XpbdWorld.Fracture`, domyślnie włączone) działa jak w `Physics.ts`. Więzy pękają od przeciążenia, a krawędzie od przecięcia (`TearOnCrossing`). Wiszące krawędzie się odrywają, a ścianki z pękniętym bokiem giną. Co 16 klatek wierzchołki między rozłączonymi grupami ścianek rozszczepiają się na nowe cząstki. Liczby cząstek i więzów po rozszczepieniu wracają odczytem asynchronicznym, a `SynchronousSplitReadback` czeka na nie w tej samej klatce. `ConstraintsBroken` podaje indeksy więzów pękniętych w kroku, kilka klatek później. Osierocone wierzchołki usuwa i rozcięte kawałki rozdziela na grupy kolizji kompaktowanie (wyżej).
- `GroupMasks` (`XpbdWorld.Groups`) to port `groupMasks.ts`: kolizje między grupami, duch, przelatywanie przez półki, raport kontaktów, napęd stopy i sprzężenie z MPM.
- `MeshPrep` to port `mesh.ts`. Spawn używa go do UV, nawinięcia ścianek, pola spoczynkowego i strony bryły krawędzi brzegowych.
- `RecordTexture` kopiuje rekordy z GPU do tekstury dla shaderów CanvasItem: pozycje cząstek (`positions.comp`) albo ścianki (`faces.comp`, martwe jako −1). Tekstura rośnie razem z liczbą rekordów, a obiekt `Texture2Drd` zostaje ten sam, więc materiały, które go trzymają, nie wymagają zmian.

Budowa brył jest w `Mesh/` i działa bez GPU:

- `SolidMesh` to port `sandbox/src/loader/solidMesh.ts`. `Build` tworzy pełną bryłę z wielokąta z dziurami albo pętlę obrysu (`SolidFill.Outline`). `BuildTriangles` przyjmuje gotową triangulację, a `BuildRope` linę lub drut z łamanej. `Rectangle`, `Diamond` i `Ellipse` dają wielokąty kształtów z loadera. Masa, rodzaje więzów, cross-brace i progi pękania są jak w loaderze. Wynik (`BuiltMesh`) idzie do `XpbdWorld.SpawnMeshObject`.
- `GridMesh` to port `engine/src/core/Mesh.ts`: obrys podzielony co krok, siatka wnętrza i triangulacja Delaunaya z `Geometry2D` zamiast d3-delaunay.
- `TileOutline.Merge` scala stykające się wielokąty (kafelki) w kontury z bryłą po lewej: zewnętrzne przeciwnie do wskazówek, dziury zgodnie. Krawędzie dzieli w miejscach, gdzie leży róg innego wielokąta, wspólne krawędzie się znoszą, a dwa kafelki stykające się rogiem dają dwie pętle. `SolidMesh.BuildBoundary` robi z takich pętli statyczny teren bez ścianek, z ostrymi rogami.
- `ImageOutline` wycina obrys największej wyspy obrazka z dziurami przez `BitMap.OpaqueToPolygons`. Puste są piksele przezroczyste i w kolorze klucza (cyjan), jak w `imageMesh.ts`. Godot zwraca tylko zewnętrzne obrysy, więc dziury pochodzą z odwróconej maski.
- `XpbdWorld.RopeEnds` i `AttachRopeEnds` przypinają końce lin do najbliższej bryły, jak przebieg mocowania w loaderze excalidraw. `TetherRope` dodaje tethery liny wiszącej na nieruchomej cząstce.
- Materiały i domyślne parametry `Simulation` pochodzą z `SalinaDefaults.g.cs`, który `bun run build:godot` generuje z `createDefaultSimulation()`.

`ParityTest.tscn` porównuje `XpbdWorld` z `Physics.ts`. Najpierw `bun run test --suite godot` zapisuje do `generated/parity/` stan i pozycje po 1, 10 i 60 krokach. Scenariusze `spawns` i `built` zapisują też surowe siatki i operacje na świecie, które C# powtarza swoim kodem. Na tym samym GPU wyniki zgadzają się bit w bit. Scenariusz `fracture` zrzuca pozycje i więzy w 15 punktach wokół rozszczepień. Pozycje zgadzają się bit w bit, a więzy pole w pole poza `lambda` i `damage`. Tint (Dawn) i naga z glslang inaczej skracają wyrażenia zmiennoprzecinkowe, a uszkodzenie rośnie z różnicy bliskich liczb. Na końcu scena porównuje liczby cząstek, więzów i ścianek, liczbę pękniętych więzów i martwych ścianek oraz zdarzenia `ConstraintsBroken`. W scenariuszu `water` jest woda, żwir i drewniana skrzynka wpadająca do wody. Cząstki MPM zgadzają się bit w bit przez 60 kroków, łącznie z parowaniem z powierzchni losowanym z pozycji (siatka MPM sumuje w stałym przecinku, więc krok jest deterministyczny). Na 60. kroku `J` różni się o ~1e-7, bo Dawn i naga z glslang inaczej zaokrąglają niektóre wyrażenia. Scenariusz `zones` ma grzałkę pod olejem i wodą, wir, wentylator, odpływ wody, pompę bez limitu wydajności i włączone reakcje. Jest bit w bit przez 10 kroków. Potem progi wrzenia i spalania wzmacniają te zaokrąglenia i wybierają inne cząstki, więc dalej liczą się tylko statystyki z progami z `meta.json` (`mpmTolerance`). Dwa przebiegi TS dają te same bity. Pompa z limitem wydajności nie nadaje się do porównania, bo o tym, które cząstki zmieszczą się w budżecie podkroku, decyduje wyścig `atomicAdd`. Ta sama scena porównuje buildery z `generated/mesh-parity/`. Lina, pętla obrysu i gotowa triangulacja zgadzają się rekord w rekord. Siatka z Delaunaya ma te same punkty, masę, ścianki i liczby więzów. Scena sprawdza też `ImageOutline` na narysowanym obrazku.

Całego rdzenia używaj tylko na wątku renderowania. `XpbdHost` to uchwyt z wątku sceny: przekazuje polecenia przez `RenderingServer.CallOnRenderThread`, po każdym kroku publikuje tekstury pozycji i ścianek, a wyniki (spawny, odczyty cząstek) oddaje w `Poll()`, które właściciel woła w `_Process`. Korzysta z niego `SalinaWorld2D`. `XpbdSimulation` to starszy uchwyt do świata z jedną bryłą, którego używa demo liny.

`packages/godot/build-shaders.ts` czyta sklejony WGSL, wymiary grup roboczych, layouty i bindingi z artefaktu Sandblastera. Generuje SPIR-V oraz manifest buforów w `generated/`. Buduje wszystkie programy artefaktu i trzy przebiegi radix sortu (`engine/src/shaders/radixSort.wgsl`). Wszystkie idą przez nagę (WGSL → GLSL) i glslang, bo tak pozycje zgadzają się z Dawnem bit w bit. Tint 7213 rozjeżdżał się z Dawnem o ~1e-5 po 10 krokach, więc wyleciał z buildu. Stałe `ENGINE` trafiają do C# jako `Salina.Gpu.ENGINE` (`godot/SalinaEngine.g.cs`, generuje `bun run schema`). Po zmianie schematu lub WGSL ponownie uruchom `bun run build:godot`.

## Wspólne urządzenie GPU

Wszystkie sceny używają głównego `RenderingDevice` Godota. `XpbdHost` i `XpbdSimulation` przekazują polecenia przez `RenderingServer.CallOnRenderThread`. Tam `XpbdWorld` tworzy zasoby, nagrywa obliczenia i zwalnia własne RID-y. Godot zarządza wysyłaniem klatek i czasem życia urządzenia. Zostaw domyślny tryb wątków `Safe`. W Godocie 4.7.2 na NixOS (na 4.8 nie sprawdzano) eksperymentalny `--render-thread separate` powodował awarię przy wyjściu nawet z pustej sceny.

Po kroku XPBD shadery `packages/godot/positions.comp` i `faces.comp` kopiują pozycje i ścianki z buforów do tekstur na GPU. Po zmianie tych plików uruchom `bun run build:godot`. `addons/salina/faces.gdshader` czyta obie tekstury przez `Texture2DRD`: wierzchołek `VERTEX_ID` to róg ścianki `VERTEX_ID / 3`, a martwa ścianka zapada się w punkt. Dane nie wracają na CPU.

Zwykły krok świata nie czyta niczego z GPU. Kliknięcie w demie zleca jednorazowy odczyt cząstek (`SalinaWorld2D.ReadParticles`), więc chwycenie bryły może potrwać kilka klatek. Demo liny korzysta z `XpbdSimulation.Step()` z odczytem i pobiera wynik przez `TryReadParticles`.

Podkrok `XpbdWorld` liczy siatkę więzów, strefy, całkowanie, iteracje Jacobiego (`solveConstraints` i `applyJacobi`) i kolizje, jak `Physics.ts`. Numer iteracji w `SimulationState.phase` steruje przyspieszeniem Czebyszewa. Parametry solvera trafiają ze schematu TypeScript do manifestu podczas budowania. Rekordy zapisują wygenerowane kodeki C#.

## Przeszkody

Dodaj `SalinaCollider2D` w dowolnym miejscu pod `SalinaWorld2D`. Pod nim utwórz jeden lub więcej węzłów `CollisionShape2D` z zasobem `RectangleShape2D`, `CapsuleShape2D` albo `CircleShape2D`. Ustaw rozmiar i położenie w edytorze. Koło i kapsuła wymagają jednakowej skali na obu osiach. Parametr `Friction` określa tarcie przeszkody. Przykład znajdziesz w `PolygonDemo.tscn` pod `Obstacles`.

Przy starcie sceny świat pobiera do 256 kształtów (także wyłączone, żeby dało się je włączyć w trakcie gry). W każdym podkroku shader Saliny `solveColliders` rozwiązuje kontakt cząstek z tymi przeszkodami, z promieniem cząstki. Bryły zderzają się też ze sobą. Ruch, zmiany i rodzaje przeszkód (półka, kratka, taśmociąg, podłoga dla jednej bryły) opisuje `SalinaCollider2D` wyżej, a pokazuje je `PlatformsDemo.tscn`.

## Budowa bryły

`SalinaSolid2D` przelicza obrys i dziury na przestrzeń symulacji, a `SolidMesh.Build` buduje z nich siatkę jak loader sandboxa: obrys co `Spacing`, siatkę wnętrza, triangulację Delaunaya, masę z pola materiału oraz więzy krawędzi, przekątnych, pól i opcjonalnie zginania. Sztywność wynika z materiału (`complianceScale`) i z mnożnika `Stiffness`. Zmiany parametrów działają od następnego startu świata.

Świat spawnuje wszystkie bryły i liny jednym poleceniem na wątku renderowania, najpierw bryły, potem liny, i od razu wiąże końce lin (`XpbdWorld.AttachRopeEnds`, jak przebieg `attachChainEndpoints` loadera). 16 iteracji Jacobiego nie przenosi ciężaru wzdłuż kilkunastu ogniw, więc lina wisząca na czymś nieruchomym dostaje tethery (`XpbdWorld.TetherRope`, w loaderze `ropeTethers`). Są to jednostronne więzy od przypiętego końca (`PinStart`, `PinEnd`) albo od statycznej cząstki, do której koniec się przywiązał, do każdego węzła liny i przez złącze drugiego końca do trzymanej bryły. Długość tetheru to długość drogi, a compliance to suma compliance po drodze. Luźna lina rusza się swobodnie, a ciężka bryła jej nie wyciąga. W `PolygonDemo` metalowy ciężarek bez tetherów wyciągał linę 2×, a z nimi lina ma 123 px przy 120 px. Liny między ruchomymi bryłami tetherów nie mają. Na sprężystość tethery nie pomagają: lina z `Fabric` przy `Stiffness` 1 jest pod metalem gumą (2.3×), dlatego w `PolygonDemo` ma `Stiffness` 100.

## Złącza

`Joints.Build` (`packages/godot/Physics/Joints.cs`) składa złącza z więzów, które Salina już liczy: odległości z tłumieniem, kotwic i kątów z limitem. Złącze nigdy nie wisi na jednej cząstce bryły, bo jej krawędzie przenosiłyby cały ciężar i pękały przy progu materiału. Bierze więc skupisko cząstek wokół punktu: najbliższą i te w zasięgu 1.6 odstępu za nią, najwyżej 8.

- `Pin` spawnuje cząstkę osi w punkcie złącza (bez `Body B` statyczną) i wiąże z nią oba skupiska. Każda bryła obraca się swobodnie wokół osi. Limit kąta działa na najdalszych cząstkach obu brył, bo długie ramię daje małą siłę.
- `Weld` wiąże każdą cząstkę skupiska A z każdą cząstką skupiska B, a bez `Body B` kotwiczy skupisko A w miejscu.
- `Spring` łączy skupiska równoległymi sprężynami, z których każda jest n·m razy bardziej podatna, więc razem są jak jedna. Bez `Body B` drugi koniec to statyczna cząstka w punkcie końca.

Cząstki osi i końca nie mają ścianek, więc rysuje się co najwyżej sprężyna, która do nich sięga. Zajmują po jednym identyfikatorze obiektu z 255.

Kod gry i sterowanie symulacją działają w C#. Bun służy wyłącznie do przygotowania shaderów i kodeków przed uruchomieniem.
