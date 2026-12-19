using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using Godot;
using Salina.Gpu;
using FileAccess = Godot.FileAccess;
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
            if (positions != null) _gpu.BindPositions(positions, assets);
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

/// <summary>All device resources belong to the render thread. The device belongs to Godot.</summary>
internal sealed class XpbdGpu : IDisposable
{
    private sealed record BufferSpec(string Name, int Stride, int Count);
    private sealed record Binding(string Name, uint Group, [property: JsonPropertyName("binding")] int BindingIndex,
        string Kind = "storage");
    private static readonly HashSet<string> HostPrograms =
        ["applyZonesXpbd", "integrate", "countConstraintRefs", "solveConstraints", "applyJacobi", "solveColliders"];
    private sealed record ProgramSpec(string Name, int WorkgroupSize, Binding[] Bindings);
    private sealed record SolverSettings(float JacobiRelaxation, float ChebyshevRho, uint ChebyshevDelay,
        int MaxIterations, float ContactFriction, uint CollisionIterations);
    private sealed record Manifest(BufferSpec[] Buffers, ProgramSpec[] Programs, SolverSettings Solver);
    private sealed record Dispatch(Rid Pipeline, (uint Index, Rid Set)[] Sets, uint Groups);

    private readonly RenderingDevice _device;
    private readonly List<Rid> _owned = new();
    private readonly Dictionary<string, Rid> _buffers = new();
    private readonly Dispatch _forces;
    private readonly Dispatch _integrate;
    private readonly Dispatch? _colliders;
    private readonly uint _collisionIterations;
    private readonly Dispatch? _countRefs;
    private readonly (Dispatch Solve, Dispatch Apply)[] _passes = [];
    private readonly int _particleCount;
    private readonly int _substeps;
    private readonly int _iterations;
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

