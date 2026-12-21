using System;
using System.Collections.Generic;
using System.Linq;
using Godot;
using Salina.Gpu;
using Salina.GodotRuntime;
using SimVector = System.Numerics.Vector2;

/// <summary>
/// A Salina XPBD world over this node. When the scene runs it builds every SalinaSolid2D, SalinaRope2D, SalinaJoint2D,
/// SalinaCollider2D (followed when animated) and TileMapLayer (static terrain) in its subtree, steps on the physics tick and draws all live mesh faces in one canvas item, colored like the
/// solids. Simulation space is this node's space as (x, −y) / <see cref="PixelsPerUnit"/>: y up, gravity negative.
/// In the editor, with the Salina plugin's mesh preview on, it draws the particles and faces each body will get.
/// </summary>
[Tool, GlobalClass]
public partial class SalinaWorld2D : Node2D
{
    [Export(PropertyHint.Range, "1,500,1")] public float PixelsPerUnit { get; set; } = 60;
    /// <summary>World units per second², y up.</summary>
    [Export] public Vector2 Gravity { get; set; } = new(0, -9.81f);
    /// <summary>The simulated area in this node's pixels; particles stay inside.</summary>
    [Export] public Rect2 Bounds { get; set; } = new(0, 0, 960, 540);
    [Export(PropertyHint.Range, "1,16,1")] public int Substeps { get; set; } = 4;
    [Export(PropertyHint.Range, "1,64,1")] public int Iterations { get; set; } = 16;
    /// <summary>Constraints break, faces die and bodies split (XpbdWorld.Fracture).</summary>
    [Export] public bool Fracture { get; set; } = true;
    /// <summary>Tuning of material slots, at most one per type; the rest keep Salina's defaults.</summary>
    [Export] public SalinaMaterial[] Materials { get; set; } = [];
    [Export] public bool Paused { get; set; }

    private static readonly SimulationParams DefaultParams = SalinaDefaults.Simulation().Params;
    [ExportGroup("Heat and reactions")]
    /// <summary>Burning, boiling, dissolving and the other reactions of MPM materials (Params.enableReactions).</summary>
    [Export] public bool Reactions { get; set; } = DefaultParams.EnableReactions != 0;
    /// <summary>°C that MPM particles cool or warm towards (Params.mpmAmbientTemp).</summary>
    [Export(PropertyHint.Range, "-100,200,0.5,or_greater,or_less")]
    public float AmbientTemperature { get; set; } = DefaultParams.MpmAmbientTemp;
    /// <summary>How fast MPM particles reach <see cref="AmbientTemperature"/> (Params.mpmAmbientCooling); 0 = never.</summary>
    [Export(PropertyHint.Range, "0,100,0.01,or_greater")]
    public float AmbientCooling { get; set; } = DefaultParams.MpmAmbientCooling;
    /// <summary>Oxygen in the air for fires where fuel meets it (Params.mpmAmbientAir); 0 = only oxygen particles burn.</summary>
    [Export(PropertyHint.Range, "0,5,0.01,or_greater")]
    public float AmbientAir { get; set; } = DefaultParams.MpmAmbientAir;
    /// <summary>Chance per second that open water turns to warm steam (Params.mpmEvaporationRate); 0 = only boiling.</summary>
    [Export(PropertyHint.Range, "0,10,0.001,or_greater")]
    public float EvaporationRate { get; set; } = DefaultParams.MpmEvaporationRate;
    /// <summary>Salt grains in one brine particle (Params.mpmBrineGrains): dried brine leaves as many again.</summary>
    [Export(PropertyHint.Range, "1,10,0.1")]
    public float SaltPerBrine { get; set; } = DefaultParams.MpmBrineGrains;
    /// <summary>Emit <see cref="SignalName.FuelBurnt"/> for MPM fuel that burnt out (Physics.combustionEvents).</summary>
    [Export] public bool ReportCombustion { get; set; }

    [ExportGroup("Debris")]
    /// <summary>A dead face spills MPM grains of the body's contents or its material's debris (XpbdWorld.FractureGrains).</summary>
    [Export] public bool FractureGrains { get; set; } = true;
    /// <summary>Part of a dead face's area that spills as grains (XpbdWorld.FractureGrainFill).</summary>
    [Export(PropertyHint.Range, "0,2,0.01")]
    public float FractureGrainFill { get; set; } = 0.92f;
    /// <summary>Spacing (wu) of grains from dead faces and dried brine; their mass is density · spacing², radius
    /// 1.4 · spacing (XpbdWorld.GrainSpacing, Physics.degradeGrainSpacing).</summary>
    [Export(PropertyHint.Range, "0.02,0.5,0.005,or_greater")]
    public float GrainSpacing { get; set; } = 0.085f;
    /// <summary>Every 15 steps particles orphaned by fracture are removed and the cut pieces of a mesh get their own
    /// collision groups, so they collide with each other (XpbdWorld.CompactOrphans). Indices change then: see
    /// <see cref="SignalName.XpbdCompacted"/>.</summary>
    [Export] public bool CompactOrphans { get; set; } = true;
    /// <summary>A static mesh piece cut off from the larger part falls (XpbdWorld.ReleaseStaticFragments).</summary>
    [Export] public bool ReleaseStaticFragments { get; set; } = true;

    [ExportGroup("Reports and sound")]
    /// <summary>Every step ends with a report of every body (centre, velocity, bounds, stretch, area, inverted faces)
    /// and the group contacts: <see cref="ObjectReport"/> and <see cref="SignalName.ObjectReported"/>.</summary>
    [Export] public bool ObjectReports { get; set; }
    /// <summary>Contacts between bodies make <see cref="SignalName.Impact"/>, at most four per third step.</summary>
    [Export] public bool ContactSounds { get; set; }
    /// <summary>Σ m·v² of a contact giving ~0.63 loudness (Physics.audioEnergyReference).</summary>
    [Export(PropertyHint.Range, "1,100000,1,or_greater")] public float AudioEnergyReference { get; set; } = 8000;
    /// <summary>Loudness (0–1) below which a contact makes no sound (Physics.audioMinEnergy).</summary>
    [Export(PropertyHint.Range, "0,1,0.005")] public float AudioMinEnergy { get; set; } = 0.02f;

    /// <summary>Constraints broke in a step (their indices in the world), a few frames after it.</summary>
    [Signal] public delegate void ConstraintsBrokenEventHandler(int[] constraints);
    /// <summary>A new <see cref="ObjectReport"/> arrived (with <see cref="ObjectReports"/>).</summary>
    [Signal] public delegate void ObjectReportedEventHandler();
    /// <summary>Emitted after <see cref="Start"/> finishes spawning all scene bodies and joints.</summary>
    [Signal] public delegate void WorldStartedEventHandler();
    /// <summary>A contact sound at <paramref name="position"/> (this node's pixels), <paramref name="energy"/> 0–1,
    /// <paramref name="material"/> the SolidType that sounded, <paramref name="group"/> its collision group.</summary>
    [Signal] public delegate void ImpactEventHandler(Vector2 position, float energy, int material, int group);

