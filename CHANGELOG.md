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

## Niewydane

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
