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

    [ExportGroup("Motor")]
    /// <summary>Pin: Spin turns B relative to A (A relative to the world without B) at <see cref="MotorSpeed"/>; Servo
    /// holds the angle <see cref="MotorTarget"/>. Set when the world starts; speed, target and torque can change while
    /// it runs.</summary>
    [Export] public MotorMode Motor { get; set; }
    /// <summary>Degrees per second, clockwise positive (as rotation in Godot).</summary>
    [Export(PropertyHint.Range, "-3600,3600,1,or_greater,or_less,radians_as_degrees")]
    public float MotorSpeed
    {
        get => _motorSpeed;
        set { _motorSpeed = value; SendMotor(); }
    }
    /// <summary>Servo: the angle to hold, relative to the joint as placed, clockwise positive.</summary>
    [Export(PropertyHint.Range, "-180,180,0.1,radians_as_degrees")]
    public float MotorTarget
    {
        get => _motorTarget;
        set { _motorTarget = value; SendMotor(); }
    }
    /// <summary>The most torque the motor gives (mass · wu² / s²).</summary>
    [Export(PropertyHint.Range, "0,10000,1,or_greater")]
    public float MotorTorque
    {
        get => _motorTorque;
        set { _motorTorque = value; SendMotor(); }
    }
    /// <summary>Brakes turning other than at the motor's speed (torque per rad/s); keeps a servo from swinging.</summary>
    [Export(PropertyHint.Range, "0,1000,0.1,or_greater")]
    public float MotorDamping { get; set; } = 1;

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
    /// <summary>The running game draws the spring as a coil between its ends; off: nothing is drawn.</summary>
    [Export] public bool DrawSpring
    {
        get => _drawSpring;
        set { _drawSpring = value; QueueRedraw(); }
    }
    /// <summary>Coil diameter (pixels).</summary>
    [Export(PropertyHint.Range, "2,100,0.5,or_greater,suffix:px")]
    public float CoilWidth
    {
        get => _coilWidth;
        set { _coilWidth = value; QueueRedraw(); }
    }
    [Export(PropertyHint.Range, "1,40,1,or_greater")]
    public int Coils
    {
        get => _coils;
        set { _coils = value; QueueRedraw(); }
    }
    [Export(PropertyHint.Range, "0.5,10,0.5,or_greater,suffix:px")]
    public float WireWidth
    {
        get => _wireWidth;
        set { _wireWidth = value; QueueRedraw(); }
    }
    [Export] public Color SpringColor
    {
        get => _springColor;
        set { _springColor = value; QueueRedraw(); }
    }

    private JointKind _kind = JointKind.Pin;
    private float _length = 50;
    private bool _drawSpring = true;
    private float _coilWidth = 12;
    private int _coils = 8;
    private float _wireWidth = 2;
    private Color _springColor = new(0.75f, 0.78f, 0.82f);
    private float _motorSpeed;
    private float _motorTarget;
    private float _motorTorque = 100;
    /// <summary>Straight wire at each end of the coil (pixels), as in spring.gdshader.</summary>
    internal const float SpringStub = 8;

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
            Motor = MotorOptions(),
            DisableCollision = DisableCollision,
        };
    }

    /// <summary>The motor in simulation space (counter-clockwise), or null when off or not a pin.</summary>
    internal JointMotor? MotorOptions() => Kind == JointKind.Pin && Motor != MotorMode.Off
        ? new JointMotor { Mode = Motor, Speed = -MotorSpeed, Target = -MotorTarget, MaxTorque = MotorTorque, Damping = MotorDamping }
        : null;

    private void SendMotor()
    {
        if (Built == null || Engine.IsEditorHint()) return;
        Node? world = GetParent();
        while (world != null && world is not SalinaWorld2D) world = world.GetParent();
        (world as SalinaWorld2D)?.UpdateMotor(this);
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
            if (DrawSpring) DrawPolyline(Coil(Length), SpringColor, WireWidth, true);
            else DrawLine(Vector2.Zero, new Vector2(0, Length), color, 2);
            DrawCircle(new Vector2(0, Length), 4, color);
        }
        DrawArc(Vector2.Zero, 6, 0, Mathf.Tau, 16, color, 2);
        if (Kind == JointKind.Weld) DrawLine(new Vector2(-6, -6), new Vector2(6, 6), color, 2);
    }

    /// <summary>The coil along this node's y axis, as the game draws it (spring.gdshader).</summary>
    private Vector2[] Coil(float length)
    {
        var stub = Math.Min(SpringStub, length * 0.25f);
        var coil = length - 2 * stub;
        var amplitude = CoilWidth / 2 - WireWidth / 2;
        var points = new System.Collections.Generic.List<Vector2> { Vector2.Zero, new(0, stub) };
        // Corners of the triangle wave: a quarter turn out, then half turns across.
        for (var k = 0; coil > 0 && k < 2 * Coils; k++)
            points.Add(new Vector2((k % 2 == 0 ? -1 : 1) * amplitude, stub + coil * (0.25f + 0.5f * k) / Coils));
        points.Add(new Vector2(0, length - stub));
        points.Add(new Vector2(0, length));
        return [.. points];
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
