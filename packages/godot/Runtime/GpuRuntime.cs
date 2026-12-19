using System;
using System.Collections.Generic;
using System.Linq;
using Godot;

namespace Salina.GodotRuntime;

/// <summary>A compiled compute program: shader, pipeline and the descriptor sets it uses.</summary>
public sealed class GpuProgram
{
    internal GpuProgram(ProgramSpec spec, Rid shader, Rid pipeline)
    {
        Spec = spec;
        Shader = shader;
        Pipeline = pipeline;
        Groups = spec.Bindings.Select(b => b.Group).Distinct().Order().ToArray();
    }

    public ProgramSpec Spec { get; }
    public string Name => Spec.Name;
    internal Rid Shader { get; }
    internal Rid Pipeline { get; }
    internal uint[] Groups { get; }

    /// <summary>Workgroups covering <paramref name="items"/> invocations, at least one.</summary>
    public uint WorkgroupsFor(int items) => (uint)Math.Max(1, (items + Spec.WorkgroupSize - 1) / Spec.WorkgroupSize);
}

/// <summary>
/// Buffers bound in place of the manifest's own for the named bindings, such as one state_raw per
/// Jacobi iteration. Create one per variant and reuse it: uniform sets are cached by its identity.
/// </summary>
public sealed class Bindings
{
    private readonly Dictionary<string, Rid> _ids;

    public Bindings(params (string Name, Rid Id)[] ids) => _ids = ids.ToDictionary(x => x.Name, x => x.Id);

    internal bool TryGet(string name, out Rid id) => _ids.TryGetValue(name, out id);
}

/// <summary>
/// Device resources of the physics on Godot's main RenderingDevice. Manifest buffers are created on
/// first use at their artifact capacity, programs on first use. Use it only on the render thread.
/// </summary>
public sealed class GpuRuntime : IDisposable
{
    private readonly string _assets;
    private readonly List<Rid> _owned = new();
    private readonly Dictionary<string, Rid> _buffers = new();
    private readonly Dictionary<string, GpuProgram> _programs = new();
    private readonly Dictionary<(GpuProgram Program, uint Group, Bindings? Bindings), Rid> _sets = new();
    private bool _disposed;

    public GpuRuntime(string assets = "res://generated")
    {
        _assets = assets;
        Manifest = GpuManifest.Load(assets);
        Device = RenderingServer.GetRenderingDevice()
            ?? throw new InvalidOperationException("Salina requires a RenderingDevice. Run Godot with the Vulkan renderer.");
    }

    public RenderingDevice Device { get; }
    public GpuManifest Manifest { get; }
    /// <summary>Directory with physics.json and the SPIR-V files.</summary>
    public string Assets => _assets;

    /// <summary>The manifest buffer <paramref name="name"/>, zero-filled on first use.</summary>
    public Rid Buffer(string name)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_buffers.TryGetValue(name, out var id)) return id;
        var spec = Manifest.Buffer(name);
        id = CreateStorageBuffer(spec.Size, name);
        _buffers.Add(name, id);
        return id;
    }

    public bool HasBuffer(string name) => _buffers.ContainsKey(name);

    public Rid CreateStorageBuffer(uint size, string label, ReadOnlySpan<byte> data = default) =>
        Own(Device.StorageBufferCreate(size, data.IsEmpty ? (ReadOnlySpan<byte>)new byte[size] : data, 0), label);

    public Rid CreateUniformBuffer(uint size, string label, ReadOnlySpan<byte> data = default) =>
        Own(Device.UniformBufferCreate(size, data.IsEmpty ? (ReadOnlySpan<byte>)new byte[size] : data), label);

    public GpuProgram Program(string name)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_programs.TryGetValue(name, out var program)) return program;
        var spec = Manifest.Program(name);
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, GpuManifest.ReadAsset($"{_assets}/{name}.spv"));
        var shader = Own(Device.ShaderCreateFromSpirV(spirv, name), $"{name} shader");
        program = new GpuProgram(spec, shader, Own(Device.ComputePipelineCreate(shader), $"{name} pipeline"));
        _programs.Add(name, program);
        return program;
    }

    /// <summary>The uniform set of one descriptor set of <paramref name="program"/>, created once per bindings variant.</summary>
    internal Rid UniformSet(GpuProgram program, uint group, Bindings? bindings)
    {
        if (_sets.TryGetValue((program, group, bindings), out var set)) return set;
        var uniforms = new Godot.Collections.Array<RDUniform>();
        try
        {
            foreach (var binding in program.Spec.Bindings.Where(b => b.Group == group))
            {
                var uniform = new RDUniform
                {
                    UniformType = binding.IsUniform
                        ? RenderingDevice.UniformType.UniformBuffer
                        : RenderingDevice.UniformType.StorageBuffer,
                    Binding = binding.Binding,
                };
                uniforms.Add(uniform);
                uniform.AddId(bindings != null && bindings.TryGet(binding.Name, out var id) ? id : Buffer(binding.Name));
            }
            set = Own(Device.UniformSetCreate(uniforms, program.Shader, group), $"{program.Name} set {group}");
        }
        finally
        {
            foreach (var uniform in uniforms) uniform.Dispose();
        }
        _sets.Add((program, group, bindings), set);
        return set;
    }

    /// <summary>Frees <paramref name="id"/> with the runtime. For resources made directly on <see cref="Device"/>.</summary>
    public Rid Own(Rid id, string label)
    {
        if (!id.IsValid) throw new InvalidOperationException($"Could not create {label}.");
        _owned.Add(id);
        return id;
    }

    /// <summary>Frees an owned resource before the runtime goes, e.g. a texture outgrown by its contents.</summary>
    public void Release(Rid id)
    {
        if (_disposed || !_owned.Remove(id)) return;
        Device.FreeRid(id);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        // A uniform set is always created after its buffers and shader, so reverse creation order
        // frees every set before the resources it references.
        for (var i = _owned.Count - 1; i >= 0; i--)
            Device.FreeRid(_owned[i]);
        _owned.Clear();
    }
}
