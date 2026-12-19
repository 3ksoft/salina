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
    private readonly List<(XpbdSolid Solid, int Start, int Count)> _solids = new();
    private readonly Texture2Drd _positions = new();
    private readonly Shader _shader = GD.Load<Shader>("res://Xpbd.gdshader");
    private long _pickStep;
    private Particle[] _particles = [];
    private Particle[] _initial = [];
    private XpbdSimulation? _simulation;

    public override void _Ready()
    {
        var mesh = new XpbdMesh();
        var colliders = new List<Collider>();
        foreach (var child in GetChildren())
            if (child is XpbdSolid solid)
                AddSolid(solid, mesh);
            else if (child is SalinaCollider2D obstacle)
                obstacle.Collect(colliders, PixelsPerUnit);

        if (mesh.Particles.Count == 0) return;
        _particles = mesh.Particles.ToArray();
        _initial = (Particle[])_particles.Clone();
        var size = GetViewportRect().Size / PixelsPerUnit;
        _simulation = new XpbdSimulation(_particles, mesh.Constraints.ToArray(),
            new System.Numerics.Vector4(0, 0, size.X, size.Y), new SimVector(0, 9.81f),
            1f / Engine.PhysicsTicksPerSecond, substeps: 2, iterations: 16, positions: _positions,
            colliders: colliders.ToArray());
        foreach (var (solid, start, _) in _solids)
            if (!solid.IsStatic) BindMaterial(solid, start, false);
    }

    private void AddSolid(XpbdSolid solid, XpbdMesh mesh)
    {
        var points = solid.Polygon;
        var triangles = points.Length < 3 ? Array.Empty<int>() : Geometry2D.TriangulatePolygon(points);
        var transform = solid.Transform;
        if (triangles.Length == 0 || solid.InternalVertexCount != 0 || transform.Determinant() == 0)
        {
            GD.PushWarning($"{solid.Name} requires a simple polygon with at least three vertices and nonzero scale.");
            return;
        }

        var positions = new SimVector[points.Length];
        for (var i = 0; i < points.Length; i++)
        {
            var position = transform * (points[i] + solid.Offset) / PixelsPerUnit;
            positions[i] = new SimVector(position.X, position.Y);
        }

        var start = mesh.AddSolid(positions, triangles, solid.Density, solid.Compliance,
            solid.AreaConstraints ? solid.AreaCompliance : null, solid.IsStatic);
        _solids.Add((solid, start, points.Length));
    }

    private void BindMaterial(Node2D node, int start, bool handles)
    {
        var material = new ShaderMaterial { Shader = _shader };
        material.SetShaderParameter("positions", _positions);
        material.SetShaderParameter("first_particle", start);
        material.SetShaderParameter("pixels_per_unit", PixelsPerUnit);
        material.SetShaderParameter("handles", handles);
        var inverse = node.GlobalTransform.AffineInverse() * GlobalTransform;
        material.SetShaderParameter("local_x", new Vector3(inverse.X.X, inverse.Y.X, inverse.Origin.X));
        material.SetShaderParameter("local_y", new Vector3(inverse.X.Y, inverse.Y.Y, inverse.Origin.Y));
        node.Material = material;
        // The original polygon bounds don't follow shader-displaced vertices.
        RenderingServer.CanvasItemSetCustomRect(node.GetCanvasItem(), true, inverse * GetViewportRect().Grow(6));
    }

    public void AddHandles(Node2D parent)
    {
        var quad = new QuadMesh { Size = new Vector2(12, 12) };
        foreach (var (solid, start, count) in _solids)
        {
            if (solid.IsStatic) continue;
            var mesh = new MultiMesh { Mesh = quad, InstanceCount = count };
            for (var i = 0; i < count; i++) mesh.SetInstanceTransform2D(i, Transform2D.Identity);
            var handles = new MultiMeshInstance2D { Multimesh = mesh };
            parent.AddChild(handles);
            BindMaterial(handles, start, true);
            _handles[solid] = (ShaderMaterial)handles.Material;
        }
    }

    private readonly Dictionary<XpbdSolid, ShaderMaterial> _handles = new();

    public void ResetSolids()
    {
        if (_simulation == null) return;
        _initial.CopyTo(_particles, 0);
        _simulation.ReplaceParticles(_particles);
        _pickStep = 0;
        foreach (var material in _handles.Values) material.SetShaderParameter("held", -1);
    }

    // Positions are in world-node pixels. A null target releases the vertex.
    public void PinVertex(XpbdSolid solid, int vertex, Vector2? target)
    {
        if (_simulation == null || solid.IsStatic) return;
        foreach (var body in _solids)
        {
            if (body.Solid != solid || (uint)vertex >= body.Count) continue;
            if (_handles.TryGetValue(solid, out var material))
                material.SetShaderParameter("held", target.HasValue ? vertex : -1);
            var index = body.Start + vertex;
            _simulation.Pin(index, target is Vector2 point ? new SimVector(point.X, point.Y) / PixelsPerUnit : null);
            return;
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_simulation == null) return;
        var pick = _pickStep == -1;
        var step = _simulation.Step(readback: pick);
        if (pick) _pickStep = step;
    }

    public void RequestPick() => _pickStep = -1;

    public bool TryPick(Vector2 mouse, out XpbdSolid? selected, out int vertex)
    {
        selected = null;
        vertex = -1;
        if (_pickStep <= 0 || _simulation == null || !_simulation.TryReadParticles(_particles, _pickStep)) return false;
        _pickStep = 0;
        var nearest = 18f * 18f;
        foreach (var (solid, start, count) in _solids)
        {
            if (!IsInstanceValid(solid) || solid.IsStatic) continue;
            for (var i = 0; i < count; i++)
            {
                var distance = mouse.DistanceSquaredTo(PositionAt(start + i));
                if (distance >= nearest) continue;
                nearest = distance;
                selected = solid;
                vertex = i;
            }
        }
        return true;
    }

    private Vector2 PositionAt(int index) => new Vector2(_particles[index].Pos.X, _particles[index].Pos.Y) * PixelsPerUnit;
    internal Vector2 SnapshotPosition(XpbdSolid solid, int vertex) =>
        PositionAt(_solids.Find(body => body.Solid == solid).Start + vertex);

    public async System.Threading.Tasks.Task StepAndWait(int steps)
    {
        if (_simulation == null) throw new InvalidOperationException("No simulation.");
        var step = _simulation.Step(steps);
        for (var frame = 0; !_simulation.TryReadParticles(_particles, step); frame++)
        {
            if (frame == 120) throw new TimeoutException("Polygon readback timed out.");
            await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
        }
    }

    public override void _ExitTree() => _simulation?.Dispose();
}