    /// <summary>The newest object report (simulation space; <see cref="FromSim"/> maps points), with
    /// <see cref="ObjectReports"/>; null before the first.</summary>
    public ObjectReportSnapshot? ObjectReport { get; private set; }
    /// <summary>MPM fuel burnt out at <paramref name="position"/> (this node's pixels), a few frames after the step;
    /// <paramref name="material"/> is the MpmType of the fuel. Only with <see cref="ReportCombustion"/>.</summary>
    [Signal] public delegate void FuelBurntEventHandler(Vector2 position, float mass, int material);
    /// <summary>
    /// XPBD was compacted (orphans removed, bodies or pieces degraded): particle, constraint and face indices changed.
    /// Spawned ranges, joints and <see cref="Particles"/> are already remapped; <see cref="Compacted"/> has the map.
    /// </summary>
    [Signal] public delegate void XpbdCompactedEventHandler();
    /// <summary>The map of the last compaction (old → new indices), right before <see cref="SignalName.XpbdCompacted"/>.</summary>
    public event Action<CompactionMap>? Compacted;
    /// <summary>Compactions since the world started.</summary>
    public int CompactionCount { get; private set; }

    private static readonly Shader FacesShader = GD.Load<Shader>("res://addons/salina/faces.gdshader");
    private static readonly Shader RopeShader = GD.Load<Shader>("res://addons/salina/rope.gdshader");
    private static readonly Shader SpringShader = GD.Load<Shader>("res://addons/salina/spring.gdshader");
    private static readonly Shader TexturedFacesShader = GD.Load<Shader>("res://addons/salina/faces_textured.gdshader");
    private readonly List<SalinaSolid2D> _solids = new();
    private readonly List<SalinaMpm2D> _fills = new();
    private readonly List<SalinaEmitter2D> _emitters = new();
    private readonly List<MpmParticle> _emission = new();
    private MpmMaterial[] _mpmMaterials = [];
    private readonly List<SalinaRope2D> _ropes = new();
    private readonly List<SalinaJoint2D> _joints = new();
    private readonly List<SalinaCollider2D> _colliders = new();
    private readonly List<TileMapLayer> _tileLayers = new();
    private readonly List<SalinaZone2D> _zones = new();
    /// <summary>Zone slots as the world last got them (gravity in force slot 0).</summary>
    private GameObject[] _sentForces = [];
    private GameObject[] _sentHeaters = [];
    private GameObject[] _sentAbsorbers = [];
    private Transfer[] _sentTransfers = [];
    private (bool, float, float, float, float, float) _sentThermo;
    private (bool Grains, float Fill, float Spacing, bool Orphans, bool Release) _sentDebris;
    /// <summary>Textured bodies: their renderer and corner UVs of their current faces (remapped on compaction).</summary>
    private readonly Dictionary<SalinaSolid2D, (MeshInstance2D Renderer, float[] Uvs)> _textured = new();
    private readonly Dictionary<SalinaRope2D, MeshInstance2D> _ropeRenderers = new();
    /// <summary>Bodies compaction removed, with the objectId they had (sensor targets).</summary>
    private readonly Dictionary<Node2D, int> _gone = new();
    private bool _combustionHooked;
    private readonly List<SalinaSensor2D> _sensorNodes = new();
    private Sensor[] _sentSensors = [];
    private bool _sensorsHooked;
    private bool _reportsHooked;
    private bool _soundsHooked;
    private (float Reference, float Min) _sentAudio;
    private readonly List<MeshInstance2D> _renderers = new();
    /// <summary>Drawn springs: their constraints, how many of them broke, the renderer (hidden once all broke).</summary>
    private readonly List<(int First, int Count, HashSet<int> Broken, MeshInstance2D Renderer)> _springs = new();
    private bool _spawning;
    private readonly Image _colorImage = Image.CreateEmpty(256, 1, false, Image.Format.Rgba8);
    private ImageTexture? _colors;
    private MeshInstance2D? _faces;
    private ShaderMaterial? _material;
    private int _meshFaces;
    private XpbdHost? _host;
    private Sprite2D? _mpmLayer;

    /// <summary>The world on the render thread, null until the scene runs.</summary>
    public XpbdHost? Host => _host;
    /// <summary>True once every solid and rope has been spawned.</summary>
    public bool Started => _host != null && !_spawning;
    /// <summary>Particles from the last <see cref="ReadParticles"/>.</summary>
    public Particle[] Particles { get; private set; } = [];
    /// <summary>Steps sent to the GPU since the world started.</summary>
    public long StepCount { get; private set; }
    /// <summary>Constraints broken since the world started (from <see cref="ConstraintsBroken"/>).</summary>
    public int BrokenCount { get; private set; }
    private readonly Dictionary<int, Node2D> _bodies = new();

    /// <summary>The solid, rope or tile layer that spawned as object <paramref name="objectId"/>; null for joint axes and
    /// unknown ids.</summary>
    public Node2D? BodyOf(int objectId) => _bodies.TryGetValue(objectId, out var body) && IsInstanceValid(body) ? body : null;

    /// <summary>Sets the face fill color of <paramref name="objectId"/> (1..255) in the shared faces renderer.</summary>
    public void SetObjectColor(int objectId, Color color)
    {
        if (objectId is < 0 or >= 256) return;
        _colorImage.SetPixel(objectId, 0, color);
        _colors?.Update(_colorImage);
    }

    public override void _Ready()
    {
        if (Engine.IsEditorHint()) return;
        Start();
    }

