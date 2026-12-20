using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

public partial class MpmDemo : SalinaDemo
{
	private XpbdHost? _seeded;

	public override void _Process(double delta)
	{
		if (World.Host is { } host && host != _seeded) Seed(host);
	}

	private void Seed(XpbdHost host)
	{
		_seeded = host;
		var particles = new List<MpmParticle>();
		void Block(MpmType type, float x, float y, int columns, int rows, float spacing, float density)
		{
			for (int i = 0; i < columns; i++)
			for (int j = 0; j < rows; j++)
			{
				particles.Add(new MpmParticle
				{
					Pos = new(x + spacing * i, -y - spacing * j),
					F0 = new(1, 0), F1 = new(0, 1), J = 1,
					Vel = type == MpmType.Water ? new(1, 0) : new(0, 0),
					Material = type, Radius = 0.06f, Mass = density * spacing * spacing,
					SolidFraction = type == MpmType.Gravel ? 1 : 0,
					Temp = type == MpmType.Steam ? 115 : 20,
				});
			}
		}
		Block(MpmType.Water, 0.4f, 4, 49, 39, 0.12f, 1);
		Block(MpmType.Steam, 7, 3, 14, 8, 0.18f, 0.05f);
		Block(MpmType.Gravel, 11, 3, 27, 24, 0.12f, 1.6f);
		host.SpawnMpm(particles.ToArray());
	}

	protected override async Task SmokeTest()
	{
		var host = World.Host!;
		if (_seeded != host) Seed(host);
		await Frames(5);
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
		Seed(host);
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
	}

	private async Task Frames(int count)
	{
		for (int i = 0; i < count; i++)
			await ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
	}
}
