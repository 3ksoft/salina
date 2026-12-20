using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

/// <summary>MPM fuel that burnt out in a step (Physics.combustionEvents): where, how much and what it was.</summary>
public readonly record struct CombustionEvent(Vector2 Pos, float Mass, MpmType Material);

/// <summary>
/// What breaking and burning leave behind, on the CPU: grains from dead faces (Physics.faceGrains), salt from dried brine
/// (Physics.brineGrains) and the two GPU rings they come from (FaceDeaths, Spatials.burns). Pure functions of the
/// ring copies and the material tables; <see cref="XpbdWorld"/> spawns the result.
/// </summary>
public static class Debris
{
    private static readonly uint MpmTypeCount = (uint)Enum.GetValues<MpmType>().Length;

    /// <summary>Debris of a solid material unless XpbdWorld.FractureMaterials says otherwise (Physics.xpbdMaterialToMpm).</summary>
    public static MpmType DefaultMaterial(SolidType solid) => solid switch
    {
        SolidType.Ice => MpmType.Water,
        SolidType.Glass => MpmType.GlassShard,
        SolidType.Rock or SolidType.Ceramic => MpmType.Gravel,
        SolidType.Wood or SolidType.Paper => MpmType.Splinter,
        SolidType.Salt => MpmType.Saltgrain,
        SolidType.Plastic => MpmType.Scrap,
        SolidType.Jello or SolidType.Food => MpmType.Crumbs,
        _ => MpmType.Junk,
    };

    /// <summary>Fuel from a burnt face (past its material's ignitionTemp): fibres give splinters, plastics scrap
    /// (Physics.burnProduct); null for a material that leaves its ordinary debris.</summary>
    public static MpmType? BurnProduct(SolidType solid) => solid switch
    {
        SolidType.Wood or SolidType.Paper or SolidType.Fabric => MpmType.Splinter,
        SolidType.Plastic or SolidType.Rubber or SolidType.Styrofoam => MpmType.Scrap,
        _ => null,
    };

    /// <summary>The events of a ring copy (cursor, then records) and how many the ring dropped past its capacity.</summary>
    public static (List<T> Events, long Overflow) DecodeRing<T>(byte[] raw, int cursorOffset, int eventsOffset,
        int capacity, int stride, Func<ReadOnlySpan<byte>, T> read)
    {
        var total = BinaryPrimitives.ReadUInt32LittleEndian(raw.AsSpan(cursorOffset));
        var count = (int)Math.Min(total, (uint)capacity);
        var events = new List<T>(count);
        for (var i = 0; i < count; i++) events.Add(read(raw.AsSpan(eventsOffset + i * stride, stride)));
        return (events, total - count);
    }

    /// <summary>A copy of Spatials.burns: burnt fuel, and the places where brine dried to salt (same ring).</summary>
    public static (List<CombustionEvent> Events, List<Vector2> Brine, long Overflow) DecodeBurns(byte[] raw)
    {
        var (burns, overflow) = DecodeRing(raw, MpmBurnsCodec.Offsets.Cursor, MpmBurnsCodec.Offsets.Events,
            MpmBurnsCodec.Lengths.Events, MpmBurnCodec.Stride, MpmBurnCodec.Read);
        var events = new List<CombustionEvent>();
        var brine = new List<Vector2>();
        foreach (var b in burns)
        {
            var material = b.Material < MpmTypeCount ? (MpmType)b.Material : MpmType.Methane;
            if (material == MpmType.Brine) brine.Add(new Vector2(b.X, b.Y));
            else events.Add(new CombustionEvent(new Vector2(b.X, b.Y), b.Mass, material));
        }
        return (events, brine, overflow);
    }

    /// <summary>A copy of the FaceDeaths ring.</summary>
    public static (List<FaceDeath> Events, long Overflow) DecodeFaceDeaths(byte[] raw) =>
        DecodeRing(raw, FaceDeathsCodec.Offsets.Cursor, FaceDeathsCodec.Offsets.Events,
            FaceDeathsCodec.Lengths.Events, FaceDeathCodec.Stride, FaceDeathCodec.Read);

