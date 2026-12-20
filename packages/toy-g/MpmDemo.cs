using System;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;

public partial class MpmDemo : SalinaDemo
{
	public override void _Ready()
	{
		base._Ready();
		// Check the initial fill before the first physics tick (RunSmokeTest is deferred).
		if (Array.Exists(OS.GetCmdlineUserArgs(), arg => arg == "--smoke-test")) World.Paused = true;
	}

	protected override async Task SmokeTest()
	{
		var host = World.Host!;
		var initial = new TaskCompletionSource<MpmParticle[]>();
		host.ReadMpmParticles(initial.SetResult);
		await Frames(5);
		var particles = await initial.Task.WaitAsync(TimeSpan.FromSeconds(5));
		if (particles.Length != 49 * 39 + 14 * 8 + 27 * 24)
			throw new InvalidOperationException($"Unexpected polygon fill ({particles.Length} particles).");
		if (particles[0].Material != MpmType.Water || particles[49 * 39].Material != MpmType.Steam ||
			particles[^1].Material != MpmType.Gravel || Math.Abs(particles[0].Pos.Y + 4) > 0.001f)
			throw new InvalidOperationException($"Unexpected fill: {particles[0]}, {particles[49 * 39].Material}, {particles[^1].Material}");
		var textures = host.Mpm;
		static Color Pixel(Texture2Drd texture, int x, int y)
		{
			using var image = texture.GetImage();
			return image.GetPixel(x, y);
		}
		var fluid = Pixel(textures.FluidField, 90, 165);
		var gas = Pixel(textures.GasField, 240, 108);
		var grain = Pixel(textures.GrainField, 369, 126);
		var motion = Pixel(textures.MotionField, 90, 165);
		GD.Print($"MPM fields: fluid {fluid}, gas {gas}, grain {grain}, motion {motion}");
		if (!(fluid.A > 0 && gas.A > 0 && grain.A > 0 && motion.A > 0 && Math.Abs(motion.R / motion.A - 1) < 0.01f))
			throw new InvalidOperationException("Missing MPM field or incorrect velocity.");
		using var rendered = GetViewport().GetTexture().GetImage();
		var water = rendered.GetPixel(180, 330);
		var steam = rendered.GetPixel(480, 216);
		var gravel = rendered.GetPixel(739, 252);
		if (!(water.B > 0.8f && water.B > water.R && steam.R > 0.2f && gravel.R > 0.2f))
			throw new InvalidOperationException($"Unexpected composition: water {water}, steam {steam}, gravel {gravel}");

		var camera = new Camera2D { Position = new(360, 270) };
		World.AddChild(camera);
		camera.MakeCurrent();
		camera.ForceUpdateScroll();
		await Frames(3);
		if (Pixel(textures.Image, 60, 330).A > 0.01f || Pixel(textures.Image, 180, 330).B < 0.8f)
			throw new InvalidOperationException("MPM did not follow Camera2D while paused.");
		using var moved = GetViewport().GetTexture().GetImage();
		if (moved.GetPixel(60, 330).B > 0.2f || moved.GetPixel(180, 330).B < 0.8f)
			throw new InvalidOperationException("MPM camera transform applied twice.");
		camera.QueueFree();
		host.ClearMpm();
		await Frames(4);
		if (Pixel(textures.Image, 180, 330).A != 0 || Pixel(textures.FluidField, 90, 165).A != 0)
			throw new InvalidOperationException("Cleared MPM left a stale image.");
		// Drive the host directly for one smaller frame, then hand it back to SalinaWorld2D.
		World.SetProcess(false);
		host.SpawnMpm(particles);
		host.RenderMpm(new(480, 270), new Transform2D(new(2f / 16, 0), new(0, 2f / 9), new(-1, 1)));
		await Frames(3);
		host.Poll();
		if (textures.Image.GetWidth() != 480 || textures.FluidField.GetWidth() != 240 ||
			Pixel(textures.Image, 90, 165).B < 0.8f)
			throw new InvalidOperationException("MPM resize or respawn failed.");
		World.SetProcess(true);
		await Frames(3);
		if (textures.Image.GetWidth() != 960 || Pixel(textures.Image, 180, 330).B < 0.8f)
			throw new InvalidOperationException("MPM did not return to viewport size.");
		GD.Print("MPM composition, camera, clear, respawn and resize passed.");
		await TestEmitter();
	}

	private async Task TestEmitter()
	{
		var host = World.Host!;
		var inlet = World.GetNode<SalinaEmitter2D>("Inlet");
		inlet.Rate = Engine.PhysicsTicksPerSecond * 0.5f;
		inlet.Radius = 0;
		inlet.Position = new(420, 120);
		inlet.Rotation = Mathf.Pi / 2;
		inlet.Velocity = new(3, 0);
		host.ClearMpm();
		await World.StepAndRead(1);
		if (host.MpmParticleCount != 0) throw new InvalidOperationException("Fractional tick emitted too early.");
		inlet.Enabled = false;
		await World.StepAndRead(4);
		if (host.MpmParticleCount != 0) throw new InvalidOperationException("Disabled emitter added particles.");
		inlet.Enabled = true;
		World.StepOnce();
		var result = new TaskCompletionSource<MpmParticle[]>();
		host.ReadMpmParticles(result.SetResult);
		var emitted = await result.Task.WaitAsync(TimeSpan.FromSeconds(5));
		if (emitted.Length != 1 || emitted[0].Material != MpmType.Water ||
			Math.Abs(emitted[0].Pos.X - 7) > 0.01f || !(emitted[0].Pos.Y < -2 && emitted[0].Pos.Y > -2.1f))
			throw new InvalidOperationException("Emitter lost its credit or ignored its transform.");
		await World.StepAndRead(6);
		if (host.MpmParticleCount != 4) throw new InvalidOperationException("Incorrect emission over six steps.");
		GD.Print("MPM emitter timing, pause, enable and transform passed.");
	}

	private async Task Frames(int count)
	{
		for (int i = 0; i < count; i++)
			await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
	}
}
