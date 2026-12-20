using Godot;
using Salina.Gpu;

/// <summary>
/// Tuning of one solid material slot (<see cref="Type"/>) of the world: Salina indexes material tables by type, so
/// a world holds at most one of these per type (SalinaWorld2D.Materials). Starts from rock's defaults; "Load
/// defaults" takes the defaults of <see cref="Type"/> (SalinaDefaults.g.cs, from createDefaultSimulation).
/// </summary>
[Tool, GlobalClass]
public partial class SalinaMaterial : Resource
{
    private static readonly XpbdMaterial Rock = SalinaDefaults.SolidMaterial(SolidType.Rock);

    [Export] public SolidType Type { get; set; } = SolidType.Rock;

    [ExportToolButton("Load defaults of Type")]
    public Callable LoadDefaultsButton => Callable.From(LoadDefaults);

    [ExportGroup("Body")]
    [Export] public float Density { get; set; } = Rock.Density;
    [Export] public float ComplianceScale { get; set; } = Rock.ComplianceScale;
    [Export] public float Friction { get; set; } = Rock.Friction;

    [ExportGroup("Fracture")]
    [Export] public float BreakScale { get; set; } = Rock.BreakScale;
    [Export] public float CompressionBreakScale { get; set; } = Rock.CompressionBreakScale;
    [Export] public float AreaBreakScale { get; set; } = Rock.AreaBreakScale;
    [Export] public float DamageRate { get; set; } = Rock.DamageRate;
    [Export] public float DamageRecoveryRate { get; set; } = Rock.DamageRecoveryRate;
    [Export] public float FracturePropagationRate { get; set; } = Rock.FracturePropagationRate;
    [Export] public float DamagePropagation { get; set; } = Rock.DamagePropagation;
    /// <summary>MPM grains a dead face of this material spills (XpbdWorld.FractureMaterials); Default: Salina's choice
    /// (rock → gravel, glass → shards, wood → splinters, ice → water…). A body's own contents win.</summary>
    [Export(PropertyHint.Enum, SalinaZone2D.MpmMaterialOrDefaultHint)]
    public int Debris { get; set; }

    [ExportGroup("Plasticity")]
    [Export] public float YieldThreshold { get; set; } = Rock.YieldThreshold;
    [Export] public float PlasticityRate { get; set; } = Rock.PlasticityRate;

    [ExportGroup("Heat and chemistry")]
    [Export] public float Conductivity { get; set; } = Rock.Conductivity;
    [Export] public float SpecificHeat { get; set; } = Rock.SpecificHeat;
    [Export] public float IgnitionTemp { get; set; } = Rock.IgnitionTemp;
    [Export] public float BurnRate { get; set; } = Rock.BurnRate;
    [Export] public float AcidRate { get; set; } = Rock.AcidRate;

    public void LoadDefaults() => Set(SalinaDefaults.SolidMaterial(Type));

    public void Set(in XpbdMaterial m)
    {
        (Density, ComplianceScale, Friction) = (m.Density, m.ComplianceScale, m.Friction);
        (BreakScale, CompressionBreakScale, AreaBreakScale) = (m.BreakScale, m.CompressionBreakScale, m.AreaBreakScale);
        (DamageRate, DamageRecoveryRate, FracturePropagationRate, DamagePropagation) =
            (m.DamageRate, m.DamageRecoveryRate, m.FracturePropagationRate, m.DamagePropagation);
        (YieldThreshold, PlasticityRate) = (m.YieldThreshold, m.PlasticityRate);
        (Conductivity, SpecificHeat, IgnitionTemp, BurnRate, AcidRate) =
            (m.Conductivity, m.SpecificHeat, m.IgnitionTemp, m.BurnRate, m.AcidRate);
        EmitChanged();
        NotifyPropertyListChanged();
    }

    public XpbdMaterial ToGpu() => new()
    {
        Density = Density, ComplianceScale = ComplianceScale, Friction = Friction,
        BreakScale = BreakScale, CompressionBreakScale = CompressionBreakScale, AreaBreakScale = AreaBreakScale,
        DamageRate = DamageRate, DamageRecoveryRate = DamageRecoveryRate,
        FracturePropagationRate = FracturePropagationRate, DamagePropagation = DamagePropagation,
        YieldThreshold = YieldThreshold, PlasticityRate = PlasticityRate,
        Conductivity = Conductivity, SpecificHeat = SpecificHeat, IgnitionTemp = IgnitionTemp,
        BurnRate = BurnRate, AcidRate = AcidRate,
    };
}
