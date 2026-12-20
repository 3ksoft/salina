using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

public partial class SalinaWorld2D
{
    private const uint StateMagic = 0x4E4C4153; // "SALN"
    private const int StateVersion = 1;

    /// <summary>A saved world replaced the running one (<see cref="LoadState(byte[])"/>): ranges and indices are the
    /// saved ones.</summary>
    [Signal] public delegate void StateLoadedEventHandler();

    /// <summary>The joint each drawn spring belongs to.</summary>
    private readonly Dictionary<MeshInstance2D, SalinaJoint2D> _springJoints = new();

    /// <summary>
    /// The running world as bytes for a save game: XPBD and MPM (<see cref="WorldSnapshot"/>) and what this node and its
    /// bodies know about it (spawned ranges, joints, springs, textured faces, removed bodies, counters). Read back with
    /// <see cref="LoadState(byte[])"/> into the same scene. <paramref name="done"/> gets the bytes a few frames later
    /// (one stall on the render thread for the readback).
    /// </summary>
    public void SaveState(Action<byte[]> done)
    {
        var host = _host ?? throw new InvalidOperationException("The world is not running.");
        if (!Started) throw new InvalidOperationException("The world is still spawning.");
        host.Export(snapshot => done(EncodeState(snapshot)));
    }

    /// <summary><see cref="SaveState(Action{byte[]})"/> into a file (user://… or a path); <paramref name="done"/> gets
    /// the result of writing it.</summary>
    public void SaveState(string path, Action<Error>? done = null) => SaveState(bytes =>
    {
        using var file = Godot.FileAccess.Open(path, Godot.FileAccess.ModeFlags.Write);
        if (file == null)
        {
            done?.Invoke(Godot.FileAccess.GetOpenError());
            return;
        }
        file.StoreBuffer(bytes);
        done?.Invoke(file.GetError());
    });

    /// <summary>
    /// Replaces the running world with a saved one from <see cref="SaveState(Action{byte[]})"/> of this scene: the
    /// physics before the next step, the bodies' ranges, joints and renderers now. Nodes are found by their path from
    /// this node; a node missing now is skipped. Throws on bytes that are not a save of this layout.
    /// </summary>
    public void LoadState(byte[] bytes)
    {
        var host = _host ?? throw new InvalidOperationException("The world is not running.");
        if (!Started) throw new InvalidOperationException("The world is still spawning.");
        using var stream = new MemoryStream(bytes, false);
        using var r = new BinaryReader(stream, Encoding.UTF8);
        if (r.ReadUInt32() != StateMagic) throw new InvalidDataException("Not a SalinaWorld2D save.");
        var version = r.ReadInt32();
        if (version != StateVersion) throw new InvalidDataException($"SalinaWorld2D save version {version}, this build reads {StateVersion}.");
        var snapshot = WorldSnapshot.Read(stream);
        var nodes = ReadNodes(r);
        host.Import(snapshot);
        ApplyNodes(nodes);
    }

    /// <summary><see cref="LoadState(byte[])"/> from a file.</summary>
    public void LoadState(string path) =>
        LoadState(Godot.FileAccess.GetFileAsBytes(path) is { Length: > 0 } bytes
            ? bytes
            : throw new IOException($"Cannot read {path}: {Godot.FileAccess.GetOpenError()}."));

    /// <summary>What the nodes know about the world, keyed by path from this node.</summary>
    private sealed class NodeState
    {
        public long Steps;
        public int Broken, Compactions;
        public readonly List<(string Path, int ObjectId)> Bodies = [];
        public readonly List<(string Path, SpawnedMesh? Spawned, int Gone, float[]? Uvs)> Meshes = [];
        public readonly List<(string Path, BuiltJoint? Built)> Joints = [];
        public readonly List<(string Joint, int First, int Count, bool Visible)> Springs = [];
    }

