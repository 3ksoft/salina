using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using Godot;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

/// <summary>
/// Old → new indices after a compaction (−1: removed), for particles, constraints and mesh faces
/// (Physics.onXpbdCompacted, plus faces). Survivors keep their order, so a body's range stays one range.
/// </summary>
public sealed class CompactionMap(int[] particles, int[] constraints, int[] faces)
{
    public IReadOnlyList<int> Particles { get; } = particles;
    public IReadOnlyList<int> Constraints { get; } = constraints;
    public IReadOnlyList<int> Faces { get; } = faces;

    /// <summary>The new index of particle <paramref name="old"/>, −1 when it is gone or out of range.</summary>
    public int Particle(int old) => (uint)old < (uint)Particles.Count ? Particles[old] : -1;
    public int Constraint(int old) => (uint)old < (uint)Constraints.Count ? Constraints[old] : -1;
    public int Face(int old) => (uint)old < (uint)Faces.Count ? Faces[old] : -1;

    /// <summary>The range [offset, offset + count) after compaction: the first survivor and how many survived.</summary>
    public static (int Offset, int Count) Range(IReadOnlyList<int> map, int offset, int count)
    {
        var first = -1;
        var survivors = 0;
        for (var i = Math.Max(0, offset); i < Math.Min(map.Count, offset + count); i++)
        {
            if (map[i] < 0) continue;
            if (first < 0) first = map[i];
            survivors++;
        }
        return (first < 0 ? 0 : first, survivors);
    }

    /// <summary>A spawned body after compaction; null when none of its particles is left.</summary>
    public SpawnedMesh? Remap(SpawnedMesh s)
    {
        var (p, pc) = Range(Particles, s.ParticleOffset, s.ParticleCount);
        if (pc == 0) return null;
        var (c, cc) = Range(Constraints, s.ConstraintOffset, s.ConstraintCount);
        var (f, fc) = Range(Faces, s.FaceOffset, s.FaceCount);
        return s with
        {
            ParticleOffset = p, ParticleCount = pc, ConstraintOffset = c, ConstraintCount = cc, FaceOffset = f, FaceCount = fc,
        };
    }
}

/// <summary>A connected piece of a body for <see cref="XpbdWorld.DegradeFragments"/>: the objectId of its first
/// particle, how many particles it has and their mean position.</summary>
public readonly record struct Fragment(int ObjectId, int Count, Vector2 Center);

public sealed partial class XpbdWorld
{
    /// <summary>Structural degree snapshot bits (snapshotStructuralDegree): mesh particle, supports a live face, rope
    /// or anchor end.</summary>
    private const uint DegreeMesh = 0x20000000, DegreeAliveFace = 0x10000000, DegreeProtected = 0xc0000000;

    /// <summary>
    /// Every 15 steps the structural degrees come back and mesh particles left with at most two structural edges and
    /// no live face are removed (with <see cref="FractureGrains"/> their mass already spilled from their dead faces,
    /// otherwise they turn into MPM). After faces die, the next scans also give the cut pieces of a mesh their own
    /// collision groups. Physics.scanAndConvertOrphanParticles (always on there).
    /// </summary>
    public bool CompactOrphans { get; set; } = true;

    /// <summary>A static mesh piece cut off from the larger part falls (Physics.releaseStaticFragments).</summary>
    public bool ReleaseStaticFragments { get; set; } = true;

    /// <summary>
    /// After a compaction, on the render thread before the next step: old → new indices. Whoever holds particle,
    /// constraint or face indices (spawned ranges, joints, renderers) remaps them here. GPU writes are fine here.
    /// </summary>
    public Action<CompactionMap>? Compacted { get; set; }

    /// <summary>Compactions done since the world was made.</summary>
    public int CompactionCount { get; private set; }

    /// <summary>Scans of the face pieces left after dead faces (Physics.fragmentChecks): vertex splits run every 16
    /// steps, so pieces joined by a vertex part only a scan or two later.</summary>
    private int _fragmentChecks;
    /// <summary>Collision groups with dead faces since the last split into groups (FaceDeath.group).</summary>
    private HashSet<int> _fragmentCandidates = [];
    private bool _orphanScanPending;
    /// <summary>Orphans found by the last scan, removed at the start of the next step (a readback callback cannot write).</summary>
    private (HashSet<int> Indices, bool Regroup, int Epoch)? _orphans;
    /// <summary>Breakable constraints compaction removed, by owner objectId (BreakSensor.removed; they count as broken).</summary>
    private readonly Dictionary<int, uint> _removedBreakables = [];
    private uint _removedBreakablesAll;

