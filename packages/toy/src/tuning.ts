// ============================================================================
// CENTRALNY PLIK STROJENIA ZABAWKI — wszystkie "magiczne liczby" interakcji
// i spawnu w jednym miejscu. Zmieniasz tu, nie grzebiesz po plikach.
// (Parametry FIZYKI — substeps/iteracje/damping — żyją w schemie i knobach URL.)
// ============================================================================

export const TUNING = {
  /** Grawitacja (wu/s²), knob `?g=N`. Fizyczne 9.81 przy planszy 64 wu to przelot przez
   * ekran w 3.6 s — „księżyc"; 26 ≈ 2.2 s. KAŻDY próg wyrażony w sile/impulsie/energii musi
   * skalować się z g (patrz grab.maxForceG), inaczej `?g=` cicho psuje narzędzia. */
  gravity: 26,

  tilt: {
    /** Frakcja nowej próbki czujnika (zdarzenia ~60 Hz). */
    ema: 0.25,
    /** Składowe grawitacji ekranowej poniżej tej wartości (w g) → 0. */
    deadzone: 0.04,
    /** Po tylu ms bez `devicemotion` przechodzimy na `deviceorientation`. */
    fallbackMs: 700,
  },

  slowmo: {
    /** Tempo symulacji w szczycie zwolnienia. */
    scale: 0.3,
    /** Ile sekund (czasu rzeczywistego) trzyma pełne zwolnienie. */
    hold: 0.35,
    /** Rampa powrotu do 1× (s). */
    ramp: 0.4,
  },

  shake: {
    /** Maksymalne przesunięcie kamery (wu) przy traumie 1. */
    maxOffset: 1.6,
    /** Spadek traumy na sekundę. */
    decay: 1.8,
    /** Częstotliwość bazowa drgań (rad/s). */
    frequency: 38,
    /** Trauma od bomby. */
    bomb: 0.85,
    /** Impacty z GPU (energia 0..1 po normalizacji) powyżej progu trzęsą ekranem;
     * trauma = (e − próg)/(1 − próg) × impactGain. */
    impactThreshold: 0.7,
    impactGain: 0.35,
  },

  /** Sztywność brył w skali toya. Bazowe complianceScale z materials.ts kalibrowano na
   * lekkich cząstkach; kostki toya i loader liczą masę z POLA bryły, a zwis ∝ masa·g·cs —
   * w toyu drewno pod kamiennym klockiem ściskało się o ~20%, a guma/galareta ścinały się
   * w równoległobok. Wartości z pomiaru scripts/soft-check.ts (kostka 5.5 wu + kamień 5 wu
   * zrzucony z wysoka): rock/wood/plastic ≤3%, styropian ~9% (wgniata się), guma/galareta
   * wyraźnie sprężyste. Kalibrowane przy g = TUNING.gravity; boot mnoży przez
   * TUNING.gravity / g, żeby knob ?g= nie zmieniał sztywności. Kolejność jak w materials.ts. */
  materials: {
    complianceScale: {
      metal: 0.04,
      glass: 0.1,
      rock: 0.15,
      ice: 0.75,
      wood: 0.9,
      plastic: 3,
      styrofoam: 4.5,
      rubber: 12,
      jello: 20,
    },
  },

  /** Ragdoll (manekin): części ciała spięte szpilkami, zakresy ruchu i napięcie mięśni
   * przez AngleConstraint (limity + motor). Patrz ragdoll.ts. */
  ragdoll: {
    /** Wysokość figury (wu) — losowana raz na gest, pinch skaluje. */
    height: [11.5, 13] as const,
    /** Napięcie mięśni: limit momentu motoru stawu jako ułamek momentu grawitacji
     * łańcucha kończyny (m·g·L/2). <1 = kończyny trzymają luźną pozę, ale figura nie
     * podniesie się sama — motor nasyca się, zanim ją wystrzeli (lekcja z sierpnia:
     * hamulcem musi być nasycenie momentu, nie miękkość). 0 = bezwładny trup. */
    tone: 0.85,
    /** Odchylenie stawu (rad) przy pełnym obciążeniu grawitacją — z niego podatność
     * motoru. Sprężyna ∝ m·L, więc drewniany i stalowy manekin trzymają pozę tak samo. */
    toneSag: 0.25,
    /** Podatność szpilek stawów i limitów kąta (sztywne). */
    jointCompliance: 1e-6,
  },

  grab: {
    /** Promień łapania cząstki XPBD pod palcem (wu). */
    radius: 3,
    /** Compliance anchora palca. GPU domnaża complianceScale materiału.
     * Za sztywno → teleport/eksplozje; za miękko → palec "gumkuje". */
    anchorCompliance: 1e-5,
    /** Limit siły anchora jako wielokrotność ciężaru złapanej bryły:
     * maxForce = maxForceG · g · M_bryły. λ kotwicy (na substep) musi zrównoważyć M·g·h²
     * CAŁEJ bryły, więc limit bezwzględny albo niezależny od masy albo od g przestaje
     * cokolwiek podnosić — palec tylko ślizga się po bryłach (kamień seeda waży ~70).
     * 3 = do 2g netto w górę, 3g w bok; chroni przed teleportem przy szarpnięciu. */
    maxForceG: 3,
    /** Strefa mieszania MPM gdy pod palcem nie ma XPBD. */
    mpmForceRadius: 3.5,
    /** Siła mieszania = prędkość palca × gain (m/s²). */
    mpmForceGain: 2,
  },

  /** Wygaszanie EMA prędkości palca per klatkę (flick / mieszanie). */
  fingerVelDecay: 0.9,

  /** Promień dotyku (PointerEvent.width/height): moduluje promienie grab/heat/absorb/pour.
   * referenceRadius = "typowy palec" w wu (ta wartość ⇒ mnożnik 1.0); scale clampowany —
   * digitizer bywa zaszumiony albo raportuje stałe wartości. Mysz (width≤1) ⇒ mnożnik 1. */
  touch: {
    referenceRadius: 1.3,
    scaleMin: 0.6,
    scaleMax: 1.6,
    /** EMA wygładzania promienia kontaktu (frakcja nowej próbki). */
    ema: 0.35,
  },

  spawn: {
    /** Zakres pinch-skali ghosta (persystentna per kształt). */
    scaleMin: 0.5,
    scaleMax: 2.5,
    /** Clamp prędkości rzutu (wu/s) — żeby flick nie teleportował przez planszę. */
    maxSpeed: 45,
    /** Bazowe wymiary prefabów (wu) — rollDims losuje z tych zakresów RAZ na gest. */
    dims: {
      circle: [5.5, 7] as const,
      circleAspect: [0.85, 1] as const,
      square: [5, 6.5] as const,
      /** Deska: długość × grubość. */
      plank: [8, 11] as const,
      plankThickness: [1.6, 2.2] as const,
      /** Średnica bloba MPM (bez losowania). */
      mpmBlobDiameter: 5,
    },
  },

  mpm: {
    /** Spacing cząstek per faza (masa = density·spacing²). */
    solidSpacing: 0.4,
    fluidSpacing: 0.45,
    gasSpacing: 1.0,

    /** Promień/rozmiar POJEDYNCZEJ cząstki per faza (niezależny od spacingu; masa idzie ze
     * spacingu). To NIE jest tylko wygląd: promień MPM to dystans kontaktu z krawędziami brył
     * (solveMpmXpbdCollisions) i margines od ścian świata. Przy 1 żwir trzymał się ~1.3 wu
     * od brył i wyglądał jak pasta z wielkich dysków; ~0.75·spacing = ziarna się stykają. */
    solidSize: 0.3,
    fluidSize: 0.15,
    gasSize: 0.2,

    /** Jitter pozycji spawnu (frakcja spacingu) — łamie siatkę. */
    jitter: 0.75,
    /** Para spawnuje się gorąca — w 20° natychmiast skropliłaby się w wodę. */
    steamSpawnTemp: 150,
    /** Lawa analogicznie: musi wejść płynna, zastyga dopiero stygnąc. */
    lavaSpawnTemp: 1200,
  },

  water: {
    /** Promień chlusta pod palcem (pour) i interwał między chlustami. */
    pourRadius: 1.3,
    pourIntervalMs: 90,
    /** Promień startowego stawu (seed). */
    seedRadius: 5,
    /** Celowanie strumienia drugim palcem: v = (palec2 − palec1) × gain, clamp. */
    aimGain: 2.2,
    aimMaxSpeed: 40,
    /** Odkurzacz (tryb Absorb): promień zasysania (pole radial) i siła dośrodkowa. */
    vacuumRadius: 32,
    vacuumStrength: 120,
    /** Rdzeń kasujący (absorber) w środku odkurzacza. */
    absorbRadius: 2.6,
  },

  bomb: {
    /** Podmuch: pole radialne ODPYCHAJĄCE (XPBD i MPM) przez blastFrames klatek symulacji.
     * Przyspieszenie = blastG·g (skaluje się z g jak reszta sił), na krawędzi 35% (falloff
     * pola radial). Δv w środku ≈ blastG·g·blastFrames/60 — przy 30·26·4/60 ≈ 52 wu/s. */
    blastRadius: 11,
    blastG: 30,
    blastFrames: 4,
    /** Obłoczek pary — już tylko dla oka (wcześniej to para robiła wybuch ciśnieniem). */
    radius: 1.0,
    spacing: 0.45,
    /** Kop radialny cząstek pary (wu/s). */
    radialSpeed: 25,
    temp: 900,
    /** Przegęszczenie (mnożnik masy) pary. */
    massScale: 2,
    jitter: 0.6,
    vibrateMs: 60,
  },

  /** Tornado: wir (field vortex) pod palcem, porywa MPM i bryły. Siła w wielokrotności g. */
  tornado: {
    radius: 11,
    strengthG: 3.5,
  },

  /** Magnes: pole radialne pod palcem tylko dla brył (odkurzacz robi to samo dla MPM).
   * Wariant „repel" odpycha. Siła w wielokrotności g. */
  magnet: {
    /** Duży zasięg jak u odkurzacza (32) — ciągnięcie z daleka to połowa frajdy. Na krawędzi
     * pole ma 35% siły, czyli 1.75g: bryła wciąż odrywa się od podłogi. */
    radius: 22,
    strengthG: 5,
  },

  heat: {
    /** Promień strefy pod palcem (wu). */
    radius: 3,
    hotTemp: 1000,
    coldTemp: -60,
    power: 8,
  },

  mesh: {
    /** Rozdzielczość siatki kostki (cząstek na bok) — STAŁA niezależnie od rozmiaru. */
    boxRes: 2,
    /** Promień cząstki XPBD (jak xpbdRadius loadera). */
    particleRadius: 0.3,
  },

  gui: {
    /** Czy wybór w rogowym menu od razu je zwija (user testuje oba warianty). */
    collapseOnSelect: true,
  },

  audio: {
    /** E₀ normalizacji impactów z GPU (Physics.audioEnergyReference): suma m·v² kontaktu,
     * która daje ~0.63 głośności. Mniejsze = wszystko głośniejsze. Wartość dla g = 9.81 —
     * m·v² przy spadku rośnie liniowo z g, więc boot mnoży ją przez g/9.81. */
    impactEnergyReference: 8000,
    /** Podłoga głośności impactów (Physics.audioMinEnergy) — poniżej = cisza. */
    impactMinEnergy: 0.02,
  },
} as const;
