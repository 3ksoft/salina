using System.Collections.Generic;
using Godot;
using Salina.Gpu;
using SimVector = System.Numerics.Vector2;
using SimVector4 = System.Numerics.Vector4;

/// <summary>One CollisionShape2D of a zone in simulation space: where it is, its angle and its SDF shape.</summary>
public readonly record struct ZoneShape(SimVector Pos, float Rotation, SdfShape Shape, SimVector4 Size);

/// <summary>
/// A Salina zone: every enabled CollisionShape2D child is one zone of the world, in its shape (rectangle → box,
/// circle → circle, non-uniformly scaled circle → ellipse, capsule → rounded box). Zones follow the node every physics
/// tick, and a change of their settings acts from the next step. Area2D only for its shapes and editor handles: its own
/// gravity, damping and monitoring do nothing in Salina.
/// </summary>
public abstract partial class SalinaZone2D : Area2D
{
    /// <summary>Godot flags hint over MpmType, bit i = material i (Simulation filterMaterials). Same order as the enum;
    /// <see cref="SalinaWorld2D"/> checks the count when it starts.</summary>
    public const string MpmMaterialsHint =
        "Acid,Brine,CO,Crumbs,Foam,Glass Shard,Gravel,Gunpowder,Junk,Lava,Methane,Nitrogen,Oil,Oxygen,Salt Grain,Scrap,Splinter,Steam,Water";
    internal const int MpmMaterialsHintCount = 19;
    /// <summary>Godot enum hint: 0 = Default, i + 1 = MpmType i (as the spill bits of Particle.flags).</summary>
    public const string MpmMaterialOrDefaultHint = "Default," + MpmMaterialsHint;

    [Export] public bool Enabled { get; set; } = true;

    /// <summary>
    /// The shapes in simulation space: <paramref name="toWorld"/> maps global canvas space to the world node, whose
    /// points map to simulation space as (x, −y) / <paramref name="pixelsPerUnit"/>. Shapes Salina cannot use are
    /// skipped (with a warning when <paramref name="warn"/>).
    /// </summary>
    public List<ZoneShape> Shapes(Transform2D toWorld, float pixelsPerUnit, bool warn = false)
    {
        var shapes = new List<ZoneShape>();
        foreach (var child in GetChildren())
        {
            if (child is not CollisionShape2D { Disabled: false } node || node.Shape == null) continue;
            var t = toWorld * node.GlobalTransform;
            var scale = new Vector2(t.X.Length(), t.Y.Length()) / pixelsPerUnit;
            if (scale.X == 0 || scale.Y == 0 || Mathf.Abs(t.X.Normalized().Dot(t.Y.Normalized())) > 0.0001f)
            {
                if (warn) GD.PushWarning($"{node.GetPath()}: Salina zones need a nonzero scale and perpendicular axes.");
                continue;
            }
            var pos = new SimVector(t.Origin.X / pixelsPerUnit, -t.Origin.Y / pixelsPerUnit);
            var rotation = -t.X.Angle();
            switch (node.Shape)
            {
                case RectangleShape2D box:
                    shapes.Add(new(pos, rotation, SdfShape.Box, new(box.Size.X * scale.X / 2, box.Size.Y * scale.Y / 2, 0, 0)));
                    break;
                case CircleShape2D circle when Mathf.IsEqualApprox(scale.X, scale.Y):
                    shapes.Add(new(pos, rotation, SdfShape.Circle, new(circle.Radius * scale.X, 0, 0, 0)));
                    break;
                case CircleShape2D circle:
                    shapes.Add(new(pos, rotation, SdfShape.Ellipse, new(circle.Radius * scale.X, circle.Radius * scale.Y, 0, 0)));
                    break;
                case CapsuleShape2D capsule:
                    // Vertical capsule: half extents radius × height/2, corners rounded by the radius.
                    var r = capsule.Radius * Mathf.Min(scale.X, scale.Y);
                    shapes.Add(new(pos, rotation, SdfShape.RoundedBox,
                        new(capsule.Radius * scale.X, capsule.Height / 2 * scale.Y, r, 0)));
                    break;
                default:
                    if (warn) GD.PushWarning($"{node.GetPath()}: Salina zones take rectangles, circles and capsules.");
                    break;
            }
        }
        return shapes;
    }

    /// <summary>This node's angle relative to the world node, in simulation space (y up: the sign flips).</summary>
    protected float SimRotation(Transform2D toWorld) => -(toWorld * GlobalTransform).Rotation;

    /// <summary>A vector in this node's frame (simulation units, y up) turned into simulation space.</summary>
    protected SimVector SimDirection(Vector2 local, Transform2D toWorld)
    {
        var v = local.Rotated(SimRotation(toWorld));
        return new SimVector(v.X, v.Y);
    }
}
