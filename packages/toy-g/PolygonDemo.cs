using System;
using Godot;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

public partial class PolygonDemo : Node2D
{
	private SalinaWorld2D _world = null!;
	private XpbdSolid? _held;
	private int _vertex;
	private Vector2? _pick;

	public override void _Ready()
	{
		_world = GetParent<SalinaWorld2D>();
		_world.Ready += () => _world.AddHandles(this);
		if (Array.Exists(OS.GetCmdlineUserArgs(), arg => arg == "--smoke-test"))
			Callable.From(SmokeTest).CallDeferred();
	}

	private Vector2 PositionOf(XpbdSolid solid, int index) => _world.SnapshotPosition(solid, index);

	public override void _UnhandledInput(InputEvent input)
	{
		if (input.IsActionPressed("ui_accept"))
		{
			_held = null;
			_pick = null;
			_world.ResetSolids();
		}
		if (input is not InputEventMouseButton { ButtonIndex: MouseButton.Left } button) return;
		ReleaseVertex();
		_pick = button.Pressed ? _world.GetLocalMousePosition() : null;
		if (button.Pressed) _world.RequestPick();
	}

	private void ReleaseVertex()
	{
		if (_held != null && IsInstanceValid(_held)) _world.PinVertex(_held, _vertex, null);
		_held = null;
	}

	public override void _PhysicsProcess(double delta)
	{
		if (_pick is Vector2 mouse && _world.TryPick(mouse, out _held, out _vertex)) _pick = null;
		if (_held != null)
		{
			if (!IsInstanceValid(_held) || !Input.IsMouseButtonPressed(MouseButton.Left)) ReleaseVertex();
			else _world.PinVertex(_held, _vertex, _world.GetLocalMousePosition().Clamp(Vector2.Zero, GetViewportRect().Size));
		}
	}

