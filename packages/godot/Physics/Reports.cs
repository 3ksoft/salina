using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Linq;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

/// <summary>A mean contact normal and how many contacts made it (support, all); no contacts: straight up.</summary>
public readonly record struct ContactNormal(float Nx, float Ny, uint Count);

/// <summary>Fluid touching a group: contacts, mean normal and mean fluid velocity (zeros without contacts).</summary>
public readonly record struct FluidContact(uint Count, float Nx, float Ny, float Vx, float Vy);

/// <summary>Grains touching a group: contacts, mean normal and mean grain density (zeros without contacts).</summary>
public readonly record struct GranularContact(uint Count, float Nx, float Ny, float Density);

/// <summary>
/// Contacts of one collision group in one step (Physics GroupContacts, schema/api.ts): support from below, side and
/// ceiling contacts, MPM support, what it touched (<see cref="ContactFlags"/>), all contacts, fluid and grains.
/// Only groups with the contact report on (GroupMasks.SetContactReport) are filled.
/// </summary>
public readonly record struct GroupContacts(ContactNormal Support, uint Left, uint Right, uint Ceiling, uint MpmSupport,
    ContactFlags Flags, ContactNormal All, FluidContact Fluid, GranularContact Granular);

/// <summary>What a group touched in a step (word 7 of the contact report, CONTACT_FLAGS in reports.ts).</summary>
[Flags]
public enum ContactFlags : uint
{
    None = 0, Static = 1, Dynamic = 2, Collider = 4, MpmSolid = 8, MpmFluid = 16, MpmGas = 32,
}

/// <summary>A contact sound of one material and group (Physics PhysicsAudioImpact): where, and loudness 0..1.</summary>
public readonly record struct ContactSound(Vector2 Pos, float Energy, SolidType Material, int GroupId);

/// <summary>
/// The object report of one step (Physics.objectReports, ObjectReportSnapshot in reports.ts): the state of every body
/// by objectId from a reduction on the GPU — centre of mass, velocity, bounds, boundary stretch, area, inverted faces —
/// and the contact report of the groups from the same step. Only moving particles count; an object without them
/// has count 0.
/// </summary>
public sealed class ObjectReportSnapshot
{
    // The OBJECT_REPORT_* constants of constants.wgsl.
    private const float Scale = 1024;
    private const float MassScale = 65536;
    private const float BoxOffset = 10000;
    private const float StretchScale = 4096;
    private const float AreaScale = 4096;
    // CONTACT_*_SCALE of the shaders.
    private const float NormalScale = 1024;
    private const float VelocityScale = 256;
    private const float DensityScale = 64;

    /// <summary>Words of the contact report per group.</summary>
    public const int ContactWords = XpbdAccumulatorsCodec.Lengths.GroupContacts / 256;
    public const int Objects = ObjectReportsCodec.Size / ObjectReportCodec.Stride;
    /// <summary>Bytes of a report copy: the object reports, then the contact report.</summary>
    public const int Size = ObjectReportsCodec.Size + ContactWords * 256 * sizeof(uint);

    private readonly byte[] _raw;
    private readonly ObjectReport?[] _decoded = new ObjectReport?[Objects];

    /// <param name="frame">The world's step count when the report was made.</param>
    /// <param name="raw">A copy of <see cref="Size"/> bytes: object_report, then xpbd_acc.groupContacts.</param>
    public ObjectReportSnapshot(long frame, byte[] raw)
    {
        if (raw.Length < Size) throw new ArgumentException($"An object report needs {Size} bytes.", nameof(raw));
        Frame = frame;
        _raw = raw;
    }

    /// <summary>The world's step count (XpbdWorld.FrameCount) after the step the report is from.</summary>
    public long Frame { get; }

    private ObjectReport? Get(int objectId)
    {
        if (objectId <= 0 || objectId >= Objects) return null;
        return _decoded[objectId] ??= ObjectReportCodec.Read(_raw.AsSpan(objectId * ObjectReportCodec.Stride));
    }

    /// <summary>Moving particles of the object (0: not in the world, or all static).</summary>
    public int Count(int objectId) => (int)(Get(objectId)?.Count ?? 0);

    /// <summary>Mass of the moving particles.</summary>
    public float Mass(int objectId) => (Get(objectId)?.Mass ?? 0) / MassScale;

    /// <summary>Centre of mass (zero for an empty object).</summary>
    public Vector2 Centroid(int objectId) => Get(objectId) is { Count: > 0 } r ? r.Center : Vector2.Zero;

    /// <summary>Velocity of the centre of mass (wu/s) from the last substep.</summary>
    public Vector2 Velocity(int objectId) => Get(objectId) is { Count: > 0 } r ? r.Velocity : Vector2.Zero;

    /// <summary>The object's moving particle with the lowest index; its angle about the centre (against the angle at
    /// spawn) is the body's rotation. Null for an empty object.</summary>
    public Vector2? Anchor(int objectId) => Get(objectId) is { Count: > 0 } r ? r.AnchorPos : null;

    /// <summary>Bounds with particle radii (min x, min y, max x, max y), or null.</summary>
    public (Vector2 Min, Vector2 Max)? Bounds(int objectId)
    {
        if (Get(objectId) is not { Count: > 0 } r) return null;
        return (new Vector2(BoxOffset - r.Low.X / Scale, BoxOffset - r.Low.Y / Scale),
            new Vector2(r.High.X / Scale - BoxOffset, r.High.Y / Scale - BoxOffset));
    }

