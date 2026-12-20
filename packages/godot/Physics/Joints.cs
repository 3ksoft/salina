using System;
using System.Collections.Generic;
using System.Linq;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

public enum JointKind
{
    /// <summary>A hinge: the bodies turn freely around the anchor.</summary>
    Pin,
    /// <summary>The bodies hold together rigidly.</summary>
    Weld,
    /// <summary>A damped spring from A at the anchor to B at <see cref="JointOptions.End"/>.</summary>
    Spring,
}

public enum MotorMode
{
    Off,
    /// <summary>Turns at <see cref="JointMotor.Speed"/> (a wheel, a fan); a stalled one keeps pushing.</summary>
    Spin,
    /// <summary>Holds the angle <see cref="JointMotor.Target"/>, relative to the joint as built.</summary>
    Servo,
}

/// <summary>A pin's motor, in simulation space: rad/s and rad counter-clockwise, torque in the solver's units (mass ·
/// wu² / s²; Jacobi averaging leaves some of it out).</summary>
public sealed record JointMotor
{
    public MotorMode Mode { get; init; }
    public float Speed { get; init; }
    public float Target { get; init; }
    public float MaxTorque { get; init; } = 100;
    /// <summary>Brakes turning other than at <see cref="Speed"/> (torque per rad/s).</summary>
    public float Damping { get; init; }
}

/// <summary>A joint for <see cref="Joints.Build"/>, in simulation space (y up, angles counter-clockwise).</summary>
public sealed record JointOptions
{
    public JointKind Kind { get; init; } = JointKind.Pin;
    public Vector2 Anchor { get; init; }
    /// <summary>The other end of a spring.</summary>
    public Vector2 End { get; init; }
    /// <summary>Compliance of a pin or a weld; body edges have <see cref="SolidMesh.ConstraintBaseCompliance"/>.</summary>
    public float Compliance { get; init; } = (float)SolidMesh.ConstraintBaseCompliance;
    /// <summary>Spring compliance (1 / stiffness) and damping (force per unit of relative speed along it).</summary>
    public float SpringCompliance { get; init; } = 0.05f;
    public float SpringDamping { get; init; }
    /// <summary>Rest length of a spring; ≤ 0 takes the distance between its ends as built.</summary>
    public float RestLength { get; init; }
    /// <summary>Strain at which the joint's links break (0: never).</summary>
    public float BreakThreshold { get; init; }
    /// <summary>
    /// Pin only: how far B may turn relative to A (radians, counter-clockwise), or A relative to the world when
    /// there is no B.
    /// </summary>
    public (float Min, float Max)? AngleLimit { get; init; }
    public float AngleCompliance { get; init; } = 1e-6f;
    /// <summary>Pin only: a motor turning B relative to A (A relative to the world without B).</summary>
    public JointMotor? Motor { get; init; }
    /// <summary>The joined bodies (and a hinge's axis) pass through each other.</summary>
    public bool DisableCollision { get; init; } = true;
}

/// <summary>
/// Where a joint went in the world: its constraints and, for a pin or a spring to the world, its axis. A spring also
/// names the particle nearest to each of its ends (<see cref="EndA"/>, <see cref="EndB"/>), for drawing it; −1 for
/// other joints. A pin with a motor names its angle constraints, <see cref="MotorCount"/> from <see cref="Motor"/>
/// (one per far particle of A, sharing the torque; <see cref="Joints.SetMotor"/> changes them).
/// </summary>
public readonly record struct BuiltJoint(int FirstConstraint, int ConstraintCount, SpawnedMesh? Axis, int EndA = -1, int EndB = -1,
    int Motor = -1, int MotorCount = 0);

/// <summary>
/// Joints between spawned bodies from the constraints Salina already solves. A joint never hangs on one particle of
/// a body: that particle's edges would carry the whole load and tear. It takes the body's particles around the
/// anchor instead (the nearest one and those within 1.6 spacings beyond it, at most 8). A pin spawns an axis
/// particle at the anchor (static when there is no B) and ties both clusters to it, a weld ties the clusters to
/// each other (or anchors A's to the world), a spring joins them with parallel springs (to a static particle at the
/// end when there is no B). Positions come from the world's CPU copy as spawned: build joints right after spawning,
/// before stepping.
/// </summary>
public static class Joints
{
    private const int MaxCluster = 8;

