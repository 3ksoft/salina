using System;
using System.Linq;
using Godot;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// SalinaWorld2D demo: drag bodies by their nearest particle, Space rebuilds the world. With --smoke-test it checks
/// the nodes (spawn, landing on a box and a circle collider, holes, pinning, drawing from faces, a rope tied to a
/// body) and quits.
/// </summary>
public partial class PolygonDemo : Node2D
{
	private SalinaWorld2D _world = null!;
	private int _held = -1;
	private bool _picking;

	public override void _Ready()
	{
		_world = GetParent<SalinaWorld2D>();
		var args = OS.GetCmdlineUserArgs();
		if (Array.Exists(args, arg => arg == "--smoke-test"))
			Callable.From(SmokeTest).CallDeferred();
		// --screenshot=<png>[,<frames>]: the scene as it plays, after <frames> frames (default 120).
		if (Array.Find(args, arg => arg.StartsWith("--screenshot=")) is { } shot)
		{
			var parts = shot["--screenshot=".Length..].Split(',');
			Screenshot(parts[0], parts.Length > 1 ? int.Parse(parts[1]) : 120);
		}
	}

	private async void Screenshot(string path, int frames)
	{
		for (var i = 0; i < frames; i++) await ToSignal(GetTree(), SceneTree.SignalName.PhysicsFrame);
		await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
		GetViewport().GetTexture().GetImage().SavePng(path);
		GetTree().Quit();
	}

	public override void _UnhandledInput(InputEvent input)
	{
		if (input.IsActionPressed("ui_accept"))
		{
			_held = -1;
			_world.Start();
		}
		if (input is not InputEventMouseButton { ButtonIndex: MouseButton.Left } button) return;
		Release();
		if (!button.Pressed || _picking) return;
		// Pick from fresh positions: the readback lands a few frames later.
		_picking = true;
		_world.ReadParticles(() =>
		{
			_picking = false;
			if (Input.IsMouseButtonPressed(MouseButton.Left)) _held = _world.ParticleAt(_world.GetLocalMousePosition());
		});
	}

	private void Release()
	{
		if (_held >= 0) _world.Pin(_held, null);
		_held = -1;
	}