    /// <summary>Builds the world from the scene as it is now; drops a running one.</summary>
    public void Start()
    {
        _mpmLayer?.QueueFree();
        _mpmLayer = null;
        _host?.Dispose();
        _solids.Clear();
        _fills.Clear();
        _emitters.Clear();
        _ropes.Clear();
        _joints.Clear();
        _colliders.Clear();
        _tileLayers.Clear();
        _zones.Clear();
        _sensorNodes.Clear();
        foreach (var renderer in _renderers) renderer.QueueFree();
        _renderers.Clear();
        _springs.Clear();
        _springJoints.Clear();
        _textured.Clear();
        _ropeRenderers.Clear();
        _gone.Clear();
        _bodies.Clear();
        Particles = [];
        StepCount = 0;
        BrokenCount = 0;
        CompactionCount = 0;
        _colorImage.Fill(Colors.Transparent);
        var colliders = new List<Collider>();
        var toWorld = GlobalTransform.AffineInverse();
        Collect(this, colliders, toWorld);
        var simulation = CreateSimulation(colliders);
        _mpmMaterials = simulation.Materials;
        var debris = _sentDebris = DebrisSettings();
        var debrisMaterials = Materials.Where(m => m is { Debris: > 0 })
            .Select(m => (m.Type, Material: (MpmType)(m.Debris - 1))).ToArray();
        _host = new XpbdHost(() =>
        {
            var world = new XpbdWorld(simulation) { Fracture = Fracture };
            ApplyDebris(world, debris);
            foreach (var (type, material) in debrisMaterials) world.FractureMaterials[type] = material;
            return world;
        });
        _combustionHooked = false;
        SyncDebris();
        (_sensorsHooked, _reportsHooked, _soundsHooked, _sentAudio, _sentSensors) = (false, false, false, default, []);
        ObjectReport = null;
        foreach (var sensor in _sensorNodes) sensor.ResetReadings();
        SyncSensors(true);
        SyncReports();
        var mpm = new List<MpmParticle>();
        foreach (var fill in _fills)
        {
            fill.Fill(mpm, this, simulation.Materials);
            fill.Visible = false;
        }
        if (mpm.Count > 0) _host.SpawnMpm(mpm.ToArray());
        _host.ConstraintsBroken += ids =>
        {
            BrokenCount += ids.Length;
            HideBrokenSprings(ids);
            EmitSignal(SignalName.ConstraintsBroken, ids);
        };
        _host.Compacted += OnCompacted;
        EnsureRenderer();

        // Bodies in scene order, then tile terrain; ropes after them, so their ends find bodies and terrain when attaching.
        var bodies = new List<(Node2D Node, BuiltMesh Mesh, bool Attach)>();
        foreach (var solid in _solids)
        {
            solid.Spawned = null;
            if (solid.Build(ToSim) is { } mesh) bodies.Add((solid, mesh, false));
            else GD.PushWarning($"{solid.GetPath()}: no body (needs a simple polygon of at least three points, larger than the spacing).");
        }
        foreach (var layer in _tileLayers)
            if (SalinaTiles.Build(layer, ToSim) is { } terrain) bodies.Add((layer, terrain, false));
        foreach (var rope in _ropes)
        {
            rope.Spawned = null;
            if (rope.Build(ToSim) is { } mesh) bodies.Add((rope, mesh, rope.AttachEnds));
            else GD.PushWarning($"{rope.GetPath()}: no rope (needs two points).");
        }
        // Solids with faces and ropes are drawn from the particles; tile layers and boundary-only static solids keep drawing themselves.
        foreach (var body in bodies)
            if (body.Node is not TileMapLayer && body.Node is not SalinaSolid2D { Fill: SolidFill.Boundary })
                body.Node.Visible = false;
        // Joints by body index (−1 for B: the world).
        var joints = new List<(SalinaJoint2D Node, int A, int B, JointOptions Options)>();
        foreach (var joint in _joints)
        {
            joint.Built = null;
            var a = bodies.FindIndex(b => b.Node == joint.BodyA);
            var b = joint.BodyB == null ? -1 : bodies.FindIndex(x => x.Node == joint.BodyB);
            if (a < 0 || (joint.BodyB != null && b < 0) || a == b)
                GD.PushWarning($"{joint.GetPath()}: no joint (Body A and Body B must be different Salina bodies of this world).");
            else joints.Add((joint, a, b, joint.Options(ToSim, PixelsPerUnit)));
        }
        // Colliders for one body only, by body index.
        var onlyBodies = new List<(SalinaCollider2D Collider, int Slot, int Body)>();
        foreach (var collider in _colliders)
            foreach (var (slot, body) in collider.OnlyBodySlots())
            {
                var index = bodies.FindIndex(b => b.Node == body);
                if (index >= 0 && body is not TileMapLayer) onlyBodies.Add((collider, slot, index));
                else GD.PushWarning($"{collider.GetPath()}: Only Body must be a Salina solid or rope of this world.");
            }
        _spawning = true;
        _host.Request(world =>
        {
            var spawned = bodies.Select(b => world.SpawnMeshObject(b.Mesh.Particles, b.Mesh.Constraints, b.Mesh.Faces)).ToArray();
            // Before the first step, or the body would fall through its own floor.
            foreach (var (_, slot, body) in onlyBodies)
                if (spawned[body] is { } s && slot < world.Colliders.Length)
                    world.UpdateCollider(slot, world.Colliders[slot] with { OnlyGroup = (uint)s.ObjectId });
            var ends = bodies.Zip(spawned).Where(x => x.First.Attach && x.Second.HasValue)
                .SelectMany(x => world.RopeEnds(x.Second!.Value)).ToArray();
            if (ends.Length > 0) world.AttachRopeEnds(ends);
            // A pinned end carries the whole rope's load through tethers.
            foreach (var (body, s) in bodies.Zip(spawned))
                if (body.Node is SalinaRope2D rope && s is { } r)
                {
                    if (rope.PinStart) world.TetherRope(r.ParticleOffset, r.ParticleOffset);
                    if (rope.PinEnd) world.TetherRope(r.ParticleOffset + r.ParticleCount - 1, r.ParticleOffset + r.ParticleCount - 1);
                }
            // A body that did not spawn (world full) leaves its joints out; B null is the world.
            var built = joints.Select(j => spawned[j.A] is { } a && (j.B < 0 || spawned[j.B] != null)
                ? Joints.Build(world, a, j.B < 0 ? null : spawned[j.B], j.Options) : null).ToArray();
            return (spawned, built);
        }, result =>
        {
            var (spawned, built) = result;
            _spawning = false;
            for (var i = 0; i < joints.Count; i++)
            {
                if (!IsInstanceValid(joints[i].Node)) continue;
                joints[i].Node.Built = built[i];
                if (built[i] is { } b) AddSpringRenderer(joints[i].Node, b);
                else GD.PushWarning($"{joints[i].Node.GetPath()}: no joint (a body has too few particles).");
            }
            for (var i = 0; i < bodies.Count; i++)
            {
                var node = bodies[i].Node;
                if (!IsInstanceValid(node)) continue;
                if (spawned[i] is not { } s)
                {
                    GD.PushWarning($"{node.GetPath()}: the world is full.");
                    continue;
                }
                _bodies[s.ObjectId] = node;
                if (node is SalinaSolid2D solid)
                {
                    solid.Spawned = s;
                    // A textured body draws itself; the shared renderer skips it (transparent color).
                    if (s.FaceCount > 0 && solid.TextureUvs(bodies[i].Mesh, p => ToGlobal(FromSim(p))) is { } uvs)
                        AddTexturedRenderer(solid, s, bodies[i].Mesh, uvs);
                    else _colorImage.SetPixel(s.ObjectId, 0, solid.Color);
                }
                else if (node is SalinaRope2D rope)
                {
                    rope.Spawned = s;
                    AddRopeRenderer(rope, s);
                }
            }
            foreach (var (collider, slot, body) in onlyBodies)
                if (IsInstanceValid(collider) && spawned[body] is { } s) collider.SentOnlyGroup(slot, (uint)s.ObjectId);
            _colors!.Update(_colorImage);
            EmitSignal(SignalName.WorldStarted);
        });
    }

    private void Collect(Node node, List<Collider> colliders, Transform2D toWorld)
    {
        foreach (var child in node.GetChildren())
        {
            if (child is SalinaWorld2D) continue;
            if (child is SalinaMpm2D fill) _fills.Add(fill);
            else if (child is SalinaEmitter2D emitter)
            {
                emitter.ResetEmission();
                _emitters.Add(emitter);
            }
            else if (child is SalinaSolid2D solid) _solids.Add(solid);
            else if (child is SalinaRope2D rope) _ropes.Add(rope);
            else if (child is SalinaJoint2D joint) _joints.Add(joint);
            else if (child is TileMapLayer tiles) _tileLayers.Add(tiles);
            else if (child is SalinaSensor2D sensor) _sensorNodes.Add(sensor);
            else if (child is SalinaZone2D zone) _zones.Add(zone);
            else if (child is SalinaCollider2D collider)
            {
                collider.Collect(colliders, toWorld, PixelsPerUnit);
                _colliders.Add(collider);
            }
            Collect(child, colliders, toWorld);
        }
    }

