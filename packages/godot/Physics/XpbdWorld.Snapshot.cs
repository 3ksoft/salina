using System;
using System.Linq;
using Salina.Gpu;

namespace Salina.GodotRuntime;

public sealed partial class XpbdWorld
{
    /// <summary>
    /// The XPBD state for a save game (Physics.exportXpbd): read back at once (one stall), with the GPU's counts after
    /// vertex splits. Physics.ts pauses the step until its readbacks return instead.
    /// </summary>
    public XpbdSnapshot ExportXpbd()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _recorder.Flush();
        ApplyAllocator(_runtime.Device.BufferGetData(_runtime.Buffer("xpbd_alloc"), 0, XpbdAllocatorCodec.Size), _layoutEpoch);
        _splitSeqKnown = _splitSeq;
        return new XpbdSnapshot
        {
            Particles = ReadNow("particles", ParticleCount, ParticleCodec.Stride, ParticleCodec.Read),
            Constraints = ReadNow("constraints", ConstraintCount, ConstraintCodec.Stride, ConstraintCodec.Read),
            Faces = ReadNow("mesh_faces", FaceCount, MeshFaceCodec.Stride, MeshFaceCodec.Read),
            Groups = _groups.Save(),
            Breakable = _hasBreakableMeshConstraints,
            NextObjectId = _nextObjectId,
            MaxParticleRadius = _simulation.Params.MaxParticleRadius,
            RemovedBreakablesAll = _removedBreakablesAll,
            RemovedBreakables = _removedBreakables.ToDictionary(),
        };
    }

    /// <summary>The live MPM particles (mass &gt; 0), packed, read back at once (Physics.exportMpm).</summary>
    public MpmParticle[] ExportMpm()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _recorder.Flush();
        return ReadNow("mpm_particles", MpmParticleCount, MpmParticleCodec.Stride, MpmParticleCodec.Read)
            .Where(q => q.Mass > 0).ToArray();
    }

    /// <summary>XPBD and MPM together, see <see cref="ExportXpbd"/> and <see cref="ExportMpm"/>.</summary>
    public WorldSnapshot Export() => new() { Xpbd = ExportXpbd(), Mpm = ExportMpm() };

    /// <summary>Both parts of <see cref="Export"/> back (<see cref="ImportXpbd"/>, <see cref="ImportMpm"/>).</summary>
    public void Import(WorldSnapshot snapshot)
    {
        ImportXpbd(snapshot.Xpbd);
        ImportMpm(snapshot.Mpm);
    }

    /// <summary>
    /// Replaces every particle, constraint and face with a snapshot (same indices), the group tables and the flags
    /// (Physics.importXpbd). Derived state (topology, constraint order, collision memory) is rebuilt; readbacks in
    /// flight are dropped. Zones, colliders, sensors and MPM stay. A constraint or face pointing past the particles
    /// is dropped (none, dead).
    /// </summary>
    public void ImportXpbd(XpbdSnapshot snap)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var n = snap.Particles.Length;
        if (n > ENGINE.MAX_PARTICLES || snap.Constraints.Length > ENGINE.MAX_CONSTRAINTS || snap.Faces.Length > ENGINE.MAX_CONSTRAINTS)
            throw new ArgumentException("The snapshot is larger than the engine's buffers.", nameof(snap));
        var particles = snap.Particles;
        var all = Enumerable.Range(0, n).ToArray();
        var constraints = snap.Constraints.Select(c => Remapped(c, all) ?? Constraint.FromNone()).ToArray();
        var faces = snap.Faces.Select(f => f.IdxA < n && f.IdxB < n && f.IdxC < n ? f : f with { Alive = false }).ToArray();

        // Derived buffers from zero; xpbd_acc whole (the group tables come back below, and the collision memory
        // `inside`, indexed by particle, must not cross over from the old world).
        foreach (var buffer in new[] { "mesh_topology", "structural_degree", "structural_degree_snapshot", "particles_snap", "xpbd_acc" })
            _recorder.Clear(buffer);
        _recorder.Clear("particles");
        _recorder.Clear("constraints");
        _recorder.Clear("mesh_faces");
        _recorder.Update("particles", 0, Encode<Particle>(particles, ParticleCodec.Stride, ParticleCodec.Write));
        _recorder.Update("constraints", 0, Encode<Constraint>(constraints, ConstraintCodec.Stride, ConstraintCodec.Write));
        _recorder.Update("mesh_faces", 0, Encode<MeshFace>(faces, MeshFaceCodec.Stride, MeshFaceCodec.Write));
        _groups.Restore(snap.Groups);

        _particles.Clear();
        _particles.AddRange(particles);
        _constraints.Clear();
        _constraints.AddRange(constraints);
        ParticleCount = n;
        ConstraintCount = constraints.Length;
        FaceCount = faces.Length;
        _constraintOrderDirty = true;
        _meshTopologyDirty = true;
        _faceComponentPhase = 0;
        _splitSeqKnown = _splitSeq;
        _hasBreakableMeshConstraints = snap.Breakable;
        _nextObjectId = Math.Clamp(snap.NextObjectId, 1, 255);
        var maxRadius = particles.Where(p => p.Mass > 0).Select(p => p.Radius).DefaultIfEmpty(0).Max();
        _simulation.Params.MaxParticleRadius = Math.Max(Math.Max(snap.MaxParticleRadius, maxRadius),
            SalinaDefaults.Simulation().Params.MaxParticleRadius);
        _simulation.XpbdParticles = (uint)n;
        _simulationDirty = true;
        SyncAllocatorCounts();
        _forces.Clear();

        // Readbacks and events in flight describe the old world.
        _layoutEpoch++;
        _breakRing?.Invalidate();
        _faceRing?.Invalidate();
        _burnRing?.Invalidate();
        _objectRing?.Invalidate();
        _mirrorRing?.Invalidate();
        _lastMirrorFrame = -1;
        _audioRing?.Invalidate();
        ObjectReport = null;
        _pendingDebris.Clear();
        _orphans = null;
        _fragmentChecks = 0;
        _fragmentCandidates = [];
        _recorder.Clear("constraintBreaks");
        _recorder.Clear("faceDeaths");
        _recorder.Clear("spatials", SpatialsCodec.Offsets.Burns, MpmBurnsCodec.Size);
        _removedBreakables.Clear();
        foreach (var (id, count) in snap.RemovedBreakables) _removedBreakables[id] = count;
        _removedBreakablesAll = snap.RemovedBreakablesAll;
        RefreshBreakSensors();
        _recorder.Flush();
    }

    /// <summary>Replaces every MPM particle with <paramref name="particles"/>, packed from slot 0 (Physics.importMpm).</summary>
    public void ImportMpm(ReadOnlySpan<MpmParticle> particles)
    {
        ClearMpm();
        SpawnMpm(particles);
    }
}
