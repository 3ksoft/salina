using System;
using System.Runtime.InteropServices;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>
/// Drive in contact ("foot friction") for a collision group: a particle touching ground (normal.y ≥ MinNy) pulls
/// its tangential speed relative to the ground towards <see cref="Speed"/> (wu/s) with at most Grip × pressure.
/// Accel (wu/s², 0 = unlimited) caps the change per substep, SlopeNy (&lt; MinNy) gives steeper slopes plain foot
/// friction, Brake (0 = Accel) caps braking when running faster than Speed. Physics.setGroupTraction.
/// </summary>
public readonly record struct GroupTraction(float Speed, float Grip, float? MinNy = null, float? Accel = null,
    float? SlopeNy = null, float? Brake = null);

/// <summary>How much MPM reaction returns to a group's body, from fluid (with gas) and from granular: 1 = full, 0 = none.</summary>
public readonly record struct GroupMpmCoupling(float? Fluid = null, float? Granular = null);

/// <summary>
/// Collision group settings (groups 1..255) in the persistent fields of xpbd_acc: which groups do not collide,
/// ghost, drop-through, contact report, foot traction and MPM coupling. The CPU copy is the source of truth; only
/// changed words go to the GPU. Port of engine/src/physics/groupMasks.ts.
/// </summary>
public sealed class GroupMasks
{
    private const int Word = sizeof(uint);
    private const int ReportOffset = XpbdAccumulatorsCodec.Offsets.ContactReport;
    private const int TractionOffset = XpbdAccumulatorsCodec.Offsets.GroupTraction;
    private const int GhostOffset = XpbdAccumulatorsCodec.Offsets.CollisionGhost;
    private const int DropOffset = XpbdAccumulatorsCodec.Offsets.DropThrough;
    private const int FilterOffset = XpbdAccumulatorsCodec.Offsets.CollisionFilter;
    private const int CouplingOffset = XpbdAccumulatorsCodec.Offsets.GroupMpmCoupling;
    /// <summary>Traction words per group (256 groups): speed, μ, minNy, flag, accel, slopeNy, brake, 1 spare.</summary>
    private const int TractionWords = XpbdAccumulatorsCodec.Lengths.GroupTraction / 256;

    /// <summary>Pairs of groups that do not collide (bit PairKey).</summary>
    private readonly uint[] _filter = new uint[XpbdAccumulatorsCodec.Lengths.CollisionFilter];
    private readonly uint[] _ghost = new uint[XpbdAccumulatorsCodec.Lengths.CollisionGhost];
    private readonly uint[] _drop = new uint[XpbdAccumulatorsCodec.Lengths.DropThrough];
    private readonly uint[] _report = new uint[XpbdAccumulatorsCodec.Lengths.ContactReport];
    private readonly float[] _traction = new float[XpbdAccumulatorsCodec.Lengths.GroupTraction];
    /// <summary>Two floats per group: decoupling from fluid and from granular (1 − coupling).</summary>
    private readonly float[] _coupling = new float[XpbdAccumulatorsCodec.Lengths.GroupMpmCoupling];
    private readonly Action<int, ReadOnlySpan<byte>> _write;

    /// <param name="write">Writes bytes at a byte offset of xpbd_acc.</param>
    internal GroupMasks(Action<int, ReadOnlySpan<byte>> write) => _write = write;

    private static bool IsGroup(int g) => g is > 0 and <= 255;
    private static int PairKey(int a, int b) => Math.Min(a, b) * 256 + Math.Max(a, b);
    private static bool HasBit(uint[] bits, int i) => (bits[i >> 5] & (1u << (i & 31))) != 0;

    public void SetCollide(int a, int b, bool collide)
    {
        if (a == b) return;
        if (!IsGroup(a) || !IsGroup(b))
        {
            Godot.GD.PushWarning($"SetGroupsCollide: groups must be in 1..255, got {a}, {b}");
            return;
        }
        SetBit(_filter, FilterOffset, PairKey(a, b), !collide);
    }

