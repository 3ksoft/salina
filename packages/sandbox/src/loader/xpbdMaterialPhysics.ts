// Bazowe parametry constraintów XPBD + masa cząstki z materiału.
//
// WAŻNE: skalowanie materiałem (complianceScale/breakScale/yieldThreshold/plasticityRate)
// robi GPU w solveConstraints przez getConstraintMaterialScales(getParticleMaterial) — dla
// KAŻDEGO typu constraintu. Dlatego CPU podaje tylko BAZĘ; mnożenie przez complianceScale
// tutaj dublowałoby efekt (base·scale²). Ten plik NIE skaluje materiałem.

import { DEFAULT_SOLID_MATERIALS, type SolidType } from "../../../engine/src/util";

// Bazowa compliance (GPU domnaża complianceScale). Pierwotnie 1e-3/1e-4 wykalibrowane suitem
// xpbd-material-stiffness NA ZEPSUTYM solverze (PBD bez akumulacji λ — sztywność rosła
// z liczbą iteracji, przy 8 iter ~4.2× sztywniej niż mówi compliance). Po naprawie XPBD
// (2026-07-18, pełne Δλ=(−C−α̃λ)/(Σw+α̃)) baza ÷4 przywraca to samo odczucie przy
// domyślnych 8 iteracjach — ale teraz NIEZALEŻNE od liczby iteracji (uczciwa semantyka).
// mult=1: rock ~0.05% strain (rigid), rubber ~1% (gumowy), glass ~0.005%.
// Area sztywniejsze (rdzeń kształtu / anti-shear) niż distance.
export const CONSTRAINT_BASE_COMPLIANCE = 2.5e-4;
export const AREA_CONSTRAINT_BASE_COMPLIANCE = 2.5e-5;
// Bending (kąt, rad) — usztywnia pętlę outline (bez area). Miękkie: pozwala się zginać, ale
// wraca do kształtu spawnu. GPU domnaża complianceScale. Tunuj jeśli za sztywne/floppy.
export const BENDING_BASE_COMPLIANCE = 2.5e-3;
// Bending po OBWODZIE pełnego mesh'a (checkbox na fill=solid): dużo sztywniejszy niż outline —
// przy masywnych belkach α̃=base/dt² musi być porównywalne z Σw|∇C|² (~0.5 dla kątów), inaczej
// korekta znika (2.5e-3 → α̃~150, no-op). GPU domnaża complianceScale → rubber/jello dalej gięte.
export const MESH_BENDING_BASE_COMPLIANCE = 1e-5;
// Domyślny próg pęknięcia mesha W PROCENTACH (panel "Break strain (%)"). 10% to baza,
// którą GPU domnaża breakScale materiału → efektywny próg per materiał:
// glass 10%·0.3=3% (tłucze się przy mocnym uderzeniu), ice 4%, rock 5%, wood 15%,
// styrofoam 30%, metal 80%, plastic 100%, jello 250%, rubber 500% (praktycznie nie pęka).
// Plastyczność (yieldThreshold·plasticityRate) startuje od frakcji progu — patrz materials.ts.
// 0 w panelu = niezniszczalny.
export const MESH_CONSTRAINT_DEFAULT_BREAK = 10;

// mass = density · radius² (2D: pole ∝ r², density powierzchniowa).
export const particleMassFromMaterial = (mat: SolidType, radius: number): number =>
  DEFAULT_SOLID_MATERIALS[mat].density * radius * radius;