    /// <summary>A break sensor with the count of its target's constraints that compaction removed.</summary>
    private Sensor WithRemoved(Sensor s)
    {
        if (s.Tag == SensorTag.BreakSensor)
            s.BreakSensor.Removed = s.BreakSensor.ObjectId == 0
                ? _removedBreakablesAll
                : _removedBreakables.GetValueOrDefault((int)s.BreakSensor.ObjectId);
        return s;
    }

    /// <summary>Break sensors get the removed counts after a compaction (their readings stay).</summary>
    private void RefreshBreakSensors()
    {
        Span<byte> bytes = stackalloc byte[SensorCodec.Stride];
        for (var i = 0; i < _sensors.Length; i++)
        {
            if (_sensors[i].Tag != SensorTag.BreakSensor) continue;
            var fresh = WithRemoved(_sensors[i]);
            if (fresh.BreakSensor.Removed == _sensors[i].BreakSensor.Removed) continue;
            _sensors[i] = fresh;
            SensorCodec.Write(bytes, fresh);
            _recorder.Update("sensors", (uint)(i * SensorCodec.Stride), bytes);
        }
    }

    /// <summary>A new body under a recycled objectId starts with nothing removed.</summary>
    private void ForgetRemovedBreakables(int objectId)
    {
        if (_removedBreakables.Remove(objectId)) RefreshBreakSensors();
    }

    /// <summary>A breakable constraint (distance, bending, area: what break sensors count) and its owner (idxA).</summary>
    private static bool IsBreakable(in Constraint c, out uint owner)
    {
        (var breakable, owner) = c.Tag switch
        {
            ConstraintTag.DistanceConstraint => (true, c.DistanceConstraint.IdxA),
            ConstraintTag.BendingConstraint => (true, c.BendingConstraint.IdxA),
            ConstraintTag.AreaConstraint => (true, c.AreaConstraint.IdxA),
            _ => (false, 0u),
        };
        return breakable;
    }

    /// <summary>
    /// Turns whole bodies into MPM (their contents or debris; <paramref name="toMpm"/> false: they vanish, freeing slots
    /// and objectIds), then compacts XPBD. False when no particle matched or MPM has no room. Stalls once on a GPU
    /// readback. Physics.degradeXpbdObjects.
    /// </summary>
    public bool DegradeObjects(IEnumerable<int> objectIds, bool toMpm = true)
    {
        var ids = objectIds.Select(id => id & 0xff).Where(id => id > 0).ToHashSet();
        return ids.Count > 0 && Compact((p, _) => ids.Contains(p.ObjectId), toMpm, false);
    }

    /// <summary>Turns particles into MPM and compacts (Physics.degradeXpbdParticles).</summary>
    public bool DegradeParticles(IEnumerable<int> particleIndices)
    {
        var indices = particleIndices.ToHashSet();
        return indices.Count > 0 && Compact((_, i) => indices.Contains(i), true, false);
    }

    /// <summary>
    /// Small pieces of bodies (shards after breaking, cutting, an explosion) vanish or turn into MPM. A piece is a
    /// connected set of particles over unbroken constraints, as the GPU has them now (vertex splits included); pieces
    /// with a static particle are never offered. <paramref name="pick"/> says which to take. Physics.degradeXpbdFragments.
    /// </summary>
    public bool DegradeFragments(Func<Fragment, bool> pick, bool toMpm = false) =>
        Compact(null, toMpm, false, (particles, constraints) => PickFragments(particles, constraints, pick));

