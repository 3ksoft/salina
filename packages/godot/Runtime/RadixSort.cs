using System;
using System.Buffers.Binary;
using Godot;

namespace Salina.GodotRuntime;

/// <summary>
/// LSD radix sort of u32 keys with u32 values, 4 bits per pass (port of engine/src/util/RadixSort.ts,
/// shader engine/src/shaders/radixSort.wgsl). Stable. Godot binds only whole buffers, so the sort
/// copies its input slices into its own buffers and the sorted result back into them.
/// </summary>
public sealed class RadixSort
{
    private const int RadixBits = 4;
    private const int PassCount = 32 / RadixBits;
    private const int WorkgroupSize = 128;

    private readonly int _maxElements;
    private readonly Rid _keys;
    private readonly Rid _values;
    private readonly Rid _pingKeys;
    private readonly Rid _pingValues;
    private readonly Rid[] _params = new Rid[PassCount];
    private readonly GpuProgram _histogram;
    private readonly GpuProgram _scan;
    private readonly GpuProgram _scatter;
    private readonly Bindings[] _histogramBindings = new Bindings[PassCount];
    private readonly Bindings[] _scanBindings = new Bindings[PassCount];
    private readonly Bindings[] _scatterBindings = new Bindings[PassCount];
    private readonly byte[] _paramBytes = new byte[16];
    private int _paramsCount = -1;

    public RadixSort(GpuRuntime runtime, int maxElements, string label = "radix_sort")
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxElements);
        _maxElements = maxElements;
        var bytes = (uint)(maxElements * sizeof(uint));
        var histogramBytes = (uint)((maxElements + WorkgroupSize - 1) / WorkgroupSize * 16 * sizeof(uint));
        _keys = runtime.CreateStorageBuffer(bytes, $"{label} keys");
        _values = runtime.CreateStorageBuffer(bytes, $"{label} values");
        var pingKeys = _pingKeys = runtime.CreateStorageBuffer(bytes, $"{label} ping keys");
        var pingValues = _pingValues = runtime.CreateStorageBuffer(bytes, $"{label} ping values");
        var histograms = runtime.CreateStorageBuffer(histogramBytes, $"{label} histograms");
        var offsets = runtime.CreateStorageBuffer(histogramBytes, $"{label} scanned offsets");
        _histogram = runtime.Program("radixHistogram");
        _scan = runtime.Program("radixScanGlobal");
        _scatter = runtime.Program("radixScatter");

        for (var pass = 0; pass < PassCount; pass++)
        {
            _params[pass] = runtime.CreateUniformBuffer(16, $"{label} params[{pass}]");
            // Even passes read the input buffers and write ping-pong, odd passes the reverse.
            var (keysIn, valuesIn, keysOut, valuesOut) = (pass & 1) == 0
                ? (_keys, _values, pingKeys, pingValues)
                : (pingKeys, pingValues, _keys, _values);
            _histogramBindings[pass] = new Bindings(("params", _params[pass]), ("keys_in", keysIn),
                ("global_histograms", histograms));
            _scanBindings[pass] = new Bindings(("params", _params[pass]), ("in_histograms", histograms),
                ("out_offsets", offsets));
            _scatterBindings[pass] = new Bindings(("params", _params[pass]), ("keys_scatter_in", keysIn),
                ("values_scatter_in", valuesIn), ("scanned_offsets", offsets), ("keys_scatter_out", keysOut),
                ("values_scatter_out", valuesOut));
        }
    }

    /// <summary>
    /// Sorts <paramref name="count"/> keys at <paramref name="keysOffset"/> of <paramref name="keys"/>, with the
    /// values at <paramref name="valuesOffset"/> of <paramref name="values"/>, in place. Only the low
    /// <paramref name="keyBits"/> bits are sorted; 0xffffffff (unused slot) still sorts last if valid keys stay
    /// below 2^keyBits − 1.
    /// </summary>
    public void Sort(CommandRecorder recorder, Rid keys, uint keysOffset, Rid values, uint valuesOffset, int count,
        int keyBits = 32)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(count);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(count, _maxElements);
        if (count == 0) return;
        var bytes = (uint)(count * sizeof(uint));
        var activeGroups = (uint)((count + WorkgroupSize - 1) / WorkgroupSize);
        var passes = Math.Clamp((keyBits + RadixBits - 1) / RadixBits, 1, PassCount);

        recorder.Copy(keys, keysOffset, _keys, 0, bytes);
        recorder.Copy(values, valuesOffset, _values, 0, bytes);
        if (count != _paramsCount)
        {
            // Updates are ordered with the recorded work, so sorts of different lengths in one step stay correct.
            _paramsCount = count;
            for (var pass = 0; pass < PassCount; pass++)
            {
                BinaryPrimitives.WriteUInt32LittleEndian(_paramBytes, (uint)count);
                BinaryPrimitives.WriteUInt32LittleEndian(_paramBytes.AsSpan(4), (uint)(pass * RadixBits));
                BinaryPrimitives.WriteUInt32LittleEndian(_paramBytes.AsSpan(8), activeGroups);
                BinaryPrimitives.WriteUInt32LittleEndian(_paramBytes.AsSpan(12), 0);
                recorder.Update(_params[pass], 0, _paramBytes);
            }
        }
        for (var pass = 0; pass < passes; pass++)
        {
            recorder.Dispatch(_histogram, activeGroups, _histogramBindings[pass]);
            recorder.Dispatch(_scan, 1, _scanBindings[pass]);
            recorder.Dispatch(_scatter, activeGroups, _scatterBindings[pass]);
        }
        // An odd pass count leaves the result in the ping-pong buffers.
        var odd = passes % 2 == 1;
        recorder.Copy(odd ? _pingKeys : _keys, 0, keys, keysOffset, bytes);
        recorder.Copy(odd ? _pingValues : _values, 0, values, valuesOffset, bytes);
    }
}
