using Godot;
using Salina.Gpu;

/// <summary>
/// A force zone (Simulation.forces): pushes solids and MPM particles inside its shapes. Fields:
/// <list type="bullet">
/// <item>Force and Gravity: a uniform <see cref="Acceleration"/>. Gravity also makes gases rise or sink by their density
/// and warm fluids lighter (buoyancy).</item>
/// <item>Cone: a fan blowing along <see cref="Acceleration"/> from the shape's centre, strongest on the axis and fading to
/// the shape's edge. Use a circle whose radius is the reach.</item>
/// <item>Vortex: turns around the centre; <see cref="Strength"/> &gt; 0 clockwise on screen.</item>
/// <item>Radial: pulls towards the centre (<see cref="Strength"/> &gt; 0) or pushes away (&lt; 0), fading to the radius.</item>
/// <item>Drive: velocity servo towards <see cref="Acceleration"/> read as a velocity (wu/s), at rate
/// <see cref="DriveGain"/>, at most <see cref="DriveMaxAccel"/>.</item>
/// <item>Spin: turns <see cref="Target"/> (a solid or rope) about its centre of mass at <see cref="Strength"/> rad/s,
/// clockwise on screen, at rate <see cref="DriveGain"/>.</item>
/// </list>
/// Directions are in this node's frame, simulation units with y up: rotate the node to aim.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaForceZone2D : SalinaZone2D
{
    [Export] public ForceField Field { get; set; } = ForceField.Force;
    /// <summary>wu/s², y up, in this node's frame (Force, Gravity, Cone); the target velocity in wu/s for Drive.</summary>
    [Export] public Vector2 Acceleration { get; set; } = new(0, 12);
    /// <summary>Vortex: tangential acceleration (wu/s²), clockwise on screen when positive. Radial: acceleration towards
    /// the centre. Spin: angular velocity (rad/s), clockwise on screen when positive.</summary>
    [Export] public float Strength { get; set; } = 10;
    [Export] public bool AffectSolids { get; set; } = true;
    [Export] public bool AffectMpm { get; set; } = true;
    /// <summary>Only MPM particles of these materials; none checked = all.</summary>
    [Export(PropertyHint.Flags, MpmMaterialsHint)] public int Materials { get; set; }
    /// <summary>Only this body (a SalinaSolid2D or SalinaRope2D of the world); Spin needs one. MPM ignores such a zone.</summary>
    [Export] public Node2D? Target { get; set; }
    [ExportGroup("Servo")]
    /// <summary>Drive and Spin: how fast the velocity follows its target (1/s).</summary>
    [Export(PropertyHint.Range, "0,100,0.1,or_greater")] public float DriveGain { get; set; } = 8;
    /// <summary>Drive and Spin: the largest velocity change per second (wu/s²); 0 = no limit.</summary>
    [Export(PropertyHint.Range, "0,500,0.5,or_greater")] public float DriveMaxAccel { get; set; }
    [ExportGroup("")]
    /// <summary>Tears breakable constraints of solids inside (Force.tear); 0 = never.</summary>
    [Export(PropertyHint.Range, "0,10,0.01,or_greater")] public float Tear { get; set; }

    /// <summary>The zone for one shape; null while <see cref="Target"/> has not spawned.</summary>
    internal GameObject? Build(ZoneShape shape, Transform2D toWorld, int targetObjectId)
    {
        if (Target != null && targetObjectId <= 0) return null;
        // The GPU turns counter-clockwise for x ≥ 0 (y up, as on screen); clockwise positive is Godot's convention.
        var vector = Field switch
        {
            ForceField.Vortex or ForceField.Spin => new System.Numerics.Vector2(-Strength, 0),
            ForceField.Radial => new System.Numerics.Vector2(Strength, 0),
            _ => SimDirection(Acceleration, toWorld),
        };
        return GameObject.FromForce(new Force
        {
            Enabled = Enabled, Field = Field, Shape = shape.Shape, Size = shape.Size, Pos = shape.Pos, Rotation = shape.Rotation,
            Force_ = vector, AffectXpbd = AffectSolids, AffectMpm = AffectMpm, Buoyancy = Field == ForceField.Gravity,
            ObjectId = (uint)System.Math.Max(0, targetObjectId), DriveGain = DriveGain, DriveMaxAccel = DriveMaxAccel,
            FilterMaterials = (uint)Materials, Tear = Tear,
        });
    }

    public override string[] _GetConfigurationWarnings() =>
        Field == ForceField.Spin && Target == null ? ["Spin turns a body: set Target."] : [];
}