    private static HashSet<int> PickFragments(Particle[] particles, Constraint[] constraints, Func<Fragment, bool> pick)
    {
        var parent = Enumerable.Range(0, particles.Length).ToArray();
        int Find(int i)
        {
            while (parent[i] != i) i = parent[i] = parent[parent[i]];
            return i;
        }
        Span<int> ends = stackalloc int[3];
        foreach (var c in constraints)
        {
            var n = Ends(c, ends);
            if (n < 2) continue;
            for (var k = 1; k < n; k++)
            {
                if ((uint)ends[k] >= (uint)particles.Length || (uint)ends[0] >= (uint)particles.Length) continue;
                var a = Find(ends[0]);
                var b = Find(ends[k]);
                if (a != b) parent[b] = a;
            }
        }
        var parts = new Dictionary<int, (int ObjectId, int Count, Vector2 Sum, bool Fixed)>();
        for (var i = 0; i < particles.Length; i++)
        {
            ref readonly var p = ref particles[i];
            if (p.Mass <= 0) continue;
            var r = Find(i);
            var f = parts.TryGetValue(r, out var known) ? known : (p.ObjectId, 0, Vector2.Zero, false);
            parts[r] = (f.ObjectId, f.Count + 1, f.Sum + p.Pos, f.Fixed || p.IsStatic);
        }
        var take = new HashSet<int>();
        foreach (var (r, f) in parts)
            if (!f.Fixed && pick(new Fragment(f.ObjectId, f.Count, f.Sum / f.Count))) take.Add(r);
        var result = new HashSet<int>();
        if (take.Count > 0)
            for (var i = 0; i < particles.Length; i++)
                if (particles[i].Mass > 0 && take.Contains(Find(i))) result.Add(i);
        return result;
    }

    /// <summary>The particles a constraint joins (unbroken, with at least two ends); how many were written.</summary>
    private static int Ends(in Constraint c, Span<int> ends)
    {
        switch (c.Tag)
        {
            case ConstraintTag.DistanceConstraint when !c.DistanceConstraint.Broken:
                (ends[0], ends[1]) = ((int)c.DistanceConstraint.IdxA, (int)c.DistanceConstraint.IdxB);
                return 2;
            case ConstraintTag.BendingConstraint when !c.BendingConstraint.Broken:
                (ends[0], ends[1], ends[2]) = ((int)c.BendingConstraint.IdxA, (int)c.BendingConstraint.IdxB, (int)c.BendingConstraint.IdxC);
                return 3;
            case ConstraintTag.AreaConstraint when !c.AreaConstraint.Broken:
                (ends[0], ends[1], ends[2]) = ((int)c.AreaConstraint.IdxA, (int)c.AreaConstraint.IdxB, (int)c.AreaConstraint.IdxC);
                return 3;
            case ConstraintTag.AngleConstraint when !c.AngleConstraint.Broken:
                (ends[0], ends[1], ends[2]) = ((int)c.AngleConstraint.IdxA, (int)c.AngleConstraint.IdxB, (int)c.AngleConstraint.IdxC);
                return 3;
            default:
                return 0;
        }
    }

    /// <summary>Requests the structural degrees for the orphan scan (every 15 steps while faces exist).</summary>
    private void ScanOrphans()
    {
        if (!CompactOrphans || _orphanScanPending || _orphans != null || FaceCount == 0 || !Fracture) return;
        var epoch = _layoutEpoch;
        var count = ParticleCount;
        if (count == 0) return;
        _orphanScanPending = true;
        var error = _runtime.ReadAsync(_runtime.Buffer("structural_degree_snapshot"), 0, (uint)(count * sizeof(uint)), raw =>
        {
            _orphanScanPending = false;
            if (_disposed || epoch != _layoutEpoch) return;
            var degrees = MemoryMarshal.Cast<byte, uint>(raw);
            var orphans = new HashSet<int>();
            for (var i = 0; i < degrees.Length; i++)
            {
                var v = degrees[i];
                // A degree of two may be a leftover after cross-brace rewrites: removed only without a live face, so a
                // thin but valid strip of surface does not vanish for its degree alone.
                if ((v & DegreeMesh) != 0 && (v & DegreeAliveFace) == 0 && (v & DegreeProtected) == 0 && (v & 0xffff) <= 2)
                    orphans.Add(i);
            }
            // Faces died or vertices split: the mesh may have fallen into pieces.
            var regroup = _fragmentChecks > 0;
            if (regroup) _fragmentChecks--;
            if (orphans.Count > 0 || regroup) _orphans = (orphans, regroup, epoch);
        });
        if (error != Error.Ok)
        {
            _orphanScanPending = false;
            GD.PushWarning($"Orphan scan readback failed: {error}.");
        }
    }

    /// <summary>The orphans of the last scan, removed at the start of a step.</summary>
    private void RemoveOrphans()
    {
        if (_orphans is not { } o) return;
        _orphans = null;
        if (o.Epoch != _layoutEpoch) return;
        // With fracture grains the orphans' mass already spilled from their dead faces: they are only removed.
        Compact((_, i) => o.Indices.Contains(i), !FractureGrains, o.Regroup);
    }

