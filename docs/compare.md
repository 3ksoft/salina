| Funkcja | Godot Physics 2D | Box2D v3 (`godot-box2d-v3`) | Rapier 2D (`godot-rapier-physics`) | **Salina** |
|---|:---:|:---:|:---:|:---:|
| Bryły sztywne + szybkie stosowanie | ✅ | ✅ | ✅ | ⚠️ (XPBD, miękkie/odkształcalne) |
| Bryły miękkie / odkształcalne (XPBD) | ❌ | ❌ | ❌ | ✅ |
| Dziury w bryłach (`Polygon2D` jako dzieci) | ❌ | ❌ | ❌ | ✅ |
| Liny / druty jako łańcuchy cząstek | ❌ | ❌ | ⚠️ (tylko *Rope Joint*) | ✅ |
| Dynamiczne pękanie, cięcie i rozdzielanie grup kolizji | ❌ | ❌ | ❌ | ✅ |
| Zachowanie UV / tekstury na odłamkach po pęknięciu | ❌ | ❌ | ❌ | ✅ |
| Kompaktowanie sierot + auto-remap referencji w węzłach | ❌ | ❌ | ❌ | ✅ |
| Ciecz (symulacja cząstek) | ❌ | ❌ | ✅ (`Salva2D`, CPU) | ✅ (MPM) |
| Materiały sypkie (ziarna) i gazy w jednym solverze | ❌ | ❌ | ❌ | ✅ (MPM) |
| Dwukierunkowe sprzężenie płyn/ziarna ↔ bryły z wypornością | ❌ | ❌ | ⚠️ (ciecz ↔ rigid body) | ✅ (MPM ↔ XPBD) |
| Zamiana brył/lin w cząstki i gruz (`Degrade`, `Contents`) | ❌ | ❌ | ❌ | ✅ |
| Termika (przewodzenie, grzanie/chłodzenie, temp. otoczenia) | ❌ | ❌ | ❌ | ✅ |
| Reakcje i przemiany fazowe (spalanie, wrzenie, parowanie, sól) | ❌ | ❌ | ❌ | ✅ |
| Wilgotność, korozja i uszkodzenie per materiał | ❌ | ❌ | ❌ | ✅ |
| Strefy gameplayowe (`Cone`, `Vortex`, `Drive`, `Spin`, `Tear`, `Heater`) | ❌ | ❌ | ❌ | ✅ |
| Odpływy i pompy z filtrami materiałów (`Drain`, `Pump`) | ❌ | ❌ | ❌ | ✅ |
| Sensory pod gameplay (`Region`, `Break`, `Absorb` 0–1) | ❌ | ❌ | ❌ | ✅ |
| Zdarzenia fizyczne (`ConstraintsBroken`, `FuelBurnt`, `Impact`, `ObjectReported`) | ❌ | ❌ | ❌ | ✅ |
| Tekstury pól prosto z GPU bez powrotu na CPU (`Fluid`, `Gas`, `Grain`, `Motion`) | ❌ | ❌ | ❌ | ✅ |
| Binarny zapis i odczyt pełnego stanu (`SaveState`/`LoadState`) | ❌ | ❌ *(planowane)* | ✅ *(tylko rigid/Salva)* | ✅ *(XPBD + MPM + węzły)* |
| Determinizm bit-w-bit | ❌ | ❌ *(planowane)* | ✅ *(cross-platform)* | ✅ *(C# ↔ `Physics.ts`)* |
| In-game inspektor fizyki (lupa, overlaye pól/napięcia więzów) | ❌ | ❌ | ❌ | ✅ |