    public bool Collides(int a, int b) => !HasBit(_filter, PairKey(a, b));
    public bool IsGhost(int group) => IsGroup(group) && HasBit(_ghost, group);
    public bool IsDropThrough(int group) => IsGroup(group) && HasBit(_drop, group);
    public bool ReportsContacts(int group) => IsGroup(group) && HasBit(_report, group);

    /// <summary>The group collides only with static particles and edges (terrain), passing through moving bodies and MPM.</summary>
    public void SetGhost(int group, bool on)
    {
        if (IsGroup(group)) SetBit(_ghost, GhostOffset, group, on);
    }

    /// <summary>The group falls through one-way colliders (shelves) in both directions.</summary>
    public void SetDropThrough(int group, bool on)
    {
        if (IsGroup(group)) SetBit(_drop, DropOffset, group, on);
    }

    /// <summary>Contact shaders collect where and on what the group is supported over the whole step.</summary>
    public void SetContactReport(int group, bool on)
    {
        if (IsGroup(group)) SetBit(_report, ReportOffset, group, on);
    }

    /// <summary>Foot traction of the group; null turns it off.</summary>
    public void SetTraction(int group, GroupTraction? t)
    {
        if (!IsGroup(group)) return;
        Span<float> next = stackalloc float[TractionWords];
        if (t is { } v)
        {
            var minNy = v.MinNy ?? 0.5f;
            next[0] = v.Speed;
            next[1] = v.Grip;
            next[2] = minNy;
            next[3] = 1;
            next[4] = v.Accel ?? 0;
            next[5] = v.SlopeNy ?? minNy;
            next[6] = v.Brake ?? 0;
        }
        var current = _traction.AsSpan(group * TractionWords, TractionWords);
        if (next.SequenceEqual(current)) return;
        next.CopyTo(current);
        WriteTraction(group);
    }

    /// <summary>MPM reaction returned to the group's body; null restores full reaction.</summary>
    public void SetMpmCoupling(int group, GroupMpmCoupling? c)
    {
        if (!IsGroup(group)) return;
        var k = group * 2;
        var fluid = (float)(1 - Math.Clamp((double)(c?.Fluid ?? 1), 0, 1));
        var granular = (float)(1 - Math.Clamp((double)(c?.Granular ?? 1), 0, 1));
        if (_coupling[k] == fluid && _coupling[k + 1] == granular) return;
        _coupling[k] = fluid;
        _coupling[k + 1] = granular;
        WriteCoupling(group);
    }

    /// <summary>
    /// The default state of a group: no ghost, drop-through, contact report, traction or MPM decoupling, collides
    /// with everyone. Masks are persistent, so an objectId reused from the pool would inherit the previous body's.
    /// </summary>
    public void Reset(int group)
    {
        SetGhost(group, false);
        SetDropThrough(group, false);
        SetContactReport(group, false);
        SetTraction(group, null);
        SetMpmCoupling(group, null);
        var lo = int.MaxValue;
        var hi = -1;
        for (var other = 1; other <= 255; other++)
        {
            if (other == group) continue;
            var key = PairKey(group, other);
            if (!HasBit(_filter, key)) continue;
            var word = key >> 5;
            _filter[word] &= ~(1u << (key & 31));
            lo = Math.Min(lo, word);
            hi = Math.Max(hi, word);
        }
        if (hi >= 0) WriteWords(FilterOffset, _filter.AsSpan(lo, hi - lo + 1), lo);
    }

    /// <summary>Group <paramref name="to"/> takes the settings of <paramref name="from"/>, including whom it does not
    /// collide with (the two collide with each other: they are pieces of one body).</summary>
    public void Copy(int from, int to)
    {
        SetGhost(to, HasBit(_ghost, from));
        SetDropThrough(to, HasBit(_drop, from));
        SetContactReport(to, HasBit(_report, from));
        _traction.AsSpan(from * TractionWords, TractionWords).CopyTo(_traction.AsSpan(to * TractionWords, TractionWords));
        WriteTraction(to);
        _coupling.AsSpan(from * 2, 2).CopyTo(_coupling.AsSpan(to * 2, 2));
        WriteCoupling(to);
        for (var other = 1; other <= 255; other++)
            if (other != to && other != from) SetCollide(to, other, Collides(from, other));
        SetCollide(to, from, true);
    }

