using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Godot;
using Salina.Gpu;
using RD = Godot.RenderingDevice;

namespace Salina.GodotRuntime;

/// <summary>Stable texture handles. The render thread replaces their backing textures on resize.</summary>
public sealed class MpmTextures
{
    public Texture2Drd Image { get; } = new();
    public Texture2Drd FluidField { get; } = new();
    public Texture2Drd GasField { get; } = new();
    public Texture2Drd GrainField { get; } = new();
    public Texture2Drd MotionField { get; } = new();
}

/// <summary>Renderer.ts MPM passes on the solver's device. Called only on the render thread.</summary>
internal sealed class MpmRenderer : IDisposable
{
    private sealed record Spec(string Name, BindingSpec[] Bindings);
    private sealed record Pass(Rid Pipeline, (uint Group, Rid Set)[] Sets);
    private readonly RD _rd;
    private readonly GpuRuntime _runtime;
    private readonly MpmTextures _output;
    private readonly Texture2Drd[] _fields;
    private readonly Rid _params, _sampler;
    private readonly byte[] _bytes = new byte[RenderParamsCodec.Size];
    private readonly Dictionary<string, (Spec Spec, Rid Shader)> _programs = new();
    private readonly Dictionary<string, Rid> _pipelines = new();
    private readonly List<Rid> _targets = new();
    private readonly Rid[] _blurBuffers = new Rid[4];
    private readonly Pass[] _blur = new Pass[4];
    private Pass _splat = null!, _gas = null!, _fluid = null!, _grains = null!;
    private Rid _splatBuffer, _imageBuffer;
    private Vector2I _size;
    private static readonly Color[] ClearOne = [new(0, 0, 0, 0)];
    private static readonly Color[] ClearFour = new Color[4];

