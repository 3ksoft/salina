const MPM_FP_SCALE: f32 = 1048576.0;
const MPM_GRID_FP_SCALE: f32 = 262144.0;
const GRID_CELL_SIZE: u32 = 64u;
const NO_IDX: u32 = 0xFFFFFFFFu;
// Drucker–Prager sypkich: granica plastyczności porównuje normę Frobeniusa dewiatora
// naprężeń z tarciem·dociskiem. Dla czystego ścinania τ norma = √2·τ, więc Coulomb τ ≤ μ·p
// to ‖s‖ ≤ √2·μ·p.
const MPM_DP_NORM: f32 = 1.41421356;
// Płaszczyzna ściany świata dla MPM leży tyle komórek ZA ścianą świata (patrz mpm_wall_bounds).
const MPM_WALL_OUTSET_CELLS: f32 = 1.5;
