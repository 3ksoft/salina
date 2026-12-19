using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using Godot;
using Salina.Gpu;
using FileAccess = Godot.FileAccess;
using Vector2 = System.Numerics.Vector2;
using Vector4 = System.Numerics.Vector4;

namespace Salina.GodotRuntime;

public readonly record struct DistanceLink(int A, int B, float RestLength, float Compliance = 0, bool IsRope = true);

/// <summary>Local RenderingDevice host for the Salina XPBD distance solver.</summary>
public sealed class XpbdSimulation : IDisposable
{
    private sealed record BufferSpec(string Name, int Stride, int Count);
    private sealed record Binding(string Name, uint Group, [property: JsonPropertyName("binding")] int BindingIndex);
    private sealed record ProgramSpec(string Name, int WorkgroupSize, Binding[] Bindings);
    private sealed record Manifest(BufferSpec[] Buffers, ProgramSpec[] Programs);
    private sealed record Dispatch(Rid Pipeline, (uint Index, Rid Set)[] Sets, uint Groups);

    private readonly RenderingDevice _device;
    private readonly List<Rid> _owned = new();
    private readonly Dictionary<string, Rid> _buffers = new();
    private readonly Dispatch _forces;
    private readonly Dispatch _integrate;
    private readonly Dispatch? _countRefs;
    private readonly Dispatch[] _solve;
    private readonly int _particleCount;
    private readonly int _substeps;
    private readonly int _iterations;
    private readonly byte[] _particleUpload;
    private readonly byte[] _singleParticle = new byte[ParticleCodec.Stride];
    private bool _disposed;

    public XpbdSimulation(ReadOnlySpan<Particle> particles, ReadOnlySpan<DistanceLink> links,
        Vector4 bounds, Vector2 gravity, float timeStep, int substeps, int iterations,
        string assets = "res://generated")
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