    /// <summary>Takes the tables from raw xpbd_acc (as uploaded) without writing to the GPU.</summary>
    internal void ReadFrom(ReadOnlySpan<byte> acc)
    {
        Read(acc, FilterOffset, _filter);
        Read(acc, GhostOffset, _ghost);
        Read(acc, DropOffset, _drop);
        Read(acc, ReportOffset, _report);
        Read(acc, TractionOffset, _traction);
        Read(acc, CouplingOffset, _coupling);
    }

    /// <summary>Bytes of <see cref="Save"/>: the six tables back to back.</summary>
    public static int SavedSize => (XpbdAccumulatorsCodec.Lengths.CollisionFilter + XpbdAccumulatorsCodec.Lengths.CollisionGhost +
        XpbdAccumulatorsCodec.Lengths.DropThrough + XpbdAccumulatorsCodec.Lengths.ContactReport +
        XpbdAccumulatorsCodec.Lengths.GroupTraction + XpbdAccumulatorsCodec.Lengths.GroupMpmCoupling) * Word;

    /// <summary>The tables for a saved world (GroupMasks.snapshot): filter, ghost, drop, report, traction, coupling.</summary>
    public byte[] Save()
    {
        var bytes = new byte[SavedSize];
        var at = 0;
        void Put<T>(T[] table) where T : unmanaged
        {
            MemoryMarshal.AsBytes(table.AsSpan()).CopyTo(bytes.AsSpan(at));
            at += table.Length * Word;
        }
        Put(_filter);
        Put(_ghost);
        Put(_drop);
        Put(_report);
        Put(_traction);
        Put(_coupling);
        return bytes;
    }

    /// <summary>Tables from <see cref="Save"/> on the CPU and the GPU (GroupMasks.restore).</summary>
    public void Restore(ReadOnlySpan<byte> saved)
    {
        if (saved.Length != SavedSize) throw new ArgumentException($"Group tables are {saved.Length} bytes, expected {SavedSize}.");
        var data = saved.ToArray();
        var at = 0;
        void Take<T>(T[] table, int offset) where T : unmanaged
        {
            data.AsSpan(at, table.Length * Word).CopyTo(MemoryMarshal.AsBytes(table.AsSpan()));
            at += table.Length * Word;
            WriteWords<T>(offset, table, 0);
        }
        Take(_filter, FilterOffset);
        Take(_ghost, GhostOffset);
        Take(_drop, DropOffset);
        Take(_report, ReportOffset);
        Take(_traction, TractionOffset);
        Take(_coupling, CouplingOffset);
    }

    /// <summary>Everything default on the CPU only: the caller clears xpbd_acc itself.</summary>
    internal void ClearCpu()
    {
        Array.Clear(_filter);
        Array.Clear(_ghost);
        Array.Clear(_drop);
        Array.Clear(_report);
        Array.Clear(_traction);
        Array.Clear(_coupling);
    }

    private static void Read<T>(ReadOnlySpan<byte> acc, int offset, T[] dst) where T : unmanaged =>
        MemoryMarshal.Cast<byte, T>(acc.Slice(offset, dst.Length * Word)).CopyTo(dst);

    private void SetBit(uint[] bits, int offset, int index, bool on)
    {
        var word = index >> 5;
        var bit = 1u << (index & 31);
        var before = bits[word];
        bits[word] = on ? before | bit : before & ~bit;
        if (bits[word] != before) WriteWords(offset, bits.AsSpan(word, 1), word);
    }

    private void WriteWords<T>(int offset, ReadOnlySpan<T> words, int firstWord) where T : unmanaged =>
        _write(offset + firstWord * Word, MemoryMarshal.AsBytes(words));

    private void WriteTraction(int group)
    {
        var k = group * TractionWords;
        WriteWords(TractionOffset, _traction.AsSpan(k, TractionWords), k);
    }

    private void WriteCoupling(int group) => WriteWords(CouplingOffset, _coupling.AsSpan(group * 2, 2), group * 2);
}
