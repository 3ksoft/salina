using System;
using System.Collections.Generic;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

/// <summary>A point in double precision: mesh building computes in double like the TypeScript it ports.</summary>
public readonly record struct Point2(double X, double Y)
{
    public static implicit operator Point2(Vector2 v) => new(v.X, v.Y);
    public Vector2 ToVector2() => new((float)X, (float)Y);
}

/// <summary>Polygon helpers of engine/src/core/Polygon.ts. Y up: positive area is counter-clockwise.</summary>
public static class PolygonMath
{
    /// <summary>Signed area (shoelace).</summary>
    public static double Area(IReadOnlyList<Point2> points)
    {
        double area = 0;
        for (int i = 0, j = points.Count - 1; i < points.Count; j = i++)
            area += points[j].X * points[i].Y - points[i].X * points[j].Y;
        return area / 2;
    }

    /// <summary>The polygon with positive area (a copy, reversed if needed).</summary>
    public static Point2[] Orient(IReadOnlyList<Point2> points)
    {
        var copy = new Point2[points.Count];
        for (var i = 0; i < copy.Length; i++) copy[i] = points[i];
        if (copy.Length >= 3 && Area(copy) < 0) Array.Reverse(copy);
        return copy;
    }

    /// <summary>Even-odd ray cast.</summary>
    public static bool Contains(IReadOnlyList<Point2> polygon, Point2 point)
    {
        var inside = false;
        for (int i = 0, j = polygon.Count - 1; i < polygon.Count; j = i++)
        {
            var pi = polygon[i];
            var pj = polygon[j];
            if (pi.Y > point.Y != pj.Y > point.Y && point.X < (pj.X - pi.X) * (point.Y - pi.Y) / (pj.Y - pi.Y) + pi.X)
                inside = !inside;
        }
        return inside;
    }

    internal readonly record struct Box(double MinX, double MinY, double MaxX, double MaxY)
    {
        public bool Overlaps(Box o) => o.MinX <= MaxX && o.MaxX >= MinX && o.MinY <= MaxY && o.MaxY >= MinY;
        public bool Contains(Point2 p) => p.X >= MinX && p.X <= MaxX && p.Y >= MinY && p.Y <= MaxY;
    }

    internal static Box Bounds(IReadOnlyList<Point2> points)
    {
        double minX = double.PositiveInfinity, minY = double.PositiveInfinity;
        double maxX = double.NegativeInfinity, maxY = double.NegativeInfinity;
        foreach (var p in points)
        {
            minX = Math.Min(minX, p.X);
            maxX = Math.Max(maxX, p.X);
            minY = Math.Min(minY, p.Y);
            maxY = Math.Max(maxY, p.Y);
        }
        return new Box(minX, minY, maxX, maxY);
    }

    internal static Point2[] ToPoints(ReadOnlySpan<Vector2> points)
    {
        var result = new Point2[points.Length];
        for (var i = 0; i < points.Length; i++) result[i] = points[i];
        return result;
    }
}