    /// <summary>A strip of quads, one per segment, placed by rope.gdshader from the position texture.</summary>
    private void AddRopeRenderer(SalinaRope2D rope, SpawnedMesh spawned)
    {
        if (spawned.ParticleCount < 2) return;
        var material = new ShaderMaterial { Shader = RopeShader };
        material.SetShaderParameter("first", spawned.ParticleOffset);
        material.SetShaderParameter("width", rope.Width);
        material.SetShaderParameter("color", rope.DefaultColor);
        _ropeRenderers[rope] = AddRenderer($"Rope {rope.Name}", (spawned.ParticleCount - 1) * 6, material, rope.ZIndex);
    }

    /// <summary>
    /// The body's faces with its texture (faces_textured.gdshader): UVs per face corner, in the corner order the world
    /// spawned them in (MeshPrep.CounterClockwise), filtered, repeated and tinted like the SalinaSolid2D.
    /// </summary>
    private void AddTexturedRenderer(SalinaSolid2D solid, SpawnedMesh spawned, BuiltMesh mesh, Vector2[] particleUvs)
    {
        // Two floats per face corner, three corners per face.
        var uvs = new float[spawned.FaceCount * 6];
        for (var f = 0; f < spawned.FaceCount; f++)
        {
            var face = MeshPrep.CounterClockwise(mesh.Faces[f], mesh.Particles);
            ReadOnlySpan<uint> at = [face.IdxA, face.IdxB, face.IdxC];
            for (var k = 0; k < 3; k++)
            {
                var uv = particleUvs[at[k]];
                uvs[(f * 3 + k) * 2] = uv.X;
                uvs[(f * 3 + k) * 2 + 1] = uv.Y;
            }
        }
        var material = new ShaderMaterial { Shader = TexturedFacesShader };
        material.SetShaderParameter("faces", _host!.Faces);
        material.SetShaderParameter("uvs", UvTexture(uvs));
        material.SetShaderParameter("first_face", spawned.FaceOffset);
        material.SetShaderParameter("modulate", solid.Color);
        var renderer = AddRenderer($"Solid {solid.Name}", spawned.FaceCount * 3, material, solid.ZIndex);
        renderer.Texture = solid.Texture;
        renderer.TextureFilter = solid.TextureFilter;
        renderer.TextureRepeat = solid.TextureRepeat;
        _textured[solid] = (renderer, uvs);
    }

    /// <summary>Face corner UVs (two floats each) as an RGF texture, 4096 corners a row.</summary>
    private static ImageTexture UvTexture(float[] uvs)
    {
        var corners = Math.Max(1, uvs.Length / 2);
        var width = Math.Min(corners, 4096);
        var height = (corners + width - 1) / width;
        var bytes = new byte[width * height * 2 * sizeof(float)];
        Buffer.BlockCopy(uvs, 0, bytes, 0, uvs.Length * sizeof(float));
        return ImageTexture.CreateFromImage(Image.CreateFromData(width, height, false, Image.Format.Rgf, bytes));
    }

    /// <summary>One quad between the spring's end particles, coiled by spring.gdshader.</summary>
    private void AddSpringRenderer(SalinaJoint2D joint, BuiltJoint built)
    {
        if (joint.Kind != JointKind.Spring || !joint.DrawSpring || built.EndA < 0 || built.EndB < 0) return;
        var material = new ShaderMaterial { Shader = SpringShader };
        material.SetShaderParameter("end_a", built.EndA);
        material.SetShaderParameter("end_b", built.EndB);
        material.SetShaderParameter("width", joint.CoilWidth);
        material.SetShaderParameter("line_width", joint.WireWidth);
        material.SetShaderParameter("coils", (float)joint.Coils);
        material.SetShaderParameter("stub", SalinaJoint2D.SpringStub);
        material.SetShaderParameter("color", joint.SpringColor);
        var renderer = AddRenderer($"Spring {joint.Name}", 6, material, joint.ZIndex);
        _springs.Add((built.FirstConstraint, built.ConstraintCount, new HashSet<int>(), renderer));
        _springJoints[renderer] = joint;
    }

    /// <summary>A mesh of <paramref name="vertices"/> placeholder vertices: the shader places them from the positions.</summary>
    private MeshInstance2D AddRenderer(string name, int vertices, ShaderMaterial material, int zIndex)
    {
        material.SetShaderParameter("positions", _host!.Positions);
        material.SetShaderParameter("pixels_per_unit", PixelsPerUnit);
        var renderer = new MeshInstance2D { Name = name, Mesh = PlaceholderMesh(vertices), Material = material, ZIndex = zIndex };
        AddChild(renderer, false, InternalMode.Back);
        RenderingServer.CanvasItemSetCustomRect(renderer.GetCanvasItem(), true, new Rect2(-1e6f, -1e6f, 2e6f, 2e6f));
        _renderers.Add(renderer);
        return renderer;
    }

    /// <summary>A surface of <paramref name="vertices"/> placeholder vertices; none for zero.</summary>
    private static ArrayMesh PlaceholderMesh(int vertices)
    {
        var mesh = new ArrayMesh();
        if (vertices <= 0) return mesh;
        var arrays = new Godot.Collections.Array();
        arrays.Resize((int)Mesh.ArrayType.Max);
        arrays[(int)Mesh.ArrayType.Vertex] = new Vector2[vertices];
        mesh.AddSurfaceFromArrays(Mesh.PrimitiveType.Triangles, arrays);
        return mesh;
    }

