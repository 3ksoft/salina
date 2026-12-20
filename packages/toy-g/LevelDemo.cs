using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;

/// <summary>
/// A level drawn in Godot (see <see cref="SalinaDemo"/>): terrain from a TileMapLayer (floor, a hill with a mirrored
/// ramp, a ramp up to a ledge, a hollow ring) and a lift, a SalinaCollider2D moved by an AnimationPlayer. The smoke test
/// checks the terrain outlines, that bodies rest on and roll down the tiles, the textured crate, and that the lift
/// carries its rider.
/// </summary>
public partial class LevelDemo : SalinaDemo
{
	protected override async Task SmokeTest()
	{
		SalinaSolid2D Solid(string name) => World.GetNode<SalinaSolid2D>(name);
		// Floor with hill and ledge, the ring's outer outline and its hole.
		var loops = SalinaTiles.Loops(World.GetNode<TileMapLayer>("Terrain"), World.ToSim);
		if (loops.Count != 3) throw new InvalidOperationException($"Terrain has {loops.Count} outlines, expected 3.");
		// Polygon2D.UV equal to the points (interpolated over the polygon's triangles) gives the default mapping's UVs.
		var crateNode = Solid("Crate");
		var built = crateNode.Build(World.ToSim)!;
		Vector2[] Uvs() => crateNode.TextureUvs(built, p => World.ToGlobal(World.FromSim(p)))!;
		var plain = Uvs();
		crateNode.UV = crateNode.Polygon;
		var interpolated = Uvs();
		crateNode.UV = [];
		var uvError = plain.Zip(interpolated).Max(x => x.First.DistanceTo(x.Second));
		if (!(uvError < 1e-4f) || plain.Length < 10) throw new InvalidOperationException($"Interpolated UVs differ by {uvError}.");

		// The lift follows the animation frame by frame, as on the physics tick.
		var player = World.GetNode<AnimationPlayer>("LiftPlayer");
		var lift = World.GetNode<Node2D>("Lift");
		player.Pause();
		var time = player.CurrentAnimationPosition;
		// The animation ran while the world waited to start: one step lets the lift catch up and the rider settle.
		await World.StepAndRead(30);
		var liftStart = lift.Position;
		var riderStart = Centroid(Points(Solid("Rider")));
		for (var frame = 0; frame < 150; frame++)
		{
			time += 1.0 / Engine.PhysicsTicksPerSecond;
			player.Seek(time, true);
			await World.StepAndRead(1);
		}

		var crate = Points(Solid("Crate"));
		var crateBottom = crate.Max(p => p.Y);
		if (crateBottom is < 470 or > 482) throw new InvalidOperationException($"Crate bottom at {crateBottom:F1} px, the floor is at 480.");
		// The crate's texture: red left half, blue right half (constant gradient), drawn from its particles.
		var crateCenter = Centroid(crate);
		await ExpectColor(crateCenter + new Vector2(-10, 0), new Color(0.85f, 0.25f, 0.2f), "Crate texture, left half");
		await ExpectColor(crateCenter + new Vector2(10, 0), new Color(0.2f, 0.35f, 0.85f), "Crate texture, right half");
		var hill = Centroid(Points(Solid("HillBall"))).X;
		if (hill < 300) throw new InvalidOperationException($"Ball on the mirrored ramp at x {hill:F0}, should roll right past 300.");
		var ramp = Centroid(Points(Solid("RampBall"))).X;
		if (ramp > 640) throw new InvalidOperationException($"Ball on the ramp at x {ramp:F0}, should roll left past 640.");
		var liftMoved = lift.Position.X - liftStart.X;
		var rider = Centroid(Points(Solid("Rider")));
		var riderMoved = rider.X - riderStart.X;
		if (liftMoved < 100 || Mathf.Abs(riderMoved - liftMoved) > 0.2f * liftMoved || rider.Y > lift.Position.Y)
			throw new InvalidOperationException($"Lift moved {liftMoved:F0} px, rider {riderMoved:F0} px (y {rider.Y:F0}).");
		var lowest = new[] { "Crate", "HillBall", "RampBall", "Rider" }.SelectMany(n => Points(Solid(n))).Max(p => p.Y);
		if (lowest > 482) throw new InvalidOperationException($"A body sank into the floor: {lowest:F1} px.");
		GD.Print($"Salina level smoke test passed: {loops.Count} terrain outlines; crate on the floor at {crateBottom:F1} px; " +
			$"balls rolled to x {hill:F0} and {ramp:F0}; lift {liftMoved:F0} px, rider {riderMoved:F0} px.");
	}
}
