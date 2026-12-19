using System;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;
using Vector4 = System.Numerics.Vector4;

namespace Salina.GodotRuntime;

/// <summary>XPBD collision grid for the world bounds. Port of engine/src/physics/collisionGrid.ts.</summary>
public readonly record struct CollisionGrid(Vector2 Origin, float CellSize, int Width, int Height, bool Clamped)
{
    /// <summary>Smallest grid rectangle: the square the fixed 64 × 64 grid of 1.6 wu covered before 0.3.0.</summary>
    private const double MinHalf = 51.2;

    public int Cells => Width * Height;

    /// <summary>
    /// The world bounds widened to at least [-51.2, 51.2]², so worlds inside that square get exactly the old
    /// grid. Too large a rectangle is trimmed along its longer axis first, centred on the world.
    /// Computed in double like the TypeScript, so both hosts pick the same cell counts.
    /// </summary>
    public static CollisionGrid For(Vector4 worldBounds, float cellSize, int capacity = ENGINE.COLLISION_GRID_SIZE)
    {
        var cs = double.IsFinite(cellSize) && cellSize > 0 ? cellSize : 1.6;
        static (double A, double Cells, double Center) Axis(double lo, double hi, double cs)
        {
            var a = Math.Min(lo, -MinHalf);
            var b = Math.Max(hi, MinHalf);
            // 1e-6: 102.4 / 1.6 in double is 63.99…9 or 64.00…1 and must come out as 64.
            var cells = Math.Ceiling((b - a) / cs - 1e-6);
            var center = double.IsFinite(a + b) ? (a + b) / 2 : 0;
            return (a, double.IsFinite(cells) ? Math.Max(1, cells) : double.PositiveInfinity, center);
        }
        var x = Axis(worldBounds.X, worldBounds.Z, cs);
        var y = Axis(worldBounds.Y, worldBounds.W, cs);
        var width = x.Cells;
        var height = y.Cells;
        var clamped = width * height > capacity;
        if (clamped)
        {
            var side = Math.Floor(Math.Sqrt(capacity));
            if (Math.Min(width, height) > side) (width, height) = (side, side);
            else if (width >= height) width = Math.Floor(capacity / height);
            else height = Math.Floor(capacity / width);
        }
        double Origin((double A, double Cells, double Center) axis, double cells) =>
            cells == axis.Cells ? axis.A : axis.Center - cells * cs / 2;
        return new CollisionGrid(new Vector2((float)Origin(x, width), (float)Origin(y, height)), (float)cs,
            (int)width, (int)height, clamped);
    }
}
