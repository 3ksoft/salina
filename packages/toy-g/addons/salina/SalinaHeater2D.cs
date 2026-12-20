using Godot;
using Salina.Gpu;

/// <summary>
/// A heater or cooler (Simulation.heaters): solids and MPM particles inside its shapes move towards
/// <see cref="TargetTemperature"/>, a fraction power·dt/10 of the way each substep. Water boils into steam, steam
/// condenses, lava sets, oil and wood ignite, as the materials say.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaHeater2D : SalinaZone2D
{
    /// <summary>°C.</summary>
    [Export(PropertyHint.Range, "-200,3000,1,or_greater,or_less")] public float TargetTemperature { get; set; } = 400;
    [Export(PropertyHint.Range, "0,100,0.1,or_greater")] public float Power { get; set; } = 5;
    [Export] public bool AffectSolids { get; set; } = true;
    [Export] public bool AffectMpm { get; set; } = true;

    internal GameObject Build(ZoneShape shape) => GameObject.FromHeater(new Heater
    {
        Enabled = Enabled, Shape = shape.Shape, Size = shape.Size, Pos = shape.Pos, Rotation = shape.Rotation,
        TargetTemp = TargetTemperature, Power = Power, AffectXpbd = AffectSolids, AffectMpm = AffectMpm,
    });
}