        var colors = ColorLinks(links, particles.Length);
        _device = RenderingServer.CreateLocalRenderingDevice()
            ?? throw new InvalidOperationException("Salina requires a local RenderingDevice. Run Godot with the Vulkan renderer.");
        try
        {
            foreach (var spec in manifest.Buffers)
            {
                if (spec.Name == "state_raw") continue; // Bound separately for each solver color.
                var size = checked(spec.Stride * spec.Count);
                _buffers.Add(spec.Name, CreateBuffer(new byte[size], spec.Name));
            }

            var dt = timeStep / substeps;
            UploadSimulation(bounds, gravity, dt);
            ReplaceParticles(particles);
            UploadLinks(links, colors);

            var state = CreateState(bounds, dt, 0, 0, colors.Count > 0 ? colors[0].Count : 0);
            _forces = CreateDispatch(manifest, assets, "applyZonesXpbd", particles.Length, state);
            _integrate = CreateDispatch(manifest, assets, "integrate", particles.Length, state);
            _solve = new Dispatch[colors.Count];
            if (links.Length > 0)
            {
                _countRefs = CreateDispatch(manifest, assets, "countConstraintRefs", links.Length, state);
                var solver = manifest.Programs.Single(p => p.Name == "solveConstraints");
                var (shader, pipeline) = CreatePipeline(assets, solver);
                var offset = 0;
                for (var color = 0; color < colors.Count; color++)
                {
                    var count = colors[color].Count;
                    var colorState = color == 0 ? state : CreateState(bounds, dt, color, offset, count);
                    _solve[color] = BindProgram(solver, shader, pipeline, count, colorState);
                    offset += count;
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
                Run(list, _countRefs);
            for (var iteration = 0; iteration < _iterations; iteration++)
                foreach (var color in _solve)
                    Run(list, color);
            _device.ComputeListEnd();
        }

        _device.Submit();
        _device.Sync();
    }

    public void ReadParticles(Span<Particle> particles)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length != _particleCount) throw new ArgumentException("Particle count differs.");
        var bytes = _device.BufferGetData(_buffers["particles"], 0, (uint)_particleUpload.Length);
        for (var i = 0; i < particles.Length; i++)
            particles[i] = ParticleCodec.Read(bytes.AsSpan(i * ParticleCodec.Stride));
    }

    public void ReplaceParticles(ReadOnlySpan<Particle> particles)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length != _particleCount) throw new ArgumentException("Particle count differs.");
        for (var i = 0; i < particles.Length; i++)
            ParticleCodec.Write(_particleUpload.AsSpan(i * ParticleCodec.Stride), particles[i]);
        Upload("particles", _particleUpload);
    }

    public void SetParticle(int index, Particle particle)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, _particleCount);
        ParticleCodec.Write(_singleParticle, particle);
        Upload("particles", _singleParticle, (uint)(index * ParticleCodec.Stride));
    }

    private void UploadSimulation(Vector4 bounds, Vector2 gravity, float dt)
    {
        var simulation = new Simulation
        {
            Absorbers = new GameObject[SimulationCodec.Lengths.Absorbers],
            Heaters = new GameObject[SimulationCodec.Lengths.Heaters],
            Forces = new GameObject[SimulationCodec.Lengths.Forces],
            Colliders = new Collider[SimulationCodec.Lengths.Colliders],
            Transfers = new Transfer[SimulationCodec.Lengths.Transfers],
            Materials = new MpmMaterial[SimulationCodec.Lengths.Materials],
            XpbdMaterials = new XpbdMaterial[SimulationCodec.Lengths.XpbdMaterials],
            XpbdParticles = (uint)_particleCount,
            Params = new SimulationParams
            {
                WorldBounds = bounds,
                Substeps = (uint)_substeps,
                ConstraintIterations = (uint)_iterations,
                EnableDistanceConstraints = 1,
                GlobalDamping = 0.999f,
                Dt = dt,
            },
        };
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

    private void UploadLinks(ReadOnlySpan<DistanceLink> links, List<List<int>> colors)
    {
        if (links.IsEmpty) return;
        var constraints = new byte[links.Length * ConstraintCodec.Stride];
        var order = new byte[links.Length * sizeof(uint)];
        var offset = 0;
        for (var color = 0; color < colors.Count; color++)
        {
            foreach (var index in colors[color])
            {
                var link = links[index];
                var constraint = new Constraint
                {
                    Tag = ConstraintTag.DistanceConstraint,
                    DistanceConstraint = new DistanceConstraint
                    {
                        IdxA = (uint)link.A, IdxB = (uint)link.B, Color = (uint)color,
                        RestValue = link.RestLength, OriginalRest = link.RestLength,
                        Compliance = link.Compliance, IsRope = link.IsRope,
                    },
                };
                ConstraintCodec.Write(constraints.AsSpan(index * ConstraintCodec.Stride), constraint);
                BinaryPrimitives.WriteUInt32LittleEndian(order.AsSpan(offset), (uint)index);
                offset += sizeof(uint);
            }
        }
        Upload("constraints", constraints);
        Upload("constraint_order", order);
    }

    private static List<List<int>> ColorLinks(ReadOnlySpan<DistanceLink> links, int particleCount)
    {
        var used = Enumerable.Range(0, particleCount).Select(_ => new HashSet<int>()).ToArray();
        var colors = new List<List<int>>();
        for (var i = 0; i < links.Length; i++)
        {
            var link = links[i];
            if (link.A < 0 || link.A >= particleCount || link.B < 0 || link.B >= particleCount || link.A == link.B)
                throw new ArgumentException($"Link {i} has invalid endpoints.", nameof(links));
            var color = 0;
            while (used[link.A].Contains(color) || used[link.B].Contains(color)) color++;
            if (color == colors.Count) colors.Add(new List<int>());
            colors[color].Add(i);
            used[link.A].Add(color);
            used[link.B].Add(color);
        }
        return colors;
    }

    private Rid CreateState(Vector4 bounds, float dt, int phase, int offset, int count)
    {
        var bytes = new byte[SimulationStateCodec.Size];
        SimulationStateCodec.Write(bytes, new SimulationState
        {
            Dt = dt, WorldBounds = bounds, Phase = (uint)phase,
            ConstraintOffset = (uint)offset, ConstraintCount = (uint)count,
        });
        return CreateBuffer(bytes, $"state_raw[{phase}]");
    }

    private Dispatch CreateDispatch(Manifest manifest, string assets, string name, int count, Rid state)
    {
        var program = manifest.Programs.Single(p => p.Name == name);
        var (shader, pipeline) = CreatePipeline(assets, program);
        return BindProgram(program, shader, pipeline, count, state);
    }

    private (Rid Shader, Rid Pipeline) CreatePipeline(string assets, ProgramSpec program)
    {
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, ReadAsset($"{assets}/{program.Name}.spv"));
        var shader = Own(_device.ShaderCreateFromSpirV(spirv, program.Name), $"{program.Name} shader");
        return (shader, Own(_device.ComputePipelineCreate(shader), $"{program.Name} pipeline"));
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
                        UniformType = RenderingDevice.UniformType.StorageBuffer,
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
        for (var i = _owned.Count - 1; i >= 0; i--)
            _device.FreeRid(_owned[i]);
        _device.Free();
    }
}
