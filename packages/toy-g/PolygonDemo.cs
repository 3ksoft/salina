using System;
using System.Collections.Generic;
using System.Linq;
using Godot;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// SalinaWorld2D demo (see <see cref="SalinaDemo"/>). The smoke test checks the nodes: spawn, landing on a box and a
/// circle collider, holes, pinning, drawing from faces, a rope tied to a body.
/// </summary>
public partial class PolygonDemo : SalinaDemo
{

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

	protected override async System.Threading.Tasks.Task SmokeTest()
	{
		await TestAreaConstraint();
		await TestPendingReset();
		var solid = World.GetNode<SalinaSolid2D>("Solid");
		var pebble = World.GetNode<SalinaSolid2D>("Pebble");
		var pane = World.GetNode<SalinaSolid2D>("Pane");
		if (World.Materials.Length != 15 || World.Materials.Any(m => m == null))
			throw new InvalidOperationException($"Expected the 15 bosho-trash materials, got {World.Materials.Length}.");
		// Counted per body when the event comes: indices are in the layout of that moment (compaction renumbers them).
		var broken = new System.Collections.Generic.Dictionary<SalinaSolid2D, int>();
		World.ConstraintsBroken += ids =>
		{
			foreach (var body in new[] { solid, pane })
				if (body.Spawned is { } s)
					broken[body] = broken.GetValueOrDefault(body) +
						ids.Count(i => i >= s.ConstraintOffset && i < s.ConstraintOffset + s.ConstraintCount);
		};
		await World.StepAndRead(1);
		var start = Points(solid);
		var spacing = solid.Spacing * World.PixelsPerUnit;
		// The hole (Window, a child polygon) leaves no particles inside it.
		var window = solid.GetNode<Polygon2D>("Window");
		var hole = window.Polygon.Select(p => World.ToLocal(window.GlobalTransform * p)).ToArray();
		// Particles of the hole's outline sit on its edges.
		float ToEdge(Vector2 p) => Enumerable.Range(0, hole.Length)
			.Min(k => p.DistanceTo(Geometry2D.GetClosestPointToSegment(p, hole[k], hole[(k + 1) % hole.Length])));
		var inside = start.Where(p => Geometry2D.IsPointInPolygon(p, hole) && ToEdge(p) > spacing / 2).ToArray();
		if (inside.Length > 0) throw new InvalidOperationException($"{inside.Length} particles inside the hole, e.g. {inside[0]}.");
		await ExpectColor(Interior(start, spacing), solid.Color, "Solid before the drop");
		// The rope is drawn from its particles, Line2D.Width wide.
		var swing = World.GetNode<SalinaRope2D>("Swing");
		var weight = World.GetNode<SalinaSolid2D>("Weight");
		var rope = Points(swing);
		var pivot = rope[0];
		await ExpectColor((rope[rope.Length / 2] + rope[rope.Length / 2 + 1]) / 2, swing.DefaultColor, "Rope");

		// Free drop onto the platform (top at y = 380): the lowest particle rests one radius above it.
		var radius = solid.Radius * World.PixelsPerUnit;
		var ballCenter = World.GetNode<CollisionShape2D>("Obstacles/Ball").GlobalPosition;
		// 5 s: the solid lands, bounces and rocks on (Salina's default damping is almost none). It never sinks into
		// the platform and lies on it at the end.
		var closest = float.PositiveInfinity;
		var deepest = float.NegativeInfinity;
		Vector2[] landed = [];
		for (var frame = 0; frame < 30; frame++)
		{
			await World.StepAndRead(10);
			closest = Math.Min(closest, Points(pebble).Min(p => p.DistanceTo(ballCenter)));
			landed = Points(solid);
			deepest = Math.Max(deepest, landed.Max(p => p.Y));
		}
		var bottom = landed.Max(p => p.Y);
		if (!landed.All(p => p.IsFinite()) || !(Math.Abs(bottom - (380 - radius)) < 2) || deepest > 380 - radius + 2)
			throw new InvalidOperationException($"Platform missed: lowest particle at {bottom} (deepest {deepest}), expected {380 - radius}");
		// The pebble never sinks into the ball (radius 65).
		var pebbleRadius = pebble.Radius * World.PixelsPerUnit;
		if (!(closest > 65 + pebbleRadius - 2))
			throw new InvalidOperationException($"Pebble inside the ball: {closest} from its center");
		await ExpectColor(Interior(landed, spacing), solid.Color, "Solid after landing");
		// Bosho-trash glass breaks at 6 % strain and shatters on the floor; bosho rock holds up to 50 %.
		int BrokenIn(SalinaSolid2D body) => broken.GetValueOrDefault(body);
		if (BrokenIn(pane) == 0) throw new InvalidOperationException("The glass pane survived the fall.");
		if (BrokenIn(solid) != 0) throw new InvalidOperationException($"The rock broke: {BrokenIn(solid)} constraints.");
		// The rope's end tied itself to the weight, so it swings below the pinned start instead of falling. The
		// weight is metal, ~1500 rope nodes heavy: tethers from the pinned start keep the rope its length (without
		// them 16 Jacobi iterations do not carry the load along 13 links and it stretched 2×). The rope is fabric at
		// Stiffness 100: at 1 fabric is a rubber band under this load (2.3×), tethers or not. The weight hangs lower
		// than the rope's end on its tie, which is soft (base compliance times the fabric and metal average).
		var swung = Points(swing);
		var hanging = Centroid(Points(weight));
		var reach = pivot.DistanceTo(hanging);
		var stretched = pivot.DistanceTo(swung[^1]);
		if (!swung.All(p => p.IsFinite()) || !(swung[0].DistanceTo(pivot) < 0.5f))
			throw new InvalidOperationException($"Rope start moved: {swung[0]}, pinned at {pivot}");
		if (!(stretched < 132))
			throw new InvalidOperationException($"Rope end {stretched} px from the pivot (rope 120 px): it stretched.");
		if (!(reach > 120 && reach < 220))
			throw new InvalidOperationException($"Weight {reach} px from the pivot at {hanging}: it fell, rope end at {swung[^1]}.");

		// Pin the particle nearest to the solid's first outline point and drag it 30 px right.
		var index = World.ParticleAt(landed[0], 1);
		if (index != solid.Spawned!.Value.ParticleOffset) throw new InvalidOperationException($"Picked {index}.");
		var target = landed[0] + new Vector2(30, -20);
		World.Pin(index, target);
		await World.StepAndRead(20);
		var held = World.FromSim(World.Particles[index].Pos);
		if (!(held.DistanceTo(target) < 0.5f)) throw new InvalidOperationException($"Pin failed: {held}, expected {target}");
		World.Pin(index, null);
		await World.StepAndRead(60);
		GD.Print($"Salina world smoke test passed. Lowest particle {bottom:F2} px, pebble {closest:F1} px from the ball, " +
			$"pin {held}, glass pane {BrokenIn(pane)} broken constraints, rope end {stretched:F1} px and weight {reach:F1} px from the rope's pivot.");
	}
}
