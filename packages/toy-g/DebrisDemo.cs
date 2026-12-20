using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// What breaking and burning leave: a glass pane shatters into shards, a paper sack spills its salt, a rock plate
/// whose material says crumbs crumbles; brine boils dry into three salt grains each and oil burns over heaters.
/// </summary>
public partial class DebrisDemo : SalinaDemo
{
	protected override async Task SmokeTest()
	{
		var burnt = 0;
		var burntMass = 0f;
		var otherFuel = 0;
		World.FuelBurnt += (_, mass, material) =>
		{
			burnt++;
			burntMass += mass;
			if (material != (int)MpmType.Oil) otherFuel++;
		};
		var materials = await Query(world => world.FractureMaterials.ToDictionary());
		if (!materials.TryGetValue(SolidType.Rock, out var rockDebris) || rockDebris != MpmType.Crumbs || materials.Count != 1)
			throw new InvalidOperationException($"Debris materials: {string.Join(", ", materials)}");

		var initial = await ReadMpm();
		// Left of the divider (x < 490 px) the falling bodies, right of it the pools.
		static bool Left(SimVector p) => p.X < 490 / 60f;
		int Alive(MpmParticle[] ps, MpmType type, Func<SimVector, bool>? where = null) =>
			ps.Count(q => q.Mass > 0 && q.Material == type && (where == null || where(q.Pos)));
		var brine = Alive(initial, MpmType.Brine);
		var oil = Alive(initial, MpmType.Oil);
		if (Alive(initial, MpmType.Saltgrain) + Alive(initial, MpmType.GlassShard) + Alive(initial, MpmType.Crumbs) != 0)
			throw new InvalidOperationException("Debris before anything broke.");

		await StepFrames(240);
		var after = await ReadMpm();
		var shards = Alive(after, MpmType.GlassShard, Left);
		var sackSalt = Alive(after, MpmType.Saltgrain, Left);
		var crumbs = Alive(after, MpmType.Crumbs, Left);
		var brineNow = Alive(after, MpmType.Brine);
		var poolSalt = Alive(after, MpmType.Saltgrain, p => !Left(p));
		var oilNow = Alive(after, MpmType.Oil);
		var (faceOverflow, burnOverflow) = await Query(world => (world.FaceDeathOverflow, world.CombustionOverflow));
		GD.Print($"After 4 s: shards {shards}, sack salt {sackSalt}, crumbs {crumbs}, broken {World.BrokenCount}; " +
			$"brine {brine} → {brineNow}, pool salt {poolSalt}; oil {oil} → {oilNow}, burnt {burnt} ({burntMass:F3}); " +
			$"overflow faces {faceOverflow}, burns {burnOverflow}");
		if (shards == 0) throw new InvalidOperationException("The glass pane left no shards.");
		if (sackSalt == 0) throw new InvalidOperationException("The sack did not spill its salt.");
		if (crumbs == 0) throw new InvalidOperationException("The rock plate did not crumble as its material says.");
		if (Alive(after, MpmType.Gravel, Left) != 0) throw new InvalidOperationException("Rock left gravel despite its Debris.");
		if (Alive(after, MpmType.Splinter, Left) != 0) throw new InvalidOperationException("The sack spilled paper, not its salt.");
		// Each dried brine particle leaves one grain from the shader and SaltPerBrine − 1 = 2 more on average.
		var dried = brine - brineNow;
		if (dried < 10) throw new InvalidOperationException($"The brine did not boil dry ({brine} → {brineNow}).");
		if (poolSalt < 2 * dried) throw new InvalidOperationException($"Dried brine left {poolSalt} grains for {dried} particles.");
		if (oilNow >= oil || burnt == 0) throw new InvalidOperationException("The oil did not burn (or no FuelBurnt).");
		if (otherFuel > 0) throw new InvalidOperationException($"{otherFuel} burns of fuel other than oil.");

		// Runtime: grains off reaches the world on the next tick.
		World.FractureGrains = false;
		World.StepOnce();
		if (await Query(world => world.FractureGrains)) throw new InvalidOperationException("FractureGrains change lost.");
		GD.Print("Debris: shards, contents, material debris, brine salt and combustion events passed.");
	}
}
