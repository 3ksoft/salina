using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.GodotRuntime;

/// <summary>
/// The common part of the SalinaWorld2D demos, a child of the world (dragging, reset and the other tools are the
/// scene's SalinaDebug2D): --smoke-test runs <see cref="SmokeTest"/> on the paused world, then checks the tools, and
/// quits; --screenshot=&lt;png&gt;[,&lt;frames&gt;] saves the game after that many frames (default 120) and quits.
/// </summary>
/// <summary>Top-left demo bar + keyboard shortcuts (1–9, 0, [/], PgUp/PgDn) shared by all toy-g demos.</summary>
public partial class DemoSwitcher : CanvasLayer
{
	private static readonly (string KeyLabel, Key Key, string Name, string Path)[] Demos =
	[
		("1", Key.Key1, "Polygons", "res://PolygonDemo.tscn"),
		("2", Key.Key2, "Joints", "res://JointsDemo.tscn"),
		("3", Key.Key3, "Level", "res://LevelDemo.tscn"),
		("4", Key.Key4, "Platforms", "res://PlatformsDemo.tscn"),
		("5", Key.Key5, "MPM", "res://MpmDemo.tscn"),
		("6", Key.Key6, "Zones", "res://ZonesDemo.tscn"),
		("7", Key.Key7, "Debris", "res://DebrisDemo.tscn"),
		("8", Key.Key8, "Sensors", "res://SensorsDemo.tscn"),
		("9", Key.Key9, "Compaction", "res://CompactionDemo.tscn"),
		("0", Key.Key0, "Rope", "res://Main.tscn"),
	];

	public DemoSwitcher() => Layer = 90;

	public static bool IsInteractive()
	{
		var args = OS.GetCmdlineUserArgs();
		return !Array.Exists(args, a => a == "--smoke-test" || a.StartsWith("--screenshot="));
	}

	public override void _Ready()
	{
		var current = CurrentIndex();
		var bar = new HBoxContainer { Position = new Vector2(8, 6) };
		bar.AddThemeConstantOverride("separation", 4);
		AddChild(bar);
		for (var i = 0; i < Demos.Length; i++)
		{
			var idx = i;
			var btn = new Button
			{
				Text = $"{Demos[i].KeyLabel} {Demos[i].Name}",
				Disabled = i == current,
				FocusMode = Control.FocusModeEnum.None,
			};
			btn.AddThemeFontSizeOverride("font_size", 11);
			btn.Pressed += () => SwitchTo(idx);
			bar.AddChild(btn);
		}
		if (GetTree().CurrentScene?.GetNodeOrNull<Control>("Controls") is { } controls && controls.Position.Y < 38)
			controls.Position = new Vector2(controls.Position.X, 38);
	}

	private int CurrentIndex()
	{
		var current = GetTree().CurrentScene?.SceneFilePath;
		return Array.FindIndex(Demos, d => d.Path == current);
	}

	private void SwitchTo(int index)
	{
		var wrapped = (index % Demos.Length + Demos.Length) % Demos.Length;
		var path = Demos[wrapped].Path;
		if (GetTree().CurrentScene?.SceneFilePath == path) return;
		GetTree().CallDeferred(SceneTree.MethodName.ChangeSceneToFile, path);
	}

	public override void _UnhandledInput(InputEvent input)
	{
		if (input is not InputEventKey { Pressed: true, Echo: false } key) return;
		var k = key.Keycode;
		for (var i = 0; i < Demos.Length; i++)
		{
			if (Demos[i].Key != k) continue;
			SwitchTo(i);
			GetViewport().SetInputAsHandled();
			return;
		}
		if (k is Key.Bracketleft or Key.Pageup)
		{
			var cur = CurrentIndex();
			SwitchTo(cur < 0 ? 0 : cur - 1);
			GetViewport().SetInputAsHandled();
		}
		else if (k is Key.Bracketright or Key.Pagedown)
		{
			var cur = CurrentIndex();
			SwitchTo(cur < 0 ? 0 : cur + 1);
			GetViewport().SetInputAsHandled();
		}
	}
}

