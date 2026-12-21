using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;

/// <summary>
/// Collider kinds (see <see cref="SalinaDemo"/>): a one-way shelf (the CollisionShape2D's One Way Collision) that holds
/// a box dropped on it and lets one from below through, and lets the box down on S
/// (<see cref="SalinaWorld2D.SetDropThrough"/>); a grate that lets water through and holds a stone; a conveyor belt; an
/// arena floor for one body only; a hatch that opens (H, Disabled); a pillar that grows (G, the shape's size); a
/// capsule post. The smoke test checks each.
/// </summary>
public partial class PlatformsDemo : SalinaDemo
{
	private SalinaSolid2D Solid(string name) => World.GetNode<SalinaSolid2D>(name);
	private CollisionShape2D Shape(string collider) => World.GetNode<CollisionShape2D>($"{collider}/Shape");

	/// <summary>The drum turns clockwise on screen (its top to the right) at this many rad/s.</summary>
	private const float DrumSpeed = 1.5f;

	public override void _PhysicsProcess(double delta)
	{
		if (!World.Paused) World.GetNode<Node2D>("Drum").Rotation += DrumSpeed * (float)delta;
	}

	public override void _UnhandledKeyInput(InputEvent e)
	{
		if (e is not InputEventKey { Pressed: true, Echo: false } key) return;
		switch (key.Keycode)
		{
			case Key.S: DropThrough(); break;
			case Key.H: Shape("Hatch").Disabled = !Shape("Hatch").Disabled; break;
			case Key.G:
				var pillar = (RectangleShape2D)Shape("Pillar").Shape;
				// Grows over a second: a jump of 100 px in one step would throw the block off.
				CreateTween().SetProcessMode(Tween.TweenProcessMode.Physics)
					.TweenProperty(pillar, "size", new Vector2(50, pillar.Size.Y < 70 ? 120 : 20), 1.0);
				break;
		}
	}

	/// <summary>Lets the sitter down through the shelf until it is below it.</summary>
	private async void DropThrough()
	{
		World.SetDropThrough(Solid("Sitter"), true);
		for (var i = 0; i < 30; i++) await ToSignal(GetTree(), SceneTree.SignalName.PhysicsFrame);
		World.SetDropThrough(Solid("Sitter"), false);
	}

