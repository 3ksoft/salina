using System.Collections.Generic;
using System.Linq;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

/// <summary>
/// An XPBD body from this polygon, built by SolidMesh when its SalinaWorld2D starts. Child Polygon2D nodes are holes.
/// In the running game the world draws the body from its live faces (so it bends, cracks and splits) in this node's
/// color, and this polygon hides. Units: the world's pixels per unit; radius and spacing are in world units.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaSolid2D : Polygon2D
{
    [ExportGroup("Salina")]
    [Export] public SolidType MaterialType { get; set; } = SolidType.Rock;
    [Export] public bool IsStatic { get; set; }
    [Export] public SolidFill Fill { get; set; } = SolidFill.Solid;
    /// <summary>Particle radius (wu).</summary>
    [Export(PropertyHint.Range, "0.01,1,0.005,or_greater")]
    public float Radius { get; set; } = 0.1f;
    /// <summary>Distance between particles (wu).</summary>
    [Export(PropertyHint.Range, "0.02,2,0.01,or_greater")]
    public float Spacing { get; set; } = 0.25f;
    /// <summary>Break strain (fraction of the rest length; 0 = unbreakable).</summary>
    [Export(PropertyHint.Range, "0,1,0.01,or_greater")]
    public float BreakThreshold { get; set; } = SolidMesh.DefaultBreakThreshold;
    /// <summary>Divides the compliance of every constraint of the body.</summary>
    [Export(PropertyHint.Range, "0.01,10,0.01,or_greater")]
    public float Stiffness { get; set; } = 1;
    [Export] public bool Bending { get; set; }
    [Export] public bool CrossBrace { get; set; } = true;
    [Export(PropertyHint.Range, "-50,2000,1")]
    public float Temperature { get; set; } = 20;
    /// <summary>What the body spills where it breaks, instead of its material's debris (a sack of salt, a water
    /// balloon); Default: the debris. Grains keep the body's temperature.</summary>
    [Export(PropertyHint.Enum, SalinaZone2D.MpmMaterialOrDefaultHint)]
    public int Contents { get; set; }
    /// <summary>Breaking leaves no grains at all (supports, a hollow shell's inside).</summary>
    [Export] public bool NoDebris { get; set; }

    /// <summary>Where the body went in the world, once spawned.</summary>
    public SpawnedMesh? Spawned { get; internal set; }

    /// <summary>The body in simulation space: <paramref name="toSim"/> maps global canvas points there.</summary>
    internal BuiltMesh? Build(System.Func<Vector2, Point2> toSim)
    {
        if (Polygon.Length < 3) return null;
        var outline = Polygon.Select(p => toSim(GlobalTransform * (p + Offset))).ToArray();
        var holes = new List<IReadOnlyList<Point2>>();
        foreach (var child in GetChildren())
            if (child is Polygon2D { Polygon.Length: >= 3 } hole and not SalinaSolid2D)
                holes.Add(hole.Polygon.Select(p => toSim(hole.GlobalTransform * (p + hole.Offset))).ToArray());
        var mesh = SolidMesh.Build(outline, new SolidMeshOptions
        {
            Material = MaterialType, IsStatic = IsStatic, Fill = Fill, Radius = Radius, PolyDensity = Spacing,
            BreakThreshold = BreakThreshold, Stiffness = Stiffness, BendingConstraints = Bending,
            CrossBrace = CrossBrace, Temp = Temperature, Holes = holes.Count > 0 ? holes : null,
        });
        if (mesh != null && (Contents > 0 || NoDebris))
            for (var i = 0; i < mesh.Particles.Length; i++)
                mesh.Particles[i].Flags = DebrisFlags(mesh.Particles[i].Flags);
        return mesh;
    }

    /// <summary>Particle flags with <see cref="Contents"/> in the spill bits and <see cref="NoDebris"/>.</summary>
    private uint DebrisFlags(uint flags)
    {
        const uint mask = ENGINE.PARTICLE_SPILL_MASK;
        flags = (flags & ~mask) | (((uint)Contents << ENGINE.PARTICLE_SPILL_SHIFT) & mask);
        return NoDebris ? flags | ENGINE.PARTICLE_FLAG_NO_DEBRIS : flags;
    }

    /// <summary>
    /// The texture coordinates (0..1) this Polygon2D gives each particle of <paramref name="mesh"/> as built, null
    /// without a texture: the polygon's <see cref="Polygon2D.UV"/> interpolated over its triangles when it has one per
    /// point, else the particle's own position; then the texture offset, rotation and scale, over the texture size.
    /// <paramref name="toGlobal"/> maps simulation points to global canvas points.
    /// </summary>
    internal Vector2[]? TextureUvs(BuiltMesh mesh, System.Func<System.Numerics.Vector2, Vector2> toGlobal)
    {
        if (Texture is not { } texture) return null;
        var toLocal = GlobalTransform.AffineInverse();
        // As Polygon2D draws: Transform2D(rotation, offset).scaled(scale), points with the offset added.
        var texture2d = new Transform2D(TextureRotation, TextureOffset).Scaled(TextureScale);
        var size = texture.GetSize();
        var points = Polygon.Select(p => p + Offset).ToArray();
        var custom = UV.Length == points.Length ? Geometry2D.TriangulatePolygon(points) : null;
        return mesh.Particles.Select(p =>
        {
            var local = toLocal * toGlobal(p.Pos);
            var source = custom is { Length: >= 3 } triangles ? Interpolate(points, triangles, UV, local) : local;
            return texture2d * source / size;
        }).ToArray();
    }

    /// <summary>The per-point <paramref name="values"/> at <paramref name="at"/>, barycentric in the triangle that holds
    /// it (or comes nearest: particles on the outline may sit just outside).</summary>
    private static Vector2 Interpolate(Vector2[] points, int[] triangles, Vector2[] values, Vector2 at)
    {
        var best = (Inside: float.NegativeInfinity, Value: Vector2.Zero);
        for (var t = 0; t + 2 < triangles.Length; t += 3)
        {
            int a = triangles[t], b = triangles[t + 1], c = triangles[t + 2];
            var (pa, pb, pc) = (points[a], points[b], points[c]);
            var area = (pb - pa).Cross(pc - pa);
            if (Mathf.Abs(area) < 1e-9f) continue;
            var wb = (at - pa).Cross(pc - pa) / area;
            var wc = (pb - pa).Cross(at - pa) / area;
            var wa = 1 - wb - wc;
            var inside = Mathf.Min(wa, Mathf.Min(wb, wc));
            if (inside > best.Inside) best = (inside, values[a] * wa + values[b] * wb + values[c] * wc);
        }
        return best.Value;
    }

    public override string[] _GetConfigurationWarnings()
    {
        var world = GetParent();
        while (world != null && world is not SalinaWorld2D) world = world.GetParent();
        if (world is not SalinaWorld2D w) return ["A Salina body must be under a SalinaWorld2D."];
        return Build(w.ToSim) == null
            ? ["No body: needs a simple polygon of at least three points, larger than the spacing."]
            : [];
    }
}
