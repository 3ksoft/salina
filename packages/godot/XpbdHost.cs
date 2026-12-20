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

    private Action<CombustionEvent[]>? _combustion;
    /// <summary>
    /// MPM fuel that burnt out in a step, a few frames later, in <see cref="Poll"/>. The world reads its burns ring
    /// only while someone listens (see <see cref="XpbdWorld.CombustionEvents"/>). Scene thread only.
    /// </summary>
    public event Action<CombustionEvent[]>? CombustionEvents
    {
        add
        {
            var first = _combustion == null;
            _combustion += value;
            if (first && _combustion != null)
                Enqueue(world => world.CombustionEvents = events => _results.Enqueue(() => _combustion?.Invoke(events)));
        }
        remove
        {
            _combustion -= value;
            if (_combustion == null) Enqueue(world => world.CombustionEvents = null);
        }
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
        _positions!.Publish(Math.Max(1, world.ParticleCount));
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
