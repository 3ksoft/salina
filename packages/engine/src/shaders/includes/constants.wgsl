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
// Najmniejsza grubość krawędzi XPBD dla MPM (w komórkach; 0.15 wu przy komórce 0.5): cienki brzeg
// (kontur terenu, lina) musi być grubszy niż szum pozycji cząstek. Te same liczby w grid solve,
// kotwicy gęstości w G2P i CCD cząstek — inaczej woda widzi ścianę w trzech różnych miejscach.
const MPM_EDGE_MIN_RADIUS_CELLS: f32 = 0.3;
// Półka (Collider.oneWay) łapie cząstkę, która na początku podkroku była nad nią cała, z tym
// zapasem (wu) na ugięcie leżącej — tyle najwyżej wypycha jednym ruchem.
const ONE_WAY_SLOP: f32 = 0.02;
// Skala fixed-point sum pozycji w xpbd_acc.groupSum (accumulateGroupCentroids).
const GROUP_CENTROID_SCALE: f32 = 1024.0;
// xpbd_acc.groupLow: atomicMax z u32((GROUP_LOW_OFFSET − y) · GROUP_CENTROID_SCALE) — większa
// wartość = niższy punkt, a 0 (po czyszczeniu) = brak cząstek. Świat musi być nad −OFFSET.
const GROUP_LOW_OFFSET: f32 = 10000.0;
