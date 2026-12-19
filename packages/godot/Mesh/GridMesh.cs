using System;
using System.Collections.Generic;
using System.Linq;

namespace Salina.GodotRuntime;

/// <summary>Points and counter-clockwise triangles (index triples).</summary>
public sealed record TriangleMesh(Point2[] Points, int[] Indices);

/// <summary>
/// Triangulation of a solid for XPBD: the outline subdivided at the boundary spacing plus a jittered interior grid,
/// Delaunay-triangulated (Geometry2D), long edges and triangles outside the outline or in holes dropped. Port of
/// engine/src/core/Mesh.ts (createGridMeshFromPolygons). The Delaunay step differs from d3-delaunay, so triangles
/// may differ from TypeScript where points are cocircular; the points and the covered area do not.
/// </summary>
public static class GridMesh
{
    /// <summary>
    /// Polygons with positive area are outlines, the others holes; each outline takes the holes whose bounding boxes
    /// overlap it (a hole may stick out of the outline and cut a notch). Empty when nothing triangulates.
    /// </summary>
    public static TriangleMesh FromPolygons(IReadOnlyList<IReadOnlyList<Point2>> polygons, double spacing, double? boundarySpacing = null)
    {
        var outers = new List<IReadOnlyList<Point2>>();
        var holes = new List<IReadOnlyList<Point2>>();
        foreach (var polygon in polygons)
        {
            if (polygon.Count < 3) continue;
            (PolygonMath.Area(polygon) > 0 ? outers : holes).Add(polygon);
        }
        var points = new List<Point2>();
        var indices = new List<int>();
        var holeBoxes = holes.Select(PolygonMath.Bounds).ToArray();
        foreach (var outer in outers)
        {
            var box = PolygonMath.Bounds(outer);
            var overlapping = holes.Where((_, i) => holeBoxes[i].Overlaps(box)).ToList();
            var mesh = WithHoles(outer, overlapping, spacing, boundarySpacing ?? spacing);
            var offset = points.Count;
            points.AddRange(mesh.Points);
            indices.AddRange(mesh.Indices.Select(i => i + offset));
        }
        return new TriangleMesh([.. points], [.. indices]);
    }

