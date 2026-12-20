using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;

/// <summary>
/// Compaction renumbers XPBD: a glass pane shatters (the orphan scan removes its loose vertices and gives its cut
/// pieces their own collision groups), a crate turns into splinters (D) and the glass pieces vanish (F). The textured
/// tile, the pinned pendulum and the rope spawned after them keep working under their new indices.
/// </summary>
public partial class CompactionDemo : SalinaDemo
{
	public override void _UnhandledInput(InputEvent input)
	{
		if (input is not InputEventKey { Pressed: true, Echo: false } key) return;
		if (key.Keycode == Key.D) World.Degrade(World.GetNode<SalinaSolid2D>("Crate"));
		else if (key.Keycode == Key.F && World.GetNode<SalinaSolid2D>("Glass").Spawned is { } glass)
			World.DegradeFragments(f => f.ObjectId == glass.ObjectId);
	}

	protected override async Task SmokeTest()
	{
		var glass = World.GetNode<SalinaSolid2D>("Glass");
		var crate = World.GetNode<SalinaSolid2D>("Crate");
		var tile = World.GetNode<SalinaSolid2D>("Tile");
		var pendulum = World.GetNode<SalinaSolid2D>("Pendulum");
		var pin = World.GetNode<SalinaJoint2D>("PendulumPin");
		var rope = World.GetNode<SalinaRope2D>("Swing");
		var glassId = glass.Spawned?.ObjectId ?? throw new InvalidOperationException("No glass.");
		var crateId = crate.Spawned?.ObjectId ?? throw new InvalidOperationException("No crate.");
		var signals = 0;
		World.XpbdCompacted += () => signals++;
		var (tileBefore, ropeBefore, pinBefore) = (tile.Spawned!.Value, rope.Spawned!.Value, pin.Built!.Value);

		// The pane breaks on the wedge; every 15 steps the scan removes its orphans and splits its pieces into groups.
		await StepFrames(240);
		await World.StepAndRead(0);
		var shards = World.Particles.Where(p => p.Mass > 0 && p.ObjectId == glassId).ToArray();
		var groups = shards.Select(p => p.CollisionGroupId).Distinct().Count();
		GD.Print($"After 4 s: {World.CompactionCount} compactions ({signals} signals), {World.BrokenCount} broken, " +
			$"glass {shards.Length} particles in {groups} groups; tile faces {tileBefore.FaceOffset} → {tile.Spawned?.FaceOffset}");
		if (World.CompactionCount == 0 || signals != World.CompactionCount)
			throw new InvalidOperationException("The orphan scan did not compact (or the signal did not come).");
		if (groups < 2) throw new InvalidOperationException("The shattered pane stayed in one collision group.");
		await CheckLayout("after the orphans");
		if (tile.Spawned!.Value.ParticleOffset >= tileBefore.ParticleOffset)
			throw new InvalidOperationException("Removing the pane's orphans did not move the tile.");

		// The crate into splinters: gone from XPBD, its grains in MPM, the bodies after it moved down.
		var before = World.CompactionCount;
		var done = new TaskCompletionSource<bool>();
		World.Degrade(crate, true, done.SetResult);
		if (!await Poll(done.Task) || crate.Spawned != null || World.BodyOf(crateId) != null || World.CompactionCount != before + 1)
			throw new InvalidOperationException("The crate was not degraded.");
		var splinters = (await ReadMpm()).Count(q => q.Mass > 0 && q.Material == MpmType.Splinter);
		if (splinters == 0) throw new InvalidOperationException("The crate left no splinters.");
		await World.StepAndRead(0);
		if (World.Particles.Any(p => p.Mass > 0 && p.ObjectId == crateId))
			throw new InvalidOperationException("Crate particles are left.");
		await CheckLayout("after the crate");

		// Every glass piece goes (by objectId, split-off particles included); then nothing of the pane is left.
		done = new TaskCompletionSource<bool>();
		World.DegradeFragments(f => f.ObjectId == glassId, false, done.SetResult);
		if (!await Poll(done.Task)) throw new InvalidOperationException("No glass fragment was picked.");
		await World.StepAndRead(0);
		if (glass.Spawned != null || World.Particles.Any(p => p.Mass > 0 && p.ObjectId == glassId))
			throw new InvalidOperationException("Glass is left after its fragments were degraded.");
		await CheckLayout("after the fragments");

		// The pin still holds the pendulum, the tile still shows both halves of its texture.
		await StepFrames(60);
		await World.StepAndRead(0);
		await CheckLayout("a second later");
		var pivot = pin.Position;
		var axis = pin.Built!.Value.Axis!.Value;
		var axisAt = World.FromSim(World.Particles[axis.ParticleOffset].Pos);
		var nearest = Points(pendulum).Min(p => p.DistanceTo(pivot));
		if (axisAt.DistanceTo(pivot) > 1 || nearest > 12)
			throw new InvalidOperationException($"The pin let go: axis at {axisAt}, nearest plank particle {nearest:F1} px off.");
		var center = Centroid(Points(tile));
		await ExpectColor(center + new Vector2(-10, 0), new Color(0.85f, 0.25f, 0.2f), "Tile texture after compaction, left");
		await ExpectColor(center + new Vector2(10, 0), new Color(0.2f, 0.35f, 0.85f), "Tile texture after compaction, right");
		var (tileNow, ropeNow, pinNow) = (tile.Spawned!.Value, rope.Spawned!.Value, pin.Built!.Value);
		GD.Print($"Moved: tile particles {tileBefore.ParticleOffset} → {tileNow.ParticleOffset}, faces {tileBefore.FaceOffset} → " +
			$"{tileNow.FaceOffset}; rope {ropeBefore.ParticleOffset} → {ropeNow.ParticleOffset}; pin constraints " +
			$"{pinBefore.FirstConstraint} → {pinNow.FirstConstraint}; {splinters} splinters, pin {nearest:F1} px");
		GD.Print("Compaction: orphan scan, regrouped pieces, degraded body and fragments, remapped nodes passed.");
		await SaveAndLoad();
	}

