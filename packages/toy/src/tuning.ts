// ============================================================================
// CENTRALNY PLIK STROJENIA ZABAWKI — wszystkie "magiczne liczby" interakcji
// i spawnu w jednym miejscu. Zmieniasz tu, nie grzebiesz po plikach.
// (Parametry FIZYKI — substeps/iteracje/damping — żyją w schemie i knobach URL.)
// ============================================================================

export const TUNING = {
  grab: {
    /** Promień łapania cząstki XPBD pod palcem (wu). */
    radius: 3,
    /** Compliance anchora palca. GPU domnaża complianceScale materiału.
     * Za sztywno → teleport/eksplozje; za miękko → palec "gumkuje". */
    anchorCompliance: 1e-5,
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

    /** Promień/rozmiar POJEDYNCZEJ cząstki per faza (niezależny od spacingu;
     * sypkie renderują się jako dyski — size > spacing = nachodzące kamyki). */
    solidSize: 1,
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
    radius: 1.8,
    spacing: 0.45,
    /** Kop radialny cząstek pary (wu/s). */
    radialSpeed: 40,
    temp: 900,
    /** Przegęszczenie (mnożnik masy) → ciśnieniowy blast. */
    massScale: 4,
    jitter: 0.6,
    vibrateMs: 60,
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
     * która daje ~0.63 głośności. Mniejsze = wszystko głośniejsze. */
    impactEnergyReference: 8000,
    /** Podłoga głośności impactów (Physics.audioMinEnergy) — poniżej = cisza. */
    impactMinEnergy: 0.02,
  },
} as const;
