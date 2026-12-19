using System;
using Godot;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// Joins two Salina bodies (SalinaSolid2D or SalinaRope2D) at this node's position when the world starts, or body A
/// to the world when Body B is empty (Joints.Build). Pin: a hinge around this point. Weld: rigid. Spring: from A at
/// this point to B at the end, <see cref="Length"/> pixels down this node's y axis (like DampedSpringJoint2D), or to
/// that point in the world.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaJoint2D : Node2D
{
    [Export] public JointKind Kind
    {
        get => _kind;
        set { _kind = value; QueueRedraw(); NotifyPropertyListChanged(); }
    }
    [Export] public Node2D? BodyA { get; set; }
    /// <summary>Empty: A is joined to the world.</summary>
    [Export] public Node2D? BodyB { get; set; }
    /// <summary>The joined bodies pass through each other.</summary>
    [Export] public bool DisableCollision { get; set; } = true;
    /// <summary>Divides the compliance of a pin or weld (1: as stiff as body edges).</summary>
    [Export(PropertyHint.Range, "0.01,10,0.01,or_greater")]
    public float Stiffness { get; set; } = 1;
    /// <summary>Strain at which the joint's links between bodies break (0: never).</summary>
    [Export(PropertyHint.Range, "0,1,0.01,or_greater")]
    public float BreakThreshold { get; set; }

    [ExportGroup("Angle Limit")]
    /// <summary>Pin: limits how far B turns relative to A (clockwise positive, as rotation in Godot); without B, A
    /// relative to the world.</summary>
    [Export] public bool AngularLimit { get; set; }
    [Export(PropertyHint.Range, "-180,180,0.1,radians_as_degrees")]
    public float LowerAngle { get; set; } = -Mathf.Pi / 4;
    [Export(PropertyHint.Range, "-180,180,0.1,radians_as_degrees")]
    public float UpperAngle { get; set; } = Mathf.Pi / 4;

    [ExportGroup("Spring")]
    /// <summary>Spring end: this many pixels along this node's y axis.</summary>
    [Export(PropertyHint.Range, "1,1000,1,or_greater,suffix:px")]
    public float Length
    {
        get => _length;
        set { _length = value; QueueRedraw(); }
    }
    /// <summary>Length the spring returns to (pixels); 0: as drawn. Without B the spring has none.</summary>
    [Export(PropertyHint.Range, "0,1000,1,or_greater,suffix:px")]
    public float RestLength { get; set; }
    /// <summary>Force per world unit of stretch (compliance 1 / stiffness, times the material's compliance scale).</summary>
    [Export(PropertyHint.Range, "0.1,1000,0.1,or_greater")]
    public float SpringStiffness { get; set; } = 20;
    [Export(PropertyHint.Range, "0,100,0.01,or_greater")]
    public float SpringDamping { get; set; } = 1;

    private JointKind _kind = JointKind.Pin;
    private float _length = 50;

    /// <summary>Where the joint went in the world (its constraints and axis particle), once built.</summary>
    public BuiltJoint? Built { get; internal set; }

    /// <summary>The spring's end in global coordinates.</summary>
    public Vector2 GlobalEnd => GlobalTransform * new Vector2(0, Length);

    internal JointOptions Options(Func<Vector2, Point2> toSim, float pixelsPerUnit)
    {
        static SimVector V(Point2 p) => new((float)p.X, (float)p.Y);
        return new JointOptions
        {
            Kind = Kind, Anchor = V(toSim(GlobalPosition)), End = V(toSim(GlobalEnd)),
            Compliance = (float)SolidMesh.ConstraintBaseCompliance / Stiffness,
            SpringCompliance = 1 / SpringStiffness, SpringDamping = SpringDamping,
            RestLength = RestLength / pixelsPerUnit, BreakThreshold = BreakThreshold,
            // Simulation angles are counter-clockwise (y up): Godot's clockwise limits swap and flip.
            AngleLimit = AngularLimit ? (-UpperAngle, -LowerAngle) : null,
            DisableCollision = DisableCollision,
        };
    }

    public override void _Ready()
    {
        if (!Engine.IsEditorHint()) Visible = false;
    }

    public override void _Draw()
    {
        var color = new Color(0.95f, 0.75f, 0.3f);
        if (Kind == JointKind.Spring)
        {
            DrawLine(Vector2.Zero, new Vector2(0, Length), color, 2);
            DrawCircle(new Vector2(0, Length), 4, color);
        }
        DrawArc(Vector2.Zero, 6, 0, Mathf.Tau, 16, color, 2);
        if (Kind == JointKind.Weld) DrawLine(new Vector2(-6, -6), new Vector2(6, 6), color, 2);
    }

    public override string[] _GetConfigurationWarnings()
    {
        static bool IsBody(Node? n) => n is SalinaSolid2D or SalinaRope2D;
        var warnings = new System.Collections.Generic.List<string>();
        if (!IsBody(BodyA)) warnings.Add("Body A must be a SalinaSolid2D or SalinaRope2D.");
        if (BodyB != null && !IsBody(BodyB)) warnings.Add("Body B must be a SalinaSolid2D or SalinaRope2D, or empty for the world.");
        if (BodyA != null && BodyA == BodyB) warnings.Add("Body A and Body B are the same body.");
        return [.. warnings];
    }
}
