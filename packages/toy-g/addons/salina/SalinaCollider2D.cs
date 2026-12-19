using System;
using System.Collections.Generic;
using Godot;
using Salina.Gpu;

/// <summary>
/// Static obstacles for Salina from the CollisionShape2D children: rectangles and uniformly scaled circles become
/// world colliders (SDF shapes) when the SalinaWorld2D starts. Drawn in <see cref="Color"/>.
/// </summary>
[GlobalClass]
public partial class SalinaCollider2D : StaticBody2D
{
    [Export(PropertyHint.Range, "0,2,0.01,or_greater")]
    public float Friction { get; set; } = 0.6f;
    [Export] public Color Color { get; set; } = new("58718f");

    private readonly List<CollisionShape2D> _shapes = new();

    /// <summary>Adds the shapes as colliders: <paramref name="toWorld"/> maps global canvas space to the world node,
    /// whose points map to simulation space as (x, −y) / <paramref name="pixelsPerUnit"/>.</summary>
    internal void Collect(List<Collider> colliders, Transform2D toWorld, float pixelsPerUnit)
    {
        _shapes.Clear();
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
            // y flips into simulation space, so angles change sign.
            var collider = new Collider
            {
                Enabled = true, Friction = Friction, Rotation = -t.X.Angle(),
                Pos = new(t.Origin.X / pixelsPerUnit, -t.Origin.Y / pixelsPerUnit),
            };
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
            colliders.Add(collider);
            _shapes.Add(shape);
        }
        QueueRedraw();
    }

    public override void _Draw()
    {
        foreach (var shape in _shapes)
        {
            DrawSetTransformMatrix(GlobalTransform.AffineInverse() * shape.GlobalTransform);
            shape.Shape.Draw(GetCanvasItem(), Color);
        }
    }
}
