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

## 0.1.0 — 2026-10-25

Pierwsza wersjonowana wersja. Sprawdzona z sandblasterem `d9a03a7`.

- Publiczne API dla gier: `@salina/runtime` — AppEngine i ZoneSystem, typ Entity, siatki brył
  (`buildSolidMesh`, `resamplePerimeter`), masy i bazowe podatności materiałów XPBD, wielokąty,
  fizyka (zapis i wczytanie stanu, raport obiektów, kontakty grup, uderzenia i spalanie), Soundblaster,
  renderer i stałe silnika (`util`).
- Stan na to wydanie: XPBD (bryły, liny, kolidery bez cząstek w trybach passMpm / passXpbd, przypięte
  do cząstek), MPM (płyny, sypkie, gazy, parowanie, wsiąkanie, spalanie z dymem), strefy siły (64 sloty),
  raport obiektów z redukcji na GPU, renderables jako instancje SDF, zapis i wczytanie stanu silnika.
