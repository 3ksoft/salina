using System;
using System.Buffers.Binary;
using System.Threading;
using Godot;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;
using Vector4 = System.Numerics.Vector4;

namespace Salina.GodotRuntime;

/// <summary>Main-thread handle. Commands run in order on Godot's render thread.</summary>
public sealed class XpbdSimulation : IDisposable
{
    private XpbdGpu? _gpu;
    private readonly int _count;
    private Exception? _failure;
    private volatile bool _disposed;
    private long _step;
    private long _minimumStep;
    private long _displayed;
    private sealed record Snapshot(long Step, byte[] Bytes);
    private Snapshot? _latest;

    public XpbdSimulation(Particle[] particles, Constraint[] links, Vector4 bounds, Vector2 gravity,
        float timeStep, int substeps, int iterations, string assets = "res://generated", Texture2Drd? positions = null,
        Collider[]? colliders = null)
    {
        _count = particles.Length;
        var initial = (Particle[])particles.Clone();
        var constraints = (Constraint[])links.Clone();
        if (colliders?.Length > SimulationCodec.Lengths.Colliders)
            throw new ArgumentOutOfRangeException(nameof(colliders), $"Maximum {SimulationCodec.Lengths.Colliders} colliders.");
        var obstacles = colliders == null ? Array.Empty<Collider>() : (Collider[])colliders.Clone();
        Enqueue(() =>
        {
            _gpu = new XpbdGpu(initial, constraints, bounds, gravity, timeStep, substeps, iterations, assets, obstacles);
            if (positions != null) _gpu.BindPositions(positions);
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
            for (var i = 0; i < steps; i++) _gpu!.Step();
            _gpu!.PublishPositions();
            if (!readback) return;
            _gpu!.ReadAsync(bytes =>
            {
                if (!_disposed) Interlocked.Exchange(ref _latest, new Snapshot(step, bytes));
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
        for (var i = 0; i < particles.Length; i++)
            particles[i] = ParticleCodec.Read(result.Bytes.AsSpan(i * ParticleCodec.Stride));
        _displayed = result.Step;
        return true;
    }

    public void ReplaceParticles(Particle[] particles)
    {
        var copy = (Particle[])particles.Clone();
        _minimumStep = _step + 1;
        Enqueue(() => _gpu!.ReplaceParticles(copy));
    }

    public void Pin(int index, Vector2? target) => Enqueue(() => _gpu!.Pin(index, target));
    public void Push(int index, float forceX) => Enqueue(() => _gpu!.Push(index, forceX));

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        RenderingServer.CallOnRenderThread(Callable.From(() => _gpu?.Dispose()));
    }
}

/// <summary>Fixed XPBD world on <see cref="GpuRuntime"/>. Render thread only. The device belongs to Godot.</summary>
internal sealed class XpbdGpu : IDisposable
{
    private readonly GpuRuntime _runtime;
    private readonly CommandRecorder _recorder;
    private readonly Bindings[] _phases;
    private readonly int _particleCount;
    private readonly int _constraintCount;
    private readonly int _activeConstraints;
    private readonly int _substeps;
    private readonly int _iterations;
    private readonly uint _collisionIterations;
    private readonly byte[] _particleUpload;
    private readonly byte[] _pin = new byte[ParticleCodec.Stride];
    private Texture2Drd? _positions;
    private (Rid Pipeline, Rid Set, uint Groups)? _publish;
    private readonly byte[] _positionLayout = new byte[16];
    private bool _disposed;

    public XpbdGpu(ReadOnlySpan<Particle> particles, ReadOnlySpan<Constraint> links,
        Vector4 bounds, Vector2 gravity, float timeStep, int substeps, int iterations,
        string assets, Collider[] colliders)
    {
        if (particles.IsEmpty || substeps < 1 || iterations < 1 || !float.IsFinite(timeStep) || timeStep <= 0)
            throw new ArgumentException("Expected particles and positive solver step settings.");

        _runtime = new GpuRuntime(assets);
        try
        {
            var manifest = _runtime.Manifest;
            manifest.CheckLayout("particles", ParticleCodec.Stride, particles.Length);
            manifest.CheckLayout("constraints", ConstraintCodec.Stride, links.Length);
            manifest.CheckLayout("constraint_order", sizeof(uint), links.Length);
            manifest.CheckLayout("state_raw", SimulationStateCodec.Stride);
            manifest.CheckLayout("simulation", SimulationCodec.Stride);
            manifest.CheckLayout("xpbd_acc", XpbdAccumulatorsCodec.Stride);
            manifest.CheckLayout("structural_degree", StructuralDegreesCodec.Stride);

            _recorder = new CommandRecorder(_runtime);
            _particleCount = particles.Length;
            _constraintCount = links.Length;
            _substeps = substeps;
            _iterations = iterations;
            _particleUpload = new byte[particles.Length * ParticleCodec.Stride];
            if (colliders.Length > 0)
            {
                _collisionIterations = manifest.Solver.CollisionIterations;
                if (_collisionIterations == 0) throw new InvalidOperationException("Run bun run build:godot for collider support.");
            }

            // Pipelines up front, so the first steps do not stall on shader compilation.
            foreach (var program in new[] { "applyZonesXpbd", "integrate", "countConstraintRefs", "solveConstraints",
                         "applyJacobi", "solveColliders" })
                _runtime.Program(program);

            var dt = timeStep / substeps;
            UploadSimulation(bounds, gravity, dt, manifest.Solver, colliders);
            ReplaceParticles(particles);
            _activeConstraints = UploadConstraints(links, particles);

            // Each Jacobi iteration reads its Chebyshev phase from its own state_raw. Phase 0 also serves
            // the passes outside the solver.
            _phases = new Bindings[Math.Min(iterations, manifest.Solver.MaxIterations)];
            for (var k = 0; k < _phases.Length; k++)
                _phases[k] = new Bindings(("state_raw", CreateState(bounds, dt, k, _activeConstraints)));
            _recorder.Flush();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Step()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var state = _phases[0];
        for (var substep = 0; substep < _substeps; substep++)
        {
            if (_activeConstraints > 0)
            {
                // As in Physics.ts, degree and XPBD lambda are recomputed every substep.
                _recorder.Clear("xpbd_acc", XpbdAccumulatorsCodec.Offsets.Deltas, (uint)(_particleCount * AtomicVec2iCodec.Stride));
                _recorder.Clear("structural_degree", StructuralDegreesCodec.Offsets.Values, (uint)(_particleCount * sizeof(uint)));
            }
            _recorder.Dispatch("applyZonesXpbd", _particleCount, state);
            _recorder.Dispatch("integrate", _particleCount, state);
            if (_activeConstraints > 0)
            {
                _recorder.Dispatch("countConstraintRefs", _constraintCount, state);
                for (var i = 0; i < _iterations; i++)
                {
                    var phase = _phases[Math.Min(i, _phases.Length - 1)];
                    _recorder.Dispatch("solveConstraints", _activeConstraints, phase);
                    _recorder.Dispatch("applyJacobi", _particleCount, phase);
                }
            }
            for (var i = 0; i < _collisionIterations; i++) _recorder.Dispatch("solveColliders", _particleCount, state);
        }
        _recorder.Flush();
    }

    // CanvasItem shaders can sample textures, while the solver uses a storage buffer.
    public void BindPositions(Texture2Drd positions)
    {
        var device = _runtime.Device;
        var width = Math.Min(1024, _particleCount);
        using var format = new RDTextureFormat
        {
            Width = (uint)width, Height = (uint)((_particleCount + width - 1) / width),
            Format = RenderingDevice.DataFormat.R32G32Sfloat,
            UsageBits = RenderingDevice.TextureUsageBits.StorageBit | RenderingDevice.TextureUsageBits.SamplingBit,
        };
        using var view = new RDTextureView();
        var texture = _runtime.Own(device.TextureCreate(format, view), "XPBD positions");
        // positions.comp is not an artifact program: it writes an image and takes push constants.
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, GpuManifest.ReadAsset($"{_runtime.Assets}/positions.spv"));
        var shader = _runtime.Own(device.ShaderCreateFromSpirV(spirv, "positions"), "positions shader");
        var pipeline = _runtime.Own(device.ComputePipelineCreate(shader), "positions pipeline");
        using var source = new RDUniform { UniformType = RenderingDevice.UniformType.StorageBuffer, Binding = 0 };
        using var target = new RDUniform { UniformType = RenderingDevice.UniformType.Image, Binding = 1 };
        source.AddId(_runtime.Buffer("particles"));
        target.AddId(texture);
        var set = _runtime.Own(device.UniformSetCreate([source, target], shader, 0), "position bindings");
        _publish = (pipeline, set, (uint)((_particleCount + 63) / 64));
        Buffer.BlockCopy(new[] { _particleCount, ParticleCodec.Stride / 4, ParticleCodec.Offsets.Pos / 4, width },
            0, _positionLayout, 0, _positionLayout.Length);
        _positions = positions;
        positions.TextureRdRid = texture;
        PublishPositions();
    }

    public void PublishPositions()
    {
        if (_publish is not { } pass) return;
        _recorder.Flush();
        var device = _runtime.Device;
        var list = device.ComputeListBegin();
        device.ComputeListBindComputePipeline(list, pass.Pipeline);
        device.ComputeListBindUniformSet(list, pass.Set, 0);
        device.ComputeListSetPushConstant(list, _positionLayout, (uint)_positionLayout.Length);
        device.ComputeListDispatch(list, pass.Groups, 1, 1);
        device.ComputeListEnd();
    }

    public void ReadAsync(Action<byte[]> receive)
    {
        _recorder.Flush();
        CommandRecorder.Check(_runtime.Device.BufferGetDataAsync(_runtime.Buffer("particles"), Callable.From(receive),
            0, (uint)_particleUpload.Length), "queue particle readback");
    }

    public void ReplaceParticles(ReadOnlySpan<Particle> particles)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length != _particleCount) throw new ArgumentException("Particle count differs.");
        for (var i = 0; i < particles.Length; i++)
            ParticleCodec.Write(_particleUpload.AsSpan(i * ParticleCodec.Stride), particles[i]);
        _recorder.Update("particles", 0, _particleUpload);
        PublishPositions();
    }

    public void Pin(int index, Vector2? target)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, _particleCount);
        var offset = (uint)(index * ParticleCodec.Stride);
        if (target is Vector2 point)
        {
            ParticleCodec.WritePos(_pin, point);
            ParticleCodec.WritePrevPos(_pin, point);
            _recorder.Update("particles", offset + ParticleCodec.Offsets.Pos, _pin.AsSpan(ParticleCodec.Offsets.Pos, 8));
            _recorder.Update("particles", offset + ParticleCodec.Offsets.PrevPos, _pin.AsSpan(ParticleCodec.Offsets.PrevPos, 8));
        }
        _recorder.Update("particles", offset + ParticleCodec.Offsets.IsStatic, BitConverter.GetBytes(target.HasValue ? 1u : 0u));
    }

    // integrate consumes and clears the force accumulator on the first substep.
    public void Push(int index, float forceX)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, _particleCount);
        const float scale = 1048576f; // MPM_FP_SCALE in constants.wgsl
        _recorder.Update("xpbd_acc",
            (uint)(XpbdAccumulatorsCodec.Offsets.Forces + index * AtomicVec2iCodec.Stride + AtomicVec2iCodec.Offsets.X),
            BitConverter.GetBytes(checked((int)(forceX * scale))));
    }

    private void UploadSimulation(Vector4 bounds, Vector2 gravity, float dt, SolverSettings solver, Collider[] colliders)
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
            XpbdParticles = (uint)_particleCount,
            Params = new SimulationParams
            {
                WorldBounds = bounds,
                JacobiRelaxation = solver.JacobiRelaxation,
                ChebyshevRho = solver.ChebyshevRho,
                ChebyshevDelay = solver.ChebyshevDelay,
                Substeps = (uint)_substeps,
                ConstraintIterations = (uint)_iterations,
                CollisionIterations = solver.CollisionIterations,
                ContactFriction = solver.ContactFriction,
                EnableDistanceConstraints = 1,
                EnableAreaConstraints = 1,
                GlobalDamping = 0.999f,
                Dt = dt,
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
                Size = new Vector4((bounds.Z - bounds.X) / 2, (bounds.W - bounds.Y) / 2, 0, 0)
            },
        };
        Array.Fill(simulation.XpbdMaterials, new XpbdMaterial { ComplianceScale = 1, Friction = 0.5f });
        var bytes = new byte[SimulationCodec.Size];
        SimulationCodec.Write(bytes, simulation);
        _recorder.Update("simulation", 0, bytes);
    }

    private int UploadConstraints(ReadOnlySpan<Constraint> links, ReadOnlySpan<Particle> particles)
    {
        if (links.IsEmpty) return 0;
        var constraints = new byte[links.Length * ConstraintCodec.Stride];
        var order = new byte[links.Length * sizeof(uint)];
        var active = 0;
        for (var i = 0; i < links.Length; i++)
        {
            ref readonly var link = ref links[i];
            uint a, b;
            uint? c = null;
            switch (link.Tag)
            {
                case ConstraintTag.DistanceConstraint:
                    a = link.DistanceConstraint.IdxA;
                    b = link.DistanceConstraint.IdxB;
                    break;
                case ConstraintTag.AreaConstraint:
                    a = link.AreaConstraint.IdxA;
                    b = link.AreaConstraint.IdxB;
                    c = link.AreaConstraint.IdxC;
                    break;
                default:
                    throw new ArgumentException($"Unsupported constraint {link.Tag}.", nameof(links));
            }
            if (a >= particles.Length || b >= particles.Length || a == b ||
                (c.HasValue && (c >= particles.Length || c == a || c == b)))
                throw new ArgumentException($"Constraint {i} has invalid endpoints.", nameof(links));
            ConstraintCodec.Write(constraints.AsSpan(i * ConstraintCodec.Stride), link);
            if (particles[(int)a].IsStatic && particles[(int)b].IsStatic &&
                (!c.HasValue || particles[(int)c.Value].IsStatic)) continue;
            BinaryPrimitives.WriteUInt32LittleEndian(order.AsSpan(active * sizeof(uint)), (uint)i);
            active++;
        }
        _recorder.Update("constraints", 0, constraints);
        _recorder.Update("constraint_order", 0, order);
        return active;
    }

    private Rid CreateState(Vector4 bounds, float dt, int phase, int count)
    {
        var bytes = new byte[SimulationStateCodec.Size];
        SimulationStateCodec.Write(bytes, new SimulationState
        {
            Dt = dt, WorldBounds = bounds, Phase = (uint)phase,
            ConstraintCount = (uint)count,
        });
        return _runtime.CreateStorageBuffer((uint)bytes.Length, $"state_raw[{phase}]", bytes);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_positions != null) _positions.TextureRdRid = default;
        _runtime.Dispose();
    }
}
