using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.Json;
using Godot;
using Salina.GodotRuntime;
using Salina.Gpu;

/// <summary>
/// Rough speed comparison with Physics.ts on the same GPU. Run `bun run test --suite perf` first: it writes each scene
/// (bench 0 in a few sizes) as it is before the first step, with the TypeScript timings, to generated/perf/. This scene
/// loads the same worlds and times them the same way: a warm-up, then batches of steps recorded without waiting, then
/// a wait for the GPU. Prints both and writes godot.json next to each dump.
/// godot-mono --path packages/toy-g res://PerfTest.tscn
/// </summary>
public partial class PerfTest : Node
{
    private sealed record Meta(float Dt, int Warmup, int Steps, int Batches, int ParticleCount, int ConstraintCount,
        float MpmCellSize, string XpbdGridStrategy, bool Fracture, bool TearOnCrossing, TsTimes Ts);
    private sealed record TsTimes(double MsPerStep, double CpuMsPerStep);

    private readonly List<string> _lines = new();
    private bool _failed;
    private int _pending;

    public override void _Ready() => RenderingServer.CallOnRenderThread(Callable.From(Run));

    // Render thread.
    private void Run()
    {
        _pending++;
        try
        {
            var root = ProjectSettings.GlobalizePath("res://generated/perf");
            var scenes = Directory.Exists(root) ? Directory.GetDirectories(root) : [];
            if (scenes.Length == 0) throw new InvalidOperationException("No dumps. Run bun run test --suite perf.");
            _lines.Add($"{"scene",-6} {"particles",9} {"constraints",11} | {"TS ms/step",10} {"TS CPU",7} | {"C# ms/step",10} {"C# CPU",7} | C#/TS");
            foreach (var dir in scenes.OrderBy(d => ReadMeta(d).ParticleCount)) Measure(dir);
        }
        catch (Exception error)
        {
            _failed = true;
            _lines.Add(error.ToString());
        }
        if (--_pending == 0) Finish();
    }

    private static Meta ReadMeta(string dir) => JsonSerializer.Deserialize<Meta>(File.ReadAllText(Path.Combine(dir, "meta.json")),
        new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;

    private void Measure(string dir)
    {
        var name = Path.GetFileName(dir);
        var meta = ReadMeta(dir);
        static T[] Decode<T>(byte[] bytes, int stride, Func<ReadOnlySpan<byte>, T> read) =>
            Enumerable.Range(0, bytes.Length / stride).Select(i => read(bytes.AsSpan(i * stride, stride))).ToArray();
        var simulation = SimulationCodec.Read(File.ReadAllBytes(Path.Combine(dir, "simulation.bin")));
        var particles = Decode(File.ReadAllBytes(Path.Combine(dir, "particles.bin")), ParticleCodec.Stride, b => ParticleCodec.Read(b));
        var constraints = Decode(File.ReadAllBytes(Path.Combine(dir, "constraints.bin")), ConstraintCodec.Stride, b => ConstraintCodec.Read(b));
        var faces = Decode(File.ReadAllBytes(Path.Combine(dir, "faces.bin")), MeshFaceCodec.Stride, b => MeshFaceCodec.Read(b));
        var world = new XpbdWorld(simulation)
        {
            MpmCellSize = meta.MpmCellSize,
            GridStrategy = meta.XpbdGridStrategy == "radix" ? XpbdGridStrategy.Radix : XpbdGridStrategy.Counting,
            Fracture = meta.Fracture,
            TearOnCrossing = meta.TearOnCrossing,
        };
        world.Load(particles, constraints, faces);
        world.LoadAccumulators(File.ReadAllBytes(Path.Combine(dir, "acc.bin")));

        for (var k = 0; k < meta.Warmup; k++) world.Step(meta.Dt);
        world.WaitForGpu();
        var total = new List<double>();
        var cpu = new List<double>();
        for (var batch = 0; batch < meta.Batches; batch++)
        {
            var clock = Stopwatch.StartNew();
            for (var k = 0; k < meta.Steps; k++) world.Step(meta.Dt);
            var recorded = clock.Elapsed.TotalMilliseconds;
            world.WaitForGpu();
            cpu.Add(recorded / meta.Steps);
            total.Add(clock.Elapsed.TotalMilliseconds / meta.Steps);
        }
        static double Median(List<double> xs) => xs.Order().ElementAt(xs.Count / 2);
        var (ms, cpuMs) = (Median(total), Median(cpu));
        _lines.Add($"{name,-6} {world.ParticleCount,9} {world.ConstraintCount,11} | {meta.Ts.MsPerStep,10:F2} {meta.Ts.CpuMsPerStep,7:F2} | " +
            $"{ms,10:F2} {cpuMs,7:F2} | {ms / meta.Ts.MsPerStep:F2}×");
        File.WriteAllText(Path.Combine(dir, "godot.json"), JsonSerializer.Serialize(new { msPerStep = ms, cpuMsPerStep = cpuMs, batches = total },
            new JsonSerializerOptions { WriteIndented = true }) + "\n");

        // The world must still be sane after the run: a faster step that went wrong measures nothing.
        _pending++;
        world.ReadParticles(after =>
        {
            var bad = after.Count(p => !float.IsFinite(p.Pos.X) || !float.IsFinite(p.Pos.Y));
            if (bad > 0)
            {
                _failed = true;
                _lines.Add($"{name}: {bad} particles not finite after the run.");
            }
            world.Dispose();
            if (--_pending == 0) Finish();
        });
    }

    private void Finish() => Callable.From(() =>
    {
        foreach (var line in _lines) GD.Print(line);
        GD.Print(_failed ? "Salina perf test failed." : "Salina perf test done.");
        GetTree().Quit(_failed ? 1 : 0);
    }).CallDeferred();
}
