using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;

/// <summary>
/// SalinaJoint2D demo (see <see cref="SalinaDemo"/>): a plank pinned to the world, one with an angle limit, a door
/// hinged to a static beam, a box welded to a shelf, a box on a spring, a fan on a spin motor and an arm on a servo. The smoke test checks each joint holds and the motors turn, also after a change while running.
/// </summary>
public partial class JointsDemo : SalinaDemo
{
	protected override async Task SmokeTest()
	{
		SalinaSolid2D Solid(string name) => World.GetNode<SalinaSolid2D>(name);
		SalinaJoint2D Joint(string name) => World.GetNode<SalinaJoint2D>(name);
		foreach (var name in new[] { "PendulumPin", "FlapPin", "Hinge", "Weld", "Spring", "FanMotor", "ArmServo" })
			if (Joint(name).Built is not { ConstraintCount: > 0 }) throw new InvalidOperationException($"{name} was not built.");

		await World.StepAndRead(1);
		// A hinge's axis particle, and the plank's particle nearest to it and its far end (indices into Points).
		Vector2 Axis(string joint) => World.FromSim(World.Particles[Joint(joint).Built!.Value.Axis!.Value.ParticleOffset].Pos);
		(int Near, int End) Ends(string body, string joint)
		{
			var points = Points(Solid(body));
			var at = Axis(joint);
			return (Array.IndexOf(points, points.MinBy(p => p.DistanceTo(at))), Array.IndexOf(points, points.MaxBy(p => p.DistanceTo(at))));
		}
		var pendulum = Ends("Pendulum", "PendulumPin");
		var flap = Ends("Flap", "FlapPin");
		var door = Ends("Door", "Hinge");
		var pendulumAxis = Axis("PendulumPin");
		var doorAxis = Axis("Hinge");
		// The plank's nearest particle keeps its distance to the axis: the plank turns around it.
		var pendulumArm = Points(Solid("Pendulum"))[pendulum.Near].DistanceTo(pendulumAxis);
		var doorArm = Points(Solid("Door"))[door.Near].DistanceTo(doorAxis);
		var box = Centroid(Points(Solid("Box")));
		var springEnd = World.ToLocal(Joint("Spring").GlobalEnd);
		var fan = Ends("Fan", "FanMotor").End;
		var arm = Ends("Arm", "ArmServo").End;
		// Screen angles of the fan's and the arm's far ends around their axes: clockwise positive, as in Godot.
		float Turn(string body, string joint, int end) => (Points(Solid(body))[end] - Axis(joint)).Angle();
		var fanLast = Turn("Fan", "FanMotor", fan);
		float fanTurned = 0;
		void TrackFan()
		{
			var now = Turn("Fan", "FanMotor", fan);
			fanTurned += Mathf.Wrap(now - fanLast, -Mathf.Pi, Mathf.Pi);
			fanLast = now;
		}

		// 5 s. The pendulum and the door swing from horizontal (little damping, so they swing back up), the flap
		// falls to its 30° limit, the box stays on the shelf and the bob hangs on the spring.
		float pendulumLow = 0, doorLow = 0, flapAngle = 0, pendulumDrift = 0, doorDrift = 0, boxDrift = 0;
		for (var frame = 0; frame < 30; frame++)
		{
			await World.StepAndRead(10);
			var p = Points(Solid("Pendulum"));
			var pa = Axis("PendulumPin");
			pendulumLow = Math.Max(pendulumLow, p[pendulum.End].Y - pa.Y);
			pendulumDrift = Math.Max(pendulumDrift, Math.Max(pa.DistanceTo(pendulumAxis), Math.Abs(p[pendulum.Near].DistanceTo(pa) - pendulumArm)));
			var d = Points(Solid("Door"));
			var da = Axis("Hinge");
			doorLow = Math.Max(doorLow, d[door.End].Y - da.Y);
			doorDrift = Math.Max(doorDrift, Math.Max(da.DistanceTo(doorAxis), Math.Abs(d[door.Near].DistanceTo(da) - doorArm)));
			var f = Points(Solid("Flap"));
			flapAngle = Math.Max(flapAngle, Mathf.RadToDeg((f[flap.End] - Axis("FlapPin")).Angle()));
			boxDrift = Math.Max(boxDrift, Centroid(Points(Solid("Box"))).DistanceTo(box));
			TrackFan();
		}
		// The fan turns clockwise at its speed; the servo holds the arm at its target. Then both change while running.
		var fanSpeed = Mathf.RadToDeg(fanTurned) / 5;
		var armAngle = Mathf.RadToDeg(Turn("Arm", "ArmServo", arm));
		fanTurned = 0;
		Joint("FanMotor").MotorSpeed = -Joint("FanMotor").MotorSpeed;
		Joint("ArmServo").MotorTarget = Mathf.DegToRad(30);
		for (var frame = 0; frame < 12; frame++)
		{
			await World.StepAndRead(10);
			TrackFan();
		}
		var fanReversed = Mathf.RadToDeg(fanTurned) / 2;
		var armMoved = Mathf.RadToDeg(Turn("Arm", "ArmServo", arm));
		var bob = Points(Solid("Bob"));
		var springLength = bob.Min(p => p.DistanceTo(springEnd));
		await ExpectSpring(Joint("Spring"));
		var report = $"pendulum axis drift {pendulumDrift:F2} px, lowest {pendulumLow:F0} px; flap max {flapAngle:F1}°; " +
			$"door axis drift {doorDrift:F2} px, lowest {doorLow:F0} px; box drift {boxDrift:F2} px; spring {springLength:F1} px; " +
			$"fan {fanSpeed:F0}°/s, then {fanReversed:F0}°/s; arm {armAngle:F1}°, then {armMoved:F1}°";
		if (!(pendulumDrift < 1.5f && pendulumLow > 90)) throw new InvalidOperationException($"Pin to the world failed: {report}");
		if (!(flapAngle > 20 && flapAngle < 38)) throw new InvalidOperationException($"Angle limit failed: {report}");
		if (!(doorDrift < 2 && doorLow > 90)) throw new InvalidOperationException($"Hinge failed: {report}");
		if (!(boxDrift < 6)) throw new InvalidOperationException($"Weld failed: {report}");
		if (!(springLength > 90 && springLength < 140)) throw new InvalidOperationException($"Spring failed: {report}");
		if (!(Math.Abs(fanSpeed / 90 - 1) < 0.15f && Math.Abs(fanReversed / -90 - 1) < 0.25f))
			throw new InvalidOperationException($"Spin motor failed: {report}");
		if (!(Math.Abs(armAngle + 45) < 6 && Math.Abs(armMoved - 30) < 6)) throw new InvalidOperationException($"Servo failed: {report}");
		GD.Print($"Salina joints smoke test passed: {report}.");
	}

