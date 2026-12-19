using System;
using System.Collections.Generic;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

/// <summary>Mesh preparation done when spawning. Port of engine/src/physics/mesh.ts, computed in double like the original.</summary>
public static class MeshPrep
{
    /// <summary>Texture UVs of a body relative to its bbox corner (ENGINE.PARTICLE_FLAG_UV), at a fixed world scale.</summary>
    public static void PackMeshUvs(Span<Particle> particles)
    {
        double minX = double.PositiveInfinity, minY = double.PositiveInfinity;
        foreach (ref readonly var p in particles)
        {
            minX = Math.Min(minX, p.Pos.X);
            minY = Math.Min(minY, p.Pos.Y);
        }
        static uint Quant(double d) =>
            (uint)Math.Max(0, Math.Min(255, Math.Floor(d / ENGINE.PARTICLE_UV_RANGE * 255 + 0.5)));
        foreach (ref var p in particles)
        {
            var u = Quant(p.Pos.X - minX);
            var v = Quant(p.Pos.Y - minY);
            p.Flags = (p.Flags & ~0x1ffff00u) | (u << 8) | (v << 16) | ENGINE.PARTICLE_FLAG_UV;
        }
    }

    private static double Cross(Vector2 a, Vector2 b, Vector2 c) =>
        ((double)b.X - a.X) * ((double)c.Y - a.Y) - ((double)b.Y - a.Y) * ((double)c.X - a.X);

    /// <summary>
    /// The face wound counter-clockwise (y up) at the given positions. Loaders give any winding and the object
    /// report treats a face as flipped by the sign of its area. Swapping B and C also swaps the AB and CA bits of
    /// BrokenEdges.
    /// </summary>
    public static MeshFace CounterClockwise(MeshFace face, ReadOnlySpan<Particle> particles)
    {
        if (!TryPositions(face, particles, out var a, out var b, out var c)) return face;
        if (Cross(a, b, c) >= 0) return face;
        var mask = face.BrokenEdges;
        return face with
        {
            IdxB = face.IdxC,
            IdxC = face.IdxB,
            BrokenEdges = mask == 0 ? 0 : (mask & 2) | ((mask & 1) << 2) | ((mask & 4) >> 2),
        };
    }

    /// <summary>MeshFace.RestArea from positions when the loader did not give it (0).</summary>
    public static MeshFace WithRestArea(MeshFace face, ReadOnlySpan<Particle> particles)
    {
        if (face.RestArea > 0) return face;
        if (!TryPositions(face, particles, out var a, out var b, out var c)) return face;
        return face with { RestArea = (float)(Math.Abs(Cross(a, b, c)) / 2) };
    }

    private static bool TryPositions(in MeshFace face, ReadOnlySpan<Particle> particles, out Vector2 a, out Vector2 b, out Vector2 c)
    {
        a = b = c = default;
        if (face.IdxA >= particles.Length || face.IdxB >= particles.Length || face.IdxC >= particles.Length) return false;
        a = particles[(int)face.IdxA].Pos;
        b = particles[(int)face.IdxB].Pos;
        c = particles[(int)face.IdxC].Pos;
        return true;
    }

    /// <summary>
    /// The solid side of boundary edges from the mesh triangles: an edge of exactly one live triangle has the body
    /// on the side of that triangle's third vertex. Sides given by the loader stay. Constraints have indices already
    /// offset by <paramref name="offset"/>; particles and faces are local.
    /// </summary>
    public static void AssignSolidSides(ReadOnlySpan<Particle> particles, Span<Constraint> constraints,
        ReadOnlySpan<MeshFace> faces, uint offset)
    {
        if (faces.Length == 0) return;
        static long Key(uint a, uint b) => a < b ? a * 65536L + b : b * 65536L + a;
        // Edge → third vertex of its triangle; −1 = two triangles (inner edge).
        var third = new Dictionary<long, long>();
        void Add(uint a, uint b, uint c)
        {
            var k = Key(a, b);
            third[k] = third.ContainsKey(k) ? -1 : c;
        }
        foreach (ref readonly var f in faces)
        {
            if (!f.Alive) continue;
            Add(f.IdxA, f.IdxB, f.IdxC);
            Add(f.IdxB, f.IdxC, f.IdxA);
            Add(f.IdxC, f.IdxA, f.IdxB);
        }
        foreach (ref var c in constraints)
        {
            if (c.Tag != ConstraintTag.DistanceConstraint) continue;
            ref var d = ref c.DistanceConstraint;
            if (!d.IsBoundary || d.IsRope || d.SolidSide != 0) continue;
            var a = d.IdxA - offset;
            var b = d.IdxB - offset;
            if (!third.TryGetValue(Key(a, b), out var t) || t < 0) continue;
            d.SolidSide = Cross(particles[(int)a].Pos, particles[(int)b].Pos, particles[(int)t].Pos) > 0 ? (byte)1 : (byte)2;
        }
    }
}