    private byte[] EncodeState(WorldSnapshot snapshot)
    {
        using var stream = new MemoryStream();
        using (var w = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true))
        {
            w.Write(StateMagic);
            w.Write(StateVersion);
        }
        snapshot.Write(stream);
        using (var w = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true))
        {
            w.Write(StepCount);
            w.Write(BrokenCount);
            w.Write(CompactionCount);
            var bodies = _bodies.Where(kv => IsInstanceValid(kv.Value)).ToArray();
            w.Write(bodies.Length);
            foreach (var (id, node) in bodies)
            {
                w.Write(PathOf(node));
                w.Write(id);
            }
            var meshes = _solids.Cast<Node2D>().Concat(_ropes).Where(IsInstanceValid).ToArray();
            w.Write(meshes.Length);
            foreach (var node in meshes)
            {
                w.Write(PathOf(node));
                WriteMesh(w, node switch { SalinaSolid2D s => s.Spawned, SalinaRope2D r => r.Spawned, _ => null });
                w.Write(_gone.GetValueOrDefault(node, -1));
                var uvs = node is SalinaSolid2D solid && _textured.TryGetValue(solid, out var view) ? view.Uvs : null;
                w.Write(uvs?.Length ?? -1);
                foreach (var f in uvs ?? []) w.Write(f);
            }
            var joints = _joints.Where(IsInstanceValid).ToArray();
            w.Write(joints.Length);
            foreach (var joint in joints)
            {
                w.Write(PathOf(joint));
                w.Write(joint.Built.HasValue);
                if (joint.Built is not { } b) continue;
                w.Write(b.FirstConstraint);
                w.Write(b.ConstraintCount);
                WriteMesh(w, b.Axis);
                w.Write(b.EndA);
                w.Write(b.EndB);
                w.Write(b.Motor);
                w.Write(b.MotorCount);
            }
            var springs = _springs.Where(s => _springJoints.TryGetValue(s.Renderer, out var j) && IsInstanceValid(j)).ToArray();
            w.Write(springs.Length);
            foreach (var (first, count, broken, renderer) in springs)
            {
                w.Write(PathOf(_springJoints[renderer]));
                w.Write(first);
                w.Write(count);
                w.Write(renderer.Visible && broken.Count < count);
            }
        }
        return stream.ToArray();
    }

    private string PathOf(Node node) => GetPathTo(node).ToString();

    private static void WriteMesh(BinaryWriter w, SpawnedMesh? mesh)
    {
        w.Write(mesh.HasValue);
        if (mesh is not { } m) return;
        foreach (var v in new[] { m.ObjectId, m.ParticleOffset, m.ParticleCount, m.ConstraintOffset, m.ConstraintCount, m.FaceOffset, m.FaceCount })
            w.Write(v);
    }

    private static SpawnedMesh? ReadMesh(BinaryReader r)
    {
        if (!r.ReadBoolean()) return null;
        var v = new int[7];
        for (var i = 0; i < v.Length; i++) v[i] = r.ReadInt32();
        return new SpawnedMesh(v[0], v[1], v[2], v[3], v[4], v[5], v[6]);
    }

    private static NodeState ReadNodes(BinaryReader r)
    {
        var s = new NodeState { Steps = r.ReadInt64(), Broken = r.ReadInt32(), Compactions = r.ReadInt32() };
        for (var n = r.ReadInt32(); n > 0; n--) s.Bodies.Add((r.ReadString(), r.ReadInt32()));
        for (var n = r.ReadInt32(); n > 0; n--)
        {
            var path = r.ReadString();
            var spawned = ReadMesh(r);
            var gone = r.ReadInt32();
            var length = r.ReadInt32();
            float[]? uvs = length < 0 ? null : new float[length];
            for (var i = 0; i < length; i++) uvs![i] = r.ReadSingle();
            s.Meshes.Add((path, spawned, gone, uvs));
        }
        for (var n = r.ReadInt32(); n > 0; n--)
        {
            var path = r.ReadString();
            BuiltJoint? built = null;
            if (r.ReadBoolean())
            {
                var (first, count, axis) = (r.ReadInt32(), r.ReadInt32(), ReadMesh(r));
                built = new BuiltJoint(first, count, axis, r.ReadInt32(), r.ReadInt32(), r.ReadInt32(), r.ReadInt32());
            }
            s.Joints.Add((path, built));
        }
        for (var n = r.ReadInt32(); n > 0; n--) s.Springs.Add((r.ReadString(), r.ReadInt32(), r.ReadInt32(), r.ReadBoolean()));
        return s;
    }

    /// <summary>Saved node state onto this scene's nodes, and the renderers that draw from it.</summary>
    private void ApplyNodes(NodeState s)
    {
        (StepCount, BrokenCount, CompactionCount) = (s.Steps, s.Broken, s.Compactions);
        Particles = [];
        ObjectReport = null;
        _bodies.Clear();
        _gone.Clear();
        foreach (var (path, id) in s.Bodies)
            if (GetNodeOrNull<Node2D>(path) is { } node) _bodies[id] = node;
        _colorImage.Fill(Colors.Transparent);
        foreach (var (path, spawned, gone, uvs) in s.Meshes)
        {
            var node = GetNodeOrNull<Node2D>(path);
            if (gone >= 0 && node != null) _gone[node] = gone;
            if (node is SalinaSolid2D solid)
            {
                solid.Spawned = spawned;
                if (_textured.TryGetValue(solid, out var view)) ShowTextured(solid, view.Renderer, uvs ?? []);
                else if (spawned is { } m) _colorImage.SetPixel(m.ObjectId, 0, solid.Color);
            }
            else if (node is SalinaRope2D rope)
            {
                rope.Spawned = spawned;
                if (!_ropeRenderers.TryGetValue(rope, out var renderer)) continue;
                var count = spawned?.ParticleCount ?? 0;
                renderer.Visible = count >= 2;
                if (count < 2) continue;
                ((ShaderMaterial)renderer.Material).SetShaderParameter("first", spawned!.Value.ParticleOffset);
                renderer.Mesh = PlaceholderMesh((count - 1) * 6);
            }
        }
        _colors?.Update(_colorImage);
        foreach (var (path, built) in s.Joints)
            if (GetNodeOrNull<SalinaJoint2D>(path) is { } joint) joint.Built = built;
        foreach (var (path, first, count, visible) in s.Springs)
        {
            if (GetNodeOrNull<SalinaJoint2D>(path) is not { } joint) continue;
            var i = _springs.FindIndex(x => _springJoints.GetValueOrDefault(x.Renderer) == joint);
            if (i < 0) continue;
            var renderer = _springs[i].Renderer;
            _springs[i] = (first, count, new HashSet<int>(), renderer);
            var ends = joint.Built is { } b ? (b.EndA, b.EndB) : (-1, -1);
            renderer.Visible = visible && ends.Item1 >= 0 && ends.Item2 >= 0;
            var material = (ShaderMaterial)renderer.Material;
            material.SetShaderParameter("end_a", Math.Max(0, ends.Item1));
            material.SetShaderParameter("end_b", Math.Max(0, ends.Item2));
        }
        // Sensors whole again (targets may have other objectIds), their readings from zero.
        foreach (var sensor in _sensorNodes)
            if (IsInstanceValid(sensor)) sensor.ResetReadings();
        _sentSensors = [];
        SyncSensors(false);
        EmitSignal(SignalName.StateLoaded);
    }

    /// <summary>A textured body's renderer for its saved faces.</summary>
    private void ShowTextured(SalinaSolid2D solid, MeshInstance2D renderer, float[] uvs)
    {
        var faces = uvs.Length / 6;
        renderer.Visible = faces > 0 && solid.Spawned != null;
        if (renderer.Visible)
        {
            var material = (ShaderMaterial)renderer.Material;
            material.SetShaderParameter("first_face", solid.Spawned!.Value.FaceOffset);
            material.SetShaderParameter("uvs", UvTexture(uvs));
            renderer.Mesh = PlaceholderMesh(faces * 3);
        }
        _textured[solid] = (renderer, uvs);
    }
}