public partial class SalinaDemo : Node2D
{
	protected SalinaWorld2D World = null!;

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
		if (DemoSwitcher.IsInteractive())
			AddChild(new DemoSwitcher(), false, InternalMode.Back);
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
			await CheckTools();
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

	/// <summary>
	/// The scene's SalinaDebug2D on the paused world: a single step, every overlay built from a fresh readback, and the
	/// loupe naming the body of a particle.
	/// </summary>
	private async Task CheckTools()
	{
		var tools = World.FindChildren("*", "", true, false).OfType<SalinaDebug2D>().FirstOrDefault()
			?? throw new InvalidOperationException("The demo has no SalinaDebug2D: " +
				string.Join(", ", World.GetChildren().Select(c => $"{c.Name}:{c.GetType().Name}:{c.GetScript()}")));
		var steps = World.StepCount;
		World.StepOnce();
		if (World.StepCount != steps + 1) throw new InvalidOperationException("StepOnce did not step.");
		foreach (var mode in Enum.GetValues<SalinaDebug2D.OverlayMode>())
		{
			tools.Overlay = mode;
			await tools.RefreshAsync();
			if ((mode == SalinaDebug2D.OverlayMode.Off) != (tools.OverlayItems == 0))
				throw new InvalidOperationException($"Overlay {mode} drew {tools.OverlayItems} items.");
		}
		tools.Overlay = SalinaDebug2D.OverlayMode.Off;
		var solid = World.FindChildren("*", "", true, false).OfType<SalinaSolid2D>().First(s => s.Spawned != null);
		var particle = solid.Spawned!.Value.ParticleOffset;
		var at = World.FromSim(World.Particles[particle].Pos);
		var nearest = tools.NearestParticle(at);
		if (nearest < 0 || World.FromSim(World.Particles[nearest].Pos).DistanceTo(at) > 1e-3f)
			throw new InvalidOperationException($"The loupe at particle {particle} found {nearest}.");
		var described = tools.Describe(particle);
		if (!described.Contains(solid.Name)) throw new InvalidOperationException($"The loupe at {solid.Name} says: {described}");
		GD.Print($"Salina tools passed: step, {Enum.GetValues<SalinaDebug2D.OverlayMode>().Length} overlays, loupe on {solid.Name}.");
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

	/// <summary>
	/// One tick a frame, as in a running game, so per-step readbacks (events, grains from dead faces) keep up with the
	/// steps; then a few frames for the last ones. StepAndRead(n) runs n steps in one go: past a ring's few slots their
	/// events wait on the GPU for the next step.
	/// </summary>
	protected async Task StepFrames(int steps)
	{
		for (var i = 0; i < steps + 4; i++)
		{
			if (i < steps) World.StepOnce();
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
	}

	/// <summary><paramref name="query"/> on the render thread, after the commands so far.</summary>
	protected Task<T> Query<T>(Func<XpbdWorld, T> query)
	{
		var result = new TaskCompletionSource<T>();
		World.Host!.Request(query, result.SetResult);
		return Poll(result.Task);
	}

	protected Task<Salina.Gpu.MpmParticle[]> ReadMpm()
	{
		var result = new TaskCompletionSource<Salina.Gpu.MpmParticle[]>();
		World.Host!.ReadMpmParticles(result.SetResult);
		return Poll(result.Task);
	}

	/// <summary>Results come in SalinaWorld2D._Process (host.Poll): wait frames until this one did.</summary>
	protected async Task<T> Poll<T>(Task<T> task)
	{
		for (var frame = 0; !task.IsCompleted; frame++)
		{
			if (frame == 300) throw new TimeoutException("Salina request timed out.");
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
		return await task;
	}
}