    /// <summary>Adds the joint to the world. Null when a body has too few particles or the world is full.
    /// <paramref name="b"/> null joins A to the world.</summary>
    public static BuiltJoint? Build(XpbdWorld world, SpawnedMesh a, SpawnedMesh? b, JointOptions options)
    {
        Vector2 Pos(int i) => world.GetParticle(i).Pos;
        var clusterA = Cluster(world, a, options.Anchor);
        if (clusterA.Length == 0) return null;
        var constraints = new List<Constraint>();
        SpawnedMesh? axis = null;
        var (endA, endB) = (-1, -1);
        var (motor, motorCount) = (-1, 0);
        switch (options.Kind)
        {
            case JointKind.Pin:
            {
                if (Axis(world, clusterA[0], options.Anchor, isStatic: b == null) is not { } pin) return null;
                axis = pin;
                var center = pin.ParticleOffset;
                var clusterB = b is { } body ? Cluster(world, body, options.Anchor) : [];
                if (b != null && clusterB.Length == 0) return null;
                foreach (var i in clusterA.Concat(clusterB))
                    constraints.Add(Distance(i, center, Vector2.Distance(Pos(i), Pos(center)), options.Compliance, 0,
                        options.BreakThreshold));
                // Long arms: the far end of A against the far end of B, or A's against the world's x axis.
                var arms = b is { } lb
                    ? (Farthest(world, a, options.Anchor), center, Farthest(world, lb, options.Anchor))
                    : (center, center, Farthest(world, a, options.Anchor));
                if (options.AngleLimit is { } limit)
                    constraints.Add(Angle(world, arms, b == null, limit, options.AngleCompliance));
                if (options.Motor is { Mode: not MotorMode.Off } m)
                {
                    // Own constraints without a limit (limits count from the motor's target and would turn with it),
                    // one per far particle of A (paired with B's), sharing the torque: one light particle dragging
                    // the body through its edges lags, overshoots and is braked alone.
                    var farA = FarParticles(world, a, options.Anchor);
                    var farB = b is { } mb ? FarParticles(world, mb, options.Anchor) : [];
                    motor = constraints.Count;
                    for (var k = 0; k < farA.Length; k++)
                    {
                        var at = b != null ? (farA[k], center, farB[k % farB.Length]) : (center, center, farA[k]);
                        var c = Angle(world, at, b == null, (-MathF.PI, MathF.PI), options.AngleCompliance);
                        ref var jc = ref c.AngleConstraint;
                        // OriginalRest keeps the angle as built: a servo's target counts from it.
                        if (m.Mode == MotorMode.Servo) jc.RestValue = Wrap(jc.OriginalRest + m.Target);
                        jc.MotorTorque = m.MaxTorque / farA.Length;
                        jc.MotorRate = m.Mode == MotorMode.Spin ? m.Speed : 0;
                        jc.MotorSpin = (byte)(m.Mode == MotorMode.Spin ? 1 : 0);
                        jc.MotorDamping = m.Damping / farA.Length;
                        constraints.Add(c);
                    }
                    motorCount = farA.Length;
                }
                break;
            }
            case JointKind.Weld:
                if (b is { } wb)
                {
                    var clusterB = Cluster(world, wb, options.Anchor);
                    if (clusterB.Length == 0) return null;
                    foreach (var i in clusterA)
                    foreach (var j in clusterB)
                        constraints.Add(Distance(i, j, Vector2.Distance(Pos(i), Pos(j)), options.Compliance, 0,
                            options.BreakThreshold));
                }
                else
                    foreach (var i in clusterA) constraints.Add(Anchor(i, Pos(i), options.Compliance));
                break;
            case JointKind.Spring:
            {
                int[] clusterB;
                if (b is { } sb) clusterB = Cluster(world, sb, options.End);
                else
                {
                    if (Axis(world, clusterA[0], options.End, isStatic: true) is not { } end) return null;
                    axis = end;
                    clusterB = [end.ParticleOffset];
                }
                if (clusterB.Length == 0) return null;
                (endA, endB) = (clusterA[0], clusterB[0]);
                // Parallel springs: each is n·m times softer, together as stiff as one.
                var count = clusterA.Length * clusterB.Length;
                var built = Vector2.Distance(Centroid(world, clusterA), Centroid(world, clusterB));
                var stretch = options.RestLength > 0 ? options.RestLength - built : 0;
                foreach (var i in clusterA)
                foreach (var j in clusterB)
                    constraints.Add(Distance(i, j, Math.Max(0, Vector2.Distance(Pos(i), Pos(j)) + stretch),
                        options.SpringCompliance * count, options.SpringDamping / count, options.BreakThreshold));
                break;
            }
        }
        var first = world.AddConstraints(constraints.ToArray());
        if (first < 0) return null;
        if (options.DisableCollision)
        {
            if (b is { } other) world.Groups.SetCollide(a.ObjectId, other.ObjectId, false);
            if (axis is { } x)
            {
                world.Groups.SetCollide(a.ObjectId, x.ObjectId, false);
                if (b is { } ob) world.Groups.SetCollide(ob.ObjectId, x.ObjectId, false);
            }
        }
        return new BuiltJoint(first, constraints.Count, axis, endA, endB, motor < 0 ? -1 : first + motor, motorCount);
    }

    /// <summary>An angle in (−π, π].</summary>
    public static float Wrap(float angle) => angle - MathF.Tau * MathF.Round(angle / MathF.Tau);

