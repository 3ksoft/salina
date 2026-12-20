using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// Zones on MPM and solids: water boils on a heater and its steam condenses under a cooler, a vortex stirs gravel, a
/// spin zone turns a pinned wheel, a pump lifts a pool and a drain takes only water.
/// </summary>
public partial class ZonesDemo : SalinaDemo
{
	protected override async Task SmokeTest()
	{
		var host = World.Host!;
		var (forces, heaters, absorbers, transfers, transferCount) = await Query(world => (
			world.Simulation.Forces.ToArray(), world.Simulation.Heaters.ToArray(), world.Simulation.Absorbers.ToArray(),
			world.Simulation.Transfers.ToArray(), world.Simulation.TransferCount));
		if (forces[0].Force.Field != ForceField.Gravity || !forces[0].Force.Buoyancy)
			throw new InvalidOperationException($"Gravity slot: {forces[0].Force}");
		if (forces[1].Force is not { Field: ForceField.Vortex, Shape: SdfShape.Circle } vortex ||
			Math.Abs(vortex.Force_.X + 15) > 1e-4f || Math.Abs(vortex.Size.X - 1.5f) > 1e-4f ||
			(vortex.Pos - new SimVector(430 / 60f, -5)).Length() > 1e-4f)
			throw new InvalidOperationException($"Vortex slot: {forces[1].Force}");
		// The spin zone waits for its wheel to spawn: an empty slot until the first tick after it.
		if (forces[2].Tag != GameObjectTag.None) throw new InvalidOperationException("Spin zone before its target spawned.");
		if (heaters[0].Heater is not { TargetTemp: 400, AffectXpbd: true, Shape: SdfShape.Box } ||
			heaters[1].Heater is not { TargetTemp: 5, AffectXpbd: false })
			throw new InvalidOperationException($"Heater slots: {heaters[0].Heater}, {heaters[1].Heater}");
		if (absorbers[0].Absorber.FilterMaterials != 1u << (int)MpmType.Water)
			throw new InvalidOperationException($"Drain slot: {absorbers[0].Absorber}");
		if (transferCount != 1 || (transfers[0].Outlet - new SimVector(850 / 60f, -1)).Length() > 1e-4f ||
			Math.Abs(transfers[0].OutletVel.X + 3) > 1e-4f || !transfers[0].Enabled)
			throw new InvalidOperationException($"Pump slot ({transferCount}): {transfers[0]}");

		var initial = await ReadMpm();
		int Alive(MpmParticle[] ps, MpmType type, Func<SimVector, bool>? where = null) =>
			ps.Count(q => q.Mass > 0 && q.Material == type && (where == null || where(q.Pos)));
		static bool InPool(SimVector p) => p.X > 12.6f && p.Y < -7.2f;
		var pool = Alive(initial, MpmType.Water, InPool);
		var gravel = Alive(initial, MpmType.Gravel);

		var wheel = World.GetNode<SalinaSolid2D>("Wheel").Spawned ?? throw new InvalidOperationException("No wheel.");
		await World.StepAndRead(1);
		var spin = (await Query(world => world.Simulation.Forces[2])).Force;
		if (spin is not { Field: ForceField.Spin } || spin.ObjectId != wheel.ObjectId || Math.Abs(spin.Force_.X + 3) > 1e-4f)
			throw new InvalidOperationException($"Spin zone after spawn: {spin}");
		var before = WheelAngle(wheel);
		await World.StepAndRead(30);
		var turned = Mathf.Wrap(WheelAngle(wheel) - before, -Mathf.Pi, Mathf.Pi);
		GD.Print($"Wheel turned {turned:F2} rad in 0.5 s");
		// Clockwise on screen is negative in simulation space (y up).
		if (!(turned < -0.3f)) throw new InvalidOperationException($"Spin zone did not turn the wheel clockwise ({turned}).");
		var vortexCenter = new SimVector(430 / 60f, -5);
		var stirred = (await ReadMpm()).Where(q => q.Mass > 0 && q.Material == MpmType.Gravel)
			.Sum(q => { var r = q.Pos - vortexCenter; return r.X * q.Vel.Y - r.Y * q.Vel.X; });
		GD.Print($"Gravel angular momentum about the vortex after 0.5 s: {stirred:F2}");
		if (!(stirred < 0)) throw new InvalidOperationException("The vortex did not stir the gravel clockwise.");

		await World.StepAndRead(150);
		var after = await ReadMpm();
		var steam = Alive(after, MpmType.Steam);
		var hottest = after.Where(q => q.Mass > 0).Max(q => q.Temp);
		var poolNow = Alive(after, MpmType.Water, InPool);
		var dead = after.Count(q => q.Mass <= 0);
		GD.Print($"After 3 s: steam {steam}, hottest {hottest:F0} °C, pool {pool} → {poolNow}, drained {dead}, " +
			$"gravel {gravel} → {Alive(after, MpmType.Gravel)}");
		if (steam == 0 || hottest < 100) throw new InvalidOperationException("The heater did not boil the water.");
		if (poolNow >= pool) throw new InvalidOperationException("The pump did not take water from the pool.");
		if (dead == 0) throw new InvalidOperationException("The drain took nothing.");
		if (Alive(after, MpmType.Gravel) != gravel) throw new InvalidOperationException("The water drain took gravel.");

		// Changes at runtime: a disabled heater and the ambient temperature reach the world from the next tick.
		World.GetNode<SalinaHeater2D>("Heater").Enabled = false;
		World.AmbientTemperature = 35;
		World.StepOnce();
		var (heater, ambient) = await Query(world => (world.Simulation.Heaters[0].Heater, world.Simulation.Params.MpmAmbientTemp));
		if (heater.Enabled || ambient != 35) throw new InvalidOperationException($"Runtime change lost: {heater}, {ambient}");
		GD.Print("Zones: slots, spin, vortex, boiling, pump, filtered drain and runtime changes passed.");
	}

	private float WheelAngle(Salina.GodotRuntime.SpawnedMesh wheel)
	{
		var ps = World.Particles.AsSpan(wheel.ParticleOffset, wheel.ParticleCount);
		var center = SimVector.Zero;
		foreach (var p in ps) center += p.Pos;
		center /= ps.Length;
		var r = ps[0].Pos - center;
		return MathF.Atan2(r.Y, r.X);
	}

	private Task<T> Query<T>(Func<Salina.GodotRuntime.XpbdWorld, T> query)
	{
		var result = new TaskCompletionSource<T>();
		World.Host!.Request(query, result.SetResult);
		return Poll(result.Task);
	}

	private Task<MpmParticle[]> ReadMpm()
	{
		var result = new TaskCompletionSource<MpmParticle[]>();
		World.Host!.ReadMpmParticles(result.SetResult);
		return Poll(result.Task);
	}

	/// <summary>Results come in SalinaWorld2D._Process (host.Poll): wait frames until this one did.</summary>
	private async Task<T> Poll<T>(Task<T> task)
	{
		for (var frame = 0; !task.IsCompleted; frame++)
		{
			if (frame == 300) throw new TimeoutException("Salina request timed out.");
			await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
		}
		return await task;
	}
}
