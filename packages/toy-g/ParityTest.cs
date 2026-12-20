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
        float MpmCellSize, string XpbdGridStrategy, FocusMeta? Focus, bool Script, JsonElement[]? Ops,
        bool? Fracture, bool? TearOnCrossing, FinalMeta? Final, MpmTolerance? MpmTolerance);
    private sealed record FocusMeta(int ObjectId, float TimeScale);
    /// <summary>The world after the last step: counts, broken constraints, dead faces.</summary>
    private sealed record FinalMeta(int ParticleCount, int ConstraintCount, int FaceCount, int Broken, int DeadFaces);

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
        // Held until every scenario is queued: a blocking BufferGetData also runs pending readback callbacks, which
        // would otherwise bring _pending to zero and finish mid-run.
        _pending++;
        try
        {
            MeshParity.Run(ProjectSettings.GlobalizePath("res://generated/mesh-parity"), _report, _failures);
            MeshParity.ImageCheck(_report, _failures);
            MeshParity.TileOutlineCheck(_report, _failures);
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
        if (--_pending == 0) Finish();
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
            Fracture = meta.Fracture ?? false,
            // Grains from dead faces are random (as in TS): the dump turns them off.
            FractureGrains = false,
            // The dump compares the layout step by step: no orphan compaction (it renumbers on its own schedule).
            CompactOrphans = false,
            TearOnCrossing = meta.TearOnCrossing ?? true,
            // TS waits for the allocator readback after a vertex split before the next step (dump.suite.ts).
            SynchronousSplitReadback = meta.Fracture == true,
        };
        // Break events (TS runs without them: they only copy and clear the list, no effect on the simulation).
        HashSet<int>? reported = meta.Fracture == true ? new() : null;
        if (reported != null) world.ConstraintsBroken = ids => reported.UnionWith(ids);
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
        var mpmPath = Path.Combine(dir, "mpm.bin");
        if (File.Exists(mpmPath))
        {
            var mpmBytes = File.ReadAllBytes(mpmPath);
            var mpm = Decode(mpmBytes, MpmParticleCodec.Stride, b => MpmParticleCodec.Read(b));
            RoundTrip(name, "MPM particles", mpmBytes,
                b => { for (var i = 0; i < mpm.Length; i++) MpmParticleCodec.Write(b[(i * MpmParticleCodec.Stride)..], mpm[i]); });
            world.SpawnMpm(mpm);
        }
        var done = 0;
        var remaining = meta.Checkpoints.Length + (meta.Final is null ? 0 : 1) +
            meta.Checkpoints.Count(c => File.Exists(Path.Combine(dir, $"after_{c}_mpm.bin")));
        void Release()
        {
            if (--remaining == 0) world.Dispose();
            if (--_pending == 0) Finish();
        }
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
            var constraintsPath = Path.Combine(dir, $"after_{checkpoint}_constraints.bin");
            if (File.Exists(constraintsPath)) CompareConstraints(name, step, world, File.ReadAllBytes(constraintsPath));
            _pending++;
            world.ReadParticles(actual =>
            {
                Compare(name, step, expected, actual);
                Release();
            });
            var mpmAfter = Path.Combine(dir, $"after_{checkpoint}_mpm.bin");
            if (!File.Exists(mpmAfter)) continue;
            var expectedMpm = Decode(File.ReadAllBytes(mpmAfter), MpmParticleCodec.Stride, b => MpmParticleCodec.Read(b));
            _pending++;
            world.ReadMpmParticles(actual =>
            {
                CompareMpm(name, step, expectedMpm, actual, meta.MpmTolerance ?? new MpmTolerance());
                Release();
            });
        }
        if (meta.Final is { } final) CompareFinal(name, world, final, reported, Release);
    }

    /// <summary>GPU constraints after a checkpoint step against the TS dump, byte for byte (blocking read).</summary>
    private void CompareConstraints(string name, int step, XpbdWorld world, byte[] expected)
    {
        if (world.ConstraintCount * ConstraintCodec.Stride != expected.Length)
        {
            _failures.Add($"{name} step {step}: {world.ConstraintCount} constraints, TS {expected.Length / ConstraintCodec.Stride}");
            return;
        }
        var actual = Decode(world.Runtime.Device.BufferGetData(world.Runtime.Buffer("constraints"), 0, (uint)expected.Length),
            ConstraintCodec.Stride, b => ConstraintCodec.Read(b));
        var wanted = Decode(expected, ConstraintCodec.Stride, b => ConstraintCodec.Read(b));
        // Lambda and damage may differ: Tint (Dawn) and naga + glslang contract float expressions differently, and
        // damage grows from (strain / threshold − 1), which turns a last-bit difference of a strain near the threshold
        // into percents. Damage also races within a dispatch (a break writes Particle.damage that neighbours read for
        // their threshold), so it can differ between two runs of the same side. Positions stay bit-exact (fixed-point
        // atomics). Everything else (broken, rest values, indices after splits) must be exact.
        var lambda = 0f;
        var damage = 0f;
        for (var i = 0; i < wanted.Length; i++)
        {
            lambda = Math.Max(lambda, Math.Abs(Lambda(actual[i]) - Lambda(wanted[i])));
            damage = Math.Max(damage, Math.Abs(Damage(actual[i]) - Damage(wanted[i])));
            if (WithoutAccumulators(actual[i]) == WithoutAccumulators(wanted[i])) continue;
            _failures.Add($"{name} step {step}: constraint {i} differs; TS {Describe(wanted[i])}, C# {Describe(actual[i])}");
            return;
        }
        var line = $"{name} step {step}: constraints match, max Δlambda {lambda:E2}, max Δdamage {damage:E2}";
        _report.Add(line);
        if (damage > MaxDamageDifference) _failures.Add($"{line} > {MaxDamageDifference}");
    }

    private const float MaxDamageDifference = 0.05f;

    private static float Damage(in Constraint c) => c.Tag switch
    {
        ConstraintTag.DistanceConstraint => c.DistanceConstraint.Damage,
        ConstraintTag.BendingConstraint => c.BendingConstraint.Damage,
        ConstraintTag.AreaConstraint => c.AreaConstraint.Damage,
        _ => 0,
    };

    private static float Lambda(in Constraint c) => c.Tag switch
    {
        ConstraintTag.DistanceConstraint => c.DistanceConstraint.Lambda,
        ConstraintTag.BendingConstraint => c.BendingConstraint.Lambda,
        ConstraintTag.AreaConstraint => c.AreaConstraint.Lambda,
        ConstraintTag.AngleConstraint => c.AngleConstraint.Lambda + c.AngleConstraint.MotorLambda,
        ConstraintTag.AnchorConstraint => c.AnchorConstraint.Lambda,
        _ => 0,
    };

    private static Constraint WithoutAccumulators(Constraint c)
    {
        c.DistanceConstraint.Lambda = 0;
        c.DistanceConstraint.Damage = 0;
        c.BendingConstraint.Lambda = 0;
        c.BendingConstraint.Damage = 0;
        c.AreaConstraint.Lambda = 0;
        c.AreaConstraint.Damage = 0;
        c.AngleConstraint.Lambda = 0;
        c.AngleConstraint.MotorLambda = 0;
        c.AnchorConstraint.Lambda = 0;
        return c;
    }

    /// <summary>Only the active variant of the union.</summary>
    private static string Describe(in Constraint c) => c.Tag switch
    {
        ConstraintTag.DistanceConstraint => c.DistanceConstraint.ToString(),
        ConstraintTag.BendingConstraint => c.BendingConstraint.ToString(),
        ConstraintTag.AreaConstraint => c.AreaConstraint.ToString(),
        ConstraintTag.AngleConstraint => c.AngleConstraint.ToString(),
        ConstraintTag.AnchorConstraint => c.AnchorConstraint.ToString(),
        _ => c.Tag.ToString(),
    };

    /// <summary>
    /// Counts after the run, then broken constraints and dead faces read from the GPU: fracture allocates split
    /// particles through atomics, so slots may differ where positions alone would not show it.
    /// </summary>
    private void CompareFinal(string name, XpbdWorld world, FinalMeta final, HashSet<int>? reported, Action release)
    {
        var counts = (world.ParticleCount, world.ConstraintCount, world.FaceCount);
        _report.Add($"{name} final: {counts.ParticleCount} particles, {counts.ConstraintCount} constraints, {counts.FaceCount} faces");
        if (counts != (final.ParticleCount, final.ConstraintCount, final.FaceCount))
            _failures.Add($"{name} final: counts {counts}, TS ({final.ParticleCount}, {final.ConstraintCount}, {final.FaceCount})");
        _pending++;
        var device = world.Runtime.Device;
        var constraintBytes = device.BufferGetData(world.Runtime.Buffer("constraints"), 0,
            (uint)(world.ConstraintCount * ConstraintCodec.Stride));
        var faceBytes = device.BufferGetData(world.Runtime.Buffer("mesh_faces"), 0, (uint)(world.FaceCount * MeshFaceCodec.Stride));
        var isBroken = Decode(constraintBytes, ConstraintCodec.Stride, b => ConstraintCodec.Read(b)).Select(c => c.Tag switch
        {
            ConstraintTag.DistanceConstraint => c.DistanceConstraint.Broken,
            ConstraintTag.BendingConstraint => c.BendingConstraint.Broken,
            ConstraintTag.AreaConstraint => c.AreaConstraint.Broken,
            ConstraintTag.AngleConstraint => c.AngleConstraint.Broken,
            ConstraintTag.AnchorConstraint => c.AnchorConstraint.Broken,
            _ => false,
        }).ToArray();
        var broken = isBroken.Count(b => b);
        if (reported != null)
        {
            // Slots still in flight may come after this; the ones that came must name broken constraints. Breaks
            // from peeling dangling edges are not reported.
            _report.Add($"{name} final: {reported.Count} constraints reported broken by events");
            if (reported.Count == 0) _failures.Add($"{name} final: no break events");
            if (reported.FirstOrDefault(i => (uint)i >= (uint)isBroken.Length || !isBroken[i], -1) is var wrong and >= 0)
                _failures.Add($"{name} final: constraint {wrong} reported broken but is not");
        }
        var dead = Decode(faceBytes, MeshFaceCodec.Stride, b => MeshFaceCodec.Read(b)).Count(f => !f.Alive);
        _report.Add($"{name} final: {broken} broken constraints (TS {final.Broken}), {dead} dead faces (TS {final.DeadFaces})");
        if (broken != final.Broken || dead != final.DeadFaces)
            _failures.Add($"{name} final: {broken} broken, {dead} dead faces; TS {final.Broken}, {final.DeadFaces}");
        release();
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
            var error = world.Runtime.ReadAsync(world.Runtime.Buffer(buffer), 0, (uint)expected.Length, actual =>
            {
                for (var i = 0; i < expected.Length; i++)
                {
                    if (actual[i] == expected[i]) continue;
                    _failures.Add($"{name}: spawned {buffer} differs at byte {i} (record {i / stride}, byte {i % stride}): " +
                        $"{actual[i]} vs TS {expected[i]}");
                    break;
                }
                if (--_pending == 0) Finish();
            });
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
        // Everything but the integrated state must match exactly: mass, flags, topology, damage (fracture writes them).
        static Particle Fixed(Particle p) => p with { Pos = default, PrevPos = default, Temp = default };
        for (var i = 0; i < expected.Length; i++)
        {
            if (Fixed(actual[i]) == Fixed(expected[i])) continue;
            _failures.Add($"{name} step {step}: particle {i} differs; TS {Fixed(expected[i])}, C# {Fixed(actual[i])}");
            break;
        }
        var line = $"{name} step {step}: max Δpos {worst:E2} (particle {worstIndex}), mean {sum / expected.Length:E2}, max Δtemp {temp:E2}";
        if (!(temp <= 1e-2f)) _failures.Add($"{line}: temperature differs");
        _report.Add(line);
        if (worst > Tolerance(step))
            _failures.Add($"{line} > {Tolerance(step):E0}; TS {expected[worstIndex].Pos}, C# {actual[worstIndex].Pos}");
    }

    /// <summary>
    /// MPM particles at a checkpoint. Positions go through fixed-point atomics and match bit for bit for the first
    /// <see cref="MpmTolerance.ExactSteps"/> steps (with surface evaporation, which hashes positions). J differs in the
    /// last bits from the start (the kernels with atomic pointer helpers come from a different Tint, TODO.md) and a
    /// fluid amplifies that; heat sums through float atomics, whose order changes between runs even in TS, so boiling
    /// and burning pick other particles sooner. After those steps only the mean drift and the material counts count.
    /// </summary>
    private void CompareMpm(string name, int step, MpmParticle[] expected, MpmParticle[] actual, MpmTolerance tolerance)
    {
        if (expected.Length != actual.Length)
        {
            _failures.Add($"{name} step {step}: {actual.Length} MPM particles, expected {expected.Length}");
            return;
        }
        var exact = step <= tolerance.ExactSteps;
        var worst = 0f;
        var worstIndex = -1;
        var sum = 0f;
        var j = 0f;
        for (var i = 0; i < expected.Length; i++)
        {
            var d = (actual[i].Pos - expected[i].Pos).Length();
            if (!float.IsFinite(d)) d = float.PositiveInfinity;
            sum += d;
            if (d > worst || worstIndex < 0) (worst, worstIndex) = (d, i);
            j = Math.Max(j, Math.Abs(actual[i].J - expected[i].J));
            if (exact && (actual[i].Material != expected[i].Material || actual[i].Mass != expected[i].Mass))
                _failures.Add($"{name} step {step}: MPM particle {i} changed material or mass; TS {expected[i]}, C# {actual[i]}");
        }
        var mean = sum / expected.Length;
        var line = $"{name} step {step}: MPM max Δpos {worst:E2} (particle {worstIndex}), mean {mean:E2}, max ΔJ {j:E2}";
        _report.Add(line);
        if (exact)
        {
            if (worst > 0)
                _failures.Add($"{line}: expected bit-exact positions; TS {expected[worstIndex].Pos}, C# {actual[worstIndex].Pos}");
            return;
        }
        if (mean > tolerance.Mean) _failures.Add($"{line}: mean > {tolerance.Mean:E0}");
        // Evaporation draws from positions: once they drift, a few different particles turn to steam.
        foreach (var material in expected.Select(q => q.Material).Concat(actual.Select(q => q.Material)).Distinct())
        {
            int Count(MpmParticle[] list) => list.Count(q => q.Material == material && q.Mass > 0);
            var (ts, cs) = (Count(expected), Count(actual));
            _report.Add($"{name} step {step}: {material} TS {ts}, C# {cs}");
            if (Math.Abs(ts - cs) > Math.Max(tolerance.MinCount, ts * tolerance.CountFraction))
                _failures.Add($"{name} step {step}: {material} TS {ts}, C# {cs}");
        }
    }

    /// <summary>MPM comparison of a scenario (meta.json mpmTolerance; these defaults otherwise).</summary>
    private sealed record MpmTolerance(int ExactSteps = 30, float Mean = 5e-3f, int MinCount = 2, float CountFraction = 0.02f);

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