    /// <summary>
    /// Changes a built pin's motor while the world runs: speed for a spin motor, target (relative to the joint as
    /// built) for a servo, and the torque. The mode stays as built.
    /// </summary>
    public static void SetMotor(XpbdWorld world, BuiltJoint joint, JointMotor motor)
    {
        for (var i = joint.Motor; joint.Motor >= 0 && i < joint.Motor + joint.MotorCount; i++)
        {
            var c = world.GetConstraint(i).AngleConstraint;
            var torque = motor.MaxTorque / joint.MotorCount;
            if (c.MotorSpin != 0) world.SetAngleMotor(i, motor.Speed, torque);
            else world.SetAngleMotor(i, 0, torque, Wrap(c.OriginalRest + motor.Target));
        }
    }

    /// <summary>The body's particles farthest from <paramref name="at"/>, farthest first, at most
    /// <see cref="MaxCluster"/>: where a motor grips it.</summary>
    private static int[] FarParticles(XpbdWorld world, SpawnedMesh body, Vector2 at) =>
        Enumerable.Range(body.ParticleOffset, body.ParticleCount)
            .OrderByDescending(i => Vector2.DistanceSquared(world.GetParticle(i).Pos, at)).Take(MaxCluster).ToArray();

    /// <summary>
    /// The body's particles that carry a joint at <paramref name="at"/>: the nearest one, then those within 1.6 of
    /// its neighbour spacing beyond it, nearest first, at most <see cref="MaxCluster"/>.
    /// </summary>
    private static int[] Cluster(XpbdWorld world, SpawnedMesh body, Vector2 at)
    {
        var order = Enumerable.Range(body.ParticleOffset, body.ParticleCount)
            .Select(i => (Index: i, Distance: Vector2.Distance(world.GetParticle(i).Pos, at))).OrderBy(x => x.Distance).ToArray();
        if (order.Length == 0) return [];
        var nearest = world.GetParticle(order[0].Index).Pos;
        var spacing = order.Skip(1).Select(x => Vector2.Distance(world.GetParticle(x.Index).Pos, nearest))
            .Where(d => d > 1e-4f).DefaultIfEmpty(0).Min();
        var reach = order[0].Distance + 1.6f * spacing;
        return order.Where(x => x.Distance <= reach).Take(MaxCluster).Select(x => x.Index).ToArray();
    }

    private static int Farthest(XpbdWorld world, SpawnedMesh body, Vector2 at) =>
        Enumerable.Range(body.ParticleOffset, body.ParticleCount).MaxBy(i => Vector2.DistanceSquared(world.GetParticle(i).Pos, at));

    private static Vector2 Centroid(XpbdWorld world, int[] particles) =>
        particles.Aggregate(Vector2.Zero, (s, i) => s + world.GetParticle(i).Pos) / particles.Length;

    /// <summary>A lone particle at <paramref name="at"/> like <paramref name="template"/> (material, mass), small and
    /// without faces, so nothing draws it.</summary>
    private static SpawnedMesh? Axis(XpbdWorld world, int template, Vector2 at, bool isStatic)
    {
        var p = world.GetParticle(template);
        p.Pos = p.PrevPos = at;
        p.IsStatic = isStatic;
        // Its own object and collision group: SpawnMeshObject keeps an id the particles already carry.
        p.ObjectId = 0;
        p.CollisionGroupId = 0;
        p.Radius = Math.Min(p.Radius, 0.02f);
        p.TopoIndex = Vector2.Zero;
        p.Flags = 0;
        p.Damage = 0;
        return world.SpawnMeshObject([p]);
    }

    private static Constraint Distance(int a, int b, float rest, float compliance, float damping, float breakThreshold) =>
        Constraint.FromDistanceConstraint(new DistanceConstraint
        {
            IdxA = (uint)a, IdxB = (uint)b, RestValue = rest, OriginalRest = rest, Compliance = compliance,
            Damping = damping, BreakThreshold = breakThreshold, CollidesWithMpm = false, IsJoint = 1,
        });

    private static Constraint Anchor(int particle, Vector2 pos, float compliance) =>
        Constraint.FromAnchorConstraint(new AnchorConstraint { IdxA = (uint)particle, Pos = pos, Compliance = compliance });

    /// <summary>The solver's angle A→B→C (atan2 of cross and dot), or B→C against the x axis.</summary>
    private static Constraint Angle(XpbdWorld world, (int A, int B, int C) at, bool worldAxis, (float Min, float Max) limit,
        float compliance)
    {
        Vector2 a = world.GetParticle(at.A).Pos, b = world.GetParticle(at.B).Pos, c = world.GetParticle(at.C).Pos;
        Vector2 d0 = a - b, d1 = c - b;
        var rest = worldAxis ? MathF.Atan2(d1.Y, d1.X) : MathF.Atan2(d0.X * d1.Y - d0.Y * d1.X, Vector2.Dot(d0, d1));
        return Constraint.FromAngleConstraint(new AngleConstraint
        {
            IdxA = (uint)at.A, IdxB = (uint)at.B, IdxC = (uint)at.C, RestValue = rest, OriginalRest = rest,
            MinAngle = limit.Min, MaxAngle = limit.Max, Compliance = compliance, WorldAxis = worldAxis,
            MotorCompliance = 0.002f, IsJoint = 1,
        });
    }
}
