using System;
using Godot;
using Salina.GodotRuntime;
using Salina.Gpu;
using SimVector = System.Numerics.Vector2;
using SimBounds = System.Numerics.Vector4;

public partial class RopeDemo : Node2D
{
    private const float StepSeconds = 1f / 60f;
    private const int Substeps = 2;
    private const float Spacing = 0.42f;
    private const float PixelsPerUnit = 60f;
    private static readonly SimVector Anchor = new(6, 2.2f);
    private static readonly Color RopeColor = new(0.35f, 0.82f, 0.79f);
    private static readonly Color EndColor = new(1, 0.69f, 0.32f);
    private readonly Particle[] _particles = new Particle[14];
    private XpbdSimulation? _simulation;

    public override void _Ready()
    {
        try
        {
            ResetParticles();
            var links = new Constraint[_particles.Length - 1];
            for (var i = 0; i < links.Length; i++)
                links[i] = XpbdMesh.Distance(i, i + 1, Spacing, 1e-7f, isRope: true);
            _simulation = new XpbdSimulation(_particles, links, new SimBounds(0, 0, 16, 9),
                new SimVector(0, 9.81f), StepSeconds, Substeps, iterations: 16);
            if (Array.Exists(OS.GetCmdlineUserArgs(), arg => arg == "--smoke-test"))
                SmokeTest();
            else if (DemoSwitcher.IsInteractive())
                AddChild(new DemoSwitcher(), false, InternalMode.Back);
        }
        catch (Exception error)
        {
            GD.PushError(error.ToString());
            GetTree().Quit(1);
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_simulation == null) return;
        if (Input.IsActionJustPressed("ui_accept"))
        {
            ResetParticles();
            _simulation.ReplaceParticles(_particles);
        }
        var direction = Input.GetAxis("ui_left", "ui_right");
        if (direction != 0)
        {
            _simulation.Push(_particles.Length - 1, direction * 24f * Substeps * _particles[^1].Mass);
        }
        _simulation.Step();
        if (_simulation.TryReadParticles(_particles)) QueueRedraw();
    }

    public override void _Draw()
    {
        if (_simulation == null) return;
        for (var i = 1; i < _particles.Length; i++)
            DrawLine(ScreenPosition(i - 1), ScreenPosition(i), RopeColor, 3f, true);
        for (var i = 1; i < _particles.Length - 1; i++)
            DrawCircle(ScreenPosition(i), 4f, RopeColor);
        DrawCircle(ScreenPosition(0), 8f, Colors.White);
        DrawCircle(ScreenPosition(_particles.Length - 1), 13f, EndColor);
    }

    public override void _ExitTree() => _simulation?.Dispose();

    private Vector2 ScreenPosition(int index)
    {
        var pos = _particles[index].Pos;
        return new Vector2(pos.X, pos.Y) * PixelsPerUnit;
    }

    private void ResetParticles()
    {
        for (var i = 0; i < _particles.Length; i++)
        {
            var position = Anchor + new SimVector(i * Spacing, 0);
            _particles[i] = new Particle
            {
                Pos = position, PrevPos = position, IsStatic = i == 0,
                Mass = i == _particles.Length - 1 ? 2f : 1f,
                Radius = i == _particles.Length - 1 ? 0.22f : 0.08f,
                Friction = 0.4f, Temp = 20f,
                Material = SolidType.Fabric,
            };
        }
    }

    private async void SmokeTest()
    {
        SetPhysicsProcess(false);
        try
        {
            var initialEnd = _particles[^1].Pos;
            var step = _simulation!.Step(60);
            for (var frame = 0; !_simulation.TryReadParticles(_particles, step); frame++)
            {
                if (frame == 120) throw new TimeoutException("Rope readback timed out.");
                await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
            }
            CheckRope(initialEnd);
            GetTree().Quit();
        }
        catch (Exception error)
        {
            GD.PushError(error.ToString());
            GetTree().Quit(1);
        }
    }

    private void CheckRope(SimVector initialEnd)
    {
        if (_particles[0].Pos != Anchor || !(_particles[^1].Pos.Y > initialEnd.Y + 1f))
            throw new InvalidOperationException("GPU readback did not show a fixed anchor and a falling rope.");
        for (var i = 1; i < _particles.Length; i++)
        {
            var length = SimVector.Distance(_particles[i - 1].Pos, _particles[i].Pos);
            if (!(MathF.Abs(length - Spacing) < 0.05f))
                throw new InvalidOperationException($"Link {i - 1} has length {length}, expected {Spacing}.");
        }
        GD.Print($"Salina GPU smoke test passed. Tail: {initialEnd} -> {_particles[^1].Pos}");
    }
}