    /// <summary>A grain at rest shape (F = identity), as the CPU spawns debris.</summary>
    public static MpmParticle Grain(MpmType material, Vector2 pos, Vector2 vel, float mass, float radius, float temp,
        float solidFraction) => new()
    {
        Material = material, Pos = pos, Vel = vel, Mass = mass, Radius = radius, Temp = temp, J = 1,
        SolidFraction = solidFraction, F0 = new(1, 0), F1 = new(0, 1),
    };

    /// <summary>
    /// The rest of the salt of dried brine (Physics.brineGrains): mpmBrineGrains − 1 grains at each place (the fraction
    /// by chance), up to half a grain spacing off, mass and radius as debris. The shader made the first grain from
    /// the brine particle itself.
    /// </summary>
    public static void BrineGrains(List<MpmParticle> into, IReadOnlyList<Vector2> at, in Simulation simulation, Random random)
    {
        var sp = simulation.Params.MpmGrainSpacing;
        var extra = simulation.Params.MpmBrineGrains - 1;
        if (extra <= 0) return;
        var mass = simulation.Materials[(int)MpmType.Saltgrain].Density * sp * sp;
        foreach (var p in at)
        {
            var n = (int)MathF.Floor(extra + random.NextSingle());
            for (var k = 0; k < n; k++)
            {
                var pos = p + new Vector2((random.NextSingle() - 0.5f) * sp, (random.NextSingle() - 0.5f) * sp);
                into.Add(Grain(MpmType.Saltgrain, pos, Vector2.Zero, mass, 1.4f * sp, 20, 1));
            }
        }
    }

    /// <summary>The MPM material a particle's contents spill as (spill flags), or null (Physics particleSpill).</summary>
    public static MpmType? Spill(uint flags)
    {
        var v = (flags & ENGINE.PARTICLE_SPILL_MASK) >> ENGINE.PARTICLE_SPILL_SHIFT;
        return v > 0 && v - 1 < MpmTypeCount ? (MpmType)(v - 1) : null;
    }

    /// <summary>
    /// A solid particle turned into MPM (Physics.degradeXpbdWhere): its contents or the debris of its material, with its
    /// velocity (from the last step, <paramref name="dt"/>) and temperature. Spacing 0: one grain of the particle's
    /// mass and radius; otherwise a jittered k×k lattice over the particle's area (mass / solid density), each grain
    /// density · spacing² heavy with radius 1.4 · spacing. Nothing for NO_DEBRIS particles.
    /// </summary>
    public static void ParticleGrains(List<MpmParticle> into, in Particle p, in Simulation simulation, float spacing,
        float dt, IReadOnlyDictionary<SolidType, MpmType> overrides, Random random)
    {
        if ((p.Flags & ENGINE.PARTICLE_FLAG_NO_DEBRIS) != 0) return;
        var material = Spill(p.Flags) ?? (overrides.TryGetValue(p.Material, out var own) ? own : DefaultMaterial(p.Material));
        var vel = (p.Pos - p.PrevPos) / MathF.Max(dt, 1e-6f);
        var sp = spacing;
        if (sp <= 0)
        {
            into.Add(Grain(material, p.Pos, vel, p.Mass, p.Radius, p.Temp, 1));
            return;
        }
        // Masses were built from the default densities (SolidMesh), so the area is too.
        var area = p.Mass / MathF.Max(SalinaDefaults.SolidMaterial(p.Material).Density, 1e-6f);
        var k = Math.Max(1, (int)MathF.Floor(MathF.Sqrt(area) / sp + 0.5f));
        var mass = simulation.Materials[(int)material].Density * sp * sp;
        for (var a = 0; a < k; a++)
        for (var b = 0; b < k; b++)
        {
            var x = p.Pos.X + (a - (k - 1) / 2f) * sp + (random.NextSingle() - 0.5f) * sp * 0.25f;
            var y = p.Pos.Y + (b - (k - 1) / 2f) * sp + (random.NextSingle() - 0.5f) * sp * 0.25f;
            into.Add(Grain(material, new Vector2(x, y), vel, mass, 1.4f * sp, p.Temp, 1));
        }
    }

