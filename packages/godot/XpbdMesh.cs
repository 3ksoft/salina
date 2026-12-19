using System;
using System.Collections.Generic;
using System.Numerics;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>Builds XPBD records in simulation units from a triangulated outline.</summary>
public sealed class XpbdMesh
{
    public List<Particle> Particles { get; } = new();
    public List<Constraint> Constraints { get; } = new();

    public static Constraint Distance(int a, int b, float length, float compliance, bool isRope) => new()
    {
        Tag = ConstraintTag.DistanceConstraint,
        DistanceConstraint = new DistanceConstraint
        {
            IdxA = (uint)a, IdxB = (uint)b,
            RestValue = length, OriginalRest = length,
            Compliance = compliance, IsRope = isRope,
        },
    };

    public int AddSolid(Vector2[] positions, ReadOnlySpan<int> triangles, float density,
        float compliance, float? areaCompliance, bool isStatic)
    {
        if (triangles.IsEmpty || triangles.Length % 3 != 0)
            throw new ArgumentException("Expected triangle index triples.", nameof(triangles));
        foreach (var index in triangles)
            if ((uint)index >= positions.Length) throw new ArgumentOutOfRangeException(nameof(triangles));

        var start = Particles.Count;
        var masses = new float[positions.Length];
        var edges = new HashSet<(int, int)>();
        void AddEdge(int a, int b)
        {
            if (!edges.Add((Math.Min(a, b), Math.Max(a, b)))) return;
            Constraints.Add(Distance(start + a, start + b,
                Vector2.Distance(positions[a], positions[b]), compliance, isRope: false));
        }

        for (var i = 0; i < triangles.Length; i += 3)
        {
            int a = triangles[i], b = triangles[i + 1], c = triangles[i + 2];
            var ab = positions[b] - positions[a];
            var ac = positions[c] - positions[a];
            // As in buildTriangleMesh, only mass uses absolute area. The shader needs the winding.
            var area = 0.5f * (ab.X * ac.Y - ab.Y * ac.X);
            var share = density * MathF.Abs(area) / 3f;
            masses[a] += share;
            masses[b] += share;
            masses[c] += share;
            AddEdge(a, b);
            AddEdge(b, c);
            AddEdge(c, a);
            if (areaCompliance is float softness)
                Constraints.Add(new Constraint
                {
                    Tag = ConstraintTag.AreaConstraint,
                    AreaConstraint = new AreaConstraint
                    {
                        IdxA = (uint)(start + a), IdxB = (uint)(start + b), IdxC = (uint)(start + c),
                        RestValue = area, OriginalRest = area, Compliance = softness,
                    },
                });
        }

        for (var i = 0; i < positions.Length; i++)
            Particles.Add(new Particle
            {
                Pos = positions[i], PrevPos = positions[i], Mass = MathF.Max(masses[i], 1e-8f),
                IsStatic = isStatic, Radius = 0.05f, Friction = 0.4f, Temp = 20f,
            });
        return start;
    }
}
