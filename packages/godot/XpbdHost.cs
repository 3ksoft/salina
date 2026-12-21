using System;
using System.Collections.Concurrent;
using System.Threading;
using Godot;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>
/// Scene-thread handle to one <see cref="XpbdWorld"/> on Godot's render thread, where the whole GPU core lives.
/// Commands run there in call order; results come back through <see cref="Poll"/>, which the owner calls on the
/// scene thread (in _Process). After every step the particle positions and the mesh faces are published to
/// <see cref="Positions"/> and <see cref="Faces"/> for CanvasItem shaders.
/// </summary>
public sealed class XpbdHost : IDisposable
{
    private readonly ConcurrentQueue<Action> _results = new();
    private XpbdWorld? _world;
    private RecordTexture? _positions;
    private RecordTexture? _faces;
    private MpmRenderer? _mpmRenderer;
    public MpmTextures Mpm { get; } = new();
    private Exception? _failure;
    private volatile bool _disposed;
    private int _particleCount;
    private int _constraintCount;
    private int _faceCount;
    private int _mpmParticleCount;

    /// <param name="create">Makes the world, on the render thread.</param>
    public XpbdHost(Func<XpbdWorld> create)
    {
        Enqueue(() =>
        {
            _world = create();
            _world.ConstraintsBroken = ids => _results.Enqueue(() => ConstraintsBroken?.Invoke(ids));
            _world.Compacted = map => _results.Enqueue(() =>
            {
                CompactionCount++;
                Compacted?.Invoke(map);
            });
            _positions = RecordTexture.Positions(_world.Runtime, Positions);
            _faces = RecordTexture.Faces(_world.Runtime, Faces);
            Publish();
        });
    }

    /// <summary>Particle positions (RG32F, texel i = particle i), see <see cref="RecordTexture.Positions"/>.</summary>
    public Texture2Drd Positions { get; } = new();
    /// <summary>Mesh faces (RGBA32F), see <see cref="RecordTexture.Faces"/>.</summary>
    public Texture2Drd Faces { get; } = new();
    /// <summary>Constraints broken in a step (indices), a few frames later, in <see cref="Poll"/>.</summary>
    public event Action<int[]>? ConstraintsBroken;
    /// <summary>
    /// XPBD was compacted (orphan scan, Degrade*): old → new indices, in <see cref="Poll"/>. Spawned ranges and indices
    /// held on the scene thread are stale until then; commands sent before it still use the old ones.
    /// </summary>
    public event Action<CompactionMap>? Compacted;

    /// <summary>Compactions already delivered on the scene thread through <see cref="Poll"/>.</summary>
    public int CompactionCount { get; private set; }

    /// <summary>
    /// Runs <paramref name="command"/> on the render thread only if no compaction happened since this call.
    /// Use for commands carrying scene-thread particle, constraint or face indices: if a compaction already
    /// ran on the render thread before <see cref="Compacted"/> reached <see cref="Poll"/>, those indices are
    /// stale and the command is skipped instead of throwing or mutating another slot.
    /// </summary>
    public void EnqueueAtEpoch(Action<XpbdWorld> command)
    {
        var epoch = CompactionCount;
        Enqueue(world =>
        {
            if (world.CompactionCount != epoch) return;
            command(world);
        });
    }

    /// <summary>Whole bodies into MPM (or gone), see <see cref="XpbdWorld.DegradeObjects"/>; <paramref name="done"/>
    /// in <see cref="Poll"/>.</summary>
    public void DegradeObjects(int[] objectIds, bool toMpm = true, Action<bool>? done = null)
    {
        var ids = (int[])objectIds.Clone();
        Degrade(world => world.DegradeObjects(ids, toMpm), done);
    }

    /// <summary>Pieces of bodies into MPM (or gone), see <see cref="XpbdWorld.DegradeFragments"/>. <paramref name="pick"/>
    /// runs on the render thread.</summary>
    public void DegradeFragments(Func<Fragment, bool> pick, bool toMpm = false, Action<bool>? done = null) =>
        Degrade(world => world.DegradeFragments(pick, toMpm), done);

    /// <summary>The world after the commands so far (XPBD and MPM, one stall on the render thread), in <see cref="Poll"/>.</summary>
    public void Export(Action<WorldSnapshot> receive) => Request(world => world.Export(), receive);

    /// <summary>Replaces the world's XPBD and MPM with a snapshot before the next step and publishes it, so a paused
    /// world shows it too (see <see cref="XpbdWorld.Import"/>).</summary>
    public void Import(WorldSnapshot snapshot) => Enqueue(() =>
    {
        _world!.Import(snapshot);
        Publish();
    });

