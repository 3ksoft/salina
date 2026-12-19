using System;
using System.Collections.Generic;
using Godot;
using Salina.GodotRuntime;
using Salina.Gpu;
using SimVector = System.Numerics.Vector2;

[GlobalClass]
public partial class SalinaWorld2D : Node2D
{
    private const float PixelsPerUnit = 60f;
    private readonly List<(XpbdSolid Solid, int Start, Vector2[] Points)> _solids = new();
    private Particle[] _particles = [];
    private XpbdSimulation? _simulation;

    public override void _Ready()
    {
        var particles = new List<Particle>();
        var links = new List<DistanceLink>();
        foreach (var child in GetChildren())
            if (child is XpbdSolid solid)
                AddSolid(solid, particles, links);

        if (particles.Count == 0) return;
        _particles = particles.ToArray();
        var size = GetViewportRect().Size / PixelsPerUnit;
        _simulation = new XpbdSimulation(_particles, links.ToArray(),
            new System.Numerics.Vector4(0, 0, size.X, size.Y), new SimVector(0, 9.81f),
            1f / Engine.PhysicsTicksPerSecond, substeps: 2, iterations: 16);
    }

    private void AddSolid(XpbdSolid solid, List<Particle> particles, List<DistanceLink> links)
    {
        var points = solid.Polygon;
        var triangles = points.Length >= 3 ? Geometry2D.TriangulatePolygon(points) : Array.Empty<int>();
        var transform = solid.Transform;
        if (triangles.Length == 0 || solid.InternalVertexCount != 0 || transform.Determinant() == 0)
        {
            GD.PushWarning($"{solid.Name} requires a simple polygon with at least three vertices and nonzero scale.");
            return;
        }

        var start = particles.Count;
        var positions = new SimVector[points.Length];
        var masses = new float[points.Length];
        for (var i = 0; i < points.Length; i++)
        {
            var position = transform * (points[i] + solid.Offset) / PixelsPerUnit;
            positions[i] = new SimVector(position.X, position.Y);
        }

        // Adjacent triangles share a single distance constraint. Each triangle
        // contributes one third of its mass to each vertex, as in solidMesh.ts.
        var edges = new HashSet<(int, int)>();
        void AddEdge(int a, int b)
        {
            if (!edges.Add((Math.Min(a, b), Math.Max(a, b)))) return;
            links.Add(new DistanceLink(start + a, start + b,
                SimVector.Distance(positions[a], positions[b]), solid.Compliance, IsRope: false));
        }

        for (var i = 0; i < triangles.Length; i += 3)
        {
            int a = triangles[i], b = triangles[i + 1], c = triangles[i + 2];
            var ab = positions[b] - positions[a];
            var ac = positions[c] - positions[a];
            var share = solid.Density * MathF.Abs(ab.X * ac.Y - ab.Y * ac.X) / 6f;
            masses[a] += share;
            masses[b] += share;
            masses[c] += share;
            AddEdge(a, b);
            AddEdge(b, c);
            AddEdge(c, a);
        }

        for (var i = 0; i < points.Length; i++)
            particles.Add(new Particle
            {
                Pos = positions[i], PrevPos = positions[i], Mass = MathF.Max(masses[i], 1e-8f),
                IsStatic = solid.IsStatic, Radius = 0.05f, Friction = 0.4f, Temp = 20f,
            });
        _solids.Add((solid, start, points));
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_simulation == null) return;
        _simulation.Step();
        _simulation.ReadParticles(_particles);
        foreach (var (solid, start, points) in _solids)
        {
            if (!IsInstanceValid(solid) || solid.IsStatic) continue;
            var inverse = solid.Transform.AffineInverse();
            for (var i = 0; i < points.Length; i++)
            {
                var pos = _particles[start + i].Pos;
                points[i] = inverse * (new Vector2(pos.X, pos.Y) * PixelsPerUnit) - solid.Offset;
            }
            solid.Polygon = points;
        }
    }

    public override void _ExitTree() => _simulation?.Dispose();
}
