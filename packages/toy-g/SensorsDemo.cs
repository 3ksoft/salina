using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

/// <summary>
/// Gameplay readings: a ball falls into a basket (a region sensor on the ball), a glass pane cracks (a break sensor and
/// contact sounds), water fills a tank (a region sensor with MPM) and a drain counts the water it takes (an absorb
/// sensor). The world reports every body and the ball's contacts.
/// </summary>
public partial class SensorsDemo : SalinaDemo
{
	protected override async Task SmokeTest()
	{
		var goal = World.GetNode<SalinaSensor2D>("Goal");
		var cracks = World.GetNode<SalinaSensor2D>("Cracks");
		var level = World.GetNode<SalinaSensor2D>("Level");
		var drained = World.GetNode<SalinaSensor2D>("Drained");
		var (triggered, released, updates, impacts, loudest) = (0, 0, 0, 0, 0f);
		goal.Triggered += () => triggered++;
		goal.Released += () => released++;
		goal.Updated += () => updates++;
		World.Impact += (_, energy, _, _) =>
		{
			impacts++;
			loudest = Math.Max(loudest, energy);
		};

		// The ball's contacts are reported only for its group.
		var ball = World.GetNode<SalinaSolid2D>("Ball").Spawned ?? throw new InvalidOperationException("No ball.");
		await World.StepAndRead(0);
		var group = (int)World.Particles[ball.ParticleOffset].CollisionGroupId;
		await Query(world =>
		{
			world.Groups.SetContactReport(group, true);
			return world.Sensors.Count;
		});
		// The goal waited for the ball: off until the first tick after the spawn, then on with its objectId.
		World.StepOnce();
		var sensors = await Query(world => world.Sensors.ToArray());
		if (sensors.Length != 4 || sensors[0].RegionSensor is not { Enabled: true } goalSensor ||
			goalSensor.ObjectId != ball.ObjectId || sensors[1].BreakSensor.ObjectId == 0 ||
			!sensors[2].RegionSensor.IncludeMpm || sensors[3].AbsorbSensor.Tally != 1)
			throw new InvalidOperationException($"Sensors in the world: {string.Join(", ", sensors.Select(s => s.Tag))}");

		await StepFrames(150);
		// The ball landed about a second ago and still settles in small hops, touching the floor only in some steps:
		// contacts and speed are taken over the next half second of reports (one per frame). The hops end by step ~225;
		// the octagon then only rocks, slower and slower.
		var (reports, support, slowest) = (0, 0L, float.MaxValue);
		var flags = ContactFlags.None;
		void OnReport()
		{
			var r = World.ObjectReport!;
			var c = r.Contacts(group);
			reports++;
			support = Math.Max(support, c.Support.Count);
			flags |= c.Flags;
			slowest = Math.Min(slowest, r.Velocity(ball.ObjectId).Length());
		}
		World.ObjectReported += OnReport;
		await StepFrames(30);
		World.ObjectReported -= OnReport;

		var report = World.ObjectReport ?? throw new InvalidOperationException("No object report.");
		var center = World.FromSim(report.Centroid(ball.ObjectId));
		var bounds = report.Bounds(ball.ObjectId);
		var direct = await ReadReport();
		GD.Print($"After 3 s: goal {goal.State:F2} ({goal.Count}, triggered {goal.IsTriggered}, {updates} readings), " +
			$"cracks {cracks.State:F3} ({cracks.Count}), level {level.State:F2} ({level.Count}), drained {drained.Count} " +
			$"(water {drained.Counts[(int)MpmType.Water]}); ball at {center}, slowest {slowest:F2} wu/s, " +
			$"{report.Count(ball.ObjectId)} particles, faces {report.Faces(ball.ObjectId)}; {reports} reports, support " +
			$"{support} {flags}; impacts {impacts} (loudest {loudest:F2}); report frame {report.Frame}, read {direct.Frame}");

		// Bouncing on the goal's edge may trigger and release it before the ball settles: one more trigger than release.
		if (!goal.IsTriggered || triggered != released + 1 || goal.State < 0.5f)
			throw new InvalidOperationException($"The ball did not land in the goal (triggered {triggered}, released {released}).");
		if (updates < 30) throw new InvalidOperationException($"Only {updates} sensor readings in 180 steps.");
		if (cracks.Count == 0 || !(cracks.State > 0)) throw new InvalidOperationException("The break sensor saw no cracks.");
		if (level.Count == 0) throw new InvalidOperationException("The tank sensor counted no water.");
		if (drained.Count == 0 || drained.Counts[(int)MpmType.Water] != drained.Count)
			throw new InvalidOperationException("The absorb sensor counted no drained water (or other materials).");
		if (Math.Abs(center.X - 150) > 40 || center.Y < 400) throw new InvalidOperationException($"Report: ball at {center}.");
		if (reports < 20) throw new InvalidOperationException($"Only {reports} object reports in 30 frames.");
		if (slowest > 0.5f) throw new InvalidOperationException($"Report: the resting ball never moves slower than {slowest} wu/s.");
		if (bounds is not { } b || !(b.Min.X < b.Max.X && b.Min.Y < b.Max.Y)) throw new InvalidOperationException("Report: no bounds.");
		if (report.Count(ball.ObjectId) != ball.ParticleCount || report.Faces(ball.ObjectId) == 0)
			throw new InvalidOperationException("Report: the ball's particles or faces are missing.");
		if (support == 0 || (flags & ContactFlags.Collider) == 0)
			throw new InvalidOperationException($"Report: the ball rests on nothing (support {support}, {flags}).");
		if (impacts == 0 || !(loudest > 0 && loudest <= 1)) throw new InvalidOperationException("No contact sounds.");
		if (report.Frame < World.StepCount - 10) throw new InvalidOperationException("The object report is stale.");
		if (direct.Frame < report.Frame || direct.Count(ball.ObjectId) != ball.ParticleCount)
			throw new InvalidOperationException($"The direct report (frame {direct.Frame}) is older than the stream's.");

		// Moving the goal away reaches the world on the next tick; the next reading releases it.
		var releasedBefore = released;
		goal.Position += new Vector2(400, -300);
		await StepFrames(12);
		if (goal.IsTriggered || released != releasedBefore + 1) throw new InvalidOperationException("The moved goal still holds the ball.");
		GD.Print("Sensors: region, break, MPM level, absorb counts, object report, contacts, sounds and a moved sensor passed.");
	}

	private Task<ObjectReportSnapshot> ReadReport()
	{
		var result = new TaskCompletionSource<ObjectReportSnapshot>();
		World.Host!.Enqueue(world => world.ReadObjectReport(r => result.SetResult(r)));
		return Poll(result.Task);
	}
}
