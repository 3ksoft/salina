using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Linq;
using Godot;
using Salina.GodotRuntime;

/// <summary>
/// Checks the GPU runtime without physics: radix sort of buffer slices against a CPU sort, ordering of
/// copies, clears and updates in one recording, and ReadbackRing slots and epochs. Quits with 0 or 1.
/// godot-mono --path packages/toy-g res://RuntimeTest.tscn
/// </summary>
public partial class RuntimeTest : Node
{
    private sealed record SortCase(string Name, int Count, int KeyBits, uint KeysOffset, uint ValuesOffset);

    // Two sorts of different lengths in one recording: an even pass count (16 bits = 4 passes) and an odd one
    // (12 bits = 3 passes, result copied from the ping-pong buffers).
    private static readonly SortCase[] Cases =
    [
        new("even passes", 50_000, 16, 256, 256 + 50_000 * 4 + 512),
        new("odd passes", 777, 12, 0, 1024 * 1024),
    ];

    private GpuRuntime? _runtime;
    private readonly List<string> _failures = new();
    private int _pending;

    public override void _Ready() =>
        RenderingServer.CallOnRenderThread(Callable.From(Run));

    // Render thread.
    private void Run()
    {
        try
        {
            _runtime = new GpuRuntime();
            var recorder = new CommandRecorder(_runtime);
            var sorter = new RadixSort(_runtime, 65_536);
            var random = new Random(1234);
            const uint sourceSize = 2 * 1024 * 1024;
            var source = _runtime.CreateStorageBuffer(sourceSize, "sort source");
            var ring = new ReadbackRing(_runtime, "sort results", sourceSize, Cases.Length * 2);

            foreach (var test in Cases)
            {
                var keys = new uint[test.Count];
                for (var i = 0; i < keys.Length; i++)
                    keys[i] = random.Next(50) == 0 ? uint.MaxValue : (uint)random.Next((1 << test.KeyBits) - 1);
                var values = Enumerable.Range(0, test.Count).Select(i => (uint)i).ToArray();
                recorder.Update(source, test.KeysOffset, Bytes(keys));
                recorder.Update(source, test.ValuesOffset, Bytes(values));
                sorter.Sort(recorder, source, test.KeysOffset, source, test.ValuesOffset, test.Count, test.KeyBits);

                // LINQ OrderBy is stable, like the radix sort; 0xffffffff sorts last.
                var expected = values.OrderBy(i => keys[i]).ToArray();
                var expectedKeys = expected.Select(i => keys[i]).ToArray();
                var sorted = ring.Acquire() ?? throw new InvalidOperationException("No free readback slot.");
                var cleared = ring.Acquire() ?? throw new InvalidOperationException("No free readback slot.");
                // Copy, then clear the source, then copy again: the first slot must hold the sorted data,
                // the second only zeros.
                recorder.Copy(source, 0, sorted.Buffer, 0, sourceSize);
                recorder.Clear(source, 0, sourceSize);
                recorder.Copy(source, 0, cleared.Buffer, 0, sourceSize);
                Expect(ring, recorder, sorted, bytes =>
                {
                    Compare($"{test.Name} keys", expectedKeys, Words(bytes, test.KeysOffset, test.Count));
                    Compare($"{test.Name} values", expected, Words(bytes, test.ValuesOffset, test.Count));
                });
                Expect(ring, recorder, cleared, bytes =>
                {
                    if (bytes.Any(b => b != 0)) _failures.Add($"{test.Name}: clear after copy is not ordered");
                });
            }

            // A one-slot ring: a second Acquire finds no slot, and Invalidate turns the result in flight into null.
            var small = new ReadbackRing(_runtime, "epoch", 16, 1);
            var slot = small.Acquire()!;
            if (small.Acquire() != null) _failures.Add("ring: second Acquire of a one-slot ring returned a slot");
            _pending++;
            small.Take(recorder, slot, bytes =>
            {
                if (bytes != null) _failures.Add("ring: invalidated readback delivered data");
                if (small.Acquire() == null) _failures.Add("ring: slot not freed after the callback");
                Done();
            });
            small.Invalidate();
            recorder.Flush();
        }
        catch (Exception error)
        {
            _failures.Add(error.ToString());
            Finish();
        }
    }

    private void Expect(ReadbackRing ring, CommandRecorder recorder, ReadbackRing.Slot slot, Action<byte[]> check)
    {
        _pending++;
        ring.Take(recorder, slot, bytes =>
        {
            if (bytes == null) _failures.Add("readback returned null");
            else check(bytes);
            Done();
        });
    }

    private void Done()
    {
        if (--_pending == 0) Finish();
    }

    private void Finish()
    {
        _runtime?.Dispose();
        _runtime = null;
        foreach (var failure in _failures) GD.PushError($"Salina runtime test: {failure}");
        if (_failures.Count == 0)
            GD.Print($"Salina runtime test passed: radix sort ({string.Join(", ", Cases.Select(c => $"{c.Count}×{c.KeyBits}b"))}), copy/clear order, readback ring.");
        var code = _failures.Count == 0 ? 0 : 1;
        Callable.From(() => GetTree().Quit(code)).CallDeferred();
    }

    private void Compare(string label, uint[] expected, uint[] actual)
    {
        for (var i = 0; i < expected.Length; i++)
        {
            if (expected[i] == actual[i]) continue;
            _failures.Add($"{label}: index {i} expected {expected[i]}, got {actual[i]}");
            return;
        }
    }

    private static byte[] Bytes(uint[] words)
    {
        var bytes = new byte[words.Length * 4];
        for (var i = 0; i < words.Length; i++) BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(i * 4), words[i]);
        return bytes;
    }

    private static uint[] Words(byte[] bytes, uint offset, int count)
    {
        var words = new uint[count];
        for (var i = 0; i < count; i++) words[i] = BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan((int)offset + i * 4));
        return words;
    }
}
