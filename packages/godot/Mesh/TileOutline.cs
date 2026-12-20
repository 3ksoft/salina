using System;
using System.Collections.Generic;
using System.Linq;

namespace Salina.GodotRuntime;

/// <summary>
/// Outlines of a union of polygons that touch but do not overlap (tiles of a TileMapLayer): edges shared by two
/// polygons cancel, the rest chain into loops. Y up, solid on the left of every loop: outer outlines counter-clockwise,
/// holes clockwise. Edges are split where another polygon's corner lies on them, so a half tile next to a full one
/// cancels its part of the shared edge. Collinear points are dropped.
/// </summary>
public static class TileOutline
{
    /// <summary>Loops of the union. <paramref name="quantum"/>: points closer than this are one point.</summary>
    public static List<Point2[]> Merge(IEnumerable<IReadOnlyList<Point2>> polygons, double quantum = 1e-3)
    {
        var rings = new List<(long X, long Y)[]>();
        foreach (var polygon in polygons)
        {
            if (polygon.Count < 3 || Math.Abs(PolygonMath.Area(polygon)) < quantum * quantum) continue;
            var ring = PolygonMath.Orient(polygon).Select(p => (X: (long)Math.Round(p.X / quantum), Y: (long)Math.Round(p.Y / quantum)))
                .ToList();
            // Repeated points (a degenerate edge) would chain into nothing.
            ring = ring.Where((p, i) => p != ring[(i + 1) % ring.Count]).ToList();
            if (ring.Count >= 3) rings.Add([.. ring]);
        }
        var corners = rings.SelectMany(r => r).Distinct().ToArray();

        // Directed edges, split at corners lying on them; a shared edge appears once in each direction.
        var edges = new HashSet<((long X, long Y) A, (long X, long Y) B)>();
        foreach (var ring in rings)
            for (var i = 0; i < ring.Length; i++)
            {
                var (a, b) = (ring[i], ring[(i + 1) % ring.Length]);
                var on = corners.Where(c => c != a && c != b && OnSegment(a, b, c))
                    .OrderBy(c => (c.X - a.X) * (b.X - a.X) + (c.Y - a.Y) * (b.Y - a.Y)).ToList();
                var from = a;
                foreach (var c in on.Append(b))
                {
                    edges.Add((from, c));
                    from = c;
                }
            }
        foreach (var edge in edges.ToArray())
            if (edges.Contains((edge.B, edge.A)))
            {
                edges.Remove(edge);
                edges.Remove((edge.B, edge.A));
            }

        var outgoing = new Dictionary<(long X, long Y), List<(long X, long Y)>>();
        foreach (var (a, b) in edges)
        {
            if (!outgoing.TryGetValue(a, out var list)) outgoing[a] = list = [];
            list.Add(b);
        }
        var loops = new List<Point2[]>();
        while (outgoing.Count > 0)
        {
            var start = outgoing.Keys.First();
            var loop = new List<(long X, long Y)> { start };
            var (prev, at) = (start, Take(outgoing, start, null)!.Value);
            while (at != start)
            {
                loop.Add(at);
                var next = Take(outgoing, at, prev);
                if (next is not { } n) break; // an open chain: input polygons overlapped
                (prev, at) = (at, n);
            }
            if (at != start) continue;
            var points = Simplify(loop).Select(p => new Point2(p.X * quantum, p.Y * quantum)).ToArray();
            if (points.Length >= 3) loops.Add(points);
        }
        return loops;
    }

    /// <summary>Removes and returns the edge out of <paramref name="at"/>. Where several leave one point (two tiles
    /// touching at a corner), takes the leftmost turn, so the two stay separate loops.</summary>
    private static (long X, long Y)? Take(Dictionary<(long X, long Y), List<(long X, long Y)>> outgoing, (long X, long Y) at,
        (long X, long Y)? from)
    {
        if (!outgoing.TryGetValue(at, out var list)) return null;
        var best = 0;
        if (list.Count > 1 && from is { } f)
        {
            double inX = at.X - f.X, inY = at.Y - f.Y;
            double Turn((long X, long Y) to)
            {
                double outX = to.X - at.X, outY = to.Y - at.Y;
                return Math.Atan2(inX * outY - inY * outX, inX * outX + inY * outY);
            }
            for (var i = 1; i < list.Count; i++)
                if (Turn(list[i]) > Turn(list[best])) best = i;
        }
        var next = list[best];
        list.RemoveAt(best);
        if (list.Count == 0) outgoing.Remove(at);
        return next;
    }

    /// <summary>True when <paramref name="c"/> lies on segment a–b, strictly between its ends (within half a quantum).</summary>
    private static bool OnSegment((long X, long Y) a, (long X, long Y) b, (long X, long Y) c)
    {
        double abX = b.X - a.X, abY = b.Y - a.Y, acX = c.X - a.X, acY = c.Y - a.Y;
        var lengthSq = abX * abX + abY * abY;
        var along = acX * abX + acY * abY;
        if (along <= 0 || along >= lengthSq) return false;
        var cross = abX * acY - abY * acX;
        return cross * cross <= 0.25 * lengthSq;
    }

    /// <summary>The loop without points in the middle of a straight run.</summary>
    private static List<(long X, long Y)> Simplify(List<(long X, long Y)> loop)
    {
        var result = new List<(long X, long Y)>();
        for (var i = 0; i < loop.Count; i++)
        {
            var (a, b, c) = (loop[(i - 1 + loop.Count) % loop.Count], loop[i], loop[(i + 1) % loop.Count]);
            var cross = (double)(b.X - a.X) * (c.Y - b.Y) - (double)(b.Y - a.Y) * (c.X - b.X);
            var dot = (double)(b.X - a.X) * (c.X - b.X) + (double)(b.Y - a.Y) * (c.Y - b.Y);
            if (cross != 0 || dot < 0) result.Add(b);
        }
        return result;
    }
}
