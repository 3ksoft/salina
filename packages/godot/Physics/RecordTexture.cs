using System;
using Godot;
using Salina.Gpu;

namespace Salina.GodotRuntime;

/// <summary>
/// GPU records copied into a texture by a compute shader, for CanvasItem shaders (they sample textures, the solver
/// uses storage buffers). Texel i, row-major in rows of up to 1024, holds record i. The texture grows with the record
/// count; the <see cref="Texture2Drd"/> keeps its identity, so materials holding it follow. Render thread only.
/// </summary>
public sealed class RecordTexture : IDisposable
{
    private const int MaxWidth = 1024;
    private readonly GpuRuntime _runtime;
    private readonly Texture2Drd _target;
    private readonly string _buffer;
    private readonly RenderingDevice.DataFormat _format;
    private readonly uint _strideWords;
    private readonly uint _offsetWords;
    private readonly Rid _shader;
    private readonly Rid _pipeline;
    private Rid _texture;
    private Rid _set;
    private int _width;
    private bool _disposed;

    /// <summary>Particle positions (RG32F): positions.comp.</summary>
    public static RecordTexture Positions(GpuRuntime runtime, Texture2Drd target) =>
        new(runtime, target, "positions", "particles", RenderingDevice.DataFormat.R32G32Sfloat,
            ParticleCodec.Stride, ParticleCodec.Offsets.Pos);

    /// <summary>Mesh faces (RGBA32F: idxA, idxB, idxC, objectId or -1 when dead): faces.comp.</summary>
    public static RecordTexture Faces(GpuRuntime runtime, Texture2Drd target) =>
        new(runtime, target, "faces", "mesh_faces", RenderingDevice.DataFormat.R32G32B32A32Sfloat, MeshFaceCodec.Stride, 0);

    private RecordTexture(GpuRuntime runtime, Texture2Drd target, string shader, string buffer,
        RenderingDevice.DataFormat format, int stride, int offset)
    {
        _runtime = runtime;
        _target = target;
        _buffer = buffer;
        _format = format;
        _strideWords = (uint)(stride / 4);
        _offsetWords = (uint)(offset / 4);
        using var spirv = new RDShaderSpirV();
        spirv.SetStageBytecode(RenderingDevice.ShaderStage.Compute, GpuManifest.ReadAsset($"{runtime.Assets}/{shader}.spv"));
        _shader = runtime.Own(runtime.Device.ShaderCreateFromSpirV(spirv, shader), $"{shader} shader");
        _pipeline = runtime.Own(runtime.Device.ComputePipelineCreate(_shader), $"{shader} pipeline");
    }

    /// <summary>Texels the texture holds now (a power of two, at least 64).</summary>
    public int Capacity { get; private set; }

    /// <summary>Copies the first <paramref name="count"/> records after the work recorded so far (flush the recorder first).</summary>
    public void Publish(int count)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (count > Capacity || !_set.IsValid) Grow(Math.Max(1, count));
        var device = _runtime.Device;
        var layout = new byte[16];
        Buffer.BlockCopy(new[] { (uint)count, _strideWords, _offsetWords, (uint)_width }, 0, layout, 0, layout.Length);
        var list = device.ComputeListBegin();
        device.ComputeListBindComputePipeline(list, _pipeline);
        device.ComputeListBindUniformSet(list, _set, 0);
        device.ComputeListSetPushConstant(list, layout, (uint)layout.Length);
        device.ComputeListDispatch(list, (uint)((Capacity + 63) / 64), 1, 1);
        device.ComputeListEnd();
    }

    private void Grow(int count)
    {
        var capacity = Math.Max(64, Capacity);
        while (capacity < count) capacity *= 2;
        var device = _runtime.Device;
        _width = Math.Min(MaxWidth, capacity);
        using var format = new RDTextureFormat
        {
            Width = (uint)_width, Height = (uint)((capacity + _width - 1) / _width), Format = _format,
            UsageBits = RenderingDevice.TextureUsageBits.StorageBit | RenderingDevice.TextureUsageBits.SamplingBit,
        };
        using var view = new RDTextureView();
        var texture = _runtime.Own(device.TextureCreate(format, view), $"{_buffer} texture");
        using var source = new RDUniform { UniformType = RenderingDevice.UniformType.StorageBuffer, Binding = 0 };
        using var image = new RDUniform { UniformType = RenderingDevice.UniformType.Image, Binding = 1 };
        source.AddId(_runtime.Buffer(_buffer));
        image.AddId(texture);
        var set = _runtime.Own(device.UniformSetCreate([source, image], _shader, 0), $"{_buffer} texture bindings");
        _target.TextureRdRid = texture;
        // The set references the texture: free it first.
        if (_set.IsValid) _runtime.Release(_set);
        if (_texture.IsValid) _runtime.Release(_texture);
        (_texture, _set, Capacity) = (texture, set, capacity);
    }

    /// <summary>Detaches the texture; its RIDs belong to the runtime and go with it.</summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _target.TextureRdRid = default;
    }
}