    /// <summary>Unbroken boundary edges.</summary>
    public int BoundaryEdges(int objectId) => (int)(Get(objectId)?.Edges ?? 0);

    /// <summary>Largest stretch of a boundary edge (length / originalRest; 0: no boundary).</summary>
    public float Stretch(int objectId) => (Get(objectId)?.Stretch ?? 0) / StretchScale;

    /// <summary>Area from the outline, signed by the solid side: negative when the body turned inside out.</summary>
    public float Area(int objectId) => (int)(Get(objectId)?.Area ?? 0) / (2 * AreaScale);

    /// <summary>Live mesh faces.</summary>
    public int Faces(int objectId) => (int)(Get(objectId)?.Faces ?? 0);

    /// <summary>Faces turned over by more than ~3°: a twisted, crumpled or pierced body.</summary>
    public int InvertedFaces(int objectId) => (int)(Get(objectId)?.Inverted ?? 0);

    /// <summary>The contact report of <paramref name="group"/> from the same step.</summary>
    public GroupContacts Contacts(int group) => DecodeContacts(_raw.AsSpan(ObjectReportsCodec.Size), group);

    /// <summary>Contacts of <paramref name="group"/> from the words of xpbd_acc.groupContacts (decodeGroupContacts).</summary>
    public static GroupContacts DecodeContacts(ReadOnlySpan<byte> contacts, int group)
    {
        if ((uint)group >= 256) throw new ArgumentOutOfRangeException(nameof(group));
        var words = new uint[ContactWords];
        var bytes = contacts.Slice(group * ContactWords * sizeof(uint), ContactWords * sizeof(uint));
        for (var k = 0; k < ContactWords; k++) words[k] = BinaryPrimitives.ReadUInt32LittleEndian(bytes[(k * sizeof(uint))..]);
        uint U(int k) => words[k];
        int I(int k) => (int)U(k);
        ContactNormal Normal(int k)
        {
            var (x, y) = (I(k) / NormalScale, I(k + 1) / NormalScale);
            var l = MathF.Sqrt(x * x + y * y);
            return l > 1e-6f ? new(x / l, y / l, U(k + 2)) : new(0, 1, U(k + 2));
        }
        var fluidCount = U(11);
        var fluid = fluidCount == 0 ? default : new FluidContact(fluidCount,
            I(12) / (NormalScale * fluidCount), I(13) / (NormalScale * fluidCount),
            I(14) / (VelocityScale * fluidCount), I(15) / (VelocityScale * fluidCount));
        var grainCount = U(16);
        var granular = grainCount == 0 ? default : new GranularContact(grainCount,
            I(17) / (NormalScale * grainCount), I(18) / (NormalScale * grainCount), U(19) / (DensityScale * grainCount));
        return new GroupContacts(Normal(0), U(3), U(4), U(5), U(6), (ContactFlags)U(7), Normal(8), fluid, granular);
    }
}

/// <summary>
/// Contact sounds from AudioSignals copies (AudioImpacts in events.ts): the GPU emits raw m·v² per contact; per
/// material and group they are summed, normalized 1 − exp(−E / <see cref="EnergyReference"/>), quiet ones dropped
/// (<see cref="MinEnergy"/>), a group repeats only after a cooldown, and the four loudest remain.
/// </summary>
public sealed class AudioImpactDecoder
{
    private readonly Dictionary<uint, long> _cooldown = [];

    /// <summary>Σ m·v² giving ~0.63 loudness (Physics.audioEnergyReference).</summary>
    public float EnergyReference { get; set; } = 8000;
    /// <summary>Loudness below which an impact is dropped (Physics.audioMinEnergy).</summary>
    public float MinEnergy { get; set; } = 0.02f;

    public void Reset() => _cooldown.Clear();

    public ContactSound[] Decode(byte[] raw, long frame)
    {
        var count = Math.Min(BinaryPrimitives.ReadUInt32LittleEndian(raw.AsSpan(AudioSignalsCodec.Offsets.Cursor)),
            (uint)AudioSignalsCodec.Lengths.Impacts);
        if (count == 0) return [];
        var merged = new Dictionary<(uint Material, uint Group), (float Sum, float Best, Vector2 Pos)>();
        for (var i = 0; i < count; i++)
        {
            var impact = AudioImpactCodec.Read(raw.AsSpan(AudioSignalsCodec.Offsets.Impacts + i * AudioImpactCodec.Stride));
            if (!(impact.Energy > 0)) continue;
            var key = (impact.Material, impact.GroupId);
            merged[key] = merged.TryGetValue(key, out var e)
                ? (e.Sum + impact.Energy, Math.Max(e.Best, impact.Energy), impact.Energy > e.Best ? impact.Pos : e.Pos)
                : (impact.Energy, impact.Energy, impact.Pos);
        }
        var reference = Math.Max(EnergyReference, 1e-3f);
        var output = new List<ContactSound>();
        foreach (var (key, e) in merged.Select(kv => (kv.Key, kv.Value)).OrderByDescending(x => x.Value.Sum))
        {
            var energy = 1 - MathF.Exp(-e.Sum / reference);
            if (energy < MinEnergy) continue;
            if (frame < _cooldown.GetValueOrDefault(key.Group) && energy < 0.85f) continue;
            // Quiet impacts less often: the leftover peaks of settling must not click every 0.15 s.
            _cooldown[key.Group] = frame + (energy < 0.15f ? 36 : 9);
            output.Add(new ContactSound(e.Pos, energy, (SolidType)key.Material, (int)key.Group));
            if (output.Count == 4) break;
        }
        return output.ToArray();
    }
}
