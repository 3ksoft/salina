// Solver więzów z env dla testów i ławki pod Node (porównania wersji): SALINA_JACOBI=1,
// SALINA_JACOBI_GAMMA (γ), SALINA_CHEBYSHEV_RHO (ρ, 0 — bez Czebyszewa), SALINA_CHEBYSHEV_DELAY,
// SALINA_ITERATIONS (iteracje więzów). Bez zmiennych — domyślne parametry silnika.
import type { Physics } from "../physics/Physics";

const env = (name: string): number | undefined => {
  const v = typeof process === "undefined" ? undefined : process.env[name];
  return v === undefined || v === "" ? undefined : Number(v);
};

const SOLVER_ENV = {
  jacobi: env("SALINA_JACOBI"),
  jacobiRelaxation: env("SALINA_JACOBI_GAMMA"),
  chebyshevRho: env("SALINA_CHEBYSHEV_RHO"),
  chebyshevDelay: env("SALINA_CHEBYSHEV_DELAY"),
  constraintIterations: env("SALINA_ITERATIONS"),
};

/** Nadpisuje parametry solvera tymi z env (po resetState — wraca do domyślnych). */
export function applySolverEnv(p: Physics): void {
  let changed = false;
  for (const [key, value] of Object.entries(SOLVER_ENV)) {
    if (value === undefined) continue;
    (p.simulation.params as unknown as Record<string, number>)[key] = value;
    changed = true;
  }
  if (changed) p.markSimulationDirty();
}

/** Opis solvera po nadpisaniu (nagłówek tabel ławki). */
export function solverName(p: Physics): string {
  const s = p.simulation.params;
  const name = s.jacobi
    ? `Jacobi γ ${s.jacobiRelaxation}${s.chebyshevRho > 0 ? `, Czebyszew ρ ${s.chebyshevRho}, opóźnienie ${s.chebyshevDelay}` : ""}`
    : "kolory (Gauss-Seidel)";
  return `${name}, ${s.constraintIterations} iteracji więzów`;
}
