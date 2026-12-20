using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>
/// The XPBD state of a world for a save game (Physics.exportXpbd, XpbdSnapshot): every particle, constraint and mesh
/// face as the GPU had them (same indices), the collision group tables and the flags the CPU keeps. Zones, colliders,
/// sensors and MPM are separate state.
/// </summary>
public sealed class XpbdSnapshot
{
    public required Particle[] Particles { get; init; }
    public required Constraint[] Constraints { get; init; }
    public required MeshFace[] Faces { get; init; }
    /// <summary>Collision group tables (<see cref="GroupMasks.Save"/>).</summary>
    public required byte[] Groups { get; init; }
    /// <summary>The world takes part in fracture (a breakable mesh constraint with faces).</summary>
    public bool Breakable { get; init; }
    public int NextObjectId { get; init; } = 1;
    public float MaxParticleRadius { get; init; }
    /// <summary>Breakable constraints compaction removed (BreakSensor.removed): in the world and by objectId.</summary>
    public uint RemovedBreakablesAll { get; init; }
    public IReadOnlyDictionary<int, uint> RemovedBreakables { get; init; } = new Dictionary<int, uint>();
}

/// <summary>
/// A whole physics world in one binary blob: XPBD and the live MPM particles. Records are stored as the GPU lays them
/// out, so a save reads back only with the same layout: <see cref="Layout"/> (a hash of the record codecs and the
/// material enums) is checked on read, and a save from another schema fails with a clear error instead of loading
/// garbage. Physics.ts saves records by field name (JSON) instead, which survives schema changes.
/// </summary>
public sealed class WorldSnapshot
{
    private const uint Magic = 0x574C4153; // "SALW"
    private const int Version = 1;

    public required XpbdSnapshot Xpbd { get; init; }
    /// <summary>Live MPM particles (mass &gt; 0), packed.</summary>
    public required MpmParticle[] Mpm { get; init; }

    /// <summary>Hash of the record layouts this build reads and writes.</summary>
    public static ulong Layout { get; } = ComputeLayout();

