using System.Collections.Generic;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

/// <summary>
/// Editor only: the bodies of a SalinaWorld2D as they will spawn, drawn in the world's space (SalinaWorld2D.RefreshPreview
/// adds it as an internal child): faces thin, boundary and rope edges bright, particles at their radius, static ones in
/// orange.
/// </summary>
[Tool]
public partial class SalinaMeshPreview : Node2D
{
    private static readonly Color FaceColor = new(1, 1, 1, 0.3f);
    private static readonly Color EdgeColor = new(1, 1, 1, 0.85f);
    private static readonly Color MovingColor = new(0.45f, 0.8f, 1, 0.35f);
    private static readonly Color StaticColor = new(1, 0.6f, 0.25f, 0.45f);
    private List<(BuiltMesh Mesh, float Radius)> _meshes = new();
    private float _pixelsPerUnit = 60;

    internal void SetMeshes(List<(BuiltMesh Mesh, float Radius)> meshes, float pixelsPerUnit)
    {
        _meshes = meshes;
        _pixelsPerUnit = pixelsPerUnit;
        QueueRedraw();
    }

    private Vector2 At(System.Numerics.Vector2 p) => new(p.X * _pixelsPerUnit, -p.Y * _pixelsPerUnit);

    public override void _Draw()
    {
        foreach (var (mesh, radius) in _meshes)
        {
            var particles = mesh.Particles;
            Vector2 P(uint i) => At(particles[i].Pos);
            foreach (var f in mesh.Faces)
                DrawPolyline([P(f.IdxA), P(f.IdxB), P(f.IdxC), P(f.IdxA)], FaceColor);
            foreach (var c in mesh.Constraints)
                if (c.Tag == ConstraintTag.DistanceConstraint && (c.DistanceConstraint.IsBoundary || c.DistanceConstraint.IsRope))
                    DrawLine(P(c.DistanceConstraint.IdxA), P(c.DistanceConstraint.IdxB), EdgeColor);
            foreach (var p in particles)
                if (p.Mass > 0) DrawCircle(At(p.Pos), radius * _pixelsPerUnit, p.IsStatic ? StaticColor : MovingColor);
        }
    }
}
