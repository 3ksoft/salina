using System;
using Godot;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>
/// Particle positions copied into a texture each frame: CanvasItem shaders can sample textures, while the solver
/// uses a storage buffer. Texel i (row-major, width ≤ 1024) holds particle i's position (RG32F). Render thread only.
/// </summary>
public sealed class PositionTexture : IDisposable
{
    private readonly GpuRuntime _runtime;
    private readonly Texture2Drd _target;
    private readonly Rid _pipeline;
    private readonly Rid _set;
    private readonly uint _groups;
    private readonly byte[] _layout = new byte[16];
    private bool _disposed;

    /// <param name="count">Particles to publish (fixed: the texture is sized for them).</param>
    public PositionTexture(GpuRuntime runtime, Texture2Drd target, int count)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(count, 1);
        _runtime = runtime;
        _target = target;
        var device = runtime.Device;
        var width = Math.Min(1024, count);
        using var format = new RDTextureFormat
        {
            Width = (uint)width, Height = (uint)((count + width - 1) / width),
            Format = RenderingDevice.DataFormat.R32G32Sfloat,
            UsageBits = RenderingDevice.TextureUsageBits.StorageBit | RenderingDevice.TextureUsageBits.SamplingBit,
        };
        using var view = new RDTextureView();
        var texture = runtime.Own(device.TextureCreate(format, view), "XPBD positions");
        // positions.comp is not an artifact program: it writes an image and takes push constants.
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, GpuManifest.ReadAsset($"{runtime.Assets}/positions.spv"));
        var shader = runtime.Own(device.ShaderCreateFromSpirV(spirv, "positions"), "positions shader");
        _pipeline = runtime.Own(device.ComputePipelineCreate(shader), "positions pipeline");
        using var source = new RDUniform { UniformType = RenderingDevice.UniformType.StorageBuffer, Binding = 0 };
        using var image = new RDUniform { UniformType = RenderingDevice.UniformType.Image, Binding = 1 };
        source.AddId(runtime.Buffer("particles"));
        image.AddId(texture);
        _set = runtime.Own(device.UniformSetCreate([source, image], shader, 0), "position bindings");
        _groups = (uint)((count + 63) / 64);
        Buffer.BlockCopy(new[] { count, ParticleCodec.Stride / 4, ParticleCodec.Offsets.Pos / 4, width }, 0, _layout, 0, _layout.Length);
        target.TextureRdRid = texture;
    }

    /// <summary>Copies the positions after the work recorded so far (flush the recorder first).</summary>
    public void Publish()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var device = _runtime.Device;
        var list = device.ComputeListBegin();
        device.ComputeListBindComputePipeline(list, _pipeline);
        device.ComputeListBindUniformSet(list, _set, 0);
        device.ComputeListSetPushConstant(list, _layout, (uint)_layout.Length);
        device.ComputeListDispatch(list, _groups, 1, 1);
        device.ComputeListEnd();
    }

    /// <summary>Detaches the texture; its RIDs belong to the runtime and go with it.</summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _target.TextureRdRid = default;
    }
}
