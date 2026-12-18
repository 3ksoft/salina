type Point = readonly [number, number];

/** Odległość do krawędzi wielokąta. Znak ujemny oznacza wnętrze. */
export function signedPolygonDistance(polygon: readonly Point[], x: number, y: number): number {
  let inside = false;
  let nearest = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[j]!;
    const [bx, by] = polygon[i]!;
    const dx = bx - ax;
    const dy = by - ay;
    if (ay > y !== by > y && x < (dx * (y - ay)) / dy + ax) inside = !inside;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / Math.max(1e-12, dx * dx + dy * dy)));
    nearest = Math.min(nearest, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return inside ? -nearest : nearest;
}

/** Środki cząstek na siatce wypełniającej wielokąt w jednostkach świata, z opcjonalnym odstępem od ściany. */
export function sampleMpmPolygon(polygon: readonly Point[], spacing: number, margin = 0): [number, number][] {
  if (polygon.length < 3 || !Number.isFinite(spacing) || spacing <= 0) return [];
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const [x, y] of polygon) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
    left = Math.min(left, x); bottom = Math.min(bottom, y);
    right = Math.max(right, x); top = Math.max(top, y);
  }
  const points: [number, number][] = [];
  for (let y = bottom + spacing / 2; y < top; y += spacing) {
    for (let x = left + spacing / 2; x < right; x += spacing) {
      if (signedPolygonDistance(polygon, x, y) < -margin) points.push([x, y]);
    }
  }
  return points;
}