	public override void _PhysicsProcess(double delta)
	{
		if (_held < 0) return;
		if (!Input.IsMouseButtonPressed(MouseButton.Left)) Release();
		else _world.Pin(_held, _world.GetLocalMousePosition().Clamp(Vector2.Zero, GetViewportRect().Size));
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

	/// <summary>Positions (this node's pixels) of a solid's particles from the last readback.</summary>
	private Vector2[] Points(SalinaSolid2D solid) => Points(solid.Spawned, solid.Name);
	private Vector2[] Points(SalinaRope2D rope) => Points(rope.Spawned, rope.Name);

	private Vector2[] Points(Salina.GodotRuntime.SpawnedMesh? spawned, string name)
	{
		var s = spawned ?? throw new InvalidOperationException($"{name} was not spawned.");
		return Enumerable.Range(s.ParticleOffset, s.ParticleCount).Select(i => _world.FromSim(_world.Particles[i].Pos)).ToArray();
	}

	/// <summary>The particle with the most neighbours: inside the body, where faces cover the pixel.</summary>
	private static Vector2 Interior(Vector2[] points, float spacing) =>
		points.MaxBy(p => points.Count(q => q.DistanceTo(p) < spacing * 1.5f));

	private async System.Threading.Tasks.Task ExpectColor(Vector2 at, Color color, string what)
	{
		await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
		using var image = GetViewport().GetTexture().GetImage();
		var pixel = image.GetPixelv((Vector2I)(_world.GetGlobalTransformWithCanvas() * at));
		if (!(Math.Abs(pixel.R - color.R) < 0.1f && Math.Abs(pixel.G - color.G) < 0.1f && Math.Abs(pixel.B - color.B) < 0.1f))
			throw new InvalidOperationException($"{what}: pixel at {at} is {pixel}, expected {color}");
	}

	private async void SmokeTest()
	{
		try
		{
			SetPhysicsProcess(false);
			_world.Paused = true;
			await TestAreaConstraint();
			await TestPendingReset();
			var solid = _world.GetNode<SalinaSolid2D>("Solid");
			var pebble = _world.GetNode<SalinaSolid2D>("Pebble");
			var pane = _world.GetNode<SalinaSolid2D>("Pane");
			if (_world.Materials.Length != 15 || _world.Materials.Any(m => m == null))
				throw new InvalidOperationException($"Expected the 15 bosho-trash materials, got {_world.Materials.Length}.");
			var broken = new System.Collections.Generic.HashSet<int>();
			_world.ConstraintsBroken += ids => broken.UnionWith(ids);
			for (var frame = 0; !_world.Started; frame++)
			{
				if (frame == 120) throw new TimeoutException("Spawn timed out.");
				await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
			}
			await _world.StepAndRead(1);
			var start = Points(solid);
			var spacing = solid.Spacing * _world.PixelsPerUnit;
			// The hole (Window, a child polygon) leaves no particles inside it.
			var window = solid.GetNode<Polygon2D>("Window");
			var hole = window.Polygon.Select(p => _world.ToLocal(window.GlobalTransform * p)).ToArray();
			// Particles of the hole's outline sit on its edges.
			float ToEdge(Vector2 p) => Enumerable.Range(0, hole.Length)
				.Min(k => p.DistanceTo(Geometry2D.GetClosestPointToSegment(p, hole[k], hole[(k + 1) % hole.Length])));
			var inside = start.Where(p => Geometry2D.IsPointInPolygon(p, hole) && ToEdge(p) > spacing / 2).ToArray();
			if (inside.Length > 0) throw new InvalidOperationException($"{inside.Length} particles inside the hole, e.g. {inside[0]}.");
			await ExpectColor(Interior(start, spacing), solid.Color, "Solid before the drop");
			// The rope is drawn from its particles, Line2D.Width wide.
			var swing = _world.GetNode<SalinaRope2D>("Swing");
			var weight = _world.GetNode<SalinaSolid2D>("Weight");
			var rope = Points(swing);
			var pivot = rope[0];
			await ExpectColor((rope[rope.Length / 2] + rope[rope.Length / 2 + 1]) / 2, swing.DefaultColor, "Rope");

			// Free drop onto the platform (top at y = 380): the lowest particle rests one radius above it.
			var radius = solid.Radius * _world.PixelsPerUnit;
			var ballCenter = _world.GetNode<CollisionShape2D>("Obstacles/Ball").GlobalPosition;
			// 5 s: the solid lands, bounces and rocks on (Salina's default damping is almost none). It never sinks into
			// the platform and lies on it at the end.
			var closest = float.PositiveInfinity;
			var deepest = float.NegativeInfinity;
			Vector2[] landed = [];
			for (var frame = 0; frame < 30; frame++)
			{
				await _world.StepAndRead(10);
				closest = Math.Min(closest, Points(pebble).Min(p => p.DistanceTo(ballCenter)));
				landed = Points(solid);
				deepest = Math.Max(deepest, landed.Max(p => p.Y));
			}
			var bottom = landed.Max(p => p.Y);
			if (!landed.All(p => p.IsFinite()) || !(Math.Abs(bottom - (380 - radius)) < 2) || deepest > 380 - radius + 2)
				throw new InvalidOperationException($"Platform missed: lowest particle at {bottom} (deepest {deepest}), expected {380 - radius}");
			// The pebble never sinks into the ball (radius 65).
			var pebbleRadius = pebble.Radius * _world.PixelsPerUnit;
			if (!(closest > 65 + pebbleRadius - 2))
				throw new InvalidOperationException($"Pebble inside the ball: {closest} from its center");
			await ExpectColor(Interior(landed, spacing), solid.Color, "Solid after landing");
			// Bosho-trash glass breaks at 6 % strain and shatters on the floor; bosho rock holds up to 50 %.
			int BrokenIn(SalinaSolid2D body) => body.Spawned is { } s
				? broken.Count(i => i >= s.ConstraintOffset && i < s.ConstraintOffset + s.ConstraintCount) : 0;
			if (BrokenIn(pane) == 0) throw new InvalidOperationException("The glass pane survived the fall.");
			if (BrokenIn(solid) != 0) throw new InvalidOperationException($"The rock broke: {BrokenIn(solid)} constraints.");
			// The rope's end tied itself to the weight, so it swings below the pinned start instead of falling. The
			// weight is styrofoam: a heavier one stretches the rope (wood 2.7×, metal 4×), since 16 Jacobi iterations
			// do not carry its weight along 13 links (the same solver as the web sandbox).
			var swung = Points(swing);
			var hanging = Points(weight).Aggregate(Vector2.Zero, (a, p) => a + p) / weight.Spawned!.Value.ParticleCount;
			var reach = pivot.DistanceTo(hanging);
			if (!swung.All(p => p.IsFinite()) || !(swung[0].DistanceTo(pivot) < 0.5f))
				throw new InvalidOperationException($"Rope start moved: {swung[0]}, pinned at {pivot}");
			if (!(reach > 120 && reach < 200))
				throw new InvalidOperationException($"Weight {reach} px from the pivot at {hanging} (rope 120 px): " +
					$"it fell or the rope stretched, rope end at {swung[^1]}.");

			// Pin the particle nearest to the solid's first outline point and drag it 30 px right.
			var index = _world.ParticleAt(landed[0], 1);
			if (index != solid.Spawned!.Value.ParticleOffset) throw new InvalidOperationException($"Picked {index}.");
			var target = landed[0] + new Vector2(30, -20);
			_world.Pin(index, target);
			await _world.StepAndRead(20);
			var held = _world.FromSim(_world.Particles[index].Pos);
			if (!(held.DistanceTo(target) < 0.5f)) throw new InvalidOperationException($"Pin failed: {held}, expected {target}");
			_world.Pin(index, null);
			await _world.StepAndRead(60);
			GD.Print($"Salina world smoke test passed. Lowest particle {bottom:F2} px, pebble {closest:F1} px from the ball, " +
				$"pin {held}, glass pane {BrokenIn(pane)} broken constraints, weight {reach:F1} px from the rope's pivot.");
			GetTree().Quit();
		}
		catch (Exception error)
		{
			GD.PushError(error.ToString());
			GetTree().Quit(1);
		}
	}
}