    /// <summary>
    /// XPBD was compacted: spawned ranges, joints, springs, rope and textured renderers and the last particle readback
    /// follow the new indices. A body with nothing left is forgotten (its objectId may come back for a new one).
    /// </summary>
    private void OnCompacted(CompactionMap map)
    {
        CompactionCount++;
        foreach (var solid in _solids)
        {
            if (!IsInstanceValid(solid) || solid.Spawned is not { } before) continue;
            solid.Spawned = map.Remap(before);
            if (_textured.TryGetValue(solid, out var view)) RemapTextured(solid, before, view, map);
            if (solid.Spawned == null) Gone(solid, before.ObjectId);
        }
        foreach (var rope in _ropes)
        {
            if (!IsInstanceValid(rope) || rope.Spawned is not { } before) continue;
            rope.Spawned = map.Remap(before);
            if (rope.Spawned == null) Gone(rope, before.ObjectId);
            if (!_ropeRenderers.TryGetValue(rope, out var renderer)) continue;
            var count = rope.Spawned?.ParticleCount ?? 0;
            renderer.Visible = count >= 2;
            if (count < 2) continue;
            ((ShaderMaterial)renderer.Material).SetShaderParameter("first", rope.Spawned!.Value.ParticleOffset);
            if (count != before.ParticleCount) renderer.Mesh = PlaceholderMesh((count - 1) * 6);
        }
        foreach (var joint in _joints)
        {
            if (!IsInstanceValid(joint) || joint.Built is not { } b) continue;
            var (first, count) = CompactionMap.Range(map.Constraints, b.FirstConstraint, b.ConstraintCount);
            var (motor, motors) = b.Motor >= 0 ? CompactionMap.Range(map.Constraints, b.Motor, b.MotorCount) : (-1, 0);
            joint.Built = count == 0 ? null : b with
            {
                FirstConstraint = first, ConstraintCount = count, Axis = b.Axis is { } axis ? map.Remap(axis) : null,
                EndA = map.Particle(b.EndA), EndB = map.Particle(b.EndB), Motor = motors > 0 ? motor : -1, MotorCount = motors,
            };
        }
        for (var i = 0; i < _springs.Count; i++)
        {
            var (first, count, _, renderer) = _springs[i];
            // Broken constraints are gone: the survivors are the unbroken ones.
            var (newFirst, survivors) = CompactionMap.Range(map.Constraints, first, count);
            _springs[i] = (newFirst, survivors, new HashSet<int>(), renderer);
            var material = (ShaderMaterial)renderer.Material;
            int endA = map.Particle(material.GetShaderParameter("end_a").AsInt32()), endB = map.Particle(material.GetShaderParameter("end_b").AsInt32());
            renderer.Visible = renderer.Visible && survivors > 0 && endA >= 0 && endB >= 0;
            material.SetShaderParameter("end_a", Math.Max(0, endA));
            material.SetShaderParameter("end_b", Math.Max(0, endB));
        }
        if (Particles.Length > 0)
        {
            var moved = new Particle[map.Particles.Count == 0 ? 0 : map.Particles.Max() + 1];
            for (var i = 0; i < Math.Min(Particles.Length, map.Particles.Count); i++)
                if (map.Particles[i] >= 0) moved[map.Particles[i]] = Particles[i];
            Particles = moved;
        }
        Compacted?.Invoke(map);
        EmitSignal(SignalName.XpbdCompacted);
    }

    /// <summary>A body with nothing left: its objectId is free for new bodies, sensors on it keep it meanwhile.</summary>
    private void Gone(Node2D body, int objectId)
    {
        _bodies.Remove(objectId);
        _gone[body] = objectId;
    }

    /// <summary>A textured body's corner UVs for its surviving faces, which stay in order.</summary>
    private void RemapTextured(SalinaSolid2D solid, SpawnedMesh before, (MeshInstance2D Renderer, float[] Uvs) view, CompactionMap map)
    {
        var uvs = new List<float>(view.Uvs.Length);
        for (var f = 0; f < before.FaceCount; f++)
            if (map.Face(before.FaceOffset + f) >= 0 && (f + 1) * 6 <= view.Uvs.Length)
                uvs.AddRange(view.Uvs.AsSpan(f * 6, 6).ToArray());
        var faces = uvs.Count / 6;
        var material = (ShaderMaterial)view.Renderer.Material;
        view.Renderer.Visible = faces > 0;
        if (faces > 0)
        {
            material.SetShaderParameter("first_face", solid.Spawned!.Value.FaceOffset);
            if (faces != before.FaceCount)
            {
                material.SetShaderParameter("uvs", UvTexture(uvs.ToArray()));
                view.Renderer.Mesh = PlaceholderMesh(faces * 3);
            }
        }
        _textured[solid] = (view.Renderer, uvs.ToArray());
    }

    private void HideBrokenSprings(int[] constraints)
    {
        foreach (var (first, count, broken, renderer) in _springs)
        {
            foreach (var id in constraints)
                if (id >= first && id < first + count) broken.Add(id);
            if (broken.Count == count) renderer.Visible = false;
        }
    }

    /// <summary>A global canvas point in simulation space.</summary>
    public Point2 ToSim(Vector2 global)
    {
        var local = ToLocal(global);
        return new Point2(local.X / PixelsPerUnit, -local.Y / PixelsPerUnit);
    }

    /// <summary>A simulation point in this node's space.</summary>
    public Vector2 FromSim(SimVector p) => new(p.X * PixelsPerUnit, -p.Y * PixelsPerUnit);

    private Simulation CreateSimulation(List<Collider> colliders)
    {
        if (colliders.Count > SimulationCodec.Lengths.Colliders)
        {
            GD.PushWarning($"Salina takes {SimulationCodec.Lengths.Colliders} colliders; {colliders.Count - SimulationCodec.Lengths.Colliders} dropped.");
            colliders.RemoveRange(SimulationCodec.Lengths.Colliders, colliders.Count - SimulationCodec.Lengths.Colliders);
        }
        var simulation = SalinaDefaults.Simulation();
        ref var p = ref simulation.Params;
        p.WorldBounds = SimBounds();
        p.Substeps = (uint)Substeps;
        p.ConstraintIterations = (uint)Iterations;
        Array.Clear(simulation.Colliders);
        colliders.CopyTo(simulation.Colliders);
        simulation.ColliderCount = (uint)colliders.Count;
        ApplyThermo(ref p, Thermo());
        _sentThermo = Thermo();
        if (_zones.Count > 0 && Enum.GetValues<MpmType>().Length != SalinaZone2D.MpmMaterialsHintCount)
            GD.PushWarning("SalinaZone2D.MpmMaterialsHint does not match MpmType: zone material filters may name the wrong materials.");
        var (forces, heaters, absorbers, transfers) = BuildZones(p.WorldBounds, true);
        forces.CopyTo(simulation.Forces, 0);
        heaters.CopyTo(simulation.Heaters, 0);
        absorbers.CopyTo(simulation.Absorbers, 0);
        transfers.CopyTo(simulation.Transfers, 0);
        simulation.TransferCount = (uint)transfers.Length;
        (_sentForces, _sentHeaters, _sentAbsorbers, _sentTransfers) = (forces, heaters, absorbers, transfers);
        var seen = new HashSet<SolidType>();
        foreach (var material in Materials)
        {
            if (material == null) continue;
            if (!seen.Add(material.Type)) GD.PushWarning($"{Name}: two materials for {material.Type}; the last one wins.");
            simulation.XpbdMaterials[(int)material.Type] = material.ToGpu();
        }
        return simulation;
    }

    /// <summary><see cref="Bounds"/> in simulation space (min x, min y, max x, max y).</summary>
    private System.Numerics.Vector4 SimBounds()
    {
        var (min, max) = (Bounds.Position / PixelsPerUnit, Bounds.End / PixelsPerUnit);
        return new(min.X, -max.Y, max.X, -min.Y);
    }

    private (bool, float, float, float, float, float) Thermo() =>
        (Reactions, AmbientTemperature, AmbientCooling, AmbientAir, EvaporationRate, SaltPerBrine);

    private static void ApplyThermo(ref SimulationParams p, (bool, float, float, float, float, float) thermo)
    {
        var (reactions, temperature, cooling, air, evaporation, salt) = thermo;
        p.EnableReactions = reactions ? 1u : 0u;
        p.MpmAmbientTemp = temperature;
        p.MpmAmbientCooling = cooling;
        p.MpmAmbientAir = air;
        p.MpmEvaporationRate = evaporation;
        p.MpmBrineGrains = salt;
    }