    public MpmRenderer(GpuRuntime runtime, MpmTextures output)
    {
        _runtime = runtime;
        _rd = runtime.Device;
        _output = output;
        _fields = [output.FluidField, output.GasField, output.GrainField, output.MotionField];
        _params = runtime.CreateUniformBuffer(RenderParamsCodec.Size, "renderParams");
        using var sampler = new RDSamplerState
        {
            MinFilter = RD.SamplerFilter.Linear, MagFilter = RD.SamplerFilter.Linear,
            RepeatU = RD.SamplerRepeatMode.ClampToEdge, RepeatV = RD.SamplerRepeatMode.ClampToEdge,
        };
        _sampler = runtime.Own(_rd.SamplerCreate(sampler), "field sampler");
        var specs = JsonSerializer.Deserialize<Spec[]>(GpuManifest.ReadAsset($"{runtime.Assets}/render.json"),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        foreach (var spec in specs)
        {
            using var code = new RDShaderSpirV();
            var path = $"{runtime.Assets}/{spec.Name}";
            code.SetStageBytecode(RD.ShaderStage.Vertex, GpuManifest.ReadAsset(path + ".vertex.spv"));
            code.SetStageBytecode(RD.ShaderStage.Fragment, GpuManifest.ReadAsset(path + ".fragment.spv"));
            _programs.Add(spec.Name, (spec, runtime.Own(_rd.ShaderCreateFromSpirV(code, spec.Name), spec.Name)));
        }
    }

    private Rid Target(Rid id)
    {
        if (!id.IsValid) throw new InvalidOperationException("Failed to create MPM render target or binding.");
        _targets.Add(id);
        return id;
    }

    private Rid Texture(Vector2I size)
    {
        using var format = new RDTextureFormat
        {
            Width = (uint)size.X, Height = (uint)size.Y, Format = RD.DataFormat.R16G16B16A16Sfloat,
            UsageBits = RD.TextureUsageBits.ColorAttachmentBit | RD.TextureUsageBits.SamplingBit | RD.TextureUsageBits.CanCopyFromBit,
        };
        using var view = new RDTextureView();
        return Target(_rd.TextureCreate(format, view));
    }

    private void Resize(Vector2I size)
    {
        ReleaseTargets();
        var half = new Vector2I(Math.Max(1, size.X / 2), Math.Max(1, size.Y / 2));
        var splats = new Godot.Collections.Array<Rid>();
        for (int i = 0; i < 4; i++) splats.Add(Texture(half));
        _splatBuffer = Target(_rd.FramebufferCreate(splats));
        _splat = Bind("mpmSplat", _splatBuffer);
        string[] names = ["fluidBlur", "gasBlur", "grainBlur", "motionBlur"];
        for (int i = 0; i < 4; i++)
        {
            var field = Texture(half);
            _fields[i].TextureRdRid = field;
            _blurBuffers[i] = Target(_rd.FramebufferCreate([field]));
            _blur[i] = Bind(names[i], _blurBuffers[i], splats[i]);
        }
        var image = Texture(size);
        _output.Image.TextureRdRid = image;
        _imageBuffer = Target(_rd.FramebufferCreate([image]));
        _gas = Bind("gasComposite", _imageBuffer, _output.GasField.TextureRdRid);
        _fluid = Bind("fluidComposite", _imageBuffer, _output.FluidField.TextureRdRid);
        _grains = Bind("mpmParticles", _imageBuffer);
        _size = size;
    }

    private Rid Pipeline(string name, Rid shader, Rid framebuffer)
    {
        if (_pipelines.TryGetValue(name, out var pipeline)) return pipeline;
        bool splat = name == "mpmSplat";
        using var attachment = new RDPipelineColorBlendStateAttachment
        {
            EnableBlend = !name.EndsWith("Blur", StringComparison.Ordinal),
            SrcColorBlendFactor = splat ? RD.BlendFactor.One : RD.BlendFactor.SrcAlpha,
            DstColorBlendFactor = splat ? RD.BlendFactor.One : RD.BlendFactor.OneMinusSrcAlpha,
            SrcAlphaBlendFactor = RD.BlendFactor.One,
            DstAlphaBlendFactor = splat ? RD.BlendFactor.One : RD.BlendFactor.OneMinusSrcAlpha,
        };
        using var blend = new RDPipelineColorBlendState();
        for (int i = 0; i < (splat ? 4 : 1); i++) blend.Attachments.Add(attachment);
        using var raster = new RDPipelineRasterizationState { CullMode = RD.PolygonCullMode.Disabled };
        using var samples = new RDPipelineMultisampleState();
        using var depth = new RDPipelineDepthStencilState();
        pipeline = _runtime.Own(_rd.RenderPipelineCreate(shader, _rd.FramebufferGetFormat(framebuffer), -1,
            RD.RenderPrimitive.Triangles, raster, samples, depth, blend), name);
        _pipelines.Add(name, pipeline);
        return pipeline;
    }

    private Pass Bind(string name, Rid framebuffer, Rid source = default)
    {
        var (spec, shader) = _programs[name];
        var sets = new List<(uint, Rid)>();
        foreach (var group in spec.Bindings.GroupBy(b => b.Group))
        {
            var uniforms = new Godot.Collections.Array<RDUniform>();
            foreach (var binding in group)
            {
                var (type, buffer) = binding.Name switch
                {
                    "renderParams" => (RD.UniformType.UniformBuffer, _params),
                    "mpm_particles" => (RD.UniformType.StorageBuffer, _runtime.Buffer(binding.Name)),
                    "fluid_tex" => (RD.UniformType.Texture, source),
                    "fluid_samp" => (RD.UniformType.Sampler, _sampler),
                    _ => throw new InvalidOperationException($"Unexpected {name} binding {binding.Name}"),
                };
                var uniform = new RDUniform { UniformType = type, Binding = binding.Binding };
                uniform.AddId(buffer);
                uniforms.Add(uniform);
            }
            sets.Add((group.Key, Target(_rd.UniformSetCreate(uniforms, shader, group.Key))));
            foreach (var uniform in uniforms) uniform.Dispose();
        }
        return new Pass(Pipeline(name, shader, framebuffer), sets.ToArray());
    }

    private void Draw(long list, Pass pass, uint vertices = 3, uint instances = 1)
    {
        _rd.DrawListBindRenderPipeline(list, pass.Pipeline);
        foreach (var (group, set) in pass.Sets) _rd.DrawListBindUniformSet(list, set, group);
        _rd.DrawListDraw(list, false, instances, vertices);
    }

    public void Render(Vector2I size, Transform2D simToClip, int count)
    {
        if (_size != size) Resize(size);
        var p = new RenderParams
        {
            Viewport = new(size.X, size.Y),
            ViewProj = [
                new(simToClip.X.X, simToClip.X.Y, 0, 0), new(simToClip.Y.X, simToClip.Y.Y, 0, 0),
                new(0, 0, 1, 0), new(simToClip.Origin.X, simToClip.Origin.Y, 0, 1)
            ],
            DebugFlags = 64 | 128, // DEBUG_FLAGS_GRAIN_FIELD | DEBUG_FLAGS_MOTION_FIELD
        };
        RenderParamsCodec.Write(_bytes, p);
        CommandRecorder.Check(_rd.BufferUpdate(_params, 0, (uint)_bytes.Length, _bytes), "update render params");
        var list = _rd.DrawListBegin(_splatBuffer, RD.DrawFlags.ClearColorAll, ClearFour);
        if (count > 0) Draw(list, _splat, 6, (uint)count);
        _rd.DrawListEnd();
        for (int i = 0; i < 4; i++)
        {
            list = _rd.DrawListBegin(_blurBuffers[i], RD.DrawFlags.ClearColorAll, ClearOne);
            if (count > 0) Draw(list, _blur[i]);
            _rd.DrawListEnd();
        }
        list = _rd.DrawListBegin(_imageBuffer, RD.DrawFlags.ClearColorAll, ClearOne);
        if (count > 0)
        {
            Draw(list, _gas);
            Draw(list, _fluid);
            Draw(list, _grains, 6, (uint)count);
        }
        _rd.DrawListEnd();
    }

    public void Dispose() => ReleaseTargets();

    private void ReleaseTargets()
    {
        if (_targets.Count == 0) return;
        _output.Image.TextureRdRid = default;
        foreach (var field in _fields) field.TextureRdRid = default;
        for (int i = _targets.Count - 1; i >= 0; i--) _rd.FreeRid(_targets[i]);
        _targets.Clear();
        _size = default;
    }
}