    /// <summary>
    /// Grains on the triangle of a dead face (Physics.faceGrains): its area at spawn (restArea) × <paramref name="fill"/>
    /// / spacing² of them (the fraction by chance), with its velocity. A face stretched before dying spills what it had,
    /// in its triangle shrunk about the centroid to the spawn area and to an edge of that area's order (a needle would
    /// smear grains); a squeezed one only what its current triangle holds. A face inside another body (restArea &lt; 0)
    /// spills nothing. Contents (spill) win over a burnt face's fuel, which wins over the material's debris.
    /// </summary>
    public static void FaceGrains(List<MpmParticle> into, in FaceDeath e, in Simulation simulation, float spacing,
        float fill, float subDt, IReadOnlyDictionary<SolidType, MpmType> overrides, Random random)
    {
        if (e.RestArea < 0) return;
        var sp = spacing;
        var a = new Vector2(e.Ax, e.Ay);
        var b = new Vector2(e.Bx, e.By);
        var c = new Vector2(e.Cx, e.Cy);
        var area = MathF.Abs((b.X - a.X) * (c.Y - a.Y) - (b.Y - a.Y) * (c.X - a.X)) / 2;
        var rest = e.RestArea > 0 ? e.RestArea : area;
        var maxEdge = MathF.Max(Vector2.Distance(a, b), MathF.Max(Vector2.Distance(b, c), Vector2.Distance(c, a)));
        var shrink = MathF.Min(1, MathF.Min(area > rest ? MathF.Sqrt(rest / area) : 1,
            maxEdge > 0 ? 2.5f * MathF.Sqrt(rest) / maxEdge : 1));
        var g = (a + b + c) / 3;
        a = g + (a - g) * shrink;
        b = g + (b - g) * shrink;
        c = g + (c - g) * shrink;
        var expected = MathF.Min(rest, area) * fill / (sp * sp);
        var n = (int)MathF.Floor(expected + random.NextSingle());
        if (n <= 0) return;
        var solid = (SolidType)e.Material;
        var materials = simulation.XpbdMaterials;
        var ignition = e.Material < materials.Length ? materials[e.Material].IgnitionTemp : 0;
        var burnt = ignition > 0 && e.Temp >= ignition;
        var spill = e.Spill > 0 && e.Spill - 1 < MpmTypeCount ? (MpmType?)(MpmType)(e.Spill - 1) : null;
        var material = spill ?? (burnt ? BurnProduct(solid) : null)
            ?? (overrides.TryGetValue(solid, out var own) ? own : DefaultMaterial(solid));
        var mass = simulation.Materials[(int)material].Density * sp * sp;
        // Contents keep the face's temperature, below 20° too (ice inside); shell debris at least 20°.
        var temp = spill != null ? e.Temp : MathF.Max(20, e.Temp);
        // Grains are solid; liquids and gases not, except water below zero (ice).
        var solidFraction = simulation.Materials[(int)material].Phase == MaterialPhase.Solid
            || (material == MpmType.Water && temp < 0) ? 1 : 0;
        var vel = new Vector2(e.Dx, e.Dy) / MathF.Max(subDt, 1e-6f);
        for (var k = 0; k < n; k++)
        {
            var u = random.NextSingle();
            var v = random.NextSingle();
            if (u + v > 1)
            {
                u = 1 - u;
                v = 1 - v;
            }
            into.Add(Grain(material, a + (b - a) * u + (c - a) * v, vel, mass, 1.4f * sp, temp, solidFraction));
        }
    }
}
