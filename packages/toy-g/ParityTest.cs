using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Godot;
using Salina.GodotRuntime;
using Salina.Gpu;

/// <summary>
/// Compares XpbdWorld with Physics.ts. Run `bun run test --suite godot` first: it writes, for each scenario,
/// the GPU state before the first step and the particles after some steps to generated/parity/. This scene
/// loads the same state, steps it in C# and compares positions at the same checkpoints.
/// godot-mono --path packages/toy-g res://ParityTest.tscn
/// </summary>
public partial class ParityTest : Node
{
    private sealed record Meta(float Dt, int[] Checkpoints, int ParticleCount, int ConstraintCount, int FaceCount,
        float MpmCellSize, string XpbdGridStrategy, FocusMeta? Focus, bool Script, JsonElement[]? Ops);
    private sealed record FocusMeta(int ObjectId, float TimeScale);

    /// <summary>Largest allowed position difference (wu) at a checkpoint, by step count.</summary>
    private static float Tolerance(int step) => step <= 1 ? 1e-4f : step <= 10 ? 1e-3f : 2e-2f;

    private readonly List<string> _failures = new();
    private readonly List<string> _report = new();
    private int _pending;
    private readonly Dictionary<(XpbdWorld, int), SpawnedMesh> _spawned = new();

    public override void _Ready() => RenderingServer.CallOnRenderThread(Callable.From(Run));

    // Render thread.
    private void Run()
    {
        try
        {
            MeshParity.Run(ProjectSettings.GlobalizePath("res://generated/mesh-parity"), _report, _failures);
            MeshParity.ImageCheck(_report, _failures);
            var root = ProjectSettings.GlobalizePath("res://generated/parity");
            if (!Directory.Exists(root)) throw new InvalidOperationException("No dumps. Run bun run test --suite godot.");
            var scenarios = Directory.GetDirectories(root).Order().ToArray();
            if (scenarios.Length == 0) throw new InvalidOperationException("No dumps. Run bun run test --suite godot.");
            foreach (var dir in scenarios) RunScenario(dir);
        }
        catch (Exception error)
        {
            _failures.Add(error.ToString());
        }
        if (_pending == 0) Finish();
    }