    private void Degrade(Func<XpbdWorld, bool> degrade, Action<bool>? done) => Enqueue(() =>
    {
        var changed = degrade(_world!);
        // Paused worlds draw the compacted layout too.
        if (changed) Publish();
        if (done != null) _results.Enqueue(() => done(changed));
    });

    /// <summary>
    /// A world callback as a scene-thread event: the first handler sets the callback on the world (which turns its
    /// readback on), the last one removed clears it. Handlers run in <see cref="Poll"/>. Scene thread only.
    /// </summary>
    private sealed class Relay<T>(XpbdHost host, Action<XpbdWorld, Action<T>?> set)
    {
        private Action<T>? _handlers;

        public void Add(Action<T>? handler)
        {
            var first = _handlers == null;
            _handlers += handler;
            if (first && _handlers != null)
                host.Enqueue(world => set(world, value => host._results.Enqueue(() => _handlers?.Invoke(value))));
        }

        public void Remove(Action<T>? handler)
        {
            if (_handlers == null) return;
            _handlers -= handler;
            if (_handlers == null) host.Enqueue(world => set(world, null));
        }
    }

    private Relay<CombustionEvent[]>? _combustion;
    private Relay<Sensor[]>? _sensors;
    private Relay<ObjectReportSnapshot>? _objectReports;
    private Relay<ParticleMirrorSnapshot>? _particleMirror;
    private Relay<ContactSound[]>? _audio;

    /// <summary>MPM fuel that burnt out in a step, a few frames later, in <see cref="Poll"/>. The world reads its burns
    /// ring only while someone listens (see <see cref="XpbdWorld.CombustionEvents"/>). Scene thread only.</summary>
    public event Action<CombustionEvent[]>? CombustionEvents
    {
        add => (_combustion ??= new(this, (w, a) => w.CombustionEvents = a)).Add(value);
        remove => _combustion?.Remove(value);
    }

    /// <summary>Sensor readings (a copy of the set from <see cref="SetSensors"/>), every third step, in
    /// <see cref="Poll"/> (see <see cref="XpbdWorld.SensorsUpdated"/>).</summary>
    public event Action<Sensor[]>? SensorsUpdated
    {
        add => (_sensors ??= new(this, (w, a) => w.SensorsUpdated = a)).Add(value);
        remove => _sensors?.Remove(value);
    }

    /// <summary>Object reports, one per step while someone listens, in <see cref="Poll"/> (see
    /// <see cref="XpbdWorld.ObjectReported"/>: the report passes run only then).</summary>
    public event Action<ObjectReportSnapshot>? ObjectReported
    {
        add => (_objectReports ??= new(this, (w, a) => w.ObjectReported = a)).Add(value);
        remove => _objectReports?.Remove(value);
    }

    /// <summary>Lightweight per-step particle positions, in <see cref="Poll"/> (see
    /// <see cref="XpbdWorld.ParticlesMirrored"/>).</summary>
    public event Action<ParticleMirrorSnapshot>? ParticlesMirrored
    {
        add => (_particleMirror ??= new(this, (w, a) => w.ParticlesMirrored = a)).Add(value);
        remove => _particleMirror?.Remove(value);
    }

    /// <summary>Contact sounds, every third step, in <see cref="Poll"/>; the GPU emits them only while someone
    /// listens (see <see cref="XpbdWorld.AudioImpacts"/>).</summary>
    public event Action<ContactSound[]>? AudioImpacts
    {
        add => (_audio ??= new(this, (w, a) => w.AudioImpacts = a)).Add(value);
        remove => _audio?.Remove(value);
    }

    /// <summary>Replaces the sensor set before the next step, see <see cref="XpbdWorld.SetSensors"/>.</summary>
    public void SetSensors(Sensor[] sensors)
    {
        var copy = (Sensor[])sensors.Clone();
        Enqueue(world => world.SetSensors(copy));
    }
    /// <summary>Counts after the last published step, as the render thread last saw them.</summary>
    public int ParticleCount => Volatile.Read(ref _particleCount);
    public int ConstraintCount => Volatile.Read(ref _constraintCount);
    public int FaceCount => Volatile.Read(ref _faceCount);
    /// <summary>MPM slots in use (dead ones included), see <see cref="XpbdWorld.MpmParticleCount"/>.</summary>
    public int MpmParticleCount => Volatile.Read(ref _mpmParticleCount);

