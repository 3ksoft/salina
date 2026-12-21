using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Godot;
using Salina.Gpu;

/// <summary>
/// Tools for a running SalinaWorld2D (its nearest ancestor): pause, single step, reset, dragging bodies by their
/// nearest particle, a loupe that describes the particle under the mouse, debug overlays (particles colored by speed,
/// temperature, damage or body; distance constraints colored by strain) and a stats panel. Keys are exported. The
/// loupe and overlays come from readbacks every <see cref="RefreshFrames"/> frames, so they trail the bodies by a few
/// frames.
/// </summary>
[GlobalClass]
public partial class SalinaDebug2D : Node2D
{
    public enum OverlayMode { Off, Speed, Temperature, Damage, Bodies, Strain }

    [Export] public bool Drag { get; set; } = true;
    [Export] public OverlayMode Overlay
    {
        get => _overlay;
        set { _overlay = value; _dirty = true; }
    }
    [Export] public bool Loupe { get; set; }
    /// <summary>The stats panel (top right) with the keys; F3 by default.</summary>
    [Export] public bool ShowStats { get; set; }
    /// <summary>Frames between readbacks for the loupe and overlays.</summary>
    [Export(PropertyHint.Range, "1,60,1")] public int RefreshFrames { get; set; } = 6;
    /// <summary>How far from the mouse the loupe and dragging look for a particle (pixels).</summary>
    [Export(PropertyHint.Range, "4,100,1,suffix:px")] public float PickRadius { get; set; } = 24;

    /// <summary>Anchor compliance for mouse dragging (as in packages/toy/src/tuning.ts).</summary>
    [Export] public float GrabCompliance { get; set; } = 1e-5f;
    /// <summary>Anchor force limit as a multiple of the grabbed body's weight (maxForce = GrabMaxForceG · |g| · M).</summary>
    [Export(PropertyHint.Range, "0.5,20,0.5")] public float GrabMaxForceG { get; set; } = 3f;

    [ExportGroup("Keys")]
    [Export] public Key ResetKey { get; set; } = Key.Space;
    [Export] public Key PauseKey { get; set; } = Key.P;
    [Export] public Key StepKey { get; set; } = Key.N;
    [Export] public Key OverlayKey { get; set; } = Key.O;
    [Export] public Key LoupeKey { get; set; } = Key.L;
    [Export] public Key StatsKey { get; set; } = Key.F3;

    private SalinaWorld2D _world = null!;
    private OverlayMode _overlay;
    private int _grabConstraint = -1;
    private bool _picking;
    private bool _reading;
    private bool _dirty;
    private int _frames;
    private int _loupe = -1;
    private Constraint[] _constraints = [];
    private Vector2[] _lines = [];
    private Color[] _lineColors = [];
    private readonly List<(Vector2 At, float Radius, Color Color)> _dots = new();
    private Label _stats = null!;
    private Label _loupeLabel = null!;

    /// <summary>Lines and dots the overlay draws, from the last refresh.</summary>
    public int OverlayItems => _lines.Length / 2 + _dots.Count;

    public override void _Ready()
    {
        Node? world = GetParent();
        while (world != null && world is not SalinaWorld2D) world = world.GetParent();
        _world = world as SalinaWorld2D ?? throw new InvalidOperationException($"{GetPath()} must be under a SalinaWorld2D.");
        ZIndex = (int)RenderingServer.CanvasItemZMax;
        ZAsRelative = false;
        var hud = new CanvasLayer { Layer = 100 };
        AddChild(hud, false, InternalMode.Back);
        _stats = new Label { HorizontalAlignment = HorizontalAlignment.Right, GrowHorizontal = Control.GrowDirection.Begin };
        _loupeLabel = new Label { Visible = false };
        foreach (var label in new[] { _stats, _loupeLabel })
        {
            label.AddThemeColorOverride("font_outline_color", Colors.Black);
            label.AddThemeConstantOverride("outline_size", 4);
            label.AddThemeFontSizeOverride("font_size", 13);
            hud.AddChild(label);
        }
        _stats.SetAnchorsAndOffsetsPreset(Control.LayoutPreset.TopRight, Control.LayoutPresetMode.KeepSize, 8);
        _world.ConstraintsBroken += _ => _dirty = true;
        // A grab anchor keeps following the mouse under its new constraint index.
        _world.Compacted += map =>
        {
            if (_grabConstraint >= 0) _grabConstraint = map.Constraint(_grabConstraint);
            _dirty = true;
        };
    }

