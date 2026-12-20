using Godot;
using Salina.Gpu;

/// <summary>A drain (Simulation.absorbers): MPM particles that enter its shapes disappear.</summary>
[Tool, GlobalClass]
public partial class SalinaDrain2D : SalinaZone2D
{
    /// <summary>Only these materials; none checked = all.</summary>
    [Export(PropertyHint.Flags, MpmMaterialsHint)] public int Materials { get; set; }

    internal GameObject Build(ZoneShape shape) => GameObject.FromAbsorber(new Absorber
    {
        Enabled = Enabled, Shape = shape.Shape, Size = shape.Size, Pos = shape.Pos, Rotation = shape.Rotation,
        FilterMaterials = (uint)Materials,
    });
}
