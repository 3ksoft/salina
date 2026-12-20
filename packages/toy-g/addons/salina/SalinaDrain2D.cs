using Godot;
using Salina.Gpu;

/// <summary>A drain (Simulation.absorbers): MPM particles that enter its shapes disappear.</summary>
[Tool, GlobalClass]
public partial class SalinaDrain2D : SalinaZone2D
{
    /// <summary>Only these materials; none checked = all.</summary>
    [Export(PropertyHint.Flags, MpmMaterialsHint)] public int Materials { get; set; }
    /// <summary>Counter (1–64) that counts every particle taken, by material, for a SalinaSensor2D of kind Absorb with
    /// the same tally; 0 = not counted.</summary>
    [Export(PropertyHint.Range, "0,64,1")] public int Tally { get; set; }

    internal GameObject Build(ZoneShape shape) => GameObject.FromAbsorber(new Absorber
    {
        Enabled = Enabled, Shape = shape.Shape, Size = shape.Size, Pos = shape.Pos, Rotation = shape.Rotation,
        FilterMaterials = (uint)Materials, Tally = (uint)Tally,
    });
}
