using System;
using System.Collections.Generic;
using Godot;
using Salina.Gpu;

/// <summary>Initial MPM fill. Edit the outline with Polygon2D tools. Distances are in simulation units.</summary>
[Tool, GlobalClass]
public partial class SalinaMpm2D : Polygon2D
{
    [ExportGroup("Salina")]
    [Export] public MpmType MaterialType { get; set; } = MpmType.Water;
    [Export(PropertyHint.Range, "0.01,2,0.005,or_greater")] public float Spacing { get; set; } = 0.12f;
    [Export(PropertyHint.Range, "0.005,1,0.005,or_greater")] public float ParticleRadius { get; set; } = 0.06f;
    [Export(PropertyHint.Range, "-100,2000,1,or_greater")] public float Temperature { get; set; } = 20;
    /// <summary>World units per second in simulation axes (positive Y up).</summary>
    [Export] public Vector2 Velocity { get; set; }

    internal void Fill(List<MpmParticle> batch, SalinaWorld2D world, MpmMaterial[] materials)
    {
        var points = Polygon;
        if (points.Length < 3 || InternalVertexCount != 0 || !float.IsFinite(Spacing) || Spacing <= 0 || ParticleRadius <= 0)
        {
            GD.PushWarning($"{GetPath()}: MPM requires a simple polygon and positive spacing and radius.");
            return;
        }
        var transform = world.GlobalTransform.AffineInverse() * GlobalTransform;
        for (int i = 0; i < points.Length; i++)
            points[i] = transform * (points[i] + Offset) / world.PixelsPerUnit;
        var bounds = new Rect2(points[0], Vector2.Zero);
        foreach (var point in points) bounds = bounds.Expand(point);
        var clip = new Rect2(world.Bounds.Position / world.PixelsPerUnit, world.Bounds.Size / world.PixelsPerUnit);
        bounds = bounds.Intersection(clip);
        var particle = MpmSeed.Create(materials, MaterialType, Spacing, ParticleRadius, Temperature, Velocity);
        var start = batch.Count;
        // Intersect each row with the outline once. Even-odd pairs cover concave polygons too.
        var cuts = new List<float>(points.Length);
        for (int row = 0; (row + 0.5f) * Spacing < bounds.Size.Y; row++)
        {
            var y = bounds.Position.Y + (row + 0.5f) * Spacing;
            cuts.Clear();
            var a = points[^1];
            foreach (var b in points)
            {
                if ((a.Y > y) != (b.Y > y)) cuts.Add(a.X + (b.X - a.X) * ((y - a.Y) / (b.Y - a.Y)));
                a = b;
            }
            cuts.Sort();
            for (int i = 1; i < cuts.Count; i += 2)
            {
                var left = Math.Max(bounds.Position.X, cuts[i - 1]);
                var right = Math.Min(bounds.End.X, cuts[i]);
                int first = Mathf.CeilToInt((left - bounds.Position.X) / Spacing - 0.5f);
                for (int col = first; (col + 0.5f) * Spacing < right - bounds.Position.X; col++)
                {
                    if (batch.Count == ENGINE.MPM_MAX_PARTICLES)
                    {
                        GD.PushWarning($"{GetPath()}: reached the world's limit of {batch.Count} MPM particles.");
                        return;
                    }
                    particle.Pos = new(bounds.Position.X + (col + 0.5f) * Spacing, -y);
                    batch.Add(particle);
                }
            }
        }
        if (batch.Count == start) GD.PushWarning($"{GetPath()}: MPM fill is empty. Check bounds and spacing.");
    }
}

internal static class MpmSeed
{
    public static MpmParticle Create(MpmMaterial[] materials, MpmType type, float spacing, float radius,
        float temperature, Vector2 velocity) => new()
    {
        Material = type, Radius = radius, Temp = temperature, Vel = new(velocity.X, velocity.Y),
        Mass = materials[(int)type].Density * spacing * spacing,
        SolidFraction = type == MpmType.Water && temperature < 0 ? 1 : 0,
        J = 1, F0 = new(1, 0), F1 = new(0, 1),
    };
}