    /// <summary>Adds MPM particles (fluids, grains, gases) before the next step, see <see cref="XpbdWorld.SpawnMpm"/>.</summary>
    public void SpawnMpm(MpmParticle[] particles)
    {
        var copy = (MpmParticle[])particles.Clone();
        Enqueue(() =>
        {
            _world!.SpawnMpm(copy);
            Volatile.Write(ref _mpmParticleCount, _world.MpmParticleCount);
        });
    }

    /// <summary>The MPM slots after the commands so far, in <see cref="Poll"/>; also frees dead slots for spawns.</summary>
    public void ReadMpmParticles(Action<MpmParticle[]> receive) =>
        Enqueue(() => _world!.ReadMpmParticles(particles => _results.Enqueue(() => receive(particles))));

    public void ClearMpm() => Enqueue(world =>
    {
        world.ClearMpm();
        Volatile.Write(ref _mpmParticleCount, 0);
    });

    /// <summary>Render independently of stepping, including camera changes while paused.</summary>
    public void RenderMpm(Vector2I size, Transform2D simToClip) => Enqueue(world =>
    {
        if (size.X <= 0 || size.Y <= 0) return;
        world.Recorder.Flush();
        _mpmRenderer ??= new MpmRenderer(world.Runtime, Mpm);
        _mpmRenderer.Render(size, simToClip, world.MpmParticleCount);
    });

    /// <summary>Runs <paramref name="command"/> on the render thread, after the commands before it.</summary>
    public void Enqueue(Action<XpbdWorld> command) => Enqueue(() => command(_world!));

    /// <summary>Runs <paramref name="query"/> on the render thread and hands its result to <paramref name="receive"/> in <see cref="Poll"/>.</summary>
    public void Request<T>(Func<XpbdWorld, T> query, Action<T> receive) =>
        Enqueue(() =>
        {
            var result = query(_world!);
            _results.Enqueue(() => receive(result));
        });

    /// <summary>Steps the world <paramref name="steps"/> frames of <paramref name="dt"/> seconds and publishes the textures.</summary>
    public void Step(float dt, int steps = 1) =>
        Enqueue(() =>
        {
            for (var i = 0; i < steps; i++) _world!.Step(dt);
            Publish();
        });

    /// <summary>The particles after the commands so far, in <see cref="Poll"/>.</summary>
    public void ReadParticles(Action<Particle[]> receive) =>
        Enqueue(() => _world!.ReadParticles(particles => _results.Enqueue(() => receive(particles))));

    /// <summary>The constraints after the commands so far, in <see cref="Poll"/>.</summary>
    public void ReadConstraints(Action<Constraint[]> receive) =>
        Enqueue(() => _world!.ReadConstraints(constraints => _results.Enqueue(() => receive(constraints))));

    /// <summary>Delivers results on the calling (scene) thread; rethrows a failed command.</summary>
    public void Poll()
    {
        ThrowIfFailed();
        while (_results.TryDequeue(out var result)) result();
    }

    private void Publish()
    {
        var world = _world!;
        world.Recorder.Flush();
        // applyVertexSplit allocates particles on the GPU before SyncSplitAllocator() updates world.ParticleCount
        // a few frames later; publishing past ParticleCount avoids sampling stale positions (spike triangles).
        var positionCount = Math.Min(ENGINE.MAX_PARTICLES, Math.Max(_positions!.Capacity, world.ParticleCount + 256));
        _positions.Publish(positionCount);
        _faces!.Publish(world.FaceCount);
        Volatile.Write(ref _particleCount, world.ParticleCount);
        Volatile.Write(ref _constraintCount, world.ConstraintCount);
        Volatile.Write(ref _faceCount, world.FaceCount);
        Volatile.Write(ref _mpmParticleCount, world.MpmParticleCount);
    }

    private void Enqueue(Action command)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ThrowIfFailed();
        RenderingServer.CallOnRenderThread(Callable.From(() =>
        {
            if (_disposed || _failure != null) return;
            try { command(); }
            catch (Exception error)
            {
                Volatile.Write(ref _failure, error);
                GD.PushError(error.ToString());
            }
        }));
    }

    private void ThrowIfFailed()
    {
        if (Volatile.Read(ref _failure) is { } error) throw new InvalidOperationException("Salina GPU command failed.", error);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        RenderingServer.CallOnRenderThread(Callable.From(() =>
        {
            _mpmRenderer?.Dispose();
            _positions?.Dispose();
            _faces?.Dispose();
            _world?.Dispose();
        }));
    }
}
