using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.GodotRuntime;

/// <summary>
/// The common part of the SalinaWorld2D demos, a child of the world: drag bodies by their nearest particle, Space
/// rebuilds the world, --smoke-test runs <see cref="SmokeTest"/> on the paused world and quits, and
/// --screenshot=&lt;png&gt;[,&lt;frames&gt;] saves the game after that many frames (default 120) and quits.
/// </summary>
public partial class SalinaDemo : Node2D
{
	protected SalinaWorld2D World = null!;
	private int _held = -1;
	private bool _picking;

	public override void _Ready()
	{
		World = GetParent<SalinaWorld2D>();
		var args = OS.GetCmdlineUserArgs();
		if (Array.Exists(args, arg => arg == "--smoke-test"))
			Callable.From(RunSmokeTest).CallDeferred();
		if (Array.Find(args, arg => arg.StartsWith("--screenshot=")) is { } shot)
		{
			var parts = shot["--screenshot=".Length..].Split(',');
			Screenshot(parts[0], parts.Length > 1 ? int.Parse(parts[1]) : 120);
		}
	}

	/// <summary>Checks of the scene, on the paused world once every body has spawned; throw to fail.</summary>
	protected virtual Task SmokeTest() => Task.CompletedTask;

	private async void RunSmokeTest()
	{
		try
		{
			SetPhysicsProcess(false);
			World.Paused = true;
			for (var frame = 0; !World.Started; frame++)
			{
				if (frame == 120) throw new TimeoutException("Spawn timed out.");
				await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
			}
			await SmokeTest();
			GetTree().Quit();
		}
		catch (Exception error)
		{
			GD.PushError(error.ToString());
			GetTree().Quit(1);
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
			World.Start();
		}
		if (input is not InputEventMouseButton { ButtonIndex: MouseButton.Left } button) return;
		Release();
		if (!button.Pressed || _picking) return;
		// Pick from fresh positions: the readback lands a few frames later.
		_picking = true;
		World.ReadParticles(() =>
		{
			_picking = false;
			if (Input.IsMouseButtonPressed(MouseButton.Left)) _held = World.ParticleAt(World.GetLocalMousePosition());
		});
	}

	private void Release()
	{
		if (_held >= 0) World.Pin(_held, null);
		_held = -1;
	}

	public override void _PhysicsProcess(double delta)
	{
		if (_held < 0) return;
		if (!Input.IsMouseButtonPressed(MouseButton.Left)) Release();
		else World.Pin(_held, World.GetLocalMousePosition().Clamp(Vector2.Zero, GetViewportRect().Size));
	}

	/// <summary>Positions (the world's pixels) of a body's particles from the last readback.</summary>
	protected Vector2[] Points(SalinaSolid2D solid) => Points(solid.Spawned, solid.Name);
	protected Vector2[] Points(SalinaRope2D rope) => Points(rope.Spawned, rope.Name);

	protected Vector2[] Points(SpawnedMesh? spawned, string name)
	{
		var s = spawned ?? throw new InvalidOperationException($"{name} was not spawned.");
		return Enumerable.Range(s.ParticleOffset, s.ParticleCount).Select(i => World.FromSim(World.Particles[i].Pos)).ToArray();
	}

	protected static Vector2 Centroid(Vector2[] points) => points.Aggregate(Vector2.Zero, (a, p) => a + p) / points.Length;

	/// <summary>The particle with the most neighbours: inside the body, where faces cover the pixel.</summary>
	protected static Vector2 Interior(Vector2[] points, float spacing) =>
		points.MaxBy(p => points.Count(q => q.DistanceTo(p) < spacing * 1.5f));

	protected async Task ExpectColor(Vector2 at, Color color, string what)
	{
		await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
		using var image = GetViewport().GetTexture().GetImage();
		var pixel = image.GetPixelv((Vector2I)(World.GetGlobalTransformWithCanvas() * at));
		if (!(Math.Abs(pixel.R - color.R) < 0.1f && Math.Abs(pixel.G - color.G) < 0.1f && Math.Abs(pixel.B - color.B) < 0.1f))
			throw new InvalidOperationException($"{what}: pixel at {at} is {pixel}, expected {color}");
	}
}