	/// <summary>
	/// The compacted world to a file, then changed (the tile into crumbs, a second of motion) and loaded back: every
	/// particle where it was, the same MPM, the nodes' ranges and renderers as saved, and it runs on. Bytes that are not
	/// a save of this layout are refused before anything changes.
	/// </summary>
	private async Task SaveAndLoad()
	{
		const string path = "user://compaction-demo.salina";
		var tile = World.GetNode<SalinaSolid2D>("Tile");
		var pin = World.GetNode<SalinaJoint2D>("PendulumPin");
		var rope = World.GetNode<SalinaRope2D>("Swing");
		var written = new TaskCompletionSource<Error>();
		World.SaveState(path, written.SetResult);
		if (await Poll(written.Task) is var error && error != Error.Ok) throw new InvalidOperationException($"Saving failed: {error}.");
		var bytes = Godot.FileAccess.GetFileAsBytes(path);
		await World.StepAndRead(0);
		var positions = World.Particles.Select(p => World.FromSim(p.Pos)).ToArray();
		var masses = World.Particles.Select(p => p.Mass).ToArray();
		var mpm = (await ReadMpm()).Count(q => q.Mass > 0);
		var (tileSaved, ropeSaved, pinSaved, steps, compactions) =
			(tile.Spawned!.Value, rope.Spawned!.Value, pin.Built!.Value, World.StepCount, World.CompactionCount);

		var done = new TaskCompletionSource<bool>();
		World.Degrade(tile, true, done.SetResult);
		if (!await Poll(done.Task) || tile.Spawned != null) throw new InvalidOperationException("The tile was not degraded.");
		await StepFrames(60);

		var loaded = 0;
		World.StateLoaded += () => loaded++;
		World.LoadState(path);
		if (loaded != 1 || tile.Spawned != tileSaved || rope.Spawned != ropeSaved || pin.Built != pinSaved ||
			World.StepCount != steps || World.CompactionCount != compactions)
			throw new InvalidOperationException("Loading did not restore the nodes.");
		if (World.GetNode<SalinaSolid2D>("Crate").Spawned != null || World.GetNode<SalinaSolid2D>("Glass").Spawned != null)
			throw new InvalidOperationException("A body removed before the save is back.");
		await World.StepAndRead(0);
		if (World.Particles.Length != positions.Length)
			throw new InvalidOperationException($"{World.Particles.Length} particles after loading, {positions.Length} saved.");
		for (var i = 0; i < positions.Length; i++)
			if (World.FromSim(World.Particles[i].Pos) != positions[i] || World.Particles[i].Mass != masses[i])
				throw new InvalidOperationException($"Particle {i} after loading is not the saved one.");
		var mpmLoaded = (await ReadMpm()).Count(q => q.Mass > 0);
		if (mpmLoaded != mpm) throw new InvalidOperationException($"{mpmLoaded} MPM particles after loading, {mpm} saved.");
		await CheckLayout("after loading");
		var center = Centroid(Points(tile));
		await ExpectColor(center + new Vector2(-10, 0), new Color(0.85f, 0.25f, 0.2f), "Tile texture after loading, left");
		await ExpectColor(center + new Vector2(10, 0), new Color(0.2f, 0.35f, 0.85f), "Tile texture after loading, right");

		// It runs on from the save: the pin holds, compaction still works on the loaded layout.
		await StepFrames(60);
		await World.StepAndRead(0);
		await CheckLayout("a second after loading");
		var nearest = Points(World.GetNode<SalinaSolid2D>("Pendulum")).Min(p => p.DistanceTo(pin.Position));
		if (nearest > 12) throw new InvalidOperationException($"The pin let go after loading: {nearest:F1} px.");
		done = new TaskCompletionSource<bool>();
		World.Degrade(tile, true, done.SetResult);
		if (!await Poll(done.Task)) throw new InvalidOperationException("The loaded tile could not be degraded.");
		await World.StepAndRead(0);
		await CheckLayout("after degrading the loaded tile");

		// Not a save, another layout, cut short: refused, and the world is untouched.
		var corrupt = (byte[])bytes.Clone();
		corrupt[16] ^= 0xff; // the record layout hash
		var refused = 0;
		foreach (var bad in new[] { new byte[16], corrupt, bytes[..(bytes.Length - 8)] })
			try { World.LoadState(bad); }
			catch (System.IO.InvalidDataException) { refused++; }
			catch (System.IO.EndOfStreamException) { refused++; }
		if (refused != 3 || loaded != 1) throw new InvalidOperationException($"Bad saves: {refused} of 3 refused, {loaded} loads.");
		await World.StepAndRead(0);
		await CheckLayout("after the bad saves");
		GD.Print($"Save and load: {bytes.Length / 1024} KiB, {positions.Length} particles and {mpm} MPM particles back " +
			$"bit for bit, nodes restored, it runs on, 3 bad saves refused.");
	}