    /// <summary>One outline with its holes (generateGridMeshWithHoles).</summary>
    public static TriangleMesh WithHoles(IReadOnlyList<Point2> outer, IReadOnlyList<IReadOnlyList<Point2>> holes, double spacing,
        double boundarySpacing)
    {
        var ringSpacing = double.IsFinite(boundarySpacing) && boundarySpacing > 0 ? boundarySpacing : spacing;
        var outerRing = Subdivide(outer, ringSpacing);
        var holeRings = holes.Select(h => Subdivide(h, ringSpacing)).ToArray();
        var boundary = new List<Point2>(outerRing);
        foreach (var ring in holeRings) boundary.AddRange(ring);

        var segments = new List<(Point2 A, Point2 B)>();
        void AddRing(List<Point2> ring)
        {
            for (var i = 0; i < ring.Count; i++) segments.Add((ring[i], ring[(i + 1) % ring.Count]));
        }
        AddRing(outerRing);
        foreach (var ring in holeRings) AddRing(ring);

        var bounds = PolygonMath.Bounds(outer);
        var minBoundaryDist = spacing * 0.5;
        var minBoundaryDistSq = minBoundaryDist * minBoundaryDist;

        // Spatial hash of boundary segments, so the distance test looks at a few segments only.
        var cellSize = spacing * 2.0;
        var grid = new Dictionary<int, List<(Point2 A, Point2 B)>>();
        static int Key(int cx, int cy) => ((cx & 0xffff) << 16) | (cy & 0xffff);
        int Cell(double v) => (int)Math.Floor(v / cellSize);
        foreach (var seg in segments)
        {
            int x0 = Cell(Math.Min(seg.A.X, seg.B.X) - minBoundaryDist), x1 = Cell(Math.Max(seg.A.X, seg.B.X) + minBoundaryDist);
            int y0 = Cell(Math.Min(seg.A.Y, seg.B.Y) - minBoundaryDist), y1 = Cell(Math.Max(seg.A.Y, seg.B.Y) + minBoundaryDist);
            for (var cx = x0; cx <= x1; cx++)
            for (var cy = y0; cy <= y1; cy++)
            {
                var key = Key(cx, cy);
                if (!grid.TryGetValue(key, out var bucket)) grid[key] = bucket = [];
                bucket.Add(seg);
            }
        }

        var holeBoxes = holes.Select(PolygonMath.Bounds).ToArray();
        var interior = new List<Point2>();
        var row = 0;
        for (var y = bounds.MinY + spacing / 2; y < bounds.MaxY; y += spacing)
        {
            var col = 0;
            for (var x = bounds.MinX + spacing / 2; x < bounds.MaxX; x += spacing, col++)
            {
                // Break the Delaunay regularity.
                var offset = (row + col) % 2 == 0 ? spacing * 0.01 : -spacing * 0.01;
                var point = new Point2(x + offset, y + offset);
                if (!bounds.Contains(point)) continue;
                var inHole = false;
                for (var h = 0; h < holes.Count && !inHole; h++)
                    inHole = holeBoxes[h].Contains(point) && PolygonMath.Contains(holes[h], point);
                if (inHole || !PolygonMath.Contains(outer, point)) continue;
                var tooClose = false;
                if (grid.TryGetValue(Key(Cell(point.X), Cell(point.Y)), out var near))
                    foreach (var seg in near)
                        if (DistToSegmentSquared(point, seg.A, seg.B) < minBoundaryDistSq)
                        {
                            tooClose = true;
                            break;
                        }
                if (!tooClose) interior.Add(point);
            }
            row++;
        }

        var all = new List<Point2>(boundary.Count + interior.Count);
        all.AddRange(boundary);
        all.AddRange(interior);
        if (all.Count < 3) return new TriangleMesh([], []);
        var delaunay = Godot.Geometry2D.TriangulateDelaunay(all.Select(p => new Godot.Vector2((float)p.X, (float)p.Y)).ToArray());

        var finalPoints = new List<Point2>();
        var finalIndices = new List<int>();
        var mapped = new Dictionary<int, int>();
        var maxInteriorEdgeSq = Math.Pow(2.5 * spacing, 2);
        var maxBoundaryEdgeSq = Math.Pow(Math.Max(2.5 * spacing, ringSpacing + spacing), 2);
        double MaxEdgeSq(int a, int b) => a < boundary.Count || b < boundary.Count ? maxBoundaryEdgeSq : maxInteriorEdgeSq;
        static double LenSq(Point2 a, Point2 b) => (a.X - b.X) * (a.X - b.X) + (a.Y - b.Y) * (a.Y - b.Y);
        int Map(int original)
        {
            if (!mapped.TryGetValue(original, out var index))
            {
                index = finalPoints.Count;
                mapped[original] = index;
                finalPoints.Add(all[original]);
            }
            return index;
        }

        for (var t = 0; t + 2 < delaunay.Length; t += 3)
        {
            int o1 = delaunay[t], o2 = delaunay[t + 1], o3 = delaunay[t + 2];
            Point2 p1 = all[o1], p2 = all[o2], p3 = all[o3];
            if (LenSq(p1, p2) > MaxEdgeSq(o1, o2) || LenSq(p2, p3) > MaxEdgeSq(o2, o3) || LenSq(p3, p1) > MaxEdgeSq(o3, o1))
                continue;
            var centroid = new Point2((p1.X + p2.X + p3.X) / 3, (p1.Y + p2.Y + p3.Y) / 3);
            if (!PolygonMath.Contains(outer, centroid) || holes.Any(h => PolygonMath.Contains(h, centroid))) continue;
            int i1 = Map(o1), i2 = Map(o2), i3 = Map(o3);
            var signedArea = (p2.X - p1.X) * (p3.Y - p1.Y) - (p3.X - p1.X) * (p2.Y - p1.Y);
            if (Math.Abs(signedArea) < 1e-4) continue;
            if (signedArea > 0) finalIndices.AddRange([i1, i2, i3]);
            else finalIndices.AddRange([i1, i3, i2]);
        }
        return new TriangleMesh([.. finalPoints], [.. finalIndices]);
    }

    private static List<Point2> Subdivide(IReadOnlyList<Point2> ring, double step)
    {
        var result = new List<Point2>();
        for (var i = 0; i < ring.Count; i++)
        {
            var p0 = ring[i];
            var p1 = ring[(i + 1) % ring.Count];
            double dx = p1.X - p0.X, dy = p1.Y - p0.Y;
            var segs = Math.Max(1, (int)Math.Ceiling(Math.Sqrt(dx * dx + dy * dy) / step));
            for (var k = 0; k < segs; k++)
            {
                var t = (double)k / segs;
                result.Add(new Point2(p0.X + dx * t, p0.Y + dy * t));
            }
        }
        return result;
    }

    private static double DistToSegmentSquared(Point2 p, Point2 a, Point2 b)
    {
        double dx = b.X - a.X, dy = b.Y - a.Y;
        var len2 = dx * dx + dy * dy;
        if (len2 < 1e-10) return (p.X - a.X) * (p.X - a.X) + (p.Y - a.Y) * (p.Y - a.Y);
        var t = Math.Max(0, Math.Min(1, ((p.X - a.X) * dx + (p.Y - a.Y) * dy) / len2));
        double ex = p.X - a.X - t * dx, ey = p.Y - a.Y - t * dy;
        return ex * ex + ey * ey;
    }
}