	/// <summary>The coil is on screen between the spring's end particles: every cross-section of it has wire.</summary>
	private async Task ExpectSpring(SalinaJoint2D joint)
	{
		var built = joint.Built!.Value;
		Vector2 a = World.FromSim(World.Particles[built.EndA].Pos), b = World.FromSim(World.Particles[built.EndB].Pos);
		await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
		using var image = GetViewport().GetTexture().GetImage();
		var toScreen = World.GetGlobalTransformWithCanvas();
		var axis = (b - a).Normalized();
		var across = new Vector2(-axis.Y, axis.X);
		var color = joint.SpringColor;
		bool Wire(Vector2 at)
		{
			var pixel = image.GetPixelv((Vector2I)(toScreen * at).Round());
			return Math.Abs(pixel.R - color.R) < 0.15f && Math.Abs(pixel.G - color.G) < 0.15f && Math.Abs(pixel.B - color.B) < 0.15f;
		}
		for (var k = 1; k < 20; k++)
		{
			var at = a.Lerp(b, k / 20f);
			var reach = (int)Math.Ceiling(joint.CoilWidth / 2) + 1;
			if (!Enumerable.Range(-reach, 2 * reach + 1).Any(d => Wire(at + across * d)))
				throw new InvalidOperationException($"Spring: no wire across {at} between {a} and {b}.");
		}
	}
}