    /// <summary>
    /// Every zone slot from the scene as it is now: gravity in force slot 0, then the zones in scene order, one slot per
    /// shape. Shapes past a kind's capacity are dropped (with a warning when <paramref name="warn"/>).
    /// </summary>
    private (GameObject[] Forces, GameObject[] Heaters, GameObject[] Absorbers, Transfer[] Transfers) BuildZones(
        System.Numerics.Vector4 bounds, bool warn)
    {
        var forces = new GameObject[SimulationCodec.Lengths.Forces];
        var heaters = new GameObject[SimulationCodec.Lengths.Heaters];
        var absorbers = new GameObject[SimulationCodec.Lengths.Absorbers];
        var transfers = new List<Transfer>();
        var center = new SimVector((bounds.X + bounds.Z) / 2, (bounds.Y + bounds.W) / 2);
        forces[0] = GameObject.FromForce(new Force
        {
            Enabled = true, AffectXpbd = true, AffectMpm = true, Buoyancy = true, Field = ForceField.Gravity,
            Force_ = new(Gravity.X, Gravity.Y), Shape = SdfShape.Box, Pos = center,
            Size = new((bounds.Z - bounds.X) / 2 + 1, (bounds.W - bounds.Y) / 2 + 1, 0, 0),
        });
        var (force, heater, absorber) = (1, 0, 0);
        var dropped = 0;
        var toWorld = GlobalTransform.AffineInverse();
        foreach (var zone in _zones)
        {
            if (!IsInstanceValid(zone) || !zone.IsInsideTree()) continue;
            foreach (var shape in zone.Shapes(toWorld, PixelsPerUnit, warn))
            {
                switch (zone)
                {
                    case SalinaForceZone2D f:
                        if (force == forces.Length) { dropped++; break; }
                        // Spin and a targeted drive wait for their body; the slot stays empty until it spawned.
                        if (f.Build(shape, toWorld, TargetObjectId(f.Target)) is { } built) forces[force] = built;
                        force++;
                        break;
                    case SalinaHeater2D h:
                        if (heater == heaters.Length) { dropped++; break; }
                        heaters[heater++] = h.Build(shape);
                        break;
                    case SalinaDrain2D d:
                        if (absorber == absorbers.Length) { dropped++; break; }
                        absorbers[absorber++] = d.Build(shape);
                        break;
                    case SalinaPump2D pump:
                        if (transfers.Count == ENGINE.MAX_TRANSFERS) { dropped++; break; }
                        transfers.Add(pump.Build(shape, this, toWorld));
                        break;
                }
            }
        }
        if (warn && dropped > 0) GD.PushWarning($"{Name}: {dropped} zone shapes did not fit Salina's zone slots.");
        return (forces, heaters, absorbers, transfers.ToArray());
    }

    /// <summary>
    /// The objectId a spawned solid or rope got; 0 while it has not spawned, −1 for no target. A body compaction removed
    /// keeps its id until a new body takes it: a break sensor on it reads all broken, a region sensor nothing inside.
    /// </summary>
    private int TargetObjectId(Node2D? target)
    {
        var spawned = target switch
        {
            null => null,
            SalinaSolid2D solid => solid.Spawned,
            SalinaRope2D rope => rope.Spawned,
            _ => null,
        };
        if (target == null) return -1;
        if (spawned is { } s) return s.ObjectId;
        return _gone.TryGetValue(target, out var id) && !_bodies.ContainsKey(id) ? id : 0;
    }

    /// <summary>Zones and heat settings that changed since the last tick into the world (changed slots only).</summary>
    private void SyncZones()
    {
        var thermo = Thermo();
        if (thermo != _sentThermo)
        {
            _sentThermo = thermo;
            _host!.Enqueue(world =>
            {
                ApplyThermo(ref world.Simulation.Params, thermo);
                world.MarkSimulationDirty();
            });
        }
        var p = _host!;
        var (forces, heaters, absorbers, transfers) = BuildZones(SimBounds(), false);
        void Send(ZoneKind kind, GameObject[] now, GameObject[] sent)
        {
            for (var i = 0; i < now.Length; i++)
            {
                if (now[i] == sent[i]) continue;
                sent[i] = now[i];
                var (slot, zone) = (i, now[i]);
                p.Enqueue(world => world.SetZone(kind, slot, zone));
            }
        }
        Send(ZoneKind.Force, forces, _sentForces);
        Send(ZoneKind.Heater, heaters, _sentHeaters);
        Send(ZoneKind.Absorber, absorbers, _sentAbsorbers);
        if (!transfers.AsSpan().SequenceEqual(_sentTransfers))
        {
            _sentTransfers = transfers;
            p.Enqueue(world => world.SetTransfers(transfers));
        }
    }

    private (bool Grains, float Fill, float Spacing, bool Orphans, bool Release) DebrisSettings() =>
        (FractureGrains, FractureGrainFill, GrainSpacing, CompactOrphans, ReleaseStaticFragments);

    private static void ApplyDebris(XpbdWorld world, (bool Grains, float Fill, float Spacing, bool Orphans, bool Release) debris) =>
        (world.FractureGrains, world.FractureGrainFill, world.GrainSpacing, world.CompactOrphans, world.ReleaseStaticFragments) = debris;

    /// <summary>Debris settings and the combustion report that changed since the last tick into the world.</summary>
    private void SyncDebris()
    {
        var debris = DebrisSettings();
        if (debris != _sentDebris)
        {
            _sentDebris = debris;
            _host!.Enqueue(world => ApplyDebris(world, debris));
        }
        if (ReportCombustion == _combustionHooked) return;
        _combustionHooked = ReportCombustion;
        if (ReportCombustion) _host!.CombustionEvents += OnFuelBurnt;
        else _host!.CombustionEvents -= OnFuelBurnt;
    }

    /// <summary>
    /// The sensors from the scene into the world: the whole set when their number changed, else only the slots that
    /// changed (a moved sensor, a target that spawned), so readings keep coming. Index = slot = sensor node.
    /// </summary>
    private void SyncSensors(bool warn)
    {
        var toWorld = GlobalTransform.AffineInverse();
        var sensors = _sensorNodes.Select(s => IsInstanceValid(s) && s.IsInsideTree()
            ? s.Build(toWorld, PixelsPerUnit, TargetObjectId(s.Target), warn)
            : Sensor.FromNone()).ToArray();
        if (sensors.Length > ENGINE.MAX_SENSORS)
        {
            if (warn) GD.PushWarning($"{Name}: Salina takes {ENGINE.MAX_SENSORS} sensors; {sensors.Length - ENGINE.MAX_SENSORS} dropped.");
            sensors = sensors[..ENGINE.MAX_SENSORS];
        }
        var host = _host!;
        if (sensors.Length != _sentSensors.Length || sensors.Where((s, i) => s.Tag != _sentSensors[i].Tag).Any())
            host.SetSensors(sensors);
        else
            for (var i = 0; i < sensors.Length; i++)
            {
                if (sensors[i] == _sentSensors[i]) continue;
                var (slot, sensor) = (i, sensors[i]);
                host.Enqueue(world => world.UpdateSensor(slot, sensor));
            }
        _sentSensors = sensors;
        if (sensors.Length > 0 && !_sensorsHooked)
        {
            _sensorsHooked = true;
            host.SensorsUpdated += OnSensors;
        }
    }

