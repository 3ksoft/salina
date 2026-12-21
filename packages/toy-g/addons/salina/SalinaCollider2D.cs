using System;
using System.Collections.Generic;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// Obstacles for Salina from the CollisionShape2D children: rectangles, capsules and uniformly scaled circles become
/// world colliders (SDF shapes) when the SalinaWorld2D starts. Drawn in <see cref="Color"/>. A shape with
/// One Way Collision is a shelf: it holds what was above it (the shape's up, −y) and lets through what comes from
/// below or the side; <see cref="SalinaWorld2D.SetDropThrough"/> lets a body down through it. Animate it like any
/// AnimatableBody2D (AnimationPlayer, a script): the colliders follow every physics frame, and what lies on them is
/// carried by friction. Moving, turning, resizing, Disabled and One Way Collision are followed, as are the settings
/// below. A turning collider carries too (Collider.angVel).
/// </summary>
[GlobalClass]
public partial class SalinaCollider2D : AnimatableBody2D
{
    /// <summary>MpmType names in enum order, for the <see cref="PassMaterials"/> flags.</summary>
    internal const string MpmTypeFlags =
        "Acid,Brine,Co,Crumbs,Foam,GlassShard,Gravel,Gunpowder,Junk,Lava,Methane,Nitrogen,Oil,Oxygen,Saltgrain,Scrap,Splinter,Steam,Water";

    [Export(PropertyHint.Range, "0,2,0.01,or_greater")]
    public float Friction { get; set; } = 0.6f;
    [Export] public Color Color { get; set; } = new("58718f");
    /// <summary>Surface speed along the outline in px/s, positive clockwise (top to the right): a conveyor belt.
    /// Moves XPBD bodies only.</summary>
    [Export(PropertyHint.Range, "-1000,1000,1,or_greater,or_less")]
    public float SurfaceSpeed { get; set; }

    [ExportGroup("Pass through")]
    /// <summary>A grate: all MPM (water, gravel, steam) goes through, XPBD bodies collide.</summary>
    [Export] public bool PassMpm { get; set; }
    /// <summary>A filtering grate: these MPM materials go through, the others bounce off.</summary>
    [Export(PropertyHint.Flags, MpmTypeFlags)] public int PassMaterials { get; set; }
    /// <summary>XPBD bodies go through, MPM collides: a roof that lets cargo in and keeps rain out.</summary>
    [Export] public bool PassXpbd { get; set; }
    /// <summary>Only this solid or rope collides with it (XPBD; MPM as usual): an arena floor that holds the player and
    /// lets debris fall through. Empty: every body.</summary>
    [Export] public Node2D? OnlyBody { get; set; }

    /// <summary>A shape that became a collider: its slot in Simulation.colliders and what was last sent.</summary>
    private readonly List<(CollisionShape2D Shape, int Slot, Collider Sent)> _placed = new();

    /// <summary>Adds the shapes as colliders: <paramref name="toWorld"/> maps global canvas space to the world node,
    /// whose points map to simulation space as (x, −y) / <paramref name="pixelsPerUnit"/>. Disabled shapes take a
    /// slot too, so they can be enabled later. <see cref="OnlyBody"/> has no group yet: <see cref="OnlyBodySlots"/>.</summary>
    internal void Collect(List<Collider> colliders, Transform2D toWorld, float pixelsPerUnit)
    {
        _placed.Clear();
        foreach (var child in GetChildren())
        {
            if (child is not CollisionShape2D shape) continue;
            if (Build(shape, toWorld, pixelsPerUnit, 0, true) is not { } collider) continue;
            _placed.Add((shape, colliders.Count, collider));
            colliders.Add(collider);
        }
        QueueRedraw();
    }

    /// <summary>Slots of the colliders that only <see cref="OnlyBody"/> may touch, which the world sets right after
    /// spawning it, before the first step.</summary>
    internal IEnumerable<(int Slot, Node2D Body)> OnlyBodySlots()
    {
        if (OnlyBody == null) yield break;
        foreach (var (_, slot, _) in _placed) yield return (slot, OnlyBody);
    }

    /// <summary>Records that the world gave slot's collider <paramref name="group"/> as OnlyGroup.</summary>
    internal void SentOnlyGroup(int slot, uint group)
    {
        for (var i = 0; i < _placed.Count; i++)
            if (_placed[i].Slot == slot) _placed[i] = _placed[i] with { Sent = _placed[i].Sent with { OnlyGroup = group } };
    }