    public override void _UnhandledInput(InputEvent input)
    {
        if (input is InputEventKey { Pressed: true, Echo: false } key)
        {
            var k = key.Keycode;
            if (k == ResetKey) Reset();
            else if (k == PauseKey) _world.Paused = !_world.Paused;
            else if (k == StepKey && _world.Paused) _world.StepOnce();
            else if (k == OverlayKey) Overlay = (OverlayMode)(((int)Overlay + 1) % Enum.GetValues<OverlayMode>().Length);
            else if (k == LoupeKey) Loupe = !Loupe;
            else if (k == StatsKey) ShowStats = !ShowStats;
            else return;
            GetViewport().SetInputAsHandled();
            return;
        }
        if (!Drag || input is not InputEventMouseButton { ButtonIndex: MouseButton.Left } button) return;
        Release();
        if (!button.Pressed || _picking) return;
        // Pick from fresh positions: the readback lands a few frames later.
        _picking = true;
        _world.ReadParticles(() =>
        {
            _picking = false;
            if (!Input.IsMouseButtonPressed(MouseButton.Left) || _world.Host == null) return;
            var mouse = _world.GetLocalMousePosition();
            var best = _world.ParticleAt(mouse, PickRadius);
            if (best < 0) return;
            var particles = _world.Particles;
            if (best >= particles.Length) return;
            // Body mass (sum over objectId) scales the force cap so heavy and light bodies feel the same (toy/src/grab.ts).
            var obj = particles[best].ObjectId;
            float bodyMass = 0;
            if (obj == 0) bodyMass = particles[best].Mass;
            else foreach (var p in particles) if (p.ObjectId == obj && !p.IsStatic && p.Mass > 0) bodyMass += p.Mass;
            var gravity = MathF.Max(_world.Gravity.Length(), 9.81f);
            var target = new System.Numerics.Vector2(mouse.X / _world.PixelsPerUnit, -mouse.Y / _world.PixelsPerUnit);
            var anchor = Constraint.FromAnchorConstraint(new AnchorConstraint
            {
                IdxA = (uint)best,
                Pos = target,
                Compliance = GrabCompliance,
                MaxForce = GrabMaxForceG * gravity * bodyMass,
                Damping = 0,
            });
            var epoch = _world.Host.CompactionCount;
            _world.Host.Request(world => world.CompactionCount == epoch ? world.AddConstraints([anchor]) : -1, idx =>
            {
                if (idx < 0) return;
                if (!Input.IsMouseButtonPressed(MouseButton.Left) || _world.Host == null)
                    _world.Host?.EnqueueAtEpoch(w => w.RemoveConstraint(idx));
                else
                    _grabConstraint = idx;
            });
        });
    }

    /// <summary>Rebuilds the world from the scene.</summary>
    public void Reset()
    {
        _grabConstraint = -1;
        _loupe = -1;
        _constraints = [];
        _lines = [];
        _dots.Clear();
        _world.Start();
        QueueRedraw();
    }

    private void Release()
    {
        if (_grabConstraint >= 0)
        {
            var idx = _grabConstraint;
            _grabConstraint = -1;
            _world.Host?.EnqueueAtEpoch(w => w.RemoveConstraint(idx));
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_grabConstraint < 0) return;
        if (!Input.IsMouseButtonPressed(MouseButton.Left)) Release();
        else
        {
            var mouse = _world.GetLocalMousePosition();
            var target = new System.Numerics.Vector2(mouse.X / _world.PixelsPerUnit, -mouse.Y / _world.PixelsPerUnit);
            var idx = _grabConstraint;
            _world.Host?.EnqueueAtEpoch(w => w.SetAnchorPos(idx, target));
        }
    }

    public override void _Process(double delta)
    {
        UpdateStats();
        if ((Overlay == OverlayMode.Off && !Loupe) || !_world.Started || _reading) return;
        // While paused nothing moves: refresh only after a step or a change.
        if (++_frames < RefreshFrames || (_world.Paused && !_dirty && _world.StepCount == _refreshedAt)) return;
        _frames = 0;
        _ = RefreshAsync();
    }

    private long _refreshedAt = -1;

    /// <summary>Reads the particles (and the constraints for the strain overlay) back and rebuilds the overlay and the
    /// loupe from them.</summary>
    public async Task RefreshAsync()
    {
        _reading = true;
        _dirty = false;
        _refreshedAt = _world.StepCount;
        try
        {
            var particles = new TaskCompletionSource();
            _world.ReadParticles(particles.SetResult);
            if (Overlay == OverlayMode.Strain)
            {
                var constraints = new TaskCompletionSource();
                _world.ReadConstraints(c =>
                {
                    _constraints = c;
                    constraints.SetResult();
                });
                await constraints.Task;
            }
            await particles.Task;
            BuildOverlay();
            UpdateLoupe();
        }
        finally
        {
            _reading = false;
        }
    }

    /// <summary>The particle's speed (wu/s) from its last substep.</summary>
    private float Speed(in Particle p) =>
        (p.Pos - p.PrevPos).Length() * Engine.PhysicsTicksPerSecond * _world.Substeps;

    /// <summary>Blue (0) through green and yellow to red (1).</summary>
    private static Color Ramp(float t) => Color.FromHsv(0.66f * (1 - Mathf.Clamp(t, 0, 1)), 0.85f, 1);

