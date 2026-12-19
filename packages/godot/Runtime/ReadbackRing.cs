using System;
using Godot;

namespace Salina.GodotRuntime;

/// <summary>
/// Per-step readbacks (events, reports, sensors), as ReadbackRing in readback.ts. A step takes a free slot
/// (<see cref="Acquire"/>), records a copy into its staging buffer and may clear the source right after,
/// then <see cref="Take"/> requests the staging data. Without a free slot the step skips the readback:
/// the source keeps accumulating or a later step brings fresher data. <see cref="Invalidate"/> (reset,
/// new index layout) makes readbacks in flight deliver null instead of data about the old world.
/// Render thread only; callbacks run there too, a few frames later.
/// </summary>
public sealed class ReadbackRing
{
    public sealed class Slot
    {
        internal Slot(Rid buffer) => Buffer = buffer;
        public Rid Buffer { get; }
        internal bool Pending;
        internal int Epoch;
    }

    private readonly GpuRuntime _runtime;
    private readonly Slot[] _slots;
    private int _epoch;

    public ReadbackRing(GpuRuntime runtime, string label, uint size, int count)
    {
        _runtime = runtime;
        Size = size;
        _slots = new Slot[count];
        for (var i = 0; i < count; i++)
            _slots[i] = new Slot(runtime.CreateStorageBuffer(size, $"{label}[{i}]"));
    }

    public uint Size { get; }

    /// <summary>A free slot, now taken, or null.</summary>
    public Slot? Acquire()
    {
        foreach (var slot in _slots)
        {
            if (slot.Pending) continue;
            slot.Pending = true;
            slot.Epoch = _epoch;
            return slot;
        }
        return null;
    }

    public void Invalidate() => _epoch++;

    /// <summary>
    /// Requests the first <paramref name="size"/> bytes of the slot after the recorded work. The slot is free
    /// again when <paramref name="receive"/> runs; it gets null if the ring was invalidated meanwhile.
    /// </summary>
    public void Take(CommandRecorder recorder, Slot slot, Action<byte[]?> receive, uint? size = null)
    {
        recorder.Flush();
        var error = _runtime.Device.BufferGetDataAsync(slot.Buffer, Callable.From((byte[] bytes) =>
        {
            slot.Pending = false;
            receive(slot.Epoch == _epoch ? bytes : null);
        }), 0, size ?? Size);
        if (error == Error.Ok) return;
        slot.Pending = false;
        throw new InvalidOperationException($"Could not request readback: {error}.");
    }
}
