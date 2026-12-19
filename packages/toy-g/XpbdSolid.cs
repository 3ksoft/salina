using Godot;

[GlobalClass]
public partial class XpbdSolid : Polygon2D
{
    [ExportGroup("Salina")]
    [Export] public bool IsStatic { get; set; }
    [Export(PropertyHint.Range, "0.01,100,0.01,or_greater")]
    public float Density { get; set; } = 1f;
    [Export(PropertyHint.Range, "0,0.01,0.000001,or_greater")]
    public float Compliance { get; set; } = 0.000001f;
    [Export] public bool AreaConstraints { get; set; } = true;
    [Export(PropertyHint.Range, "0,0.01,0.000001,or_greater")]
    public float AreaCompliance { get; set; } = 0.000025f;
}