    private void BuildOverlay()
    {
        var particles = _world.Particles;
        _dots.Clear();
        _lines = [];
        _lineColors = [];
        if (Overlay == OverlayMode.Strain)
        {
            var lines = new List<Vector2>();
            var colors = new List<Color>();
            foreach (var c in _constraints)
            {
                if (c.Tag != ConstraintTag.DistanceConstraint) continue;
                var d = c.DistanceConstraint;
                if (d.Broken || d.IdxA >= particles.Length || d.IdxB >= particles.Length || !(d.RestValue > 0)) continue;
                var strain = Math.Abs((particles[d.IdxA].Pos - particles[d.IdxB].Pos).Length() / d.RestValue - 1);
                // Red at the break threshold (or 10% for unbreakable ones).
                lines.Add(_world.FromSim(particles[d.IdxA].Pos));
                lines.Add(_world.FromSim(particles[d.IdxB].Pos));
                colors.Add(Ramp(strain / (d.BreakThreshold > 0 ? d.BreakThreshold : 0.1f)));
            }
            _lines = [.. lines];
            _lineColors = [.. colors];
        }
        else if (Overlay != OverlayMode.Off)
        {
            foreach (var p in particles)
            {
                if (!(p.Mass > 0)) continue;
                var color = Overlay switch
                {
                    OverlayMode.Speed => Ramp(Speed(p) / 10),
                    OverlayMode.Temperature => Ramp(p.Temp / 300),
                    OverlayMode.Damage => Colors.White.Lerp(Colors.Red, p.Damage / 255f),
                    _ => p.IsStatic ? Colors.Gray : Color.FromHsv(p.ObjectId * 0.618034f % 1, 0.6f, 1),
                };
                color.A = 0.8f;
                _dots.Add((_world.FromSim(p.Pos), Math.Max(1.5f, p.Radius * _world.PixelsPerUnit), color));
            }
        }
        QueueRedraw();
    }

    private void UpdateLoupe()
    {
        _loupe = Loupe ? NearestParticle(_world.GetLocalMousePosition()) : -1;
        QueueRedraw();
    }

    /// <summary>The particle (static ones too) nearest to <paramref name="point"/> (world pixels) within
    /// <see cref="PickRadius"/>, from the last readback; −1 when none.</summary>
    public int NearestParticle(Vector2 point)
    {
        var particles = _world.Particles;
        var (best, nearest) = (-1, PickRadius * PickRadius);
        for (var i = 0; i < particles.Length; i++)
        {
            if (!(particles[i].Mass > 0)) continue;
            var d = point.DistanceSquaredTo(_world.FromSim(particles[i].Pos));
            if (d < nearest) (best, nearest) = (i, d);
        }
        return best;
    }

    /// <summary>What the loupe shows for particle <paramref name="index"/> of the last readback.</summary>
    public string Describe(int index)
    {
        var p = _world.Particles[index];
        var body = _world.BodyOf(p.ObjectId) is { } node ? node.Name.ToString() : "-";
        return $"#{index}  {body} (object {p.ObjectId}, group {p.CollisionGroupId})\n" +
            $"{p.Material}{(p.IsStatic ? ", static" : "")}  mass {p.Mass:0.###}  radius {p.Radius:0.###} wu\n" +
            $"speed {Speed(p):0.00} wu/s  temp {p.Temp:0.0} °C\n" +
            $"damage {p.Damage / 255f:0.00}  wetness {p.Wetness}  corrosion {p.Salinity}";
    }

    public override void _Draw()
    {
        // The overlay is in the world's space.
        DrawSetTransformMatrix(GlobalTransform.AffineInverse() * _world.GlobalTransform);
        if (_lines.Length > 0) DrawMultilineColors(_lines, _lineColors);
        foreach (var (at, radius, color) in _dots) DrawCircle(at, radius, color);
        if (_loupe >= 0 && _loupe < _world.Particles.Length)
        {
            var p = _world.Particles[_loupe];
            DrawArc(_world.FromSim(p.Pos), Math.Max(4, p.Radius * _world.PixelsPerUnit) + 3, 0, Mathf.Tau, 24, Colors.White, 1.5f);
        }
    }

    private void UpdateStats()
    {
        _stats.Visible = ShowStats;
        _loupeLabel.Visible = Loupe && _loupe >= 0 && _loupe < _world.Particles.Length;
        if (_loupeLabel.Visible)
        {
            _loupeLabel.Text = Describe(_loupe);
            _loupeLabel.Position = GetViewport().GetMousePosition() + new Vector2(18, 18);
        }
        if (!ShowStats) return;
        var host = _world.Host;
        _stats.Text =
            $"Salina  {(_world.Paused ? "paused" : "running")}  step {_world.StepCount}  {Engine.GetFramesPerSecond():0} fps\n" +
            $"particles {host?.ParticleCount ?? 0}  constraints {host?.ConstraintCount ?? 0}  faces {host?.FaceCount ?? 0}  broken {_world.BrokenCount}\n" +
            $"overlay {Overlay}{(Loupe ? "  loupe" : "")}\n" +
            $"{PauseKey} pause · {StepKey} step · {ResetKey} reset · {OverlayKey} overlay · {LoupeKey} loupe · {StatsKey} stats";
    }
}