    private void OnSensors(Sensor[] readings)
    {
        for (var i = 0; i < readings.Length && i < _sensorNodes.Count; i++)
            if (IsInstanceValid(_sensorNodes[i])) _sensorNodes[i].Receive(readings[i]);
    }

    /// <summary>Object reports and contact sounds on or off, and the loudness tuning, into the world.</summary>
    private void SyncReports()
    {
        var host = _host!;
        if (ObjectReports != _reportsHooked)
        {
            _reportsHooked = ObjectReports;
            if (ObjectReports) host.ObjectReported += OnObjectReport;
            else host.ObjectReported -= OnObjectReport;
        }
        var audio = (AudioEnergyReference, AudioMinEnergy);
        if (audio != _sentAudio)
        {
            _sentAudio = audio;
            host.Enqueue(world => (world.AudioDecoder.EnergyReference, world.AudioDecoder.MinEnergy) = audio);
        }
        if (ContactSounds != _soundsHooked)
        {
            _soundsHooked = ContactSounds;
            if (ContactSounds) host.AudioImpacts += OnImpacts;
            else host.AudioImpacts -= OnImpacts;
        }
    }

    private void OnObjectReport(ObjectReportSnapshot report)
    {
        ObjectReport = report;
        EmitSignal(SignalName.ObjectReported);
    }

    private void OnImpacts(ContactSound[] impacts)
    {
        foreach (var i in impacts) EmitSignal(SignalName.Impact, FromSim(i.Pos), i.Energy, (int)i.Material, i.GroupId);
    }

    private void OnFuelBurnt(CombustionEvent[] events)
    {
        foreach (var e in events) EmitSignal(SignalName.FuelBurnt, FromSim(e.Pos), e.Mass, (int)e.Material);
    }

    private void EnsureRenderer()
    {
        _colors ??= ImageTexture.CreateFromImage(_colorImage);
        _colors.Update(_colorImage);
        if (_faces == null)
        {
            _material = new ShaderMaterial { Shader = FacesShader };
            _faces = new MeshInstance2D { Name = "SalinaFaces", Material = _material };
            AddChild(_faces, false, InternalMode.Back);
            // Vertices come from textures: the mesh's own bounds mean nothing.
            RenderingServer.CanvasItemSetCustomRect(_faces.GetCanvasItem(), true, new Rect2(-1e6f, -1e6f, 2e6f, 2e6f));
        }
        _material!.SetShaderParameter("positions", _host!.Positions);
        _material.SetShaderParameter("faces", _host.Faces);
        _material.SetShaderParameter("colors", _colors);
        _material.SetShaderParameter("pixels_per_unit", PixelsPerUnit);
        _meshFaces = 0;
        _faces.Mesh = null;
    }

    /// <summary>One vertex per face corner; the shader places them. Grows by powers of two.</summary>
    private void GrowMesh(int faces)
    {
        if (faces <= _meshFaces) return;
        var capacity = Math.Max(64, _meshFaces);
        while (capacity < faces) capacity *= 2;
        var arrays = new Godot.Collections.Array();
        arrays.Resize((int)Mesh.ArrayType.Max);
        arrays[(int)Mesh.ArrayType.Vertex] = new Vector2[capacity * 3];
        var mesh = new ArrayMesh();
        mesh.AddSurfaceFromArrays(Mesh.PrimitiveType.Triangles, arrays);
        _faces!.Mesh = mesh;
        _meshFaces = capacity;
    }

    public override void _Process(double delta)
    {
        if (_host == null) return;
        _host.Poll();
        GrowMesh(_host.FaceCount);
        DrawMpm(_host);
    }