    private T[] ReadNow<T>(string buffer, int count, int stride, Func<ReadOnlySpan<byte>, T> read)
    {
        if (count == 0) return [];
        var raw = _runtime.Device.BufferGetData(_runtime.Buffer(buffer), 0, (uint)(count * stride));
        var result = new T[count];
        for (var i = 0; i < count; i++) result[i] = read(raw.AsSpan(i * stride, stride));
        return result;
    }

    /// <summary>
    /// Physics.degradeXpbdWhere: reads XPBD back at once (one stall), removes the selected particles (into MPM when
    /// <paramref name="toMpm"/>), drops broken constraints (except fracture boundary edges, which MPM still collides
    /// with) and dead faces, rewrites the buffers from index 0 and reports the remap. <paramref name="regroup"/>: cut
    /// pieces of meshes get their own collision groups, even with nothing removed.
    /// </summary>
    private bool Compact(Func<Particle, int, bool>? selected, bool toMpm, bool regroup,
        Func<Particle[], Constraint[], HashSet<int>>? pick = null)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _recorder.Flush();
        // The GPU may have split vertices since the last allocator readback: its counts first.
        ApplyAllocator(_runtime.Device.BufferGetData(_runtime.Buffer("xpbd_alloc"), 0, XpbdAllocatorCodec.Size), _layoutEpoch);
        _splitSeqKnown = _splitSeq;
        var gpuParticles = ReadNow("particles", ParticleCount, ParticleCodec.Stride, ParticleCodec.Read);
        var gpuConstraints = ReadNow("constraints", ConstraintCount, ConstraintCodec.Stride, ConstraintCodec.Read);
        // markDeadFaces kills the record together with its topology flag, so MeshFace.alive is the truth.
        var gpuFaces = ReadNow("mesh_faces", FaceCount, MeshFaceCodec.Stride, MeshFaceCodec.Read);

        var picked = pick?.Invoke(gpuParticles, gpuConstraints);
        var removed = new HashSet<int>();
        var grains = new List<MpmParticle>();
        var spacing = GrainSpacing;
        var dt = Math.Max(_simulation.Params.Dt, 1e-6f);
        for (var i = 0; i < gpuParticles.Length; i++)
        {
            ref readonly var p = ref gpuParticles[i];
            if (p.Mass <= 0 || !(picked?.Contains(i) ?? selected?.Invoke(p, i) ?? false)) continue;
            removed.Add(i);
            if (toMpm) Debris.ParticleGrains(grains, p, _simulation, spacing, dt, FractureMaterials, _random);
        }
        if (removed.Count == 0 && !regroup) return false;
        if (MpmParticleCount - _mpmFreeSlots.Count + grains.Count > ENGINE.MPM_MAX_PARTICLES) return false;

        var particleMap = new int[gpuParticles.Length];
        var particles = new List<Particle>(gpuParticles.Length - removed.Count);
        for (var i = 0; i < gpuParticles.Length; i++)
        {
            if (gpuParticles[i].Mass <= 0 || removed.Contains(i))
            {
                particleMap[i] = -1;
                continue;
            }
            particleMap[i] = particles.Count;
            particles.Add(gpuParticles[i]);
        }

        var constraintMap = new int[gpuConstraints.Length];
        var constraints = new List<Constraint>(gpuConstraints.Length);
        for (var i = 0; i < gpuConstraints.Length; i++)
        {
            constraintMap[i] = -1;
            var c = gpuConstraints[i];
            if (c.Tag == ConstraintTag.None) continue;
            // A broken distance may be an edge of a crack: out of the solver, but still boundary geometry for MPM.
            var fractureBoundary = c.Tag == ConstraintTag.DistanceConstraint && c.DistanceConstraint.Broken &&
                c.DistanceConstraint.IsBoundary;
            if (IsBroken(c) && !fractureBoundary) continue;
            if (Remapped(c, particleMap) is not { } moved) continue;
            constraintMap[i] = constraints.Count;
            constraints.Add(moved);
        }

