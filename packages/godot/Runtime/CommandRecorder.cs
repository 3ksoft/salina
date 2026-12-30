using System;
using Godot;

namespace Salina.GodotRuntime;

/// <summary>
/// Records one step of GPU work in call order. Consecutive dispatches share one compute list with a
/// barrier after each, so a dispatch sees the writes of the previous one. Buffer clears, copies and
/// updates are not allowed while a compute list is open, so they close it first (as batchCompute in
/// Physics.ts). Call <see cref="Flush"/> before handing the device to other code.
/// </summary>
public sealed class CommandRecorder
{
    private readonly GpuRuntime _runtime;
    private readonly RenderingDevice _device;
    private long _list = -1;
    private Rid _pipeline;

    public CommandRecorder(GpuRuntime runtime)
    {
        _runtime = runtime;
        _device = runtime.Device;
    }

    public bool ListOpen => _list >= 0;

    public void Dispatch(string program, int items, Bindings? bindings = null)
    {
        var compiled = _runtime.Program(program);
        Dispatch(compiled, compiled.WorkgroupsFor(items), bindings);
    }

    public void Dispatch(GpuProgram program, uint workgroups, Bindings? bindings = null)
    {
        if (workgroups == 0) return;
        if (_list < 0)
        {
            _list = _device.ComputeListBegin();
            _pipeline = default;
        }
        if (_pipeline != program.Pipeline)
        {
            _device.ComputeListBindComputePipeline(_list, program.Pipeline);
            _pipeline = program.Pipeline;
        }
        foreach (var group in program.Groups)
            _device.ComputeListBindUniformSet(_list, _runtime.UniformSet(program, group, bindings), group);
        _device.ComputeListDispatch(_list, workgroups, 1, 1);
        _device.ComputeListAddBarrier(_list);
    }

    public void DispatchIndirect(GpuProgram program, Rid indirectBuffer, uint offset = 0, Bindings? bindings = null)
    {
        if (_list < 0)
        {
            _list = _device.ComputeListBegin();
            _pipeline = default;
        }
        if (_pipeline != program.Pipeline)
        {
            _device.ComputeListBindComputePipeline(_list, program.Pipeline);
            _pipeline = program.Pipeline;
        }
        foreach (var group in program.Groups)
            _device.ComputeListBindUniformSet(_list, _runtime.UniformSet(program, group, bindings), group);
        _device.ComputeListDispatchIndirect(_list, indirectBuffer, offset);
        _device.ComputeListAddBarrier(_list);
    }

    public void Clear(Rid buffer, uint offset, uint size)
    {
        if (size == 0) return;
        Flush();
        Check(_device.BufferClear(buffer, offset, size), "clear buffer");
    }

    public void Clear(string buffer, uint offset = 0, uint? size = null)
    {
        var spec = _runtime.Manifest.Buffer(buffer);
        Clear(_runtime.Buffer(buffer), offset, size ?? spec.Size - offset);
    }

    public void Copy(Rid source, uint sourceOffset, Rid target, uint targetOffset, uint size)
    {
        if (size == 0) return;
        Flush();
        Check(_device.BufferCopy(source, target, sourceOffset, targetOffset, size), "copy buffer");
    }

    public void Update(Rid buffer, uint offset, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty) return;
        Flush();
        Check(_device.BufferUpdate(buffer, offset, (uint)data.Length, data), "update buffer");
    }

    public void Update(string buffer, uint offset, ReadOnlySpan<byte> data) => Update(_runtime.Buffer(buffer), offset, data);

    /// <summary>Closes the open compute list, if any.</summary>
    public void Flush()
    {
        if (_list < 0) return;
        _device.ComputeListEnd();
        _list = -1;
    }

    internal static void Check(Error error, string operation)
    {
        if (error != Error.Ok) throw new InvalidOperationException($"Could not {operation}: {error}.");
    }
}
