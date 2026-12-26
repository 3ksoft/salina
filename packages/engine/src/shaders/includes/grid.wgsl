// Siatka kolizji XPBD (spatials.collision_grid, spatials.constraint_grid, bitmapy transferCells
// i dynamicCells): prostokąt params.collisionGrid*, który Physics liczy z worldBounds
// (Physics.collisionGrid). Osobny include, bo czyta binding simulation — helpers.wgsl trafia też
// do programów z samym state_raw.

// Komórka pozycji, przypięta do siatki: cząstka albo środek krawędzi poza prostokątem ląduje
// w skrajnej komórce — kontakty dalej działają, tylko skrajne komórki się zapychają. Przycięcie
// na końcu, w u32: pozycja NaN też daje komórkę z siatki (klucz nie wyjdzie poza bufor).
fn getCellIDClamp(pos: vec2<f32>) -> vec2<u32> {
    let cell = floor((pos - simulation_params_collisionGridOrigin()) / simulation_params_collisionGridCellSize());
    let last = vec2<u32>(simulation_params_collisionGridWidth(), simulation_params_collisionGridHeight()) - vec2<u32>(1u);
    return min(vec2<u32>(max(cell, vec2<f32>(0.0))), last);
}

// Klucz komórki z getCellIDClamp: indeks w collision_grid / constraint_grid i bit w transferCells,
// dynamicCells. Wiersz ma collisionGridWidth komórek.
fn gridCellKey(cell: vec2<u32>) -> u32 {
    return cell.x + cell.y * simulation_params_collisionGridWidth();
}

// Klucz komórki (cx, cy) albo NO_IDX poza siatką — skany 3×3 / 5×5 wokół getCellIDClamp. Granice
// osobno dla x (szerokość) i y (wysokość): siatka nie jest kwadratowa.
fn gridCellKeyAt(cx: i32, cy: i32) -> u32 {
    if (cx < 0 || cy < 0) { return NO_IDX; }
    let x = u32(cx);
    let y = u32(cy);
    if (x >= simulation_params_collisionGridWidth() || y >= simulation_params_collisionGridHeight()) { return NO_IDX; }
    return x + y * simulation_params_collisionGridWidth();
}

// Używane komórki — reszta pojemności (SPATIALS_COLLISION_GRID_LEN) leży odłogiem: nikt jej nie
// czyta ani nie czyści.
fn gridCellCount() -> u32 {
    return simulation_params_collisionGridWidth() * simulation_params_collisionGridHeight();
}
