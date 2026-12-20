using Godot;
using Salina.Gpu;

/// <summary>
/// A pump (Simulation.transfers): MPM particles that enter its shapes (the inlet) reappear in a disk around
/// <see cref="Outlet"/> with <see cref="OutletVelocity"/>. Each shape is its own inlet to the same outlet.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaPump2D : SalinaZone2D
{
    /// <summary>Where particles come out; without one the pump does nothing.</summary>
    [Export] public Node2D? Outlet { get; set; }
    /// <summary>Simulation units.</summary>
    [Export(PropertyHint.Range, "0,5,0.01,or_greater")] public float OutletRadius { get; set; } = 0.2f;
    /// <summary>wu/s, y up, in the outlet's frame: rotate the outlet to aim.</summary>
    [Export] public Vector2 OutletVelocity { get; set; }
    /// <summary>At most this many particles per second (per inlet shape); 0 = no limit.</summary>
    [Export(PropertyHint.Range, "0,2000,1,or_greater")] public float Rate { get; set; } = 120;
    /// <summary>The pump stops while the outlet is this packed (a full puddle is about 1); 0 = never.</summary>
    [Export(PropertyHint.Range, "0,2,0.01,or_greater")] public float MaxPacking { get; set; } = 0.9f;
    /// <summary>Only these materials; none checked = all.</summary>
    [Export(PropertyHint.Flags, MpmMaterialsHint)] public int Materials { get; set; }
    /// <summary>Counter (1–64) that counts every particle pumped, by material, for a SalinaSensor2D of kind Absorb
    /// with the same tally; 0 = not counted.</summary>
    [Export(PropertyHint.Range, "0,64,1")] public int Tally { get; set; }

    internal Transfer Build(ZoneShape shape, SalinaWorld2D world, Transform2D toWorld)
    {
        var transfer = new Transfer
        {
            Enabled = Enabled && Outlet != null && Outlet.IsInsideTree(), Shape = shape.Shape, Size = shape.Size,
            Pos = shape.Pos, Rotation = shape.Rotation, OutletRadius = OutletRadius, Rate = Rate, MaxPacking = MaxPacking,
            FilterMaterials = (uint)Materials, Tally = (uint)Tally,
        };
        if (!transfer.Enabled) return transfer;
        var at = world.ToSim(Outlet!.GlobalPosition);
        transfer.Outlet = new((float)at.X, (float)at.Y);
        var velocity = OutletVelocity.Rotated((toWorld * Outlet.GlobalTransform).Rotation * -1);
        transfer.OutletVel = new(velocity.X, velocity.Y);
        return transfer;
    }

    public override string[] _GetConfigurationWarnings() => Outlet == null ? ["Set Outlet: where the particles come out."] : [];
}