	// Two fixed vertices and no distance links: only the signed area can restore the third vertex.
	private async System.Threading.Tasks.Task TestAreaConstraint()
	{
		var mesh = new XpbdMesh();
		mesh.AddSolid([new(2, 2), new(2, 4), new(4, 2)], [0, 1, 2], 3, 0, 0, false);
		var area = mesh.Constraints[^1];
		var particles = mesh.Particles.ToArray();
		if (area.AreaConstraint.RestValue != -2 || Array.Exists(particles, p => p.Mass != 2))
			throw new InvalidOperationException("Incorrect triangle winding or mass.");
		particles[0].IsStatic = particles[1].IsStatic = true;
		particles[2].Pos = particles[2].PrevPos = new SimVector(3, 2);
		using var simulation = new XpbdSimulation(particles, [area], new(0, 0, 8, 8),
			SimVector.Zero, 1f / 60, substeps: 1, iterations: 1);
		simulation.Step();
		for (var frame = 0; !simulation.TryReadParticles(particles); frame++)
		{
			if (frame == 120) throw new TimeoutException("Area readback timed out.");
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
		if (!(SimVector.Distance(particles[2].Pos, new SimVector(4, 2)) < 0.001f))
			throw new InvalidOperationException($"Area constraint failed: {particles[2].Pos}");
		GD.Print("Salina signed area smoke test passed.");
	}

	private async System.Threading.Tasks.Task TestPendingReset()
	{
		Salina.Gpu.Particle[] particles = [new()
		{
			Pos = new(2, 2), PrevPos = new(2, 2), Mass = 1, Radius = 0.05f,
		}];
		using var sim = new XpbdSimulation(particles, [], new(0, 0, 8, 8),
			SimVector.Zero, 1f / 60, substeps: 1, iterations: 1);
		sim.Step();
		await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		// Reset before the first result is consumed, then push without uploading a stale position.
		particles[0].Pos = particles[0].PrevPos = new SimVector(4, 3);
		sim.ReplaceParticles(particles);
		sim.Push(0, 36);
		sim.Step();
		for (var frame = 0; !sim.TryReadParticles(particles); frame++)
		{
			if (frame == 120) throw new TimeoutException("Reset readback timed out.");
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
		if (!(SimVector.Distance(particles[0].Pos, new SimVector(4.01f, 3)) < 0.0001f))
			throw new InvalidOperationException($"Reset or force failed: {particles[0].Pos}");
		GD.Print("Salina pending reset and force smoke test passed.");
	}

	private async System.Threading.Tasks.Task TestColliders()
	{
		var colliders = new System.Collections.Generic.List<Salina.Gpu.Collider>();
		_world.GetNode<SalinaCollider2D>("Obstacles").Collect(colliders, 60f);
		Salina.Gpu.Particle Probe(float x, float y) => new()
		{
			Pos = new(x / 60, y / 60), PrevPos = new(x / 60, y / 60), Radius = 0.05f, Mass = 1,
		};
		// Start one pixel outside each surface. The particle radius is three pixels.
		Salina.Gpu.Particle[] particles = [Probe(465, 379), Probe(800, 399), Probe(100, 379)];
		using var sim = new XpbdSimulation(particles, [], new(0, 0, 16, 9), SimVector.Zero,
			1f / 60, 1, 1, colliders: colliders.ToArray());
		sim.Step();
		for (var frame = 0; !sim.TryReadParticles(particles); frame++)
		{
			if (frame == 120) throw new TimeoutException("Collider readback timed out.");
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
		float[] expected = [377, 397, 379];
		for (var i = 0; i < particles.Length; i++)
			if (!(Math.Abs(particles[i].Pos.Y * 60 - expected[i]) < 0.01f))
				throw new InvalidOperationException($"Collider probe {i} failed: {particles[i].Pos}");
		GD.Print("Salina box and circle smoke test passed.");
	}

	private async System.Threading.Tasks.Task TestRenderedSolid(XpbdSolid solid)
	{
		await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
		using var image = GetViewport().GetTexture().GetImage();
		var a = PositionOf(solid, 0);
		var inside = a.Lerp((PositionOf(solid, 1) + PositionOf(solid, 5)) / 2, 0.3f);
		var fill = image.GetPixelv((Vector2I)inside);
		var handle = image.GetPixelv((Vector2I)a);
		if (fill.G < 0.6f || fill.B < 0.6f || fill.R > 0.6f || handle.R < 0.85f)
			throw new InvalidOperationException($"Unexpected GPU polygon at {inside}: {fill}, handle at {a}: {handle}");
	}

	private async void SmokeTest()
	{
		try
		{
			SetPhysicsProcess(false);
			_world.SetPhysicsProcess(false);
			await TestAreaConstraint();
			await TestPendingReset();
			await TestColliders();
			var solid = _world.GetNode<XpbdSolid>("Solid");
			_world.ResetSolids();
			var start = PositionOf(solid, 0);
			_world.SetPhysicsProcess(true);
			_world.RequestPick();
			XpbdSolid? picked;
			int index;
			for (var frame = 0; !_world.TryPick(start, out picked, out index); frame++)
			{
				if (frame == 120) throw new TimeoutException("Picking timed out.");
				await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
			}
			_world.SetPhysicsProcess(false);
			if (picked != solid || index != 0) throw new InvalidOperationException("Picking failed.");
			_world.ResetSolids();
			var target = start + new Vector2(30, 0);
			_held = solid;
			_vertex = 0;
			_world.PinVertex(solid, _vertex, target);
			await _world.StepAndWait(10);
			if (!PositionOf(solid, 0).IsEqualApprox(target)) throw new InvalidOperationException("Pin failed.");
			await TestRenderedSolid(solid);
			ReleaseVertex();
			await _world.StepAndWait(60);
			var end = PositionOf(solid, 0);
			if (!end.IsFinite() || end.Y < start.Y + 60) throw new InvalidOperationException("Release failed.");
			await TestRenderedSolid(solid);
			// Observe first contact on a free drop, independently of the subsequent bounce.
			_world.ResetSolids();
			await _world.StepAndWait(40);
			var bottom = float.NegativeInfinity;
			var vertices = solid.Polygon.Length;
			for (var frame = 0; frame < 20 && bottom < 376.99f; frame++)
			{
				await _world.StepAndWait(1);
				for (var i = 0; i < vertices; i++)
					bottom = Math.Max(bottom, PositionOf(solid, i).Y);
			}
			if (!(Math.Abs(bottom - 377) < 0.1f)) throw new InvalidOperationException($"Platform missed: {bottom}");
			await TestRenderedSolid(solid);
			_world.ResetSolids();
			if (!PositionOf(solid, 0).IsEqualApprox(start)) throw new InvalidOperationException("Reset failed.");
			await TestRenderedSolid(solid);
			GD.Print($"Salina polygon smoke test passed. Vertex: {start} -> {target} -> {end}");
			GetTree().Quit();
		}
		catch (Exception error)
		{
			GD.PushError(error.ToString());
			GetTree().Quit(1);
		}
	}
}
