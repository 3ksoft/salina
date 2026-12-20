using System;
using System.Linq;
using Godot;
using Salina.Gpu;

/// <summary>What a <see cref="SalinaSensor2D"/> reads.</summary>
public enum SalinaSensorKind
{
    /// <summary>Part of the particles inside the shape: of the Target body, or of the world (with MPM if asked).</summary>
    Region,
    /// <summary>Part of the breakable constraints that broke: of the Target body, or of the world. No shape.</summary>
    Break,
    /// <summary>MPM particles taken by drains and pumps with the same Tally since the world started. No shape.</summary>
    Absorb,
}

/// <summary>
/// A world reading for gameplay (Simulation sensors, processSensors.wgsl). The GPU counts after every step; the world
/// reads every third step, a few frames later, and hands the readings here: <see cref="State"/>, <see cref="Count"/>
/// and <see cref="IsTriggered"/>, with <see cref="Updated"/> on each reading and <see cref="Triggered"/> /
/// <see cref="Released"/> when it crosses <see cref="Threshold"/>. A Region sensor uses its first CollisionShape2D.
/// Moving or changing it at runtime reaches the world on the next tick.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaSensor2D : SalinaZone2D
{
    [Export] public SalinaSensorKind Kind { get; set; } = SalinaSensorKind.Region;
    /// <summary>Region and Break: only this solid or rope (the sensor waits until it has spawned); empty = the world.</summary>
    [Export] public Node2D? Target { get; set; }
    /// <summary>Region over the world: MPM particles (water, gas, grains) count too.</summary>
    [Export] public bool IncludeMpm { get; set; }
    /// <summary>Region and Break: the fraction (0–1) from which the sensor is triggered.</summary>
    [Export(PropertyHint.Range, "0,1,0.01")] public float Threshold { get; set; } = 0.5f;
    /// <summary>Absorb: the counter of drains and pumps to read (their Tally).</summary>
    [Export(PropertyHint.Range, "1,64,1")] public int Tally { get; set; } = 1;

    /// <summary>A reading arrived (every third step while the world runs).</summary>
    [Signal] public delegate void UpdatedEventHandler();
    /// <summary>The reading reached <see cref="Threshold"/>.</summary>
    [Signal] public delegate void TriggeredEventHandler();
    /// <summary>The reading fell below <see cref="Threshold"/> again.</summary>
    [Signal] public delegate void ReleasedEventHandler();

    /// <summary>Region and Break: the fraction inside or broken (0–1).</summary>
    public float State { get; private set; }
    /// <summary>Region: particles inside; Break: broken constraints; Absorb: particles taken, all materials.</summary>
    public int Count { get; private set; }
    public bool IsTriggered { get; private set; }
    /// <summary>Absorb: particles taken by material (index = MpmType).</summary>
    public int[] Counts { get; private set; } = new int[ENGINE.MPM_MATERIALS];

    /// <summary>The sensor for the world; a Region without a shape is none (with a warning when asked).
    /// <paramref name="targetObjectId"/>: −1 no target, 0 target not spawned yet (the sensor waits, off).</summary>
    internal Sensor Build(Transform2D toWorld, float pixelsPerUnit, int targetObjectId, bool warn)
    {
        var waiting = targetObjectId == 0;
        var objectId = (uint)Math.Max(0, targetObjectId);
        switch (Kind)
        {
            case SalinaSensorKind.Region:
                var shapes = Shapes(toWorld, pixelsPerUnit, warn);
                if (shapes.Count == 0)
                {
                    if (warn) GD.PushWarning($"{GetPath()}: a Region sensor needs a CollisionShape2D.");
                    return Sensor.FromRegionSensor(new RegionSensor { Enabled = false, Threshold = Threshold });
                }
                var shape = shapes[0];
                return Sensor.FromRegionSensor(new RegionSensor
                {
                    Enabled = Enabled && !waiting, Shape = shape.Shape, Size = shape.Size, Pos = shape.Pos,
                    Rotation = shape.Rotation, IncludeMpm = IncludeMpm, Threshold = Threshold, ObjectId = objectId,
                });
            case SalinaSensorKind.Break:
                return Sensor.FromBreakSensor(new BreakSensor
                {
                    Enabled = Enabled && !waiting, ObjectId = objectId, Threshold = Threshold,
                });
            default:
                return Sensor.FromAbsorbSensor(new AbsorbSensor
                {
                    Enabled = Enabled, Tally = (uint)Math.Clamp(Tally, 1, ENGINE.ABSORB_TALLIES),
                });
        }
    }

    /// <summary>A reading from the world: the properties, then the signals.</summary>
    internal void Receive(in Sensor sensor)
    {
        var was = IsTriggered;
        switch (sensor.Tag)
        {
            case SensorTag.RegionSensor:
                (State, Count, IsTriggered) = (sensor.RegionSensor.State, (int)sensor.RegionSensor.Count, sensor.RegionSensor.Triggered);
                break;
            case SensorTag.BreakSensor:
                (State, Count, IsTriggered) = (sensor.BreakSensor.State, (int)sensor.BreakSensor.Count, sensor.BreakSensor.Triggered);
                break;
            case SensorTag.AbsorbSensor:
                Count = (int)sensor.AbsorbSensor.Count;
                Counts = sensor.AbsorbSensor.Counts?.Select(n => (int)n).ToArray() ?? new int[ENGINE.MPM_MATERIALS];
                break;
            default:
                return;
        }
        EmitSignal(SignalName.Updated);
        if (IsTriggered && !was) EmitSignal(SignalName.Triggered);
        else if (!IsTriggered && was) EmitSignal(SignalName.Released);
    }

    /// <summary>Readings back to zero (a new world).</summary>
    internal void ResetReadings()
    {
        (State, Count, IsTriggered) = (0, 0, false);
        Counts = new int[ENGINE.MPM_MATERIALS];
    }

    public override string[] _GetConfigurationWarnings() =>
        Kind == SalinaSensorKind.Region && Shapes(Transform2D.Identity, 1).Count == 0
            ? ["A Region sensor reads inside its first CollisionShape2D: add one."]
            : [];
}