    private void DrawMpm(XpbdHost host)
    {
        if (host.MpmParticleCount == 0 && _mpmLayer?.Visible != true) return;
        var viewport = GetViewport();
        var size = (Vector2I)viewport.GetTexture().GetSize();
        var extent = viewport.GetVisibleRect().Size;
        if (size.X <= 0 || size.Y <= 0 || extent.X <= 0 || extent.Y <= 0) return;
        if (_mpmLayer == null)
        {
            _mpmLayer = new Sprite2D
            {
                Name = "MPM", Centered = false, Texture = host.Mpm.Image, ZIndex = -1,
                Material = new CanvasItemMaterial { BlendMode = CanvasItemMaterial.BlendModeEnum.PremultAlpha },
            };
            AddChild(_mpmLayer);
        }
        var worldToView = GetGlobalTransformWithCanvas();
        var viewToClip = new Transform2D(new(2 / extent.X, 0), new(0, -2 / extent.Y), new(-1, 1));
        var simToWorld = Transform2D.Identity.Scaled(new(PixelsPerUnit, -PixelsPerUnit));
        host.RenderMpm(size, viewToClip * worldToView * simToWorld);
        // The camera is already in the projection. Cancel it when drawing the fullscreen sprite.
        _mpmLayer.Transform = worldToView.AffineInverse() * Transform2D.Identity.Scaled(extent / size);
        _mpmLayer.Visible = host.MpmParticleCount > 0;
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_host == null || Paused) return;
        if (!_spawning) _host.Poll();
        StepOnce();
    }

    /// <summary>One physics tick now (with the colliders where they are), also while <see cref="Paused"/>.</summary>
    public void StepOnce() => Advance(1);

    private void Advance(int steps)
    {
        if (_host == null) return;
        FollowColliders();
        SyncZones();
        SyncDebris();
        SyncSensors(false);
        SyncReports();
        double dt = 1.0 / Engine.PhysicsTicksPerSecond;
        if (_emitters.Count == 0) _host.Step((float)dt, steps);
        else for (int i = 0; i < steps; i++)
        {
            _emission.Clear();
            foreach (var emitter in _emitters)
                if (IsInstanceValid(emitter) && emitter.IsInsideTree())
                    emitter.Emit(_emission, this, _mpmMaterials, dt);
            if (_emission.Count > 0) _host.SpawnMpm(_emission.ToArray());
            _host.Step((float)dt);
        }
        StepCount += steps;
    }

    /// <summary>Reads every constraint back (for debug views); <paramref name="done"/> gets them a few frames later.</summary>
    public void ReadConstraints(Action<Constraint[]> done) => _host?.ReadConstraints(done);

    /// <summary>Animated colliders (AnimationPlayer, scripts) into the next step.</summary>
    private void FollowColliders()
    {
        var toWorld = GlobalTransform.AffineInverse();
        foreach (var collider in _colliders)
            if (IsInstanceValid(collider))
                collider.Follow(_host!, toWorld, PixelsPerUnit, SimulationCodec.Lengths.Colliders, b => Math.Max(TargetObjectId(b), 0));
    }

    /// <summary>
    /// Lets a spawned solid or rope through the one-way colliders (shelves) both ways, e.g. a character stepping down.
    /// A shelf does not catch a body whose bottom is already below its top, so turning it on until the body starts
    /// falling is enough. Other colliders and edges as before. False for a body that has not spawned.
    /// </summary>
    public bool SetDropThrough(Node2D body, bool on)
    {
        var id = TargetObjectId(body);
        if (_host == null || id <= 0) return false;
        _host.Enqueue(world => world.Groups.SetDropThrough(id, on));
        return true;
    }

    /// <summary>Reads every particle back; <see cref="Particles"/> holds them when <paramref name="done"/> runs.</summary>
    public void ReadParticles(Action? done = null) =>
        _host?.ReadParticles(particles =>
        {
            Particles = particles;
            done?.Invoke();
        });

    /// <summary>The moving particle nearest to <paramref name="point"/> (this node's space) within <paramref name="radius"/>
    /// pixels, from <see cref="Particles"/>; −1 when none.</summary>
    public int ParticleAt(Vector2 point, float radius = 18)
    {
        var best = -1;
        var nearest = radius * radius;
        for (var i = 0; i < Particles.Length; i++)
        {
            ref readonly var p = ref Particles[i];
            if (p.IsStatic || !(p.Mass > 0)) continue;
            var distance = point.DistanceSquaredTo(FromSim(p.Pos));
            if (distance >= nearest) continue;
            (nearest, best) = (distance, i);
        }
        return best;
    }

    /// <summary>Holds particle <paramref name="index"/> at <paramref name="point"/> (this node's space); null releases it.</summary>
    public void Pin(int index, Vector2? point)
    {
        SimVector? target = point is { } q ? new SimVector(q.X / PixelsPerUnit, -q.Y / PixelsPerUnit) : null;
        _host?.EnqueueAtEpoch(world => world.PinParticle(index, target));
    }

    /// <summary>
    /// Turns a spawned solid or rope into MPM (its contents or its material's debris) before the next step, or removes it
    /// with <paramref name="toMpm"/> false. <paramref name="done"/> gets whether anything changed, after
    /// <see cref="SignalName.XpbdCompacted"/>. False at once for a body that has not spawned or is gone.
    /// </summary>
    public void Degrade(Node2D body, bool toMpm = true, Action<bool>? done = null)
    {
        var id = body switch
        {
            SalinaSolid2D solid => solid.Spawned?.ObjectId ?? 0,
            SalinaRope2D rope => rope.Spawned?.ObjectId ?? 0,
            _ => 0,
        };
        if (_host == null || id <= 0)
        {
            done?.Invoke(false);
            return;
        }
        _host.DegradeObjects([id], toMpm, done);
    }

    /// <summary>
    /// Pieces of bodies (connected over unbroken constraints, none with a static particle) that
    /// <paramref name="pick"/> takes vanish, or turn into MPM with <paramref name="toMpm"/>. The fragment's centre is in
    /// simulation space (<see cref="FromSim"/>); <paramref name="pick"/> runs on the render thread. See
    /// <see cref="XpbdWorld.DegradeFragments"/>.
    /// </summary>
    public void DegradeFragments(Func<Fragment, bool> pick, bool toMpm = false, Action<bool>? done = null)
    {
        if (_host == null)
        {
            done?.Invoke(false);
            return;
        }
        _host.DegradeFragments(pick, toMpm, done);
    }

    /// <summary>Sends a built pin's motor (speed, target, torque) to the running world.</summary>
    public void UpdateMotor(SalinaJoint2D joint)
    {
        if (joint.Built is not { Motor: >= 0 } built || joint.MotorOptions() is not { } motor) return;
        _host?.Enqueue(world => Joints.SetMotor(world, built, motor));
    }

    /// <summary>Steps <paramref name="steps"/> frames now (on top of the physics tick) and reads the particles back.</summary>
    public async System.Threading.Tasks.Task StepAndRead(int steps)
    {
        if (_host == null) throw new InvalidOperationException("The world is not running.");
        Advance(steps);
        var done = false;
        ReadParticles(() => done = true);
        for (var frame = 0; !done; frame++)
        {
            if (frame == 300) throw new TimeoutException("Salina readback timed out.");
            await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
        }
    }

    public override void _ExitTree()
    {
        _host?.Dispose();
        _host = null;
    }

    // --- Editor preview ---

    private const string PreviewName = "SalinaPreview";

    /// <summary>The most a world holds: particles, constraints, bodies (object ids are a byte; joint axes take them
    /// too). For the editor plugin (salina_plugin.gd).</summary>
    public Vector3I Limits => new(ENGINE.MAX_PARTICLES, ENGINE.MAX_CONSTRAINTS, 255);

    /// <summary>
    /// Editor only: builds every body of this world as the running game would and, when <paramref name="draw"/>,
    /// draws their particles (at their radius), faces and boundary edges above the scene; otherwise removes the drawing.
    /// Returns the totals either way: bodies, particles, constraints, faces. Called by the editor plugin
    /// (salina_plugin.gd), so Variant types only.
    /// </summary>
    public Vector4I RefreshPreview(bool draw)
    {
        // Found by name, not kept in a field: it outlives a reload of the C# assembly in the editor.
        var preview = GetNodeOrNull<SalinaMeshPreview>(PreviewName);
        var meshes = new List<(BuiltMesh Mesh, float Radius)>();
        var totals = Vector4I.Zero;
        void Add(BuiltMesh mesh, float radius)
        {
            meshes.Add((mesh, radius));
            totals += new Vector4I(1, mesh.Particles.Count(p => p.Mass > 0), mesh.Constraints.Length, mesh.Faces.Length);
        }
        foreach (var node in Descendants(this))
        {
            if (node is SalinaSolid2D solid)
            {
                if (solid.Build(ToSim) is { } mesh) Add(mesh, solid.Radius);
                solid.UpdateConfigurationWarnings();
            }
            else if (node is SalinaRope2D rope && rope.Build(ToSim) is { } ropeMesh) Add(ropeMesh, rope.Radius);
            else if (node is TileMapLayer layer && SalinaTiles.Build(layer, ToSim) is { } terrain) Add(terrain, SalinaTiles.Radius);
        }
        if (!draw)
        {
            if (preview != null)
            {
                RemoveChild(preview);
                preview.QueueFree();
            }
            return totals;
        }
        if (preview == null)
        {
            // Above everything, not saved with the scene (internal and without an owner).
            preview = new SalinaMeshPreview { Name = PreviewName, ZIndex = (int)RenderingServer.CanvasItemZMax, ZAsRelative = false };
            AddChild(preview, false, InternalMode.Back);
        }
        preview.SetMeshes(meshes, PixelsPerUnit);
        return totals;
    }

    public override string[] _GetConfigurationWarnings() =>
        RenderingServer.GetRenderingDevice() == null
            ? ["Salina requires a RenderingDevice (Forward+ or Mobile renderer; Compatibility / OpenGL is not supported)."]
            : [];

    private static IEnumerable<Node> Descendants(Node node)
    {
        foreach (var child in node.GetChildren())
        {
            yield return child;
            foreach (var d in Descendants(child)) yield return d;
        }
    }
}