    private void RunScenario(string dir)
    {
        var name = Path.GetFileName(dir);
        var meta = JsonSerializer.Deserialize<Meta>(File.ReadAllText(Path.Combine(dir, "meta.json")),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        var simulationBytes = File.ReadAllBytes(Path.Combine(dir, "simulation.bin"));
        var particleBytes = File.ReadAllBytes(Path.Combine(dir, "particles.bin"));
        var constraintBytes = File.ReadAllBytes(Path.Combine(dir, "constraints.bin"));
        var faceBytes = File.ReadAllBytes(Path.Combine(dir, "faces.bin"));
        var simulation = SimulationCodec.Read(simulationBytes);
        var particles = Decode(particleBytes, ParticleCodec.Stride, b => ParticleCodec.Read(b));
        var constraints = Decode(constraintBytes, ConstraintCodec.Stride, b => ConstraintCodec.Read(b));
        var faces = Decode(faceBytes, MeshFaceCodec.Stride, b => MeshFaceCodec.Read(b));

        // The C# codecs must give back the bytes the TypeScript wrote.
        RoundTrip(name, "simulation", simulationBytes, b => SimulationCodec.Write(b, simulation));
        RoundTrip(name, "particles", particleBytes,
            b => { for (var i = 0; i < particles.Length; i++) ParticleCodec.Write(b[(i * ParticleCodec.Stride)..], particles[i]); });
        RoundTrip(name, "constraints", constraintBytes,
            b => { for (var i = 0; i < constraints.Length; i++) ConstraintCodec.Write(b[(i * ConstraintCodec.Stride)..], constraints[i]); });

        var world = new XpbdWorld(simulation)
        {
            MpmCellSize = meta.MpmCellSize,
            GridStrategy = meta.XpbdGridStrategy == "radix" ? XpbdGridStrategy.Radix : XpbdGridStrategy.Counting,
            Focus = meta.Focus is { } focus ? (focus.ObjectId, focus.TimeScale) : null,
        };
        var ops = meta.Ops ?? [];
        var nextOp = 0;
        void RunOps(int at)
        {
            for (; nextOp < ops.Length && ops[nextOp].GetProperty("at").GetInt32() == at; nextOp++)
                Apply(dir, world, ops[nextOp]);
        }
        if (meta.Script)
        {
            // Empty world, then the same spawns and changes as TS; the state after the first ones must match byte for byte.
            world.LoadAccumulators(File.ReadAllBytes(Path.Combine(dir, "acc.bin")));
            RunOps(0);
            CompareState(name, world, particleBytes, constraintBytes, faceBytes,
                File.ReadAllBytes(Path.Combine(dir, "spawned_acc.bin")));
        }
        else
        {
            world.Load(particles, constraints, faces);
            world.LoadAccumulators(File.ReadAllBytes(Path.Combine(dir, "acc.bin")));
        }
        var done = 0;
        var remaining = meta.Checkpoints.Length;
        foreach (var checkpoint in meta.Checkpoints)
        {
            for (; done < checkpoint; done++)
            {
                if (done > 0) RunOps(done);
                world.Step(meta.Dt);
            }
            var expected = Decode(File.ReadAllBytes(Path.Combine(dir, $"after_{checkpoint}.bin")), ParticleCodec.Stride,
                b => ParticleCodec.Read(b));
            var step = checkpoint;
            _pending++;
            world.ReadParticles(actual =>
            {
                Compare(name, step, expected, actual);
                if (--remaining == 0) world.Dispose();
                if (--_pending == 0) Finish();
            });
        }
    }

    /// <summary>One recorded world change (dump.suite.ts, Script).</summary>
    private void Apply(string dir, XpbdWorld world, JsonElement op)
    {
        int Int(string key) => op.GetProperty(key).GetInt32();
        System.Numerics.Vector2 Vec(JsonElement e) => new(e[0].GetSingle(), e[1].GetSingle());
        T[] Mesh<T>(string part, int stride, Func<byte[], T> read) =>
            Decode(File.ReadAllBytes(Path.Combine(dir, $"mesh_{Int("mesh")}_{part}.bin")), stride, read);
        var kind = op.GetProperty("op").GetString();
        switch (kind)
        {
            case "spawn":
                if (world.SpawnMeshObject(Mesh("particles", ParticleCodec.Stride, b => ParticleCodec.Read(b)),
                        Mesh("constraints", ConstraintCodec.Stride, b => ConstraintCodec.Read(b)),
                        Mesh("faces", MeshFaceCodec.Stride, b => MeshFaceCodec.Read(b))) is { } spawned)
                    _spawned[(world, Int("mesh"))] = spawned;
                else _failures.Add($"spawn of mesh {Int("mesh")} failed");
                break;
            case "attachRopes":
                world.AttachRopeEnds(op.GetProperty("meshes").EnumerateArray()
                    .SelectMany(m => world.RopeEnds(_spawned[(world, m.GetInt32())])).ToArray());
                break;
            case "addConstraints":
                world.AddConstraints(Mesh("constraints", ConstraintCodec.Stride, b => ConstraintCodec.Read(b)));
                break;
            case "collide": world.Groups.SetCollide(Int("a"), Int("b"), op.GetProperty("collide").GetBoolean()); break;
            case "ghost": world.Groups.SetGhost(Int("group"), op.GetProperty("on").GetBoolean()); break;
            case "traction":
                world.Groups.SetTraction(Int("group"),
                    new GroupTraction(op.GetProperty("speed").GetSingle(), op.GetProperty("grip").GetSingle()));
                break;
            case "reserve":
                if (world.ReserveContactGroups(Int("count")) is null) _failures.Add("ReserveContactGroups failed");
                break;
            case "anchorPos":
                world.SetAnchorPos(Int("index"), Vec(op.GetProperty("pos")),
                    op.TryGetProperty("vel", out var vel) ? Vec(vel) : null);
                break;
            case "remove": world.RemoveConstraint(Int("index")); break;
            default: throw new InvalidOperationException($"Unknown op {kind}");
        }
    }

    /// <summary>The world's buffers after spawning against what Physics.ts uploaded.</summary>
    private void CompareState(string name, XpbdWorld world, byte[] particles, byte[] constraints, byte[] faces, byte[] acc)
    {
        if (world.ParticleCount * ParticleCodec.Stride != particles.Length ||
            world.ConstraintCount * ConstraintCodec.Stride != constraints.Length ||
            world.FaceCount * MeshFaceCodec.Stride != faces.Length)
        {
            _failures.Add($"{name}: spawned {world.ParticleCount} particles, {world.ConstraintCount} constraints, " +
                $"{world.FaceCount} faces; TS {particles.Length / ParticleCodec.Stride}, " +
                $"{constraints.Length / ConstraintCodec.Stride}, {faces.Length / MeshFaceCodec.Stride}");
            return;
        }
        world.Recorder.Flush();
        void Gpu(string buffer, byte[] expected, int stride)
        {
            if (expected.Length == 0) return;
            _pending++;
            var error = world.Runtime.Device.BufferGetDataAsync(world.Runtime.Buffer(buffer), Callable.From((byte[] actual) =>
            {
                for (var i = 0; i < expected.Length; i++)
                {
                    if (actual[i] == expected[i]) continue;
                    _failures.Add($"{name}: spawned {buffer} differs at byte {i} (record {i / stride}, byte {i % stride}): " +
                        $"{actual[i]} vs TS {expected[i]}");
                    break;
                }
                if (--_pending == 0) Finish();
            }), 0, (uint)expected.Length);
            if (error != Error.Ok) throw new InvalidOperationException($"read {buffer}: {error}");
        }
        Gpu("particles", particles, ParticleCodec.Stride);
        Gpu("constraints", constraints, ConstraintCodec.Stride);
        Gpu("mesh_faces", faces, MeshFaceCodec.Stride);
        Gpu("xpbd_acc", acc, 4);
    }

    private void Compare(string name, int step, Particle[] expected, Particle[] actual)
    {
        if (expected.Length != actual.Length)
        {
            _failures.Add($"{name} step {step}: {actual.Length} particles, expected {expected.Length}");
            return;
        }
        var worst = 0f;
        var worstIndex = -1;
        var sum = 0f;
        var temp = 0f;
        for (var i = 0; i < expected.Length; i++)
        {
            var d = (actual[i].Pos - expected[i].Pos).Length();
            if (!float.IsFinite(d)) d = float.PositiveInfinity;
            sum += d;
            if (d > worst || worstIndex < 0) (worst, worstIndex) = (d, i);
            temp = Math.Max(temp, Math.Abs(actual[i].Temp - expected[i].Temp));
        }
        var line = $"{name} step {step}: max Δpos {worst:E2} (particle {worstIndex}), mean {sum / expected.Length:E2}, max Δtemp {temp:E2}";
        if (!(temp <= 1e-2f)) _failures.Add($"{line}: temperature differs");
        _report.Add(line);
        if (worst > Tolerance(step))
            _failures.Add($"{line} > {Tolerance(step):E0}; TS {expected[worstIndex].Pos}, C# {actual[worstIndex].Pos}");
    }

    private void RoundTrip(string name, string what, byte[] original, SpanAction write)
    {
        var bytes = new byte[original.Length];
        write(bytes);
        for (var i = 0; i < bytes.Length; i++)
        {
            if (bytes[i] == original[i]) continue;
            _failures.Add($"{name}: {what} re-encoded by C# differs at byte {i} ({bytes[i]} vs {original[i]})");
            return;
        }
    }

    private delegate void SpanAction(Span<byte> bytes);

    private static T[] Decode<T>(byte[] bytes, int stride, Func<byte[], T> read)
    {
        var items = new T[bytes.Length / stride];
        for (var i = 0; i < items.Length; i++) items[i] = read(bytes[(i * stride)..((i + 1) * stride)]);
        return items;
    }

    private void Finish()
    {
        foreach (var line in _report) GD.Print(line);
        foreach (var failure in _failures) GD.PushError($"Salina parity: {failure}");
        if (_failures.Count == 0) GD.Print("Salina parity test passed.");
        var code = _failures.Count == 0 ? 0 : 1;
        Callable.From(() => GetTree().Quit(code)).CallDeferred();
    }
}