        var faceMap = new int[gpuFaces.Length];
        var faces = new List<MeshFace>(gpuFaces.Length);
        for (var i = 0; i < gpuFaces.Length; i++)
        {
            faceMap[i] = -1;
            var f = gpuFaces[i];
            if (!f.Alive) continue;
            int a = At(particleMap, f.IdxA), b = At(particleMap, f.IdxB), c = At(particleMap, f.IdxC);
            if (a < 0 || b < 0 || c < 0) continue;
            faceMap[i] = faces.Count;
            faces.Add(f with { IdxA = (uint)a, IdxB = (uint)b, IdxC = (uint)c });
        }
        var fragments = regroup ? SplitFragmentGroups(particles, faces) : [];
        // A regroup that found no pieces and removed nothing: nothing to rewrite.
        if (removed.Count == 0 && fragments.Count == 0) return false;

        // Breakable constraints that go count as broken for break sensors from now on.
        for (var i = 0; i < gpuConstraints.Length; i++)
        {
            if (constraintMap[i] >= 0 || !IsBreakable(gpuConstraints[i], out var owner)) continue;
            _removedBreakablesAll++;
            var id = owner < (uint)gpuParticles.Length ? gpuParticles[owner].ObjectId : 0;
            if (id > 0) _removedBreakables[id] = _removedBreakables.GetValueOrDefault(id) + 1;
        }
        RefreshBreakSensors();

