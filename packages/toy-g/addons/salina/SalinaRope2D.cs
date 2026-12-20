using System.Linq;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

/// <summary>
/// A rope or wire along this line, built by SolidMesh.BuildRope when its SalinaWorld2D starts. Its ends attach to the
/// nearest body within reach (as the Excalidraw loader does) or stay pinned where drawn. In the running game the world
/// draws it from the particles, <see cref="Line2D.Width"/> wide in <see cref="Line2D.DefaultColor"/>, and this line hides.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaRope2D : Line2D
{
    [ExportGroup("Salina")]
    [Export] public SolidType MaterialType { get; set; } = SolidType.Fabric;
    /// <summary>Particle radius (wu); nodes are at least two radii apart.</summary>
    [Export(PropertyHint.Range, "0.01,1,0.005,or_greater")]
    public float Radius { get; set; } = 0.05f;
    /// <summary>Distance between nodes (wu).</summary>
    [Export(PropertyHint.Range, "0.02,2,0.01,or_greater")]
    public float Spacing { get; set; } = 0.15f;
    [Export(PropertyHint.Range, "0.01,10,0.01,or_greater")]
    public float Stiffness { get; set; } = 1;
    /// <summary>A wire: angles return to the drawn shape.</summary>
    [Export] public bool Bending { get; set; }
    /// <summary>Ends tie to the nearest particle of another body within max(8 radii, 1.5 wu).</summary>
    [Export] public bool AttachEnds { get; set; } = true;
    [Export] public bool PinStart { get; set; }
    [Export] public bool PinEnd { get; set; }
    [Export(PropertyHint.Range, "-50,2000,1")]
    public float Temperature { get; set; } = 20;

    /// <summary>Where the rope went in the world, once spawned.</summary>
    public SpawnedMesh? Spawned { get; internal set; }

    internal BuiltMesh? Build(System.Func<Vector2, Point2> toSim)
    {
        if (Points.Length < 2) return null;
        var mesh = SolidMesh.BuildRope(Points.Select(p => toSim(GlobalTransform * p)).ToArray(), new RopeOptions
        {
            Material = MaterialType, Radius = Radius, PolyDensity = Spacing, Stiffness = Stiffness,
            BendingConstraints = Bending, Temp = Temperature,
        });
        if (mesh == null) return null;
        if (PinStart) mesh.Particles[0].IsStatic = true;
        if (PinEnd) mesh.Particles[^1].IsStatic = true;
        return mesh;
    }
}