        var manifest = JsonSerializer.Deserialize<Manifest>(ReadAsset($"{assets}/physics.json"),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            ?? throw new InvalidOperationException("Missing physics manifest.");
        _particleCount = particles.Length;
        _substeps = substeps;
        _iterations = iterations;
        _particleUpload = new byte[particles.Length * ParticleCodec.Stride];

        CheckLayout(manifest, "particles", ParticleCodec.Stride, particles.Length);
        CheckLayout(manifest, "constraints", ConstraintCodec.Stride, links.Length);
        CheckLayout(manifest, "constraint_order", sizeof(uint), links.Length);
        CheckLayout(manifest, "state_raw", SimulationStateCodec.Stride);
        CheckLayout(manifest, "simulation", SimulationCodec.Stride);
        CheckLayout(manifest, "xpbd_acc", XpbdAccumulatorsCodec.Stride);
        CheckLayout(manifest, "structural_degree", StructuralDegreesCodec.Stride);

        if (manifest.Solver is not { MaxIterations: > 0 })
            throw new InvalidOperationException("Rebuild the Jacobi solver manifest with bun run build:godot.");
        _device = RenderingServer.GetRenderingDevice()
            ?? throw new InvalidOperationException("Salina requires a RenderingDevice. Run Godot with the Vulkan renderer.");
        try
        {
            // The manifest lists buffers of every compiled program, MPM and air included.
            // Allocate only the ones the programs of this host bind.
            var bound = manifest.Programs.Where(p => HostPrograms.Contains(p.Name))
                .SelectMany(p => p.Bindings).Select(b => b.Name).ToHashSet();
            foreach (var spec in manifest.Buffers)
            {
                if (spec.Name == "state_raw" || !bound.Contains(spec.Name)) continue; // state_raw: one per Chebyshev phase.
                var size = checked(spec.Stride * spec.Count);
                _buffers.Add(spec.Name, CreateBuffer(new byte[size], spec.Name));
            }

            var dt = timeStep / substeps;
            UploadSimulation(bounds, gravity, dt, manifest.Solver, colliders);
            ReplaceParticles(particles);
            var active = UploadConstraints(links, particles);

            var state = CreateState(bounds, dt, 0, active);
            _forces = CreateDispatch(manifest, assets, "applyZonesXpbd", particles.Length, state);
            _integrate = CreateDispatch(manifest, assets, "integrate", particles.Length, state);
            if (colliders.Length > 0)
            {
                _collisionIterations = manifest.Solver.CollisionIterations;
                if (_collisionIterations == 0) throw new InvalidOperationException("Run bun run build:godot for collider support.");
                _colliders = CreateDispatch(manifest, assets, "solveColliders", particles.Length, state);
            }
            if (active > 0)
            {
                _countRefs = CreateDispatch(manifest, assets, "countConstraintRefs", links.Length, state);
                var solve = manifest.Programs.Single(p => p.Name == "solveConstraints");
                var apply = manifest.Programs.Single(p => p.Name == "applyJacobi");
                var (solveShader, solvePipeline) = CreatePipeline(assets, solve.Name);
                var (applyShader, applyPipeline) = CreatePipeline(assets, apply.Name);
                _passes = new (Dispatch, Dispatch)[Math.Min(iterations, manifest.Solver.MaxIterations)];
                for (var k = 0; k < _passes.Length; k++)
                {
                    var phase = k == 0 ? state : CreateState(bounds, dt, k, active);
                    _passes[k] = (
                        BindProgram(solve, solveShader, solvePipeline, active, phase),
                        BindProgram(apply, applyShader, applyPipeline, particles.Length, phase));
                }
            }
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
        for (var substep = 0; substep < _substeps; substep++)
        {
            if (_countRefs != null)
            {
                // As in Physics.ts, degree and XPBD lambda are recomputed every substep.
                Check(_device.BufferClear(_buffers["xpbd_acc"], XpbdAccumulatorsCodec.Offsets.Deltas,
                    (uint)(_particleCount * AtomicVec2iCodec.Stride)), "clear XPBD deltas");
                Check(_device.BufferClear(_buffers["structural_degree"], StructuralDegreesCodec.Offsets.Values,
                    (uint)(_particleCount * sizeof(uint))), "clear structural degrees");
            }

            var list = _device.ComputeListBegin();
            Run(list, _forces);
            Run(list, _integrate);
            if (_countRefs != null)
            {
                Run(list, _countRefs);
                for (var i = 0; i < _iterations; i++)
                {
                    var pass = _passes[Math.Min(i, _passes.Length - 1)];
                    Run(list, pass.Solve);
                    Run(list, pass.Apply);
                }
            }
            if (_colliders != null)
                for (var i = 0; i < _collisionIterations; i++) Run(list, _colliders);
            _device.ComputeListEnd();
        }
    }

    // CanvasItem shaders can sample textures, while the solver uses a storage buffer.
    public void BindPositions(Texture2Drd positions, string assets)
    {
        var width = Math.Min(1024, _particleCount);
        using var format = new RDTextureFormat
        {
            Width = (uint)width, Height = (uint)((_particleCount + width - 1) / width),
            Format = RenderingDevice.DataFormat.R32G32Sfloat,
            UsageBits = RenderingDevice.TextureUsageBits.StorageBit | RenderingDevice.TextureUsageBits.SamplingBit,
        };
        using var view = new RDTextureView();
        var texture = Own(_device.TextureCreate(format, view), "XPBD positions");
        var (shader, pipeline) = CreatePipeline(assets, "positions");
        using var source = new RDUniform { UniformType = RenderingDevice.UniformType.StorageBuffer, Binding = 0 };
        using var target = new RDUniform { UniformType = RenderingDevice.UniformType.Image, Binding = 1 };
        source.AddId(_buffers["particles"]);
        target.AddId(texture);
        var set = Own(_device.UniformSetCreate([source, target], shader, 0), "position bindings");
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
        var list = _device.ComputeListBegin();
        _device.ComputeListBindComputePipeline(list, pass.Pipeline);
        _device.ComputeListBindUniformSet(list, pass.Set, 0);
        _device.ComputeListSetPushConstant(list, _positionLayout, (uint)_positionLayout.Length);
        _device.ComputeListDispatch(list, pass.Groups, 1, 1);
        _device.ComputeListEnd();
    }

    public void ReadAsync(Action<byte[]> receive)
    {
        Check(_device.BufferGetDataAsync(_buffers["particles"], Callable.From(receive),
            0, (uint)_particleUpload.Length), "queue particle readback");
    }

    public void ReplaceParticles(ReadOnlySpan<Particle> particles)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length != _particleCount) throw new ArgumentException("Particle count differs.");
        for (var i = 0; i < particles.Length; i++)
            ParticleCodec.Write(_particleUpload.AsSpan(i * ParticleCodec.Stride), particles[i]);
        Upload("particles", _particleUpload);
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
            Check(_device.BufferUpdate(_buffers["particles"], offset + ParticleCodec.Offsets.Pos, 8,
                _pin.AsSpan(ParticleCodec.Offsets.Pos, 8)), "pin position");
            Check(_device.BufferUpdate(_buffers["particles"], offset + ParticleCodec.Offsets.PrevPos, 8,
                _pin.AsSpan(ParticleCodec.Offsets.PrevPos, 8)), "pin previous position");
        }
        Upload("particles", BitConverter.GetBytes(target.HasValue ? 1u : 0u), offset + ParticleCodec.Offsets.IsStatic);
    }

    // integrate consumes and clears the force accumulator on the first substep.
    public void Push(int index, float forceX)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, _particleCount);
        const float scale = 1048576f; // MPM_FP_SCALE in constants.wgsl
        Upload("xpbd_acc", BitConverter.GetBytes(checked((int)(forceX * scale))),
            (uint)(XpbdAccumulatorsCodec.Offsets.Forces + index * AtomicVec2iCodec.Stride + AtomicVec2iCodec.Offsets.X));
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
        Upload("simulation", bytes);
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
        Upload("constraints", constraints);
        Upload("constraint_order", order);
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
        return CreateBuffer(bytes, $"state_raw[{phase}]");
    }

    private Dispatch CreateDispatch(Manifest manifest, string assets, string name, int count, Rid state)
    {
        var program = manifest.Programs.Single(p => p.Name == name);
        var (shader, pipeline) = CreatePipeline(assets, program.Name);
        return BindProgram(program, shader, pipeline, count, state);
    }

    private (Rid Shader, Rid Pipeline) CreatePipeline(string assets, string name)
    {
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, ReadAsset($"{assets}/{name}.spv"));
        var shader = Own(_device.ShaderCreateFromSpirV(spirv, name), $"{name} shader");
        return (shader, Own(_device.ComputePipelineCreate(shader), $"{name} pipeline"));
    }

    private Dispatch BindProgram(ProgramSpec program, Rid shader, Rid pipeline, int count, Rid state)
    {
        var sets = new List<(uint, Rid)>();
        foreach (var group in program.Bindings.GroupBy(binding => binding.Group))
        {
            var uniforms = new Godot.Collections.Array<RDUniform>();
            try
            {
                foreach (var binding in group)
                {
                    var uniform = new RDUniform
                    {
                        UniformType = binding.Kind == "uniform"
                            ? RenderingDevice.UniformType.UniformBuffer
                            : RenderingDevice.UniformType.StorageBuffer,
                        Binding = binding.BindingIndex,
                    };
                    uniforms.Add(uniform);
                    uniform.AddId(binding.Name == "state_raw" ? state : _buffers[binding.Name]);
                }
                var set = Own(_device.UniformSetCreate(uniforms, shader, group.Key),
                    $"{program.Name} set {group.Key}");
                sets.Add((group.Key, set));
            }
            finally
            {
                foreach (var uniform in uniforms) uniform.Dispose();
            }
        }

        var groups = (count + program.WorkgroupSize - 1) / program.WorkgroupSize;
        return new Dispatch(pipeline, sets.ToArray(), (uint)groups);
    }

    private void Run(long list, Dispatch dispatch)
    {
        _device.ComputeListBindComputePipeline(list, dispatch.Pipeline);
        foreach (var (index, set) in dispatch.Sets)
            _device.ComputeListBindUniformSet(list, set, index);
        _device.ComputeListDispatch(list, dispatch.Groups, 1, 1);
        _device.ComputeListAddBarrier(list);
    }

    private static byte[] ReadAsset(string path)
    {
        using var file = FileAccess.Open(path, FileAccess.ModeFlags.Read);
        if (file == null) throw new InvalidOperationException($"Missing {path}. Run bun run build:godot.");
        return file.GetBuffer((long)file.GetLength());
    }

    private static void CheckLayout(Manifest manifest, string name, int stride, int count = 1)
    {
        var spec = manifest.Buffers.Single(b => b.Name == name);
        if (spec.Stride != stride || count > spec.Count)
            throw new InvalidOperationException($"Incompatible size or capacity for {name}.");
    }

    private Rid CreateBuffer(byte[] bytes, string name) =>
        Own(_device.StorageBufferCreate((uint)bytes.Length, bytes), name);

    private void Upload(string name, byte[] bytes, uint offset = 0) =>
        Check(_device.BufferUpdate(_buffers[name], offset, (uint)bytes.Length, bytes), $"upload {name}");

    private Rid Own(Rid id, string label)
    {
        if (!id.IsValid) throw new InvalidOperationException($"Could not create {label}.");
        _owned.Add(id);
        return id;
    }

    private static void Check(Error error, string operation)
    {
        if (error != Error.Ok) throw new InvalidOperationException($"Could not {operation}: {error}.");
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_positions != null) _positions.TextureRdRid = default;
        for (var i = _owned.Count - 1; i >= 0; i--)
            _device.FreeRid(_owned[i]);
    }
}
