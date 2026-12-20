using System;
using System.Collections.Generic;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// Obstacles for Salina from the CollisionShape2D children: rectangles and uniformly scaled circles become world
/// colliders (SDF shapes) when the SalinaWorld2D starts. Drawn in <see cref="Color"/>. Animate it like any
/// AnimatableBody2D (AnimationPlayer, a script): the colliders follow every physics frame, and what lies on them is
/// carried by friction. Moving and turning are followed; a size change is not (the shapes keep the size they started
/// with). Turning carries nothing.
/// </summary>
[GlobalClass]
public partial class SalinaCollider2D : AnimatableBody2D
{
    [Export(PropertyHint.Range, "0,2,0.01,or_greater")]
    public float Friction { get; set; } = 0.6f;
    [Export] public Color Color { get; set; } = new("58718f");

    /// <summary>A shape that became a collider: its slot in Simulation.colliders and where it was last sent.</summary>
    private readonly List<(CollisionShape2D Shape, int Slot, SimVector Pos, float Rotation)> _placed = new();

    /// <summary>Adds the shapes as colliders: <paramref name="toWorld"/> maps global canvas space to the world node,
    /// whose points map to simulation space as (x, −y) / <paramref name="pixelsPerUnit"/>.</summary>
    internal void Collect(List<Collider> colliders, Transform2D toWorld, float pixelsPerUnit)
    {
        _placed.Clear();
        foreach (var child in GetChildren())
        {
            if (child is not CollisionShape2D { Disabled: false } shape) continue;
            var t = toWorld * shape.GlobalTransform;
            var scale = new Vector2(t.X.Length(), t.Y.Length());
            if (scale.X == 0 || scale.Y == 0 || Mathf.Abs(t.X.Normalized().Dot(t.Y.Normalized())) > 0.0001f)
            {
                GD.PushWarning($"{shape.GetPath()}: Salina requires nonzero scale and perpendicular axes.");
                continue;
            }
            var (pos, rotation) = Place(t, pixelsPerUnit);
            var collider = new Collider { Enabled = true, Friction = Friction, Rotation = rotation, Pos = pos };
            switch (shape.Shape)
            {
                case RectangleShape2D box:
                    var half = box.Size * scale / (2 * pixelsPerUnit);
                    collider.Shape = SdfShape.Box;
                    collider.Size = new(half.X, half.Y, 0, 0);
                    break;
                case CircleShape2D circle when Mathf.IsEqualApprox(scale.X, scale.Y):
                    collider.Shape = SdfShape.Circle;
                    collider.Size = new(circle.Radius * scale.X / pixelsPerUnit, 0, 0, 0);
                    break;
                default:
                    GD.PushWarning($"{shape.GetPath()}: use a rectangle or a uniformly scaled circle.");
                    continue;
            }
            _placed.Add((shape, colliders.Count, pos, rotation));
            colliders.Add(collider);
        }
        QueueRedraw();
    }

    /// <summary>Sends the colliders whose shapes moved since the last call to the world, for its next step. Slots at or
    /// past <paramref name="capacity"/> were dropped when the world started.</summary>
    internal void Follow(XpbdHost host, Transform2D toWorld, float pixelsPerUnit, int capacity)
    {
        for (var i = 0; i < _placed.Count; i++)
        {
            var (shape, slot, last, lastRotation) = _placed[i];
            if (slot >= capacity || !IsInstanceValid(shape)) continue;
            var (pos, rotation) = Place(toWorld * shape.GlobalTransform, pixelsPerUnit);
            if (pos == last && rotation == lastRotation) continue;
            _placed[i] = (shape, slot, pos, rotation);
            host.Enqueue(world => world.MoveCollider(slot, pos, rotation));
        }
    }

    /// <summary>A shape's centre and angle in simulation space: y flips, so angles change sign.</summary>
    private static (SimVector Pos, float Rotation) Place(Transform2D t, float pixelsPerUnit) =>
        (new SimVector(t.Origin.X / pixelsPerUnit, -t.Origin.Y / pixelsPerUnit), -t.X.Angle());

    public override void _Draw()
    {
        foreach (var (shape, _, _, _) in _placed)
        {
            if (!IsInstanceValid(shape)) continue;
            DrawSetTransformMatrix(GlobalTransform.AffineInverse() * shape.GlobalTransform);
            shape.Shape.Draw(GetCanvasItem(), Color);
        }
    }
}