	/// <summary>Every spawned range holds its own body's live particles; the pin's constraints reach its axis.</summary>
	private async Task CheckLayout(string when)
	{
		var bodies = new List<(string Name, SpawnedMesh Mesh)>();
		foreach (var name in new[] { "Glass", "Crate", "Tile", "Pendulum" })
			if (World.GetNode<SalinaSolid2D>(name).Spawned is { } s) bodies.Add((name, s));
		bodies.Add(("Swing", World.GetNode<SalinaRope2D>("Swing").Spawned ?? throw new InvalidOperationException($"No rope {when}.")));
		var pin = World.GetNode<SalinaJoint2D>("PendulumPin").Built ?? throw new InvalidOperationException($"No pin {when}.");
		bodies.Add(("Pin axis", pin.Axis!.Value));
		foreach (var (name, s) in bodies)
			for (var i = s.ParticleOffset; i < s.ParticleOffset + s.ParticleCount; i++)
				if (i >= World.Particles.Length || World.Particles[i].ObjectId != s.ObjectId || !(World.Particles[i].Mass > 0))
					throw new InvalidOperationException($"{name} {when}: particle {i} is not its own.");
		var axis = pin.Axis!.Value;
		var reach = await Query(world => Enumerable.Range(pin.FirstConstraint, pin.ConstraintCount).All(k =>
		{
			var c = world.GetConstraint(k);
			if (c.Tag != ConstraintTag.DistanceConstraint) return c.Tag != ConstraintTag.None;
			bool OnAxis(uint i) => i >= axis.ParticleOffset && i < axis.ParticleOffset + axis.ParticleCount;
			return OnAxis(c.DistanceConstraint.IdxA) || OnAxis(c.DistanceConstraint.IdxB);
		}));
		if (!reach) throw new InvalidOperationException($"The pin's constraints {when} do not reach its axis.");
	}
}