        _recorder.Clear("particles");
        _recorder.Clear("constraints");
        _recorder.Clear("mesh_faces");
        _recorder.Update("particles", 0, Encode<Particle>(CollectionsMarshal.AsSpan(particles), ParticleCodec.Stride, ParticleCodec.Write));
        _recorder.Update("constraints", 0, Encode<Constraint>(CollectionsMarshal.AsSpan(constraints), ConstraintCodec.Stride, ConstraintCodec.Write));
        _recorder.Update("mesh_faces", 0, Encode<MeshFace>(CollectionsMarshal.AsSpan(faces), MeshFaceCodec.Stride, MeshFaceCodec.Write));
        _particles.Clear();
        _particles.AddRange(particles);
        _constraints.Clear();
        _constraints.AddRange(constraints);
        ParticleCount = particles.Count;
        ConstraintCount = constraints.Count;
        FaceCount = faces.Count;
        _constraintOrderDirty = true;
        _meshTopologyDirty = true;
        // Compaction can only turn the fracture machinery off: a breakable constraint without faces (a stem added by
        // AddConstraints) does not turn it on (5.42).
        _hasBreakableMeshConstraints = _hasBreakableMeshConstraints && faces.Count > 0 &&
            HasBreakableMeshConstraint(CollectionsMarshal.AsSpan(constraints));
        _simulation.XpbdParticles = (uint)ParticleCount;
        _simulationDirty = true;
        SyncAllocatorCounts();
        if (grains.Count > 0) SpawnMpm(CollectionsMarshal.AsSpan(grains));
        // Indices from before mean nothing now: allocator and break readbacks in flight are dropped, the GPU break list
        // starts over and pending forces follow their particles.
        _layoutEpoch++;
        _breakRing?.Invalidate();
        _mirrorRing?.Invalidate();
        _lastMirrorFrame = -1;
        _recorder.Clear("constraintBreaks", 0, ConstraintBreaksCodec.Size);
        var forces = _forces.ToArray();
        _forces.Clear();
        foreach (var (index, force) in forces)
            if (At(particleMap, (uint)index) is var to && to >= 0) _forces[to] = force;
        foreach (var (from, to) in fragments) _groups.Copy(from, to);
        CompactionCount++;
        Compacted?.Invoke(new CompactionMap(particleMap, constraintMap, faceMap));
        return true;
    }

    private static int At(int[] map, uint index) => index < (uint)map.Length ? map[index] : -1;

    /// <summary>The constraint in new particle indices, or null when one of its particles is gone.</summary>
    private static Constraint? Remapped(Constraint c, int[] map)
    {
        switch (c.Tag)
        {
            case ConstraintTag.DistanceConstraint:
            {
                ref var d = ref c.DistanceConstraint;
                int a = At(map, d.IdxA), b = At(map, d.IdxB);
                if (a < 0 || b < 0) return null;
                (d.IdxA, d.IdxB) = ((uint)a, (uint)b);
                return c;
            }
            case ConstraintTag.BendingConstraint:
            {
                ref var d = ref c.BendingConstraint;
                int a = At(map, d.IdxA), b = At(map, d.IdxB), e = At(map, d.IdxC);
                if (a < 0 || b < 0 || e < 0) return null;
                (d.IdxA, d.IdxB, d.IdxC) = ((uint)a, (uint)b, (uint)e);
                return c;
            }
            case ConstraintTag.AreaConstraint:
            {
                ref var d = ref c.AreaConstraint;
                int a = At(map, d.IdxA), b = At(map, d.IdxB), e = At(map, d.IdxC);
                if (a < 0 || b < 0 || e < 0) return null;
                (d.IdxA, d.IdxB, d.IdxC) = ((uint)a, (uint)b, (uint)e);
                return c;
            }
            case ConstraintTag.AngleConstraint:
            {
                ref var d = ref c.AngleConstraint;
                int a = At(map, d.IdxA), b = At(map, d.IdxB), e = At(map, d.IdxC);
                if (a < 0 || b < 0 || e < 0) return null;
                (d.IdxA, d.IdxB, d.IdxC) = ((uint)a, (uint)b, (uint)e);
                return c;
            }
            case ConstraintTag.AnchorConstraint:
            {
                ref var d = ref c.AnchorConstraint;
                var a = At(map, d.IdxA);
                if (a < 0) return null;
                d.IdxA = (uint)a;
                return c;
            }
            default:
                return null;
        }
    }

    /// <summary>
    /// A cut mesh: pieces of one collision group (connected over live faces) would not collide with each other, since a
    /// group skips self-contact on its mesh. The largest piece keeps the group, the others get free numbers (no live
    /// particle's objectId or group); objectIds stay (colour, object report). Only groups with dead faces since the last
    /// split (fragment candidates); particles without faces stay. A static piece cut off falls when
    /// <see cref="ReleaseStaticFragments"/>. Changes <paramref name="particles"/> in place; returns (old, new) group
    /// pairs, whose settings the new group copies. Physics.splitFragmentGroups.
    /// </summary>
    private List<(int From, int To)> SplitFragmentGroups(List<Particle> particles, List<MeshFace> faces)
    {
        var candidates = _fragmentCandidates;
        // The last check of this series of breaks: the next ones collect groups anew.
        if (_fragmentChecks == 0) _fragmentCandidates = [];
        var root = Enumerable.Range(0, particles.Count).ToArray();
        int Find(int i)
        {
            while (root[i] != i) i = root[i] = root[root[i]];
            return i;
        }
        var inFace = new bool[particles.Count];
        foreach (var f in faces)
        {
            inFace[f.IdxA] = inFace[f.IdxB] = inFace[f.IdxC] = true;
            root[Find((int)f.IdxB)] = Find((int)f.IdxA);
            root[Find((int)f.IdxC)] = Find((int)f.IdxA);
        }
        var used = new bool[256];
        var pieces = new Dictionary<int, Dictionary<int, List<int>>>();
        for (var i = 0; i < particles.Count; i++)
        {
            var p = particles[i];
            if (p.Mass <= 0) continue;
            used[p.ObjectId] = used[p.CollisionGroupId] = true;
            if (!inFace[i] || !candidates.Contains(p.CollisionGroupId)) continue;
            if (!pieces.TryGetValue(p.CollisionGroupId, out var byRoot)) pieces[p.CollisionGroupId] = byRoot = [];
            var r = Find(i);
            if (!byRoot.TryGetValue(r, out var piece)) byRoot[r] = piece = [];
            piece.Add(i);
        }
        foreach (var g in _contactChannels) used[g] = true;
        var result = new List<(int, int)>();
        var next = 1;
        foreach (var (group, byRoot) in pieces)
        {
            if (byRoot.Count < 2) continue;
            // Largest first; ties by first particle, so the split does not depend on dictionary order.
            foreach (var piece in byRoot.Values.OrderByDescending(p => p.Count).ThenBy(p => p[0]).Skip(1))
            {
                while (next <= 255 && used[next]) next++;
                if (next > 255)
                {
                    GD.PushWarning("SplitFragmentGroups: no free collision group for a fragment.");
                    return result;
                }
                used[next] = true;
                foreach (var i in piece)
                {
                    var p = particles[i];
                    p.CollisionGroupId = (byte)next;
                    if (ReleaseStaticFragments) p.IsStatic = false;
                    particles[i] = p;
                }
                result.Add((group, next));
            }
        }
        return result;
    }
}
