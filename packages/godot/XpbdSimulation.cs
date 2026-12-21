using System;
using System.Threading;
using Godot;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;
using Vector4 = System.Numerics.Vector4;

namespace Salina.GodotRuntime;

/// <summary>
/// Main-thread handle to one <see cref="XpbdWorld"/> holding a single body (all particles and constraints given,
/// one objectId). Commands run in order on Godot's render thread.
/// </summary>
public sealed class XpbdSimulation : IDisposable
{
    private XpbdWorld? _world;
    private RecordTexture? _positions;
    private int _objectId;
    private readonly int _count;
    private readonly float _timeStep;
    private Exception? _failure;
    private volatile bool _disposed;
    private long _step;
    private long _minimumStep;
    private long _displayed;
    private sealed record Snapshot(long Step, Particle[] Particles);
    private Snapshot? _latest;

    public XpbdSimulation(Particle[] particles, Constraint[] links, Vector4 bounds, Vector2 gravity,
        float timeStep, int substeps, int iterations, string assets = GpuRuntime.DefaultAssets, Texture2Drd? positions = null,
        Collider[]? colliders = null)
    {
        if (particles.Length == 0 || substeps < 1 || iterations < 1 || !float.IsFinite(timeStep) || timeStep <= 0)
            throw new ArgumentException("Expected particles and positive solver step settings.");
        if (Array.Exists(particles, p => !(p.Mass > 0)))
            throw new ArgumentException("Every particle needs a positive mass.", nameof(particles));
        if (colliders?.Length > SimulationCodec.Lengths.Colliders)
            throw new ArgumentOutOfRangeException(nameof(colliders), $"Maximum {SimulationCodec.Lengths.Colliders} colliders.");
        _count = particles.Length;
        _timeStep = timeStep;
        var initial = (Particle[])particles.Clone();
        var constraints = (Constraint[])links.Clone();
        var obstacles = colliders == null ? Array.Empty<Collider>() : (Collider[])colliders.Clone();
        Enqueue(() =>
        {
            _world = new XpbdWorld(default, assets);
            _world.Simulation = CreateSimulation(bounds, gravity, substeps, iterations, _world.Runtime.Manifest.Solver, obstacles);
            _objectId = _world.SpawnMeshObject(initial, constraints)?.ObjectId
                ?? throw new InvalidOperationException("Could not spawn the particles.");
            _world.Recorder.Flush();
            if (positions == null) return;
            _positions = RecordTexture.Positions(_world.Runtime, positions);
            _positions.Publish(_count);
        });
    }

    private void Enqueue(Action command)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (Volatile.Read(ref _failure) is { } error)
            throw new InvalidOperationException("Salina GPU command failed.", error);
        RenderingServer.CallOnRenderThread(Callable.From(() =>
        {
            if (_disposed || _failure != null) return;
            try { command(); }
            catch (Exception ex)
            {
                Volatile.Write(ref _failure, ex);
                GD.PushError(ex.ToString());
            }
        }));
    }

    public long Step(int steps = 1, bool readback = true)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(steps, 1);
        var step = ++_step;
        Enqueue(() =>
        {
            for (var i = 0; i < steps; i++) _world!.Step(_timeStep);
            _positions?.Publish(_count);
            if (!readback) return;
            _world!.ReadParticles(particles =>
            {
                if (!_disposed) Interlocked.Exchange(ref _latest, new Snapshot(step, particles));
            });
        });
        return step;
    }

    // Poll on the scene thread. Never wait for the GPU or mutate a node from a render callback.
    public bool TryReadParticles(Span<Particle> particles, long minimumStep = 0)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (Volatile.Read(ref _failure) is { } error)
            throw new InvalidOperationException("Salina GPU command failed.", error);
        if (particles.Length != _count) throw new ArgumentException("Particle count differs.");
        var result = Interlocked.Exchange(ref _latest, null);
        if (result == null || result.Step < Math.Max(_minimumStep, minimumStep) || result.Step <= _displayed) return false;
        result.Particles.CopyTo(particles);
        _displayed = result.Step;
        return true;
    }

    public void ReplaceParticles(Particle[] particles)
    {
        if (particles.Length != _count) throw new ArgumentException("Particle count differs.");
        var copy = (Particle[])particles.Clone();
        _minimumStep = _step + 1;
        Enqueue(() =>
        {
            // The records keep the body's objectId and collision group from the spawn.
            foreach (ref var p in copy.AsSpan()) p.ObjectId = p.CollisionGroupId = (byte)_objectId;
            _world!.ReplaceParticles(0, copy);
            _world.Recorder.Flush();
            _positions?.Publish(_count);
        });
    }

    public void Pin(int index, Vector2? target) => Enqueue(() => _world!.PinParticle(index, target));
    public void Push(int index, float forceX) => Enqueue(() => _world!.AddForce(index, new Vector2(forceX, 0)));

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        RenderingServer.CallOnRenderThread(Callable.From(() =>
        {
            _positions?.Dispose();
            _world?.Dispose();
        }));
    }

    /// <summary>A world with gravity over the bounds, default solid materials and the artifact's solver settings.</summary>
    private static Simulation CreateSimulation(Vector4 bounds, Vector2 gravity, int substeps, int iterations,
        SolverSettings solver, Collider[] colliders)
    {
        var simulation = new Simulation
        {
            Absorbers = new GameObject[SimulationCodec.Lengths.Absorbers],
            Heaters = new GameObject[SimulationCodec.Lengths.Heaters],
            Forces = new GameObject[SimulationCodec.Lengths.Forces],
            Colliders = new Collider[SimulationCodec.Lengths.Colliders],
            ColliderCount = (uint)colliders.Length,
            Transfers = new Transfer[SimulationCodec.Lengths.Transfers],
            Materials = new MpmMaterial[SimulationCodec.Lengths.Materials],
            XpbdMaterials = new XpbdMaterial[SimulationCodec.Lengths.XpbdMaterials],
            Params = new SimulationParams
            {
                WorldBounds = bounds,
                JacobiRelaxation = solver.JacobiRelaxation,
                ChebyshevRho = solver.ChebyshevRho,
                ChebyshevDelay = solver.ChebyshevDelay,
                Substeps = (uint)substeps,
                ConstraintIterations = (uint)iterations,
                CollisionIterations = Math.Max(1u, solver.CollisionIterations),
                ContactFriction = solver.ContactFriction,
                EnableDistanceConstraints = 1,
                EnableAreaConstraints = 1,
                GlobalDamping = 0.999f,
            },
        };
        colliders.CopyTo(simulation.Colliders, 0);
        simulation.Forces[0] = new GameObject
        {
            Tag = GameObjectTag.Force,
            Force = new Force
            {
                Enabled = true,
                AffectXpbd = true,
                Field = ForceField.Gravity,
                Force_ = gravity,
                Shape = SdfShape.Box,
                Pos = new Vector2((bounds.X + bounds.Z) / 2, (bounds.Y + bounds.W) / 2),
                Size = new Vector4((bounds.Z - bounds.X) / 2, (bounds.W - bounds.Y) / 2, 0, 0),
            },
        };
        Array.Fill(simulation.XpbdMaterials, new XpbdMaterial { ComplianceScale = 1, Friction = 0.5f });
        return simulation;
    }
}