	protected override async Task SmokeTest()
	{
		if (SalinaCollider2D.MpmTypeFlags != string.Join(",", Enum.GetNames<MpmType>()))
			throw new InvalidOperationException("SalinaCollider2D.MpmTypeFlags does not list MpmType.");
		float Bottom(string name) => Points(Solid(name)).Max(p => p.Y);
		var parcelStart = Solid("Parcel").Position.X;
		await World.StepAndRead(120);
		var colliders = await Query(w => w.Colliders.ToArray());
		var player = Solid("Player").Spawned!.Value.ObjectId;
		if (!colliders.Any(c => c.OneWay) || !colliders.Any(c => c.PassMpm) || colliders.Count(c => c.OnlyGroup == player) != 1 ||
			!colliders.Any(c => c.Shape == SdfShape.RoundedBox))
			throw new InvalidOperationException("Collider flags did not reach the world.");

		// Shelf: holds what fell on it, lets through what started below its top.
		var sitter = Bottom("Sitter");
		if (sitter is < 284 or > 296) throw new InvalidOperationException($"Sitter bottom at {sitter:F1} px, the shelf top is at 294.");
		var riser = Bottom("Riser");
		if (riser < 530) throw new InvalidOperationException($"Riser bottom at {riser:F1} px: the shelf caught it from below.");
		// Arena floor: holds the player, not the debris.
		var standing = Bottom("Player");
		if (standing is < 184 or > 196) throw new InvalidOperationException($"Player bottom at {standing:F1} px, the arena top is at 194.");
		var debris = Bottom("Debris");
		if (debris < 300) throw new InvalidOperationException($"Debris bottom at {debris:F1} px: the arena floor caught it.");
		// Grate: the stone stays, the water goes through.
		var stone = Bottom("Stone");
		if (stone is < 184 or > 196) throw new InvalidOperationException($"Stone bottom at {stone:F1} px, the grate top is at 194.");
		var water = await ReadMpm();
		var grate = -World.GetNode<Node2D>("Grate").Position.Y / World.PixelsPerUnit;
		var below = water.Count(p => p.Pos.Y < grate) / (float)water.Length;
		if (water.Length == 0 || below < 0.9f) throw new InvalidOperationException($"{below:P0} of {water.Length} water particles went through the grate.");
		// Belt: 40 px/s to the right.
		var carried = Centroid(Points(Solid("Parcel"))).X - parcelStart;
		if (carried is < 30 or > 100) throw new InvalidOperationException($"The belt carried the parcel {carried:F0} px in 2 s (40 px/s).");
		// Capsule post: the ball rolled off its rounded top, not into it.
		var leaner = Centroid(Points(Solid("Leaner")));
		if (Mathf.Abs(leaner.X - 700) < 20 && leaner.Y > 465) throw new InvalidOperationException($"Ball inside the post at {leaner}.");

		// The drum turns (Collider.angVel) and carries the box on its top to the right.
		var topperStart = Centroid(Points(Solid("Topper"))).X;
		if (Mathf.Abs(topperStart - 650) > 6) throw new InvalidOperationException($"Box left the still drum: x {topperStart:F1}.");
		var drum = World.GetNode<Node2D>("Drum");
		for (var i = 0; i < 90; i++)
		{
			drum.Rotation += DrumSpeed / Engine.PhysicsTicksPerSecond;
			World.StepOnce();
		}
		await World.StepAndRead(1);
		var spun = Centroid(Points(Solid("Topper"))).X - topperStart;
		if (spun < 8) throw new InvalidOperationException($"The turning drum moved its box {spun:F1} px.");

		// Drop through the shelf, well below it (onto the floor or the riser).
		World.SetDropThrough(Solid("Sitter"), true);
		await World.StepAndRead(30);
		World.SetDropThrough(Solid("Sitter"), false);
		await World.StepAndRead(60);
		var dropped = Bottom("Sitter");
		if (dropped < 360) throw new InvalidOperationException($"Sitter bottom at {dropped:F1} px after dropping through.");

		// The hatch opens.
		var lid = Bottom("Lid");
		if (lid is < 385 or > 397) throw new InvalidOperationException($"Lid bottom at {lid:F1} px, the hatch top is at 395.");
		Shape("Hatch").Disabled = true;
		await World.StepAndRead(60);
		var fell = Bottom("Lid");
		if (fell < 480) throw new InvalidOperationException($"Lid bottom at {fell:F1} px after the hatch opened.");

		// The pillar grows from 20 to 120 px and lifts the block.
		var block = Bottom("Block");
		if (block is < 510 or > 522) throw new InvalidOperationException($"Block bottom at {block:F1} px, the pillar top is at 520.");
		var pillarShape = (RectangleShape2D)Shape("Pillar").Shape;
		for (var i = 1; i <= 50; i++)
		{
			pillarShape.Size = new Vector2(50, 20 + 2 * i);
			World.StepOnce();
		}
		await World.StepAndRead(30);
		var lifted = Bottom("Block");
		if (lifted is < 460 or > 472) throw new InvalidOperationException($"Block bottom at {lifted:F1} px, the grown pillar top is at 470.");
		GD.Print($"Salina platforms smoke test passed: shelf {sitter:F1} px, riser {riser:F1} px, dropped {dropped:F1} px; " +
			$"arena {standing:F1} px, debris {debris:F1} px; stone {stone:F1} px, water {below:P0} through; belt {carried:F0} px; " +
			$"hatch {lid:F1} → {fell:F1} px; pillar {block:F1} → {lifted:F1} px; drum {spun:F1} px.");
	}
}