    public void Write(Stream stream)
    {
        using var w = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true);
        w.Write(Magic);
        w.Write(Version);
        w.Write(Layout);
        WriteRecords(w, Xpbd.Particles, ParticleCodec.Stride, ParticleCodec.Write);
        WriteRecords(w, Xpbd.Constraints, ConstraintCodec.Stride, ConstraintCodec.Write);
        WriteRecords(w, Xpbd.Faces, MeshFaceCodec.Stride, MeshFaceCodec.Write);
        w.Write(Xpbd.Groups.Length);
        w.Write(Xpbd.Groups);
        w.Write(Xpbd.Breakable);
        w.Write(Xpbd.NextObjectId);
        w.Write(Xpbd.MaxParticleRadius);
        w.Write(Xpbd.RemovedBreakablesAll);
        w.Write(Xpbd.RemovedBreakables.Count);
        foreach (var (id, n) in Xpbd.RemovedBreakables.OrderBy(kv => kv.Key))
        {
            w.Write(id);
            w.Write(n);
        }
        WriteRecords(w, Mpm, MpmParticleCodec.Stride, MpmParticleCodec.Write);
    }

    public static WorldSnapshot Read(Stream stream)
    {
        using var r = new BinaryReader(stream, Encoding.UTF8, leaveOpen: true);
        if (r.ReadUInt32() != Magic) throw new InvalidDataException("Not a Salina world save.");
        var version = r.ReadInt32();
        if (version != Version) throw new InvalidDataException($"Salina world save version {version}, this build reads {Version}.");
        var layout = r.ReadUInt64();
        if (layout != Layout)
            throw new InvalidDataException($"The save has record layout {layout:x16}, this build {Layout:x16}: it comes from another Salina schema.");
        var particles = ReadRecords(r, ParticleCodec.Stride, ParticleCodec.Read, ENGINE.MAX_PARTICLES);
        var constraints = ReadRecords(r, ConstraintCodec.Stride, ConstraintCodec.Read, ENGINE.MAX_CONSTRAINTS);
        var faces = ReadRecords(r, MeshFaceCodec.Stride, MeshFaceCodec.Read, ENGINE.MAX_CONSTRAINTS);
        var groups = r.ReadBytes(r.ReadInt32());
        var breakable = r.ReadBoolean();
        var nextObjectId = r.ReadInt32();
        var maxRadius = r.ReadSingle();
        var removedAll = r.ReadUInt32();
        var removed = new Dictionary<int, uint>();
        for (var n = r.ReadInt32(); n > 0; n--) removed[r.ReadInt32()] = r.ReadUInt32();
        var mpm = ReadRecords(r, MpmParticleCodec.Stride, MpmParticleCodec.Read, ENGINE.MPM_MAX_PARTICLES);
        return new WorldSnapshot
        {
            Xpbd = new XpbdSnapshot
            {
                Particles = particles, Constraints = constraints, Faces = faces, Groups = groups, Breakable = breakable,
                NextObjectId = nextObjectId, MaxParticleRadius = maxRadius, RemovedBreakablesAll = removedAll,
                RemovedBreakables = removed,
            },
            Mpm = mpm,
        };
    }

    private delegate void Writer<T>(Span<byte> dst, in T value);

    private static void WriteRecords<T>(BinaryWriter w, T[] records, int stride, Writer<T> write)
    {
        w.Write(records.Length);
        var bytes = new byte[records.Length * stride];
        for (var i = 0; i < records.Length; i++) write(bytes.AsSpan(i * stride, stride), records[i]);
        w.Write(bytes);
    }

    private static T[] ReadRecords<T>(BinaryReader r, int stride, Func<ReadOnlySpan<byte>, T> read, int max)
    {
        var count = r.ReadInt32();
        if (count < 0 || count > max) throw new InvalidDataException($"{count} records of {typeof(T).Name} in the save (at most {max}).");
        var bytes = r.ReadBytes(count * stride);
        if (bytes.Length != count * stride) throw new EndOfStreamException($"The save ends inside its {typeof(T).Name} records.");
        var records = new T[count];
        for (var i = 0; i < count; i++) records[i] = read(bytes.AsSpan(i * stride, stride));
        return records;
    }

    /// <summary>FNV-1a over the codecs' constants (sizes, strides, field offsets) and the enums records store.</summary>
    private static ulong ComputeLayout()
    {
        var parts = new List<string>();
        void Add(Type type)
        {
            foreach (var f in type.GetFields(BindingFlags.Public | BindingFlags.Static).Where(f => f.IsLiteral))
                parts.Add($"{type.FullName}.{f.Name}={f.GetRawConstantValue()}");
            foreach (var nested in type.GetNestedTypes()) Add(nested);
        }
        foreach (var codec in new[]
        {
            typeof(ParticleCodec), typeof(ConstraintCodec), typeof(DistanceConstraintCodec), typeof(BendingConstraintCodec),
            typeof(AreaConstraintCodec), typeof(AngleConstraintCodec), typeof(AnchorConstraintCodec), typeof(MeshFaceCodec),
            typeof(MpmParticleCodec),
        }) Add(codec);
        foreach (var e in new[] { typeof(SolidType), typeof(MpmType), typeof(ConstraintTag) })
            foreach (var value in Enum.GetValues(e))
                parts.Add($"{e.Name}.{value}={Convert.ToInt64(value)}");
        parts.Add($"groups={GroupMasks.SavedSize}");
        parts.Sort(StringComparer.Ordinal);
        var hash = 14695981039346656037UL;
        foreach (var b in Encoding.UTF8.GetBytes(string.Join('\n', parts)))
            hash = (hash ^ b) * 1099511628211UL;
        return hash;
    }
}
