using System;
using System.Collections.Generic;
using Godot;
using Salina.Gpu;

/// <summary>Emits MPM particles uniformly inside a disk on each simulation tick.</summary>
[Tool, GlobalClass]
public partial class SalinaEmitter2D : Marker2D
{
    [Export] public bool Enabled { get; set; } = true;
    [Export] public MpmType MaterialType { get; set; } = MpmType.Water;
    /// <summary>Particles per second. Fractional rates accumulate across ticks.</summary>
    [Export(PropertyHint.Range, "0,1000,0.1,or_greater")] public float Rate { get; set; } = 60;
    /// <summary>Source radius in simulation units. Zero emits from a point.</summary>
    [Export(PropertyHint.Range, "0,5,0.01,or_greater")] public float Radius { get; set; } = 0.18f;
    [Export(PropertyHint.Range, "0.005,1,0.005,or_greater")] public float ParticleRadius { get; set; } = 0.12f;
    [Export(PropertyHint.Range, "-100,2000,1,or_greater")] public float Temperature { get; set; } = 20;
    /// <summary>Local velocity in simulation units per second, positive Y up. Rotate the node to aim.</summary>
    [Export] public Vector2 Velocity { get; set; } = new(0, -2);

    private double _credit;
    private readonly RandomNumberGenerator _random = new();

    internal void ResetEmission() => _credit = 0;

    internal void Emit(List<MpmParticle> batch, SalinaWorld2D world, MpmMaterial[] materials, double dt)
    {
        if (!Enabled || Rate <= 0 || !float.IsFinite(Rate) || ParticleRadius <= 0) return;
        _credit += Rate * dt;
        var due = Math.Floor(_credit + 1e-10);
        var count = (int)Math.Min(due, ENGINE.MPM_MAX_PARTICLES - batch.Count);
        _credit = Math.Max(0, _credit - due);
        if (count == 0) return;
        var origin = world.ToSim(GlobalPosition);
        var rotation = (world.GlobalTransform.AffineInverse() * GlobalTransform).Rotation;
        // EmitterSystem uses density * particleRadius², independent of the source disk.
        var particle = MpmSeed.Create(materials, MaterialType, ParticleRadius, ParticleRadius, Temperature,
            Velocity.Rotated(-rotation));
        for (int i = 0; i < count; i++)
        {
            var offset = Vector2.FromAngle(_random.Randf() * Mathf.Tau) * (Mathf.Sqrt(_random.Randf()) * Radius);
            particle.Pos = new((float)origin.X + offset.X, (float)origin.Y + offset.Y);
            batch.Add(particle);
        }
    }

    public override void _Ready() => SetProcess(Engine.IsEditorHint());

    public override void _Process(double delta) => QueueRedraw();

    public override void _Draw()
    {
        if (!Engine.IsEditorHint()) return;
        Node? parent = GetParent();
        while (parent != null && parent is not SalinaWorld2D) parent = parent.GetParent();
        if (parent is not SalinaWorld2D world) return;
        var transform = world.GlobalTransform.AffineInverse() * GlobalTransform;
        if (transform.Determinant() == 0) return;
        var color = Enabled ? new Color("52dece") : Colors.Gray;
        var radius = Radius * world.PixelsPerUnit;
        var aim = new Vector2(Velocity.X, -Velocity.Y) * (world.PixelsPerUnit * 0.25f);
        DrawSetTransformMatrix(transform.AffineInverse() * new Transform2D(transform.Rotation, transform.Origin));
        DrawCircle(Vector2.Zero, Math.Max(2, radius), color, false, 1.5f, true);
        if (aim.Length() < 1) return;
        DrawLine(Vector2.Zero, aim, color, 2, true);
        var tip = -aim.Normalized() * Math.Min(9, aim.Length() / 2);
        DrawPolyline([aim + tip.Rotated(-0.5f), aim, aim + tip.Rotated(0.5f)], color, 2, true);
    }
}