    /// <summary>Sends the colliders whose shapes moved or changed since the last call to the world, for its next step.
    /// Slots at or past <paramref name="capacity"/> were dropped when the world started. <paramref name="groupOf"/>
    /// gives OnlyBody's collision group, 0 while it has not spawned (the group sent at spawn stays).</summary>
    internal void Follow(XpbdHost host, Transform2D toWorld, float pixelsPerUnit, int capacity, Func<Node2D, int> groupOf)
    {
        for (var i = 0; i < _placed.Count; i++)
        {
            var (shape, slot, sent) = _placed[i];
            if (slot >= capacity || !IsInstanceValid(shape)) continue;
            var group = OnlyBody == null ? 0u : groupOf(OnlyBody) is > 0 and var g ? (uint)g : sent.OnlyGroup;
            if (Build(shape, toWorld, pixelsPerUnit, group, false) is not { } c) c = sent with { Enabled = false };
            if (c.Pos != sent.Pos || c.Rotation != sent.Rotation)
                host.Enqueue(world => world.MoveCollider(slot, c.Pos, c.Rotation));
            if (c with { Pos = default, Rotation = default } != sent with { Pos = default, Rotation = default })
            {
                host.Enqueue(world => world.UpdateCollider(slot, c));
                QueueRedraw();
            }
            _placed[i] = (shape, slot, c);
        }
    }

    /// <summary>The collider of one shape in simulation space: y flips, so angles change sign. Null for a shape Salina
    /// cannot take (a warning when <paramref name="warn"/>).</summary>
    private Collider? Build(CollisionShape2D shape, Transform2D toWorld, float pixelsPerUnit, uint onlyGroup, bool warn)
    {
        var t = toWorld * shape.GlobalTransform;
        var scale = new Vector2(t.X.Length(), t.Y.Length());
        if (scale.X == 0 || scale.Y == 0 || Mathf.Abs(t.X.Normalized().Dot(t.Y.Normalized())) > 0.0001f)
        {
            if (warn) GD.PushWarning($"{shape.GetPath()}: Salina requires nonzero scale and perpendicular axes.");
            return null;
        }
        var collider = new Collider
        {
            Enabled = !shape.Disabled, OneWay = shape.OneWayCollision, Friction = Friction,
            SurfaceSpeed = SurfaceSpeed / pixelsPerUnit, PassMpm = PassMpm, PassMask = (uint)PassMaterials,
            PassXpbd = PassXpbd, OnlyGroup = onlyGroup,
            Pos = new SimVector(t.Origin.X / pixelsPerUnit, -t.Origin.Y / pixelsPerUnit), Rotation = -t.X.Angle(),
        };
        switch (shape.Shape)
        {
            case RectangleShape2D box:
                var half = box.Size * scale / (2 * pixelsPerUnit);
                collider.Shape = SdfShape.Box;
                collider.Size = new(half.X, half.Y, 0, 0);
                return collider;
            case CapsuleShape2D capsule when Mathf.IsEqualApprox(scale.X, scale.Y):
                // A vertical capsule: a box rounded by its radius.
                var r = capsule.Radius * scale.X / pixelsPerUnit;
                collider.Shape = SdfShape.RoundedBox;
                collider.Size = new(r, Math.Max(capsule.Height * scale.Y / (2 * pixelsPerUnit), r), r, 0);
                return collider;
            case CircleShape2D circle when Mathf.IsEqualApprox(scale.X, scale.Y):
                collider.Shape = SdfShape.Circle;
                collider.Size = new(circle.Radius * scale.X / pixelsPerUnit, 0, 0, 0);
                return collider;
            default:
                if (warn) GD.PushWarning($"{shape.GetPath()}: use a rectangle, a capsule or a circle (uniformly scaled).");
                return null;
        }
    }

    public override void _Draw()
    {
        foreach (var (shape, _, sent) in _placed)
        {
            if (!IsInstanceValid(shape) || !sent.Enabled) continue;
            DrawSetTransformMatrix(GlobalTransform.AffineInverse() * shape.GlobalTransform);
            shape.Shape.Draw(GetCanvasItem(), Color);
        }
    }
}
