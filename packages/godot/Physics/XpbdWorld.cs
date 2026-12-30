using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using Godot;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

public enum XpbdGridStrategy { Counting, Radix }

/// <summary>Which zone array of Simulation a slot is in (<see cref="XpbdWorld.SetZone"/>).</summary>
public enum ZoneKind { Force, Heater, Absorber }

/// <summary>A rope end for <see cref="XpbdWorld.AttachRopeEnds"/>: its particle, the rope's collision group, position and radius.</summary>
public readonly record struct RopeEnd(int Particle, int CollisionGroupId, Vector2 Pos, float Radius);

/// <summary>Where <see cref="XpbdWorld.SpawnMeshObject"/> put a body: its objectId and the ranges of its particles,
/// constraints and faces in the world.</summary>
public readonly record struct SpawnedMesh(int ObjectId, int ParticleOffset, int ParticleCount, int ConstraintOffset,
    int ConstraintCount, int FaceOffset, int FaceCount);

/// <summary>What <see cref="XpbdWorld.OnSubstep"/> gets after each substep's collisions.</summary>
public readonly record struct SubstepInfo(int Substep, int Substeps, bool World, float Dt);

/// <summary>Lightweight async snapshot of XPBD particle positions from <see cref="XpbdWorld.ParticlesMirrored"/>.</summary>
public readonly record struct ParticleMirrorSnapshot(long Frame, int Count, Vector2[] Pos, Vector2[] PrevPos);

/// <summary>Live boundary distance constraint for CPU-side raycasts and contact queries.</summary>
public readonly record struct BoundarySegment(int IdxA, int IdxB, byte ObjectId, bool IsStatic);

/// <summary>
/// XPBD and MPM world on the GPU: the step loop of engine/src/physics/Physics.ts for solids, ropes, joints and
/// MPM particles (fluids, grains, gases), in the same pass order. Covers zones (forces, heaters), colliders,
/// solid–solid and MPM↔solid collisions, heat conduction, reactions, anchors, focus, fracture with vertex splits,
/// grains from dead faces, salt from dried brine, broken-constraint and combustion events, sensors, object reports and
/// audio, the orphan scan and compaction (XpbdWorld.Compaction.cs). Not yet: air. Render thread only.
/// </summary>
public sealed partial class XpbdWorld : IDisposable
{
    /// <summary>JACOBI_ANCHOR_PASS in constants.wgsl: bit of SimulationState.phase for the anchor pass.</summary>
    private const uint JacobiAnchorPass = 0x40000000;

    /// <summary>
    /// Start of the xpbd_acc fields that outlive a substep: group masks from the CPU, the step's contact report
    /// (cleared once per step) and inside (resolvePenetrations remembers it between substeps). Each substep
    /// clears everything before it. Same set as PERSISTENT in groupMasks.ts.
    /// </summary>
    private static readonly int AccPersistentOffset = new[]
    {
        XpbdAccumulatorsCodec.Offsets.GroupContacts, XpbdAccumulatorsCodec.Offsets.ContactReport,
        XpbdAccumulatorsCodec.Offsets.GroupTraction, XpbdAccumulatorsCodec.Offsets.CollisionGhost,
        XpbdAccumulatorsCodec.Offsets.DropThrough, XpbdAccumulatorsCodec.Offsets.CollisionFilter,
        XpbdAccumulatorsCodec.Offsets.GroupMpmCoupling, XpbdAccumulatorsCodec.Offsets.Inside,
    }.Min();
    private const int ContactsOffset = XpbdAccumulatorsCodec.Offsets.GroupContacts;
    private const int ContactsBytes = XpbdAccumulatorsCodec.Lengths.GroupContacts * XpbdAccumulatorsCodec.Strides.GroupContacts;
    private const int FocusFrozenOffset = SimulationCodec.Offsets.Params + SimulationParamsCodec.Offsets.FocusFrozen;
    private const uint SortValuesOffset = ENGINE.MAX_CONSTRAINTS * sizeof(uint);

    private readonly GpuRuntime _runtime;
    private readonly CommandRecorder _recorder;
    private readonly Bindings[] _iterationStates = new Bindings[ENGINE.MAX_SOLVER_ITERATIONS];
    private readonly Bindings[] _anchorStates = new Bindings[ENGINE.MAX_SOLVER_ITERATIONS];
    private readonly Rid[] _iterationStateBuffers = new Rid[ENGINE.MAX_SOLVER_ITERATIONS];
    private readonly Rid[] _anchorStateBuffers = new Rid[ENGINE.MAX_SOLVER_ITERATIONS];
    private readonly RadixSort _constraintSort;
    private RadixSort? _particleSort;
    private readonly Rid _focusOn;
    private readonly Rid _focusOff;
    private readonly byte[] _simulationBytes = new byte[SimulationCodec.Size];
    private readonly byte[] _stateBytes = new byte[SimulationStateCodec.Size];
    private Simulation _simulation;
    private bool _simulationDirty = true;
    private readonly List<Particle> _particles = [];
    private readonly List<Constraint> _constraints = [];
    private readonly GroupMasks _groups;
    /// <summary>Contact probe channels reserved by <see cref="ReserveContactGroups"/>.</summary>
    private readonly HashSet<int> _contactChannels = [];
    private int _nextObjectId = 1;
    private readonly Dictionary<int, Vector2> _forces = [];
    /// <summary>Where <see cref="MoveCollider"/> sends each collider by the end of the next step.</summary>
    private readonly Dictionary<int, (Vector2 Pos, float Rotation)> _colliderTargets = [];
    /// <summary>The moves of the current step, placed again before every substep.</summary>
    private readonly List<(int Slot, Vector2 From, float FromRotation, Collider To)> _colliderPath = [];
    /// <summary>Colliders whose velocity is not zero: one not moved in a step stops.</summary>
    private readonly HashSet<int> _movingColliders = [];
    private readonly byte[] _colliderBytes = new byte[ColliderCodec.Size];
    private bool _meshTopologyDirty = true;
    private bool _hasBreakableMeshConstraints;
    private int _faceComponentPhase;
    /// <summary>Vertex splits scheduled and known to the CPU (the allocator readback after them came back).</summary>
    private int _splitSeq;
    private int _splitSeqKnown;
    private bool _allocatorReadbackPending;
    /// <summary>Bumped when the CPU rewrites the layout (Load): allocator readbacks from before are stale.</summary>
    private int _layoutEpoch;
    private ReadbackRing? _breakRing;
    private ReadbackRing? _burnRing;
    private ReadbackRing? _faceRing;
    private readonly Random _random = new();
    private ReadbackRing? _sensorRing;
    private ReadbackRing? _objectRing;
    private ReadbackRing? _mirrorRing;
    private long _lastMirrorFrame = -1;
    private ReadbackRing? _audioRing;
    private Rid _objectReportStaging;
    private Sensor[] _sensors = [];
    private Action<ContactSound[]>? _audioImpacts;
    /// <summary>Grain batches from readbacks, waiting for the next step (<see cref="SpawnPendingDebris"/>).</summary>
    private readonly List<List<MpmParticle>> _pendingDebris = [];
    /// <summary>Substep of the last step: dead faces of it move by Dx, Dy per substep.</summary>
    private float _lastSubDt = 1f / 240;
    private bool _constraintOrderDirty = true;
    private int _mainConstraintCount;
    private int _anchorConstraintCount;
    private int _collisionGridCells;
    private uint _frameCount;
    private float _focusWorldAcc;
    private (int ObjectId, float TimeScale)? _activeFocus;
    private bool _disposed;

    private RadixSort? _mpmSort;
    /// <summary>The MPM grid holds the last substep's nodes: cleared once when MPM stops.</summary>
    private bool _mpmGridDirty;
    private bool _constraintGridDirty;
    private bool _collisionGridDirty;
    /// <summary>MPM grid resolution of the last state upload (dispatch sizes and the grid clear).</summary>
    private int _mpmGridRes = 256;
    /// <summary>Once the buffer is full and no dead slot is known, spawns overwrite from here (the oldest).</summary>
    private int _mpmWriteCursor;
    /// <summary>Dead MPM slots (mass 0) from the last readback: spawns take them first.</summary>
    private List<int> _mpmFreeSlots = [];
    private uint _mpmSpawnSerial;
    private uint _mpmFreeSerial;
    /// <summary>The spawn that last wrote each slot: a readback older than it does not know the slot is taken.</summary>
    private readonly uint[] _mpmSlotSerial = new uint[ENGINE.MPM_MAX_PARTICLES];

    public XpbdWorld(Simulation simulation, string assets = GpuRuntime.DefaultAssets)
    {
        _runtime = new GpuRuntime(assets);
        try
        {
            var manifest = _runtime.Manifest;
            manifest.CheckLayout("particles", ParticleCodec.Stride, ENGINE.MAX_PARTICLES);
            manifest.CheckLayout("constraints", ConstraintCodec.Stride, ENGINE.MAX_CONSTRAINTS);
            manifest.CheckLayout("mesh_faces", MeshFaceCodec.Stride);
            manifest.CheckLayout("state_raw", SimulationStateCodec.Stride);
            manifest.CheckLayout("simulation", SimulationCodec.Stride);
            manifest.CheckLayout("xpbd_acc", XpbdAccumulatorsCodec.Stride);
            manifest.CheckLayout("xpbd_alloc", XpbdAllocatorCodec.Stride);
            manifest.CheckLayout("mpm_particles", MpmParticleCodec.Stride, ENGINE.MPM_MAX_PARTICLES);
            manifest.CheckLayout("mpm_grid", MpmGridNodeCodec.Stride, ENGINE.MPM_GRID_SIZE);
            _recorder = new CommandRecorder(_runtime);
            _groups = new GroupMasks((offset, bytes) => _recorder.Update("xpbd_acc", (uint)offset, bytes));
            _simulation = simulation;
            for (var k = 0; k < ENGINE.MAX_SOLVER_ITERATIONS; k++)
            {
                _iterationStateBuffers[k] = _runtime.CreateStorageBuffer(SimulationStateCodec.Size, $"state_raw iteration {k}");
                _anchorStateBuffers[k] = _runtime.CreateStorageBuffer(SimulationStateCodec.Size, $"state_raw anchors {k}");
                _iterationStates[k] = new Bindings(("state_raw", _iterationStateBuffers[k]));
                _anchorStates[k] = new Bindings(("state_raw", _anchorStateBuffers[k]));
            }
            _constraintSort = new RadixSort(_runtime, ENGINE.MAX_CONSTRAINTS, "constraint grid sort");
            _focusOn = _runtime.CreateStorageBuffer(4, "focus frozen on", BitConverter.GetBytes(1u));
            _focusOff = _runtime.CreateStorageBuffer(4, "focus frozen off", BitConverter.GetBytes(0u));
            // Pipelines up front, so the first steps do not stall on shader compilation.
            foreach (var program in StepPrograms) _runtime.Program(program);
        }
        catch
        {
            _runtime.Dispose();
            throw;
        }
    }

    private static readonly string[] StepPrograms =
    [
        "clearConstraintGrid", "buildConstraintGrid", "finalizeConstraintGrid", "accumulateGroupMotion",
        "applyZonesXpbd", "solveXpbdHeatConduction", "integrate", "countConstraintRefs", "solveConstraints",
        "applyJacobi", "clearGrid", "buildGridSnap", "scanGridSnap", "scatterGridSnap", "finalizeGridSnapRadix",
        "accumulateGroupCentroids", "resolvePenetrations", "solveMeshCollisions", "applyMeshDeltas", "solveColliders",
        "buildMeshTopology", "attachMeshTopologyConstraints", "updateMeshBoundaries", "clearStructuralDegree",
        "snapshotStructuralDegree", "peelDanglingMeshConstraints", "markDeadFaces", "tearCrossedConstraints",
        "initFaceComponents", "unionFaceComponents", "compressFaceComponents", "initVertexSplit",
        "findPrimaryFaceComponents", "claimVertexSplits", "planVertexSplit", "rewriteSplitConstraints", "applyVertexSplit",
        "buildMpmSortKeys", "finalizeMpmSortRanges", "mpmP2g", "mpmGridSolve", "mpmG2p", "mpmReactions", "mpmDeclump", "mpmBallistic",
        "solveMpmXpbdCollisions", "solveMpmXpbdCollisionsLite", "prepareTransfers", "applyZonesMpm",
    ];

    public GpuRuntime Runtime => _runtime;
    public CommandRecorder Recorder => _recorder;
    public int ParticleCount { get; private set; }
    public int ConstraintCount { get; private set; }
    public int FaceCount { get; private set; }

    /// <summary>Zones, colliders, materials and solver parameters. Call <see cref="MarkSimulationDirty"/> after a change.</summary>
    public ref Simulation Simulation => ref _simulation;
    public void MarkSimulationDirty() => _simulationDirty = true;

    /// <summary>MPM cell size (wu); sets the MPM domain written to every state. PhysicsConfig.mpmCellSize.</summary>
    public float MpmCellSize { get; set; } = 0.25f;

    /// <summary>
    /// Spacing (wu) of grains the shaders make (brine drying to salt). 0: a third of <see cref="MpmCellSize"/>.
    /// PhysicsConfig.degradeGrainSpacing.
    /// </summary>
    public float GrainSpacing { get; set; }

    /// <summary>MPM slots in use: live particles and dead ones (mass 0) below the highest slot written.</summary>
    public int MpmParticleCount { get; private set; }
    public XpbdGridStrategy GridStrategy { get; set; } = XpbdGridStrategy.Counting;

    /// <summary>
    /// Slow motion for one object: the rest of the world takes a substep every 1/TimeScale substeps of the
    /// object and stands still in between. Null or TimeScale ≥ 1: a normal step.
    /// </summary>
    public (int ObjectId, float TimeScale)? Focus { get; set; }

    /// <summary>Game code on the GPU at the end of each substep, after collisions (a character controller).</summary>
    public Action<CommandRecorder, SubstepInfo>? OnSubstep { get; set; }

    /// <summary>
    /// Fracture: dangling constraints peeled, faces die when their edges break, bodies split along dead faces (vertex
    /// splits every 16 frames). Off is Physics.disableFractureMachinery.
    /// </summary>
    public bool Fracture { get; set; } = true;

    /// <summary>
    /// A dead face spills MPM grains on its triangle, as many as its area at spawn holds (<see cref="FractureGrainFill"/>,
    /// grain spacing as <see cref="GrainSpacing"/>), with its velocity: the body's contents (particle spill flags), the
    /// fuel of a burnt face or the debris of its material (<see cref="FractureMaterials"/>). Physics.fractureGrains.
    /// </summary>
    public bool FractureGrains { get; set; } = true;

    /// <summary>Part of a dead face's area that spills as grains (Physics.fractureGrainFill).</summary>
    public float FractureGrainFill { get; set; } = 0.92f;

    /// <summary>Debris material by solid material, over <see cref="Debris.DefaultMaterial"/> (Physics.fractureMaterials).</summary>
    public Dictionary<SolidType, MpmType> FractureMaterials { get; } = [];

    /// <summary>Dead faces past the ring's capacity in a step: they spilled nothing (Physics.faceDeathOverflow).</summary>
    public long FaceDeathOverflow { get; private set; }

    /// <summary>
    /// MPM fuel that burnt out in a step, a few frames later on the render thread (Physics.combustionEvents). Null: no
    /// events; the ring is still read while dried brine leaves more than one salt grain (Params.mpmBrineGrains &gt; 1).
    /// Runs in a readback callback, like <see cref="ConstraintsBroken"/>: no GPU writes there (see GpuRuntime.ReadAsync).
    /// </summary>
    public Action<CombustionEvent[]>? CombustionEvents { get; set; }

    /// <summary>Burnt fuel and dried brine past the ring's capacity in a step (Physics.combustionOverflow).</summary>
    public long CombustionOverflow { get; private set; }

    /// <summary>Steps since the world was made (Physics.frameCount).</summary>
    public long FrameCount => _frameCount;

    /// <summary>
    /// The sensors as last read (Physics.sensors): the set from <see cref="SetSensors"/>, with state, count, triggered
    /// and per-material counts from the GPU. Index = slot.
    /// </summary>
    public IReadOnlyList<Sensor> Sensors => _sensors;

    /// <summary>
    /// Fresh sensor readings, every third step a few frames later, on the render thread (Physics.onSensorsUpdated);
    /// gets a copy of <see cref="Sensors"/>. Runs in a readback callback: no GPU writes there.
    /// </summary>
    public Action<Sensor[]>? SensorsUpdated { get; set; }

    /// <summary>
    /// Object reports (Physics.objectReports): with a handler, each step ends with the reduction of every body's state
    /// and copies it with the group contact report; the handler gets it a few frames later on the render thread
    /// (only newer than the last one). Null: no report passes. Runs in a readback callback: no GPU writes there.
    /// </summary>
    public Action<ObjectReportSnapshot>? ObjectReported { get; set; }

    /// <summary>The newest object report delivered (Physics.objectReport), or null.</summary>
    public ObjectReportSnapshot? ObjectReport { get; private set; }

    /// <summary>
    /// Lightweight per-step readback of particle positions and previous positions (from the GPU, a few frames late),
    /// for gameplay raycasts and contact queries. Runs only while set.
    /// </summary>
    public Action<ParticleMirrorSnapshot>? ParticlesMirrored { get; set; }

    /// <summary>
    /// Contact sounds, every third step a few frames later on the render thread (Physics.onAudioImpacts with
    /// enableAudioSignals): at most four, loudest first, see <see cref="AudioDecoder"/>. Null turns emission off on the
    /// GPU. Runs in a readback callback: no GPU writes there.
    /// </summary>
    public Action<ContactSound[]>? AudioImpacts
    {
        get => _audioImpacts;
        set
        {
            var on = value != null;
            if (on != (_audioImpacts != null)) WriteAudioSignals(on);
            _audioImpacts = value;
        }
    }

    /// <summary>Loudness tuning of <see cref="AudioImpacts"/> (audioEnergyReference, audioMinEnergy).</summary>
    public AudioImpactDecoder AudioDecoder { get; } = new();

    /// <summary>A breakable mesh constraint crossed by another body's boundary breaks (Physics.tearOnCrossing).</summary>
    public bool TearOnCrossing { get; set; } = true;

    /// <summary>
    /// Read back the allocator at once (stalling) after a vertex split, so the next step already counts the split
    /// particles. For tests that compare with a run that does the same; games leave it off.
    /// </summary>
    public bool SynchronousSplitReadback { get; set; }

    /// <summary>The CPU knows every particle the GPU split off: a spawn will not overwrite them.</summary>
    public bool SpawnSafe => _splitSeqKnown >= _splitSeq;

    /// <summary>
    /// Constraints broken in a step, by index, a few frames later on the render thread
    /// (Physics.constraintBreakEvents). Null: no events (the GPU list is not read).
    /// </summary>
    public Action<int[]>? ConstraintsBroken { get; set; }

    /// <summary>
    /// Replaces all XPBD state: particles, constraints and mesh faces, as uploaded by spawning (local indices
    /// already offset, boundary sides and rest areas filled in). Mesh faces are optional.
    /// </summary>
    public void Load(ReadOnlySpan<Particle> particles, ReadOnlySpan<Constraint> constraints, ReadOnlySpan<MeshFace> faces = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length > ENGINE.MAX_PARTICLES) throw new ArgumentOutOfRangeException(nameof(particles));
        if (constraints.Length > ENGINE.MAX_CONSTRAINTS) throw new ArgumentOutOfRangeException(nameof(constraints));
        _particles.Clear();
        _particles.AddRange(particles);
        _constraints.Clear();
        _constraints.AddRange(constraints);
        ParticleCount = particles.Length;
        ConstraintCount = constraints.Length;
        FaceCount = faces.Length;
        _recorder.Update("particles", 0, Encode(particles, ParticleCodec.Stride, ParticleCodec.Write));
        _recorder.Update("constraints", 0, Encode(constraints, ConstraintCodec.Stride, ConstraintCodec.Write));
        _recorder.Update("mesh_faces", 0, Encode(faces, MeshFaceCodec.Stride, MeshFaceCodec.Write));
        SyncAllocatorCounts();
        _simulation.XpbdParticles = (uint)ParticleCount;
        _simulationDirty = true;
        _constraintOrderDirty = true;
        _meshTopologyDirty = true;
        _hasBreakableMeshConstraints = faces.Length > 0 && HasBreakableMeshConstraint(constraints);
        _layoutEpoch++;
        _splitSeqKnown = _splitSeq;
        _breakRing?.Invalidate();
        // Faces and burns of the old world spill nothing into the new one.
        _faceRing?.Invalidate();
        _burnRing?.Invalidate();
        _pendingDebris.Clear();
        // Orphans and pieces of the old world (a scan in flight is dropped by the epoch).
        _orphans = null;
        _fragmentChecks = 0;
        _fragmentCandidates = [];
        _removedBreakables.Clear();
        _removedBreakablesAll = 0;
        RefreshBreakSensors();
        // Reports by objectId and sounds by group describe the old world.
        _objectRing?.Invalidate();
        _mirrorRing?.Invalidate();
        _lastMirrorFrame = -1;
        _audioRing?.Invalidate();
        ObjectReport = null;
        _recorder.Clear("faceDeaths");
        _recorder.Clear("spatials", SpatialsCodec.Offsets.Burns, MpmBurnsCodec.Size);
        _recorder.Flush();
    }

    /// <summary>A non-rope distance constraint that can break: the body takes part in fracture.</summary>
    private static bool HasBreakableMeshConstraint(ReadOnlySpan<Constraint> constraints)
    {
        foreach (ref readonly var c in constraints)
            if (c.Tag == ConstraintTag.DistanceConstraint && !c.DistanceConstraint.IsRope && c.DistanceConstraint.BreakThreshold > 0)
                return true;
        return false;
    }

    /// <summary>Raw xpbd_acc (group masks and the other persistent fields), for restoring a snapshot.</summary>
    public void LoadAccumulators(ReadOnlySpan<byte> raw)
    {
        if (raw.Length != XpbdAccumulatorsCodec.Size) throw new ArgumentException("xpbd_acc size differs.", nameof(raw));
        _recorder.Update("xpbd_acc", 0, raw);
        _groups.ReadFrom(raw);
        _recorder.Flush();
    }

    /// <summary>Collision group settings (filter, ghost, drop-through, contact report, traction, MPM coupling).</summary>
    public GroupMasks Groups => _groups;

    public Particle GetParticle(int index) => _particles[index];
    public Constraint GetConstraint(int index) => _constraints[index];

    /// <summary>
    /// Adds a body: particles with their constraints and mesh faces in local indices (0 = first particle of the
    /// mesh). Only particles with mass &gt; 0 are added; constraints of kind none or broken are skipped. Boundary
    /// edges get their solid side, faces counter-clockwise winding and rest area. The body keeps an objectId the
    /// loader gave all its particles; otherwise it gets a free one and its group starts with default settings.
    /// Faces must have Alive set. Null when a limit or the objectIds run out (nothing changes then).
    /// Physics.spawnMeshObject.
    /// </summary>
    public SpawnedMesh? SpawnMeshObject(ReadOnlySpan<Particle> particles, ReadOnlySpan<Constraint> constraints = default,
        ReadOnlySpan<MeshFace> faces = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var particleOffset = ParticleCount;
        var offset = (uint)particleOffset;
        var local = particles.ToArray();
        var belongsToMesh = false;
        foreach (ref readonly var f in faces) belongsToMesh |= f.Alive;
        var active = new List<int>(local.Length);
        for (var i = 0; i < local.Length; i++)
            if (local[i].Mass > 0) active.Add(i);
        if (active.Count == 0) return null;

        var activeConstraints = new List<Constraint>(constraints.Length);
        foreach (var source in constraints)
        {
            if (source.Tag == ConstraintTag.None || IsBroken(source)) continue;
            activeConstraints.Add(Offset(source, offset));
        }
        var constraintSpan = CollectionsMarshal.AsSpan(activeConstraints);
        MeshPrep.AssignSolidSides(local, constraintSpan, faces, offset);

        // Every rejection is checked before anything changes on the CPU or the GPU.
        if (ParticleCount + active.Count > ENGINE.MAX_PARTICLES)
        {
            GD.PushWarning("Cannot spawn MeshObject: particles limit exceeded.");
            return null;
        }
        if (ConstraintCount + activeConstraints.Count > ENGINE.MAX_CONSTRAINTS)
        {
            GD.PushWarning("Cannot spawn MeshObject: constraints limit exceeded.");
            return null;
        }
        if (FaceCount + faces.Length > ENGINE.MAX_CONSTRAINTS)
        {
            GD.PushWarning("Cannot spawn MeshObject: face limit exceeded.");
            return null;
        }

        // An objectId the loader gave all particles stays (CPU maps indexed by it must match); otherwise one from the pool.
        int provided = local[active[0]].ObjectId;
        var useProvided = provided > 0 && active.TrueForAll(i => local[i].ObjectId == provided);
        var objectId = useProvided ? provided : AllocateObjectId();
        if (objectId is not { } id)
        {
            GD.PushWarning("Cannot spawn MeshObject: all non-zero u8 objectIds are in use.");
            return null;
        }
        if (useProvided) _nextObjectId = id == 255 ? 1 : id + 1;
        // An id from the pool may remember the previous body: the new one starts with the group's default state.
        // A loader id stays (it adds to an existing body, e.g. terrain chunks).
        else
        {
            _groups.Reset(id);
            ForgetRemovedBreakables(id);
        }

        var added = new Particle[active.Count];
        var loaderUvs = true;
        for (var k = 0; k < active.Count; k++)
        {
            ref var p = ref local[active[k]];
            p.ObjectId = (byte)id;
            p.CollisionGroupId = (byte)id;
            if (belongsToMesh) p.Flags |= ENGINE.PARTICLE_FLAG_MESH;
            loaderUvs &= (p.Flags & ENGINE.PARTICLE_FLAG_UV) != 0;
            added[k] = p;
        }
        // UVs from the loader (all particles with PARTICLE_FLAG_UV) stay; otherwise material texture UVs from positions.
        if (belongsToMesh && !loaderUvs) MeshPrep.PackMeshUvs(added);

        _recorder.Update("particles", (uint)(ParticleCount * ParticleCodec.Stride),
            Encode<Particle>(added, ParticleCodec.Stride, ParticleCodec.Write));
        _particles.AddRange(added);
        var maxRadius = 0f;
        foreach (var p in added) maxRadius = Math.Max(maxRadius, p.Radius);
        if (maxRadius > _simulation.Params.MaxParticleRadius)
        {
            _simulation.Params.MaxParticleRadius = maxRadius;
            _simulationDirty = true;
        }
        ParticleCount += added.Length;

        var activeFaces = new MeshFace[faces.Length];
        for (var i = 0; i < faces.Length; i++)
        {
            var face = MeshPrep.WithRestArea(MeshPrep.CounterClockwise(faces[i], local), local);
            activeFaces[i] = face with
            {
                IdxA = face.IdxA + offset, IdxB = face.IdxB + offset, IdxC = face.IdxC + offset, ObjectId = (uint)id,
            };
        }
        var constraintOffset = ConstraintCount;
        _recorder.Update("constraints", (uint)(ConstraintCount * ConstraintCodec.Stride),
            Encode<Constraint>(constraintSpan, ConstraintCodec.Stride, ConstraintCodec.Write));
        _constraints.AddRange(activeConstraints);
        if (activeFaces.Length > 0 && HasBreakableMeshConstraint(constraintSpan)) _hasBreakableMeshConstraints = true;
        if (activeFaces.Length > 0) _meshTopologyDirty = true;
        var faceOffset = FaceCount;
        if (activeFaces.Length > 0)
            _recorder.Update("mesh_faces", (uint)(FaceCount * MeshFaceCodec.Stride),
                Encode<MeshFace>(activeFaces, MeshFaceCodec.Stride, MeshFaceCodec.Write));
        FaceCount += activeFaces.Length;
        ConstraintCount += activeConstraints.Count;
        _constraintOrderDirty = true;
        _simulation.XpbdParticles = (uint)ParticleCount;
        _simulationDirty = true;
        SyncAllocatorCounts();
        return new SpawnedMesh(id, particleOffset, added.Length, constraintOffset, activeConstraints.Count, faceOffset,
            activeFaces.Length);
    }

    /// <summary>Constraints in global particle indices (joints between bodies). Index of the first, or −1 when none
    /// was added (all none or broken, or the limit). Physics.addConstraints.</summary>
    public int AddConstraints(ReadOnlySpan<Constraint> constraints)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var active = new List<Constraint>(constraints.Length);
        foreach (var c in constraints)
            if (c.Tag != ConstraintTag.None && !IsBroken(c)) active.Add(c);
        if (active.Count == 0) return -1;
        if (ConstraintCount + active.Count > ENGINE.MAX_CONSTRAINTS)
        {
            GD.PushWarning("Cannot add constraints: constraints limit exceeded.");
            return -1;
        }
        var first = ConstraintCount;
        _recorder.Update("constraints", (uint)(first * ConstraintCodec.Stride),
            Encode<Constraint>(CollectionsMarshal.AsSpan(active), ConstraintCodec.Stride, ConstraintCodec.Write));
        _constraints.AddRange(active);
        ConstraintCount += active.Count;
        _constraintOrderDirty = true;
        _simulationDirty = true;
        SyncAllocatorCounts();
        return first;
    }

    /// <summary>Frees a constraint slot (kind none). The slot is not reused; fine for short-lived anchors (grabs).</summary>
    public void RemoveConstraint(int index)
    {
        if ((uint)index >= (uint)ConstraintCount || _constraints[index].Tag == ConstraintTag.None) return;
        _constraints[index] = Constraint.FromNone();
        WriteConstraint(index);
        _constraintOrderDirty = true;
        _simulationDirty = true;
    }

    /// <summary>New target of an anchor (grab); <paramref name="vel"/> is the target's velocity (wu/s), which anchor
    /// damping brakes relative to. Without it the previous one stays.</summary>
    public void SetAnchorPos(int index, Vector2 pos, Vector2? vel = null)
    {
        if ((uint)index >= (uint)ConstraintCount) return;
        var c = _constraints[index];
        if (c.Tag != ConstraintTag.AnchorConstraint) return;
        c.AnchorConstraint.Pos = pos;
        if (vel is { } v) c.AnchorConstraint.Vel = v;
        _constraints[index] = c;
        WriteConstraint(index);
    }

    /// <summary>
    /// Drives an angle constraint's motor: <paramref name="rate"/> rad/s (the target turns with it; a spin motor turns
    /// its own target), at most <paramref name="torque"/>, toward <paramref name="target"/> when given (rad, the
    /// joint's angle, a servo). Writes only these fields on the GPU: a spin motor's target moves there every substep
    /// and the CPU copy of it is stale.
    /// </summary>
    public void SetAngleMotor(int index, float rate, float torque, float? target = null)
    {
        if ((uint)index >= (uint)ConstraintCount) return;
        var c = _constraints[index];
        if (c.Tag != ConstraintTag.AngleConstraint) return;
        c.AngleConstraint.MotorRate = rate;
        c.AngleConstraint.MotorTorque = torque;
        if (target is { } rest) c.AngleConstraint.RestValue = rest;
        _constraints[index] = c;
        Span<byte> bytes = stackalloc byte[ConstraintCodec.Stride];
        ConstraintCodec.Write(bytes, c);
        var at = (uint)(index * ConstraintCodec.Stride);
        // The variant follows the 8-byte tag; in AngleConstraint restValue is at 24 and motorTorque … motorRate at 40..64.
        const int payload = 8;
        _recorder.Update("constraints", at + payload + 40, bytes[(payload + 40)..(payload + 64)]);
        if (target != null) _recorder.Update("constraints", at + payload + 24, bytes[(payload + 24)..(payload + 28)]);
    }

    /// <summary>
    /// Updates only <see cref="DistanceConstraint.RestValue"/> and <see cref="DistanceConstraint.OriginalRest"/> on the
    /// GPU, preserving solver <c>lambda</c>, <c>damage</c> and <c>broken</c>.
    /// </summary>
    public void SetDistanceRest(int index, float rest)
    {
        if ((uint)index >= (uint)ConstraintCount) return;
        var c = _constraints[index];
        if (c.Tag != ConstraintTag.DistanceConstraint || c.DistanceConstraint.Broken) return;
        c.DistanceConstraint.RestValue = rest;
        c.DistanceConstraint.OriginalRest = rest;
        _constraints[index] = c;
        Span<byte> bytes = stackalloc byte[8];
        BinaryPrimitives.WriteSingleLittleEndian(bytes, rest);
        BinaryPrimitives.WriteSingleLittleEndian(bytes[4..], rest);
        const int payload = 8;
        var at = (uint)(index * ConstraintCodec.Stride + payload + DistanceConstraintCodec.Offsets.RestValue);
        _recorder.Update("constraints", at, bytes);
    }

    /// <summary>
    /// Updates a particle's <see cref="Particle.ObjectId"/> and <see cref="Particle.CollisionGroupId"/> on the GPU
    /// without overwriting its GPU position or velocity with stale CPU data.
    /// </summary>
    public void SetParticleObjectId(int index, int objectId, int? collisionGroupId = null)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, ParticleCount);
        var p = _particles[index];
        p.ObjectId = (byte)objectId;
        p.CollisionGroupId = (byte)(collisionGroupId ?? objectId);
        _particles[index] = p;
        Span<byte> bytes = stackalloc byte[ParticleCodec.Stride];
        ParticleCodec.Write(bytes, p);
        // Word at byte offset 48 holds pad, Material (49), ObjectId (50) and CollisionGroupId (51).
        _recorder.Update("particles", (uint)(index * ParticleCodec.Stride + 48), bytes[48..52]);
    }

    /// <summary>All live boundary distance constraints with positive-mass endpoints, for CPU-side raycasts.</summary>
    public BoundarySegment[] GetBoundarySegments()
    {
        var list = new List<BoundarySegment>();
        for (var i = 0; i < ConstraintCount; i++)
        {
            var c = _constraints[i];
            if (c.Tag != ConstraintTag.DistanceConstraint) continue;
            var d = c.DistanceConstraint;
            if (!d.IsBoundary || d.Broken) continue;
            int a = (int)d.IdxA, b = (int)d.IdxB;
            if ((uint)a >= (uint)ParticleCount || (uint)b >= (uint)ParticleCount) continue;
            var pa = _particles[a];
            var pb = _particles[b];
            if (pa.Mass <= 0 || pb.Mass <= 0) continue;
            list.Add(new BoundarySegment(a, b, pa.ObjectId, pa.IsStatic && pb.IsStatic));
        }
        return list.ToArray();
    }

    /// <summary>
    /// Overwrites particle records from <paramref name="offset"/> (a reset). ObjectId and CollisionGroupId are
    /// written as given. Rebuilds constraint_order, since IsStatic may change.
    /// </summary>
    public void ReplaceParticles(int offset, ReadOnlySpan<Particle> particles)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (offset < 0 || offset + particles.Length > ParticleCount) throw new ArgumentOutOfRangeException(nameof(offset));
        particles.CopyTo(CollectionsMarshal.AsSpan(_particles)[offset..]);
        _recorder.Update("particles", (uint)(offset * ParticleCodec.Stride), Encode(particles, ParticleCodec.Stride, ParticleCodec.Write));
        MarkConstraintOrderDirty();
    }

    /// <summary>Holds a particle static at <paramref name="target"/> (with zero velocity), or releases it with null.</summary>
    public void PinParticle(int index, Vector2? target)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, ParticleCount);
        var offset = (uint)(index * ParticleCodec.Stride);
        Span<byte> word = stackalloc byte[8];
        var particle = _particles[index];
        if (target is { } point)
        {
            BinaryPrimitives.WriteSingleLittleEndian(word, point.X);
            BinaryPrimitives.WriteSingleLittleEndian(word[4..], point.Y);
            _recorder.Update("particles", offset + ParticleCodec.Offsets.Pos, word);
            _recorder.Update("particles", offset + ParticleCodec.Offsets.PrevPos, word);
            particle.Pos = particle.PrevPos = point;
        }
        var pinned = target.HasValue;
        BinaryPrimitives.WriteUInt32LittleEndian(word, pinned ? 1u : 0u);
        _recorder.Update("particles", offset + ParticleCodec.Offsets.IsStatic, word[..4]);
        if (particle.IsStatic != pinned) MarkConstraintOrderDirty();
        particle.IsStatic = pinned;
        _particles[index] = particle;
    }

    /// <summary>A force (mass·wu/s²) on a particle during the first substep of the next step, as zones apply theirs.</summary>
    public void AddForce(int index, Vector2 force)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, ParticleCount);
        _forces[index] = _forces.GetValueOrDefault(index) + force;
    }

    /// <summary>Pending forces into xpbd_acc.forces, after the substep clear and before applyZonesXpbd adds to them.</summary>
    private void UploadForces()
    {
        if (_forces.Count == 0) return;
        const float scale = 1024f; // XPBD_FORCE_FP_SCALE in constants.wgsl
        Span<byte> words = stackalloc byte[AtomicVec2iCodec.Stride];
        foreach (var (index, force) in _forces)
        {
            BinaryPrimitives.WriteInt32LittleEndian(words[AtomicVec2iCodec.Offsets.X..], checked((int)(force.X * scale)));
            BinaryPrimitives.WriteInt32LittleEndian(words[AtomicVec2iCodec.Offsets.Y..], checked((int)(force.Y * scale)));
            _recorder.Update("xpbd_acc", (uint)(XpbdAccumulatorsCodec.Offsets.Forces + index * AtomicVec2iCodec.Stride), words);
        }
        _forces.Clear();
    }

    /// <summary>The two ends of a rope spawned by <see cref="SpawnMeshObject"/> (first and last particle).</summary>
    public RopeEnd[] RopeEnds(SpawnedMesh rope)
    {
        RopeEnd End(int index) => new(index, _particles[index].CollisionGroupId, _particles[index].Pos, _particles[index].Radius);
        return [End(rope.ParticleOffset), End(rope.ParticleOffset + rope.ParticleCount - 1)];
    }

    /// <summary>
    /// Ties rope ends to the nearest particle of another collision group within max(8·radius, 1.5) wu, with a
    /// distance constraint of the current gap; the end is marked attached (TopoIndex.Y). Rope and body keep their
    /// groups, so they still collide. An end tied to a static particle also gets <see cref="TetherRope"/> tethers from
    /// it. Uses positions as spawned: call it right after spawning, before stepping.
    /// The excalidraw loader's attach pass (attachChainEndpoints). Returns how many ends were attached.
    /// </summary>
    public int AttachRopeEnds(IReadOnlyList<RopeEnd> ends)
    {
        var endIndices = new HashSet<int>();
        foreach (var end in ends) endIndices.Add(end.Particle);
        var seen = new HashSet<(int, int)>();
        var constraints = new List<Constraint>();
        var attached = 0;
        var roots = new List<(int Root, int End, double Gap)>();
        foreach (var end in ends)
        {
            var best = -1;
            var bestDistance = Math.Max(end.Radius * 8.0, 1.5);
            for (var i = 0; i < ParticleCount; i++)
            {
                if (endIndices.Contains(i)) continue;
                var p = _particles[i];
                if (p.CollisionGroupId == end.CollisionGroupId) continue;
                var d = double.Hypot((double)p.Pos.X - end.Pos.X, (double)p.Pos.Y - end.Pos.Y);
                if (d <= bestDistance) (best, bestDistance) = (i, d);
            }
            if (best < 0 || !seen.Add((Math.Min(end.Particle, best), Math.Max(end.Particle, best)))) continue;
            SetRopeEndpointAttached(end.Particle, true);
            constraints.Add(Constraint.FromDistanceConstraint(new DistanceConstraint
            {
                IdxA = (uint)end.Particle, IdxB = (uint)best, CollidesWithMpm = true,
                RestValue = (float)bestDistance, OriginalRest = (float)bestDistance,
                Compliance = (float)SolidMesh.ConstraintBaseCompliance, IsJoint = 1,
            }));
            attached++;
            // Tied to something that does not move: tethers from there carry the load along the whole rope.
            if (_particles[best].IsStatic && !_particles[end.Particle].IsStatic) roots.Add((best, end.Particle, bestDistance));
        }
        AddConstraints(CollectionsMarshal.AsSpan(constraints));
        // After the joints: a tether reaches through the far end's joint to the body the rope holds.
        var tethers = new List<Constraint>();
        foreach (var (root, end, gap) in roots) RopeTethers(tethers, root, end, gap, SolidMesh.ConstraintBaseCompliance);
        if (tethers.Count > 0) AddConstraints(CollectionsMarshal.AsSpan(tethers));
        return attached;
    }

    /// <summary>
    /// Long-range attachments for a rope hanging from a static particle (Kim, Chentanez, Müller 2012): from
    /// <paramref name="root"/> to every node of the rope that starts at <paramref name="end"/> (found along its live
    /// rope segments), and on through the far end's joint (a distance joint without slack) to the particle the rope
    /// holds. One-sided distance constraints (maxRatio 1) of the path length, with the compliance summed along it. They
    /// act only when a node gets farther from the root than the rope reaches, so a slack rope moves freely, but a heavy
    /// load no longer stretches it: 16 Jacobi iterations do not carry a weight along a dozen links, and the light end
    /// node loses to the heavy body. <paramref name="root"/> is the end itself (a pinned end, <paramref name="gap"/> 0)
    /// or the static particle the end is tied to, <paramref name="gap"/> away. Call it after the far end is tied.
    /// The loader's ropeTethers. Returns how many were added.
    /// </summary>
    public int TetherRope(int root, int end, double gap = 0, double gapCompliance = 0)
    {
        var constraints = new List<Constraint>();
        RopeTethers(constraints, root, end, gap, gapCompliance);
        AddConstraints(CollectionsMarshal.AsSpan(constraints));
        return constraints.Count;
    }

    private void RopeTethers(List<Constraint> into, int root, int end, double gap, double gapCompliance)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(root);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(root, ParticleCount);
        ArgumentOutOfRangeException.ThrowIfNegative(end);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(end, ParticleCount);
        var segments = new Dictionary<int, List<DistanceConstraint>>();
        var joints = new Dictionary<int, List<DistanceConstraint>>();
        foreach (var c in _constraints)
        {
            if (c.Tag != ConstraintTag.DistanceConstraint) continue;
            var d = c.DistanceConstraint;
            if (d.Broken) continue;
            var map = d.IsRope ? segments : d.IsJoint != 0 && d.MaxRatio == 0 && d.MinRatio == 0 ? joints : null;
            if (map == null) continue;
            foreach (var p in (ReadOnlySpan<int>)[(int)d.IdxA, (int)d.IdxB])
            {
                if (!map.TryGetValue(p, out var list)) map[p] = list = [];
                list.Add(d);
            }
        }
        void Tether(int index, double rest, double compliance) => into.Add(Constraint.FromDistanceConstraint(
            new DistanceConstraint
            {
                IdxA = (uint)root, IdxB = (uint)index, RestValue = (float)rest, OriginalRest = (float)rest,
                Compliance = (float)compliance, MaxRatio = 1, IsJoint = 1,
            }));
        double rest = gap, compliance = gapCompliance;
        int previous = -1, current = end;
        for (var hops = 0; hops < ParticleCount; hops++)
        {
            var next = -1;
            DistanceConstraint segment = default;
            foreach (var d in segments.GetValueOrDefault(current) ?? [])
            {
                var other = (int)(d.IdxA == current ? d.IdxB : d.IdxA);
                if (other == previous || other == end) continue;
                (next, segment) = (other, d);
                break;
            }
            if (next < 0) break;
            rest += segment.RestValue;
            compliance += segment.Compliance;
            // The root's own neighbour already has its segment.
            if (!(root == end && previous < 0) && next != root) Tether(next, rest, compliance);
            (previous, current) = (current, next);
        }
        if (current == end) return;
        foreach (var j in joints.GetValueOrDefault(current) ?? [])
        {
            var other = (int)(j.IdxA == current ? j.IdxB : j.IdxA);
            if (other != root && other != previous) Tether(other, rest + j.RestValue, compliance + j.Compliance);
        }
    }

    /// <summary>Marks a rope end as tied to a body (TopoIndex.Y), which rope collisions take into account.</summary>
    public void SetRopeEndpointAttached(int index, bool attached)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(index);
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(index, ParticleCount);
        var particle = _particles[index];
        particle.TopoIndex = particle.TopoIndex with { Y = attached ? 1 : 0 };
        _particles[index] = particle;
        Span<byte> word = stackalloc byte[4];
        BinaryPrimitives.WriteSingleLittleEndian(word, particle.TopoIndex.Y);
        _recorder.Update("particles", (uint)(index * ParticleCodec.Stride + ParticleCodec.Offsets.TopoIndex + 4), word);
    }

    /// <summary>After particles change IsStatic: constraint_order is rebuilt before the next step.</summary>
    public void MarkConstraintOrderDirty()
    {
        _constraintOrderDirty = true;
        _simulationDirty = true;
    }

    /// <summary>
    /// Reserves <paramref name="count"/> contact probe channels (groups 1..127 that no particle has as objectId or
    /// collision group, and that new bodies will not get) and turns their contact report on. Null when too few are free.
    /// </summary>
    public int[]? ReserveContactGroups(int count)
    {
        var used = UsedGroups();
        var result = new List<int>(count);
        // From the top: AllocateObjectId goes up from 1, so channels rarely meet the next bodies.
        for (var g = 127; g >= 1 && result.Count < count; g--)
            if (!used[g]) result.Add(g);
        if (result.Count < count) return null;
        foreach (var g in result)
        {
            _contactChannels.Add(g);
            _groups.SetContactReport(g, true);
        }
        return [.. result];
    }

    private bool[] UsedGroups()
    {
        var used = new bool[256];
        foreach (var g in _contactChannels) used[g] = true;
        // Collision groups too: a new body gets the group equal to its objectId.
        foreach (var p in _particles)
        {
            if (p.Mass <= 0) continue;
            if (p.ObjectId > 0) used[p.ObjectId] = true;
            if (p.CollisionGroupId > 0) used[p.CollisionGroupId] = true;
        }
        return used;
    }

    /// <summary>A non-zero id that fits Particle.ObjectId (u8).</summary>
    public int? AllocateObjectId()
    {
        var used = UsedGroups();
        for (var step = 0; step < 255; step++)
        {
            var candidate = (_nextObjectId - 1 + step) % 255 + 1;
            if (used[candidate]) continue;
            _nextObjectId = candidate == 255 ? 1 : candidate + 1;
            return candidate;
        }
        return null;
    }

    private void WriteConstraint(int index)
    {
        Span<byte> bytes = stackalloc byte[ConstraintCodec.Stride];
        ConstraintCodec.Write(bytes, _constraints[index]);
        _recorder.Update("constraints", (uint)(index * ConstraintCodec.Stride), bytes);
    }

    private void SyncAllocatorCounts()
    {
        var allocator = new byte[XpbdAllocatorCodec.Size];
        XpbdAllocatorCodec.Write(allocator, new XpbdAllocator
        {
            ParticleCount = (uint)ParticleCount, ConstraintCount = (uint)ConstraintCount, FaceCount = (uint)FaceCount,
        });
        _recorder.Update("xpbd_alloc", 0, allocator);
    }

    private static bool IsBroken(in Constraint c) => c.Tag switch
    {
        ConstraintTag.DistanceConstraint => c.DistanceConstraint.Broken,
        ConstraintTag.BendingConstraint => c.BendingConstraint.Broken,
        ConstraintTag.AreaConstraint => c.AreaConstraint.Broken,
        ConstraintTag.AngleConstraint => c.AngleConstraint.Broken,
        ConstraintTag.AnchorConstraint => c.AnchorConstraint.Broken,
        _ => false,
    };

    /// <summary>The constraint with particle indices moved by <paramref name="offset"/>.</summary>
    private static Constraint Offset(Constraint c, uint offset)
    {
        switch (c.Tag)
        {
            case ConstraintTag.DistanceConstraint:
                c.DistanceConstraint.IdxA += offset;
                c.DistanceConstraint.IdxB += offset;
                break;
            case ConstraintTag.BendingConstraint:
                c.BendingConstraint.IdxA += offset;
                c.BendingConstraint.IdxB += offset;
                c.BendingConstraint.IdxC += offset;
                break;
            case ConstraintTag.AreaConstraint:
                c.AreaConstraint.IdxA += offset;
                c.AreaConstraint.IdxB += offset;
                c.AreaConstraint.IdxC += offset;
                break;
            case ConstraintTag.AngleConstraint:
                c.AngleConstraint.IdxA += offset;
                c.AngleConstraint.IdxB += offset;
                c.AngleConstraint.IdxC += offset;
                break;
            case ConstraintTag.AnchorConstraint:
                c.AnchorConstraint.IdxA += offset;
                break;
        }
        return c;
    }

    /// <summary>
    /// Blocks until the GPU has done all recorded work (a blocking 4-byte read, which also delivers pending async
    /// reads). For measuring (PerfTest); a game never needs it.
    /// </summary>
    public void WaitForGpu()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _recorder.Flush();
        _runtime.Device.BufferGetData(_runtime.Buffer("xpbd_alloc"), 0, 4);
    }

    /// <summary>The particles as they are after the recorded work, a few frames later, on the render thread.</summary>
    public void ReadParticles(Action<Particle[]> receive)
    {
        _recorder.Flush();
        var count = ParticleCount;
        if (count == 0)
        {
            receive([]);
            return;
        }
        CommandRecorder.Check(_runtime.ReadAsync(_runtime.Buffer("particles"), 0, (uint)(count * ParticleCodec.Stride), bytes =>
        {
            var particles = new Particle[count];
            for (var i = 0; i < count; i++) particles[i] = ParticleCodec.Read(bytes.AsSpan(i * ParticleCodec.Stride));
            receive(particles);
        }), "queue particle readback");
    }

    /// <summary>The constraints (lengths, damage, broken flags) after the recorded work, a few frames later, on the
    /// render thread. For debug views.</summary>
    public void ReadConstraints(Action<Constraint[]> receive)
    {
        _recorder.Flush();
        var count = ConstraintCount;
        if (count == 0)
        {
            receive([]);
            return;
        }
        CommandRecorder.Check(_runtime.ReadAsync(_runtime.Buffer("constraints"), 0, (uint)(count * ConstraintCodec.Stride), bytes =>
        {
            var constraints = new Constraint[count];
            for (var i = 0; i < count; i++) constraints[i] = ConstraintCodec.Read(bytes.AsSpan(i * ConstraintCodec.Stride));
            receive(constraints);
        }), "queue constraint readback");
    }

    /// <summary>
    /// Adds MPM particles (fluids, grains, gases); those with mass 0 are skipped. They go into dead slots known from
    /// the last <see cref="ReadMpmParticles"/>, then past the end; with the buffer full and no dead slot known they
    /// overwrite the oldest. A batch larger than the buffer keeps its newest part. Physics.spawnMpm.
    /// </summary>
    public void SpawnMpm(ReadOnlySpan<MpmParticle> items)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var active = new List<MpmParticle>(items.Length);
        foreach (ref readonly var item in items)
            if (item.Mass > 0) active.Add(item);
        if (active.Count == 0) return;
        var batch = CollectionsMarshal.AsSpan(active);
        if (batch.Length > ENGINE.MPM_MAX_PARTICLES) batch = batch[^ENGINE.MPM_MAX_PARTICLES..];
        var bytes = Encode<MpmParticle>(batch, MpmParticleCodec.Stride, MpmParticleCodec.Write);
        var slots = TakeMpmSlots(batch.Length);
        var serial = ++_mpmSpawnSerial;
        // One write per run of consecutive slots.
        var run = 0;
        for (var k = 1; k <= slots.Count; k++)
        {
            _mpmSlotSerial[slots[k - 1]] = serial;
            if (k < slots.Count && slots[k] == slots[k - 1] + 1) continue;
            _recorder.Update("mpm_particles", (uint)(slots[run] * MpmParticleCodec.Stride),
                bytes.AsSpan(run * MpmParticleCodec.Stride, (k - run) * MpmParticleCodec.Stride));
            run = k;
        }
    }

    private List<int> TakeMpmSlots(int n)
    {
        var from = Math.Max(0, _mpmFreeSlots.Count - n);
        var slots = _mpmFreeSlots.GetRange(from, _mpmFreeSlots.Count - from);
        _mpmFreeSlots.RemoveRange(from, slots.Count);
        while (slots.Count < n && MpmParticleCount < ENGINE.MPM_MAX_PARTICLES) slots.Add(MpmParticleCount++);
        while (slots.Count < n)
        {
            slots.Add(_mpmWriteCursor);
            _mpmWriteCursor = (_mpmWriteCursor + 1) % ENGINE.MPM_MAX_PARTICLES;
        }
        return slots;
    }

    /// <summary>Removes every MPM particle (the buffer is zeroed, readbacks in flight forget their free slots).</summary>
    public void ClearMpm()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        _recorder.Clear("mpm_particles");
        _pendingDebris.Clear();
        MpmParticleCount = 0;
        _mpmWriteCursor = 0;
        _mpmFreeSlots = [];
        _mpmFreeSerial = ++_mpmSpawnSerial;
        Array.Clear(_mpmSlotSerial);
    }

    /// <summary>
    /// The MPM slots (dead ones with mass 0) after the recorded work, a few frames later, on the render thread.
    /// Also tells spawns which slots are free. Physics.readMpmParticlesBack.
    /// </summary>
    public void ReadMpmParticles(Action<MpmParticle[]> receive)
    {
        _recorder.Flush();
        // The count when the copy is queued: spawns while it is in flight raise MpmParticleCount past it.
        var count = MpmParticleCount;
        if (count == 0)
        {
            receive([]);
            return;
        }
        var serial = _mpmSpawnSerial;
        CommandRecorder.Check(_runtime.ReadAsync(_runtime.Buffer("mpm_particles"), 0, (uint)(count * MpmParticleCodec.Stride), bytes =>
        {
            var particles = new MpmParticle[count];
            var free = new List<int>();
            for (var i = 0; i < count; i++)
            {
                particles[i] = MpmParticleCodec.Read(bytes.AsSpan(i * MpmParticleCodec.Stride));
                if (particles[i].Mass <= 0 && _mpmSlotSerial[i] <= serial) free.Add(i);
            }
            if (serial >= _mpmFreeSerial)
            {
                _mpmFreeSlots = free;
                _mpmFreeSerial = serial;
            }
            receive(particles);
        }), "queue MPM particle readback");
    }

    /// <summary>
    /// Puts a zone into slot <paramref name="slot"/> of <paramref name="kind"/> (Simulation.forces, heaters or
    /// absorbers) and writes only that slot to the GPU; it acts from the next step. A zone with Tag None clears the
    /// slot; otherwise the tag must match the kind. Slots of a kind are
    /// independent; force slot 0 usually holds gravity. Writing Simulation and calling MarkSimulationDirty does the
    /// same for many changes at once.
    /// </summary>
    public void SetZone(ZoneKind kind, int slot, in GameObject zone)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var (array, offset) = kind switch
        {
            ZoneKind.Force => (_simulation.Forces, SimulationCodec.Offsets.Forces),
            ZoneKind.Heater => (_simulation.Heaters, SimulationCodec.Offsets.Heaters),
            ZoneKind.Absorber => (_simulation.Absorbers, SimulationCodec.Offsets.Absorbers),
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
        if ((uint)slot >= (uint)array.Length) throw new ArgumentOutOfRangeException(nameof(slot));
        var expected = kind switch
        {
            ZoneKind.Force => GameObjectTag.Force,
            ZoneKind.Heater => GameObjectTag.Heater,
            _ => GameObjectTag.Absorber,
        };
        if (zone.Tag != GameObjectTag.None && zone.Tag != expected)
            throw new ArgumentException($"A {zone.Tag} does not go into the {kind} slots.", nameof(zone));
        array[slot] = zone;
        Span<byte> bytes = stackalloc byte[GameObjectCodec.Stride];
        GameObjectCodec.Write(bytes, zone);
        _recorder.Update("simulation", (uint)(offset + slot * GameObjectCodec.Stride), bytes);
    }

    /// <summary>
    /// Replaces the pumps (Simulation.transfers): MPM particles in an inlet move to its outlet. The index is the slot:
    /// a pump's budget and rate fraction stay with it, so a pump keeps its place in the list (off: Enabled false).
    /// Physics.setTransfers.
    /// </summary>
    public void SetTransfers(ReadOnlySpan<Transfer> transfers)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (transfers.Length > ENGINE.MAX_TRANSFERS) throw new ArgumentOutOfRangeException(nameof(transfers));
        var count = Math.Max(transfers.Length, (int)_simulation.TransferCount);
        for (var i = 0; i < _simulation.Transfers.Length; i++)
            _simulation.Transfers[i] = i < transfers.Length ? transfers[i] : default;
        _simulation.TransferCount = (uint)transfers.Length;
        // The slots in use before and now, then the count (one word).
        var bytes = new byte[count * TransferCodec.Stride];
        for (var i = 0; i < count; i++) TransferCodec.Write(bytes.AsSpan(i * TransferCodec.Stride), _simulation.Transfers[i]);
        if (bytes.Length > 0) _recorder.Update("simulation", SimulationCodec.Offsets.Transfers, bytes);
        Span<byte> word = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(word, _simulation.TransferCount);
        _recorder.Update("simulation", SimulationCodec.Offsets.TransferCount, word);
    }

    /// <summary>
    /// Replaces the whole sensor set (Physics.setSensors); index = slot = index in <see cref="SensorsUpdated"/>.
    /// Readings start from zero and readbacks in flight are dropped. At most ENGINE.MAX_SENSORS (throws above, as a
    /// cut sensor would be a silently dead trigger).
    /// </summary>
    public void SetSensors(ReadOnlySpan<Sensor> sensors)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (sensors.Length > ENGINE.MAX_SENSORS)
            throw new ArgumentOutOfRangeException(nameof(sensors), $"{sensors.Length} sensors exceed {ENGINE.MAX_SENSORS}.");
        _sensors = sensors.ToArray();
        for (var i = 0; i < _sensors.Length; i++) _sensors[i] = WithRemoved(WithoutReadings(_sensors[i]));
        _sensorRing?.Invalidate();
        // The whole buffer: the slots past the set are none.
        var bytes = new byte[ENGINE.MAX_SENSORS * SensorCodec.Stride];
        for (var i = 0; i < _sensors.Length; i++) SensorCodec.Write(bytes.AsSpan(i * SensorCodec.Stride), _sensors[i]);
        _recorder.Update("sensors", 0, bytes);
    }

    /// <summary>
    /// Changes sensor <paramref name="index"/> of the set (moved, retargeted, turned off) and writes only its slot. The
    /// set stays, so readings in flight still arrive and the GPU refreshes this one's from the next step; a moving
    /// sensor can be updated every tick. Not in Physics.ts (setSensors replaces the whole set there).
    /// </summary>
    public void UpdateSensor(int index, in Sensor sensor)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if ((uint)index >= (uint)_sensors.Length) throw new ArgumentOutOfRangeException(nameof(index));
        if (sensor.Tag != _sensors[index].Tag) throw new ArgumentException("A sensor keeps its kind; use SetSensors.", nameof(sensor));
        var fresh = WithRemoved(WithoutReadings(sensor));
        // The readings the CPU knows stay until the next ones arrive.
        switch (fresh.Tag)
        {
            case SensorTag.RegionSensor:
                (fresh.RegionSensor.State, fresh.RegionSensor.Count, fresh.RegionSensor.Triggered) =
                    (_sensors[index].RegionSensor.State, _sensors[index].RegionSensor.Count, _sensors[index].RegionSensor.Triggered);
                break;
            case SensorTag.BreakSensor:
                (fresh.BreakSensor.State, fresh.BreakSensor.Count, fresh.BreakSensor.Triggered) =
                    (_sensors[index].BreakSensor.State, _sensors[index].BreakSensor.Count, _sensors[index].BreakSensor.Triggered);
                break;
            case SensorTag.AbsorbSensor:
                (fresh.AbsorbSensor.Count, fresh.AbsorbSensor.Counts) = (_sensors[index].AbsorbSensor.Count, _sensors[index].AbsorbSensor.Counts);
                break;
        }
        _sensors[index] = fresh;
        Span<byte> bytes = stackalloc byte[SensorCodec.Stride];
        SensorCodec.Write(bytes, fresh);
        _recorder.Update("sensors", (uint)(index * SensorCodec.Stride), bytes);
    }

    private static Sensor WithoutReadings(Sensor s)
    {
        switch (s.Tag)
        {
            case SensorTag.RegionSensor:
                (s.RegionSensor.State, s.RegionSensor.Count, s.RegionSensor.Triggered) = (0, 0, false);
                break;
            case SensorTag.BreakSensor:
                (s.BreakSensor.State, s.BreakSensor.Count, s.BreakSensor.Triggered) = (0, 0, false);
                break;
            case SensorTag.AbsorbSensor:
                s.AbsorbSensor.Count = 0;
                s.AbsorbSensor.Counts = new uint[ENGINE.MPM_MATERIALS];
                break;
        }
        return s;
    }

    /// <summary>Readings of a sensor copy into the CPU set (Physics.ingestSensors); a set changed meanwhile is skipped.</summary>
    private void IngestSensors(byte[] raw, int count)
    {
        if (count != _sensors.Length) return;
        for (var i = 0; i < count; i++)
        {
            var fresh = SensorCodec.Read(raw.AsSpan(i * SensorCodec.Stride));
            ref var own = ref _sensors[i];
            if (own.Tag == SensorTag.None || fresh.Tag != own.Tag) continue;
            switch (own.Tag)
            {
                case SensorTag.RegionSensor:
                    (own.RegionSensor.State, own.RegionSensor.Count, own.RegionSensor.Triggered) =
                        (fresh.RegionSensor.State, fresh.RegionSensor.Count, fresh.RegionSensor.Triggered);
                    break;
                case SensorTag.BreakSensor:
                    (own.BreakSensor.State, own.BreakSensor.Count, own.BreakSensor.Triggered) =
                        (fresh.BreakSensor.State, fresh.BreakSensor.Count, fresh.BreakSensor.Triggered);
                    break;
                case SensorTag.AbsorbSensor:
                    (own.AbsorbSensor.Count, own.AbsorbSensor.Counts) = (fresh.AbsorbSensor.Count, fresh.AbsorbSensor.Counts);
                    break;
            }
        }
        SensorsUpdated?.Invoke(_sensors.ToArray());
    }

    /// <summary>The AudioSignals header: emission on or off, an empty list (Physics.writeInitialAudioSignals).</summary>
    private void WriteAudioSignals(bool enabled)
    {
        Span<byte> header = stackalloc byte[8];
        BinaryPrimitives.WriteUInt32LittleEndian(header, enabled ? 1u : 0u);
        BinaryPrimitives.WriteUInt32LittleEndian(header[4..], 0);
        // enabled and cursor are the last two words, in that order.
        const int enabledOffset = AudioSignalsCodec.Offsets.Enabled;
        if (AudioSignalsCodec.Offsets.Cursor != enabledOffset + 4) throw new InvalidOperationException("AudioSignals layout changed.");
        _recorder.Update("audioSignals", enabledOffset, header);
        _audioRing?.Invalidate();
        AudioDecoder.Reset();
    }

    /// <summary>The report passes over a cleared object_report (Physics.encodeObjectReport).</summary>
    private void EncodeObjectReport()
    {
        _recorder.Clear("object_report");
        Run("reportObjectAnchors");
        Run("reportObjectParticles");
        Run("reportObjectFinish");
        Run("reportObjectEdges");
        if (FaceCount > 0) Run("reportObjectFaces");
    }

    /// <summary>Copies the object reports and the group contacts of the step into <paramref name="target"/>.</summary>
    private void CopyObjectReport(Rid target)
    {
        _recorder.Copy(_runtime.Buffer("object_report"), 0, target, 0, ObjectReportsCodec.Size);
        _recorder.Copy(_runtime.Buffer("xpbd_acc"), ContactsOffset, target, ObjectReportsCodec.Size, ContactsBytes);
    }

    /// <summary>
    /// The object report of the current state, now (after the recorded work), without waiting for a step; a few frames
    /// later on the render thread (Physics.readObjectReport). For tests and tools; games use <see cref="ObjectReported"/>.
    /// </summary>
    public void ReadObjectReport(Action<ObjectReportSnapshot> receive)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (!_objectReportStaging.IsValid)
            _objectReportStaging = _runtime.CreateStorageBuffer(ObjectReportSnapshot.Size, "object report readback");
        EncodeObjectReport();
        CopyObjectReport(_objectReportStaging);
        _recorder.Flush();
        var frame = (long)_frameCount;
        CommandRecorder.Check(_runtime.ReadAsync(_objectReportStaging, 0, ObjectReportSnapshot.Size,
            raw => receive(new ObjectReportSnapshot(frame, raw))), "queue object report readback");
    }

    /// <summary>The colliders the world started with (Simulation.colliders), as they are now.</summary>
    public ReadOnlySpan<Collider> Colliders => _simulation.Colliders.AsSpan(0, (int)_simulation.ColliderCount);

    /// <summary>
    /// Moves collider <paramref name="slot"/> to <paramref name="pos"/> and <paramref name="rotation"/> during the next
    /// step. Every substep places it a substep further along the way, so it pushes bodies as smoothly as it moves, and
    /// its velocity (Collider.vel, angVel while turning) lets friction carry what lies on it. A collider not moved
    /// in a step stands still again (velocity 0). Not in Physics.ts: a TS game does the same in onSubstep.
    /// </summary>
    public void MoveCollider(int slot, Vector2 pos, float rotation)
    {
        if ((uint)slot >= _simulation.ColliderCount) throw new ArgumentOutOfRangeException(nameof(slot));
        _colliderTargets[slot] = (pos, rotation);
    }

    /// <summary>
    /// Replaces collider <paramref name="slot"/> from the next step on: shape, size, enabled, one-way, pass flags,
    /// group, friction, surface speed. Position, rotation and velocities stay (<see cref="MoveCollider"/> moves it).
    /// Physics.ts: setColliders with the whole list.
    /// </summary>
    public void UpdateCollider(int slot, Collider collider)
    {
        if ((uint)slot >= _simulation.ColliderCount) throw new ArgumentOutOfRangeException(nameof(slot));
        ref var c = ref _simulation.Colliders[slot];
        c = collider with { Pos = c.Pos, Rotation = c.Rotation, Vel = c.Vel, AngVel = c.AngVel };
        _simulationDirty = true;
    }

    /// <summary>One frame of <paramref name="dt"/> seconds in params.substeps substeps. Physics.step without pause.</summary>
    public void Step(float dt)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ref var p = ref _simulation.Params;
        var substeps = (int)Math.Max(1u, p.Substeps);
        var subDt = dt / substeps;
        RemoveOrphans();
        SpawnPendingDebris();
        PlanColliderMoves(dt);
        UploadStepInputs(subDt);
        PrepareStepBuffers();
        var split = EncodeSimulation(substeps, subDt);
        _lastSubDt = subDt;
        var takes = EncodeReadbacks();
        _recorder.Flush();
        foreach (var take in takes) take();
        if (split) SyncSplitAllocator();
        if (FaceCount > 0 && _frameCount % 15 == 0) ScanOrphans();
    }

    /// <summary>The step's collider moves: targets and velocities into Simulation, the way from each start into
    /// <see cref="_colliderPath"/>. Colliders that moved before and not now stop.</summary>
    private void PlanColliderMoves(float dt)
    {
        _colliderPath.Clear();
        foreach (var slot in _movingColliders.Where(s => !_colliderTargets.ContainsKey(s)).ToArray())
        {
            _simulation.Colliders[slot].Vel = Vector2.Zero;
            _simulation.Colliders[slot].AngVel = 0;
            _movingColliders.Remove(slot);
            _simulationDirty = true;
        }
        foreach (var (slot, target) in _colliderTargets)
        {
            ref var c = ref _simulation.Colliders[slot];
            var (from, fromRotation) = (c.Pos, c.Rotation);
            // The short way round: an animation from 350° to 10° turns 20°, not 340°.
            var turn = MathF.IEEERemainder(target.Rotation - fromRotation, MathF.Tau);
            c.Vel = dt > 0 ? (target.Pos - from) / dt : Vector2.Zero;
            c.AngVel = dt > 0 ? turn / dt : 0;
            c.Pos = target.Pos;
            c.Rotation = fromRotation + turn;
            _simulationDirty = true;
            if (c.Vel == Vector2.Zero && turn == 0)
            {
                _movingColliders.Remove(slot);
                continue;
            }
            _movingColliders.Add(slot);
            _colliderPath.Add((slot, from, fromRotation, c));
        }
        _colliderTargets.Clear();
    }

    /// <summary>Places the moving colliders a fraction (s + 1) / substeps along their way, before substep s.</summary>
    private void PlaceMovingColliders(int substep, int substeps)
    {
        var t = (substep + 1f) / substeps;
        foreach (var (slot, from, fromRotation, to) in _colliderPath)
        {
            var c = to;
            c.Pos = Vector2.Lerp(from, to.Pos, t);
            c.Rotation = fromRotation + (to.Rotation - fromRotation) * t;
            ColliderCodec.Write(_colliderBytes, c);
            // pos, vel, rotation and angVel are adjacent: one write.
            const int first = ColliderCodec.Offsets.Pos, last = ColliderCodec.Offsets.AngVel + 4;
            _recorder.Update("simulation", (uint)(SimulationCodec.Offsets.Colliders + slot * ColliderCodec.Stride + first),
                _colliderBytes.AsSpan(first, last - first));
        }
    }

    /// <summary>Mesh topology (edges, face neighbours, boundaries) rebuilt after spawns and vertex splits.</summary>
    private void PrepareStepBuffers()
    {
        if (!_meshTopologyDirty || !Fracture) return;
        _recorder.Clear("mesh_topology");
        Run("buildMeshTopology");
        Run("attachMeshTopologyConstraints");
        Run("updateMeshBoundaries");
        _faceComponentPhase = 0;
        _meshTopologyDirty = false;
    }

    /// <summary>
    /// Face components by union-find spread over frames; every 16th frame the vertices shared by different components
    /// split, so the body falls apart along dead faces. True when a split was recorded.
    /// </summary>
    private bool EncodeFracture()
    {
        if (!_hasBreakableMeshConstraints || FaceCount == 0 || !Fracture) return false;
        var split = false;
        if (_faceComponentPhase == 0) Run("initFaceComponents");
        Run("unionFaceComponents");
        Run("compressFaceComponents");
        if (_faceComponentPhase == 15)
        {
            // Breaks from the end of the step (a cut in OnSubstep after the last markDeadFaces) into the face memory
            // (MeshFace.brokenEdges), before the split detaches shared-edge constraints from one side.
            Run("markDeadFaces");
            Run("initVertexSplit");
            Run("findPrimaryFaceComponents");
            Run("claimVertexSplits");
            Run("planVertexSplit");
            Run("rewriteSplitConstraints");
            Run("applyVertexSplit");
            _meshTopologyDirty = true;
            split = true;
            _splitSeq++;
        }
        _faceComponentPhase = (_faceComponentPhase + 1) % 16;
        return split;
    }

    /// <summary>
    /// The end-of-step reports and event lists into ring slots (Physics.encodeReadbacks), in its order: object
    /// reports with the group contacts, sensors, audio, broken constraints, burnt fuel and dried brine
    /// (Spatials.burns), dead faces. Event lists are cleared after their copy; without a free slot a list keeps
    /// collecting into the next copy. Returns the readback requests, to make after the flush.
    /// </summary>
    private List<Action> EncodeReadbacks()
    {
        var takes = new List<Action>();
        void Take(ReadbackRing ring, ReadbackRing.Slot slot, Action<byte[]> ingest, uint? size = null) =>
            takes.Add(() => ring.Take(_recorder, slot, raw =>
            {
                if (raw != null && !_disposed) ingest(raw);
            }, size));

        // The report from the final positions of the step; the contacts collected over the whole step.
        if (ObjectReported != null && (_objectRing ??= new ReadbackRing(_runtime, "object reports", ObjectReportSnapshot.Size, 3))
            .Acquire() is { } objects)
        {
            EncodeObjectReport();
            CopyObjectReport(objects.Buffer);
            var frame = (long)_frameCount;
            Take(_objectRing, objects, raw =>
            {
                // Callbacks come in order, but an older report never replaces a newer one.
                if (ObjectReport != null && frame <= ObjectReport.Frame) return;
                ObjectReport = new ObjectReportSnapshot(frame, raw);
                ObjectReported?.Invoke(ObjectReport);
            });
        }

        // Continuous lightweight position mirror for gameplay raycasts/contacts.
        if (ParticlesMirrored != null && ParticleCount > 0 &&
            (_mirrorRing ??= new ReadbackRing(_runtime, "particle mirror", (uint)(ENGINE.MAX_PARTICLES * ParticleCodec.Stride), 3))
            .Acquire() is { } mirror)
        {
            var count = ParticleCount;
            var size = (uint)(count * ParticleCodec.Stride);
            _recorder.Copy(_runtime.Buffer("particles"), 0, mirror.Buffer, 0, size);
            var frame = (long)_frameCount;
            Take(_mirrorRing, mirror, raw =>
            {
                if (frame <= _lastMirrorFrame) return;
                _lastMirrorFrame = frame;
                var pos = new Vector2[count];
                var prev = new Vector2[count];
                var span = raw.AsSpan();
                for (var i = 0; i < count; i++)
                {
                    var o = i * ParticleCodec.Stride;
                    pos[i] = new Vector2(
                        BinaryPrimitives.ReadSingleLittleEndian(span[o..]),
                        BinaryPrimitives.ReadSingleLittleEndian(span[(o + 4)..]));
                    prev[i] = new Vector2(
                        BinaryPrimitives.ReadSingleLittleEndian(span[(o + 8)..]),
                        BinaryPrimitives.ReadSingleLittleEndian(span[(o + 12)..]));
                }
                ParticlesMirrored?.Invoke(new ParticleMirrorSnapshot(frame, count, pos, prev));
            }, size);
        }

        // Sensors count after the whole step; read every third step, like audio.
        var sensorCount = _sensors.Length;
        if (sensorCount > 0)
        {
            Run("processSensors");
            if (_frameCount % 3 == 0 &&
                (_sensorRing ??= new ReadbackRing(_runtime, "sensors", (uint)(ENGINE.MAX_SENSORS * SensorCodec.Stride), 2))
                .Acquire() is { } sensors)
            {
                var size = (uint)(sensorCount * SensorCodec.Stride);
                _recorder.Copy(_runtime.Buffer("sensors"), 0, sensors.Buffer, 0, size);
                Take(_sensorRing, sensors, raw => IngestSensors(raw, sensorCount), size);
            }
        }

        if (_audioImpacts != null && _frameCount % 3 == 0 &&
            (_audioRing ??= new ReadbackRing(_runtime, "audio", AudioSignalsCodec.Size, 3)).Acquire() is { } audio)
        {
            _recorder.Copy(_runtime.Buffer("audioSignals"), 0, audio.Buffer, 0, AudioSignalsCodec.Size);
            // The cursor only: the next steps fill the list from slot 0 again.
            _recorder.Clear("audioSignals", AudioSignalsCodec.Offsets.Cursor, 4);
            var frame = (long)_frameCount;
            Take(_audioRing, audio, raw =>
            {
                var impacts = AudioDecoder.Decode(raw, frame);
                if (impacts.Length > 0) _audioImpacts?.Invoke(impacts);
            });
        }

        if (ConstraintsBroken != null &&
            (_breakRing ??= new ReadbackRing(_runtime, "constraint breaks", ConstraintBreaksCodec.Size, 4)).Acquire() is { } breaks)
        {
            _recorder.Copy(_runtime.Buffer("constraintBreaks"), 0, breaks.Buffer, 0, ConstraintBreaksCodec.Size);
            _recorder.Clear("constraintBreaks", 0, ConstraintBreaksCodec.Size);
            takes.Add(() => _breakRing.Take(_recorder, breaks, raw =>
            {
                if (raw != null) ConstraintsBroken?.Invoke(DecodeBreaks(raw));
            }));
        }

        // One ring carries both: brine leaving more than one salt grain needs it without combustion events too.
        if ((CombustionEvents != null || _simulation.Params.MpmBrineGrains > 1) &&
            (_burnRing ??= new ReadbackRing(_runtime, "burns", MpmBurnsCodec.Size, 3)).Acquire() is { } burns)
        {
            _recorder.Copy(_runtime.Buffer("spatials"), SpatialsCodec.Offsets.Burns, burns.Buffer, 0, MpmBurnsCodec.Size);
            _recorder.Clear("spatials", SpatialsCodec.Offsets.Burns, MpmBurnsCodec.Size);
            Take(_burnRing, burns, IngestBurns);
        }

        if (_hasBreakableMeshConstraints && Fracture)
        {
            ReadbackRing.Slot? faces = null;
            if (FractureGrains)
            {
                _faceRing ??= new ReadbackRing(_runtime, "face deaths", FaceDeathsCodec.Size, 3);
                faces = _faceRing.Acquire();
                if (faces != null)
                {
                    _recorder.Copy(_runtime.Buffer("faceDeaths"), 0, faces.Buffer, 0, FaceDeathsCodec.Size);
                    Take(_faceRing, faces, IngestFaceDeaths);
                }
            }
            // Without grains the ring is only cleared: turned on later, it does not spill old faces.
            if (faces != null || !FractureGrains) _recorder.Clear("faceDeaths");
        }
        return takes;
    }

    private void IngestBurns(byte[] raw)
    {
        var (events, brine, overflow) = Debris.DecodeBurns(raw);
        CombustionOverflow += overflow;
        if (brine.Count > 0)
        {
            var grains = new List<MpmParticle>();
            Debris.BrineGrains(grains, brine, _simulation, _random);
            if (grains.Count > 0) _pendingDebris.Add(grains);
        }
        if (events.Count > 0) CombustionEvents?.Invoke(events.ToArray());
    }

    private void IngestFaceDeaths(byte[] raw)
    {
        var (faces, overflow) = Debris.DecodeFaceDeaths(raw);
        FaceDeathOverflow += overflow;
        if (faces.Count == 0) return;
        // The mesh may fall into pieces: the next orphan scans split them into their own collision groups.
        _fragmentChecks = 3;
        foreach (var face in faces)
            if (face.Group > 0) _fragmentCandidates.Add((int)face.Group);
        var spacing = GrainSpacing > 0 ? GrainSpacing : MpmCellSize / 3;
        var grains = new List<MpmParticle>();
        foreach (var face in faces)
            Debris.FaceGrains(grains, face, _simulation, spacing, FractureGrainFill, _lastSubDt, FractureMaterials, _random);
        if (grains.Count > 0) _pendingDebris.Add(grains);
    }

    /// <summary>
    /// Debris from readbacks, spawned at the start of the next step. Not in the readback callback: Godot delivers it as
    /// a frame begins, and a buffer update made there never reaches the GPU. A batch goes only into free room: it never
    /// overwrites live particles, as a spawn on a full buffer would; one that does not fit is dropped (as Physics.ts).
    /// </summary>
    private void SpawnPendingDebris()
    {
        foreach (var grains in _pendingDebris)
            if (MpmParticleCount - _mpmFreeSlots.Count + grains.Count <= ENGINE.MPM_MAX_PARTICLES)
                SpawnMpm(CollectionsMarshal.AsSpan(grains));
        _pendingDebris.Clear();
    }

    private int[] DecodeBreaks(byte[] raw)
    {
        var count = Math.Min(BinaryPrimitives.ReadUInt32LittleEndian(raw.AsSpan(ConstraintBreaksCodec.Offsets.Cursor)),
            (uint)ConstraintBreaksCodec.Lengths.Ids);
        var ids = new int[count];
        for (var k = 0; k < ids.Length; k++)
        {
            ids[k] = (int)BinaryPrimitives.ReadUInt32LittleEndian(raw.AsSpan(ConstraintBreaksCodec.Offsets.Ids + k * sizeof(uint)));
            if ((uint)ids[k] < (uint)_constraints.Count) _constraints[ids[k]] = WithBroken(_constraints[ids[k]]);
        }
        return ids;
    }

    private static Constraint WithBroken(Constraint c)
    {
        switch (c.Tag)
        {
            case ConstraintTag.DistanceConstraint: c.DistanceConstraint.Broken = true; break;
            case ConstraintTag.BendingConstraint: c.BendingConstraint.Broken = true; break;
            case ConstraintTag.AreaConstraint: c.AreaConstraint.Broken = true; break;
            case ConstraintTag.AngleConstraint: c.AngleConstraint.Broken = true; break;
            case ConstraintTag.AnchorConstraint: c.AnchorConstraint.Broken = true; break;
        }
        return c;
    }

    /// <summary>
    /// After a vertex split the GPU allocated particles (and may have rewritten constraints): the CPU counts follow the
    /// allocator. Counts only grow within a layout epoch, so a readback older than a spawn is not truer: take the max.
    /// </summary>
    private void SyncSplitAllocator()
    {
        var epoch = _layoutEpoch;
        var seq = _splitSeq;
        if (SynchronousSplitReadback)
        {
            ApplyAllocator(_runtime.Device.BufferGetData(_runtime.Buffer("xpbd_alloc"), 0, XpbdAllocatorCodec.Size), epoch);
            _splitSeqKnown = Math.Max(_splitSeqKnown, seq);
            return;
        }
        if (_allocatorReadbackPending) return;
        _allocatorReadbackPending = true;
        var error = _runtime.ReadAsync(_runtime.Buffer("xpbd_alloc"), 0, XpbdAllocatorCodec.Size, raw =>
        {
            _allocatorReadbackPending = false;
            if (_disposed) return;
            ApplyAllocator(raw, epoch);
            _splitSeqKnown = Math.Max(_splitSeqKnown, seq);
            // A split scheduled while this was in flight is not in it: read again.
            if (_splitSeqKnown < _splitSeq) SyncSplitAllocator();
        });
        if (error != Error.Ok)
        {
            _allocatorReadbackPending = false;
            throw new InvalidOperationException($"Could not request the allocator readback: {error}.");
        }
    }

    private void ApplyAllocator(byte[] raw, int epoch)
    {
        if (epoch != _layoutEpoch) return;
        var alloc = XpbdAllocatorCodec.Read(raw);
        ParticleCount = (int)Math.Min(Math.Max((uint)ParticleCount, alloc.ParticleCount), ENGINE.MAX_PARTICLES);
        ConstraintCount = (int)Math.Min(Math.Max((uint)ConstraintCount, alloc.ConstraintCount), ENGINE.MAX_CONSTRAINTS);
        FaceCount = (int)Math.Min(Math.Max((uint)FaceCount, alloc.FaceCount), ENGINE.MAX_CONSTRAINTS);
        // The CPU lists stay indexed like the GPU: split-off particles are unknown here (mass 0: not dynamic, as a
        // missing entry in Physics.ts), so a later spawn appends at the GPU offset.
        while (_particles.Count < ParticleCount) _particles.Add(default);
        while (_constraints.Count < ConstraintCount) _constraints.Add(Constraint.FromNone());
        _simulation.XpbdParticles = (uint)ParticleCount;
        _simulationDirty = true;
    }

    private void UploadStepInputs(float subDt)
    {
        ref var p = ref _simulation.Params;
        if (p.Dt != subDt)
        {
            p.Dt = subDt;
            _simulationDirty = true;
        }
        // Grains from transitions in the shaders (brine → salt) are as large as grains from broken solids.
        var grain = GrainSpacing > 0 ? GrainSpacing : MpmCellSize / 3;
        if (p.MpmGrainSpacing != grain)
        {
            p.MpmGrainSpacing = grain;
            _simulationDirty = true;
        }
        if (SyncCollisionGrid()) _simulationDirty = true;
        SyncFocus();
        if (!_simulationDirty) return;
        SimulationCodec.Write(_simulationBytes, _simulation);
        _recorder.Update("simulation", 0, _simulationBytes);
        _simulationDirty = false;
    }

    private bool SyncCollisionGrid()
    {
        ref var p = ref _simulation.Params;
        var grid = CollisionGrid.For(p.WorldBounds, p.CollisionGridCellSize);
        _collisionGridCells = grid.Cells;
        if (p.CollisionGridCellSize == grid.CellSize && p.CollisionGridOrigin == grid.Origin &&
            p.CollisionGridWidth == grid.Width && p.CollisionGridHeight == grid.Height) return false;
        p.CollisionGridCellSize = grid.CellSize;
        p.CollisionGridOrigin = grid.Origin;
        p.CollisionGridWidth = (uint)grid.Width;
        p.CollisionGridHeight = (uint)grid.Height;
        return true;
    }

    private void SyncFocus()
    {
        var focus = Focus;
        var on = focus is { ObjectId: > 0, TimeScale: < 1 };
        _activeFocus = on ? (focus!.Value.ObjectId, Math.Max(0, focus.Value.TimeScale)) : null;
        if (!on) _focusWorldAcc = 0;
        ref var p = ref _simulation.Params;
        var id = on ? (uint)_activeFocus!.Value.ObjectId : 0u;
        var scale = on ? _activeFocus!.Value.TimeScale : 1f;
        if (p.FocusObjectId == id && p.FocusTimeScale == scale) return;
        p.FocusObjectId = id;
        p.FocusTimeScale = scale;
        _simulationDirty = true;
    }

    /// <summary>The substeps, then fracture; true when a vertex split was recorded.</summary>
    private bool EncodeSimulation(int substeps, float subDt)
    {
        _frameCount++;
        UploadStatesAndParams(subDt);
        // The group contact report covers the whole step (all substeps), so it is cleared once, here.
        _recorder.Clear(_runtime.Buffer("xpbd_acc"), ContactsOffset, ContactsBytes);
        // Spin zones (wheel motors) need each object's centre of mass: the pass runs only when one is on.
        var spinZones = _simulation.Forces.Any(f => f.Tag == GameObjectTag.Force && f.Force.Enabled &&
            f.Force.AffectXpbd && f.Force.Field == ForceField.Spin);
        var simulationBuffer = _runtime.Buffer("simulation");

        for (var s = 0; s < substeps; s++)
        {
            // Focus: the world takes a substep every 1/timeScale substeps of the object; in the others only the
            // object moves and the rest stands still with inverse mass 0 (no heat, no fracture).
            var world = true;
            if (_activeFocus is { } focus)
            {
                _focusWorldAcc += focus.TimeScale;
                world = _focusWorldAcc >= 1 - 1e-6f;
                if (world) _focusWorldAcc -= 1;
            }
            if (!world) _recorder.Copy(_focusOn, 0, simulationBuffer, FocusFrozenOffset, 4);

            // Clear the substep accumulators before buildConstraintGrid writes dynamicCells and before
            // applyZonesXpbd adds forces that integrate reads (and zeroes).
            _recorder.Clear(_runtime.Buffer("xpbd_acc"), 0, (uint)AccPersistentOffset);
            if (s == 0) UploadForces();
            PlaceMovingColliders(s, substeps);
            EncodeConstraintGrid();
            if (world) EncodeMpmStep();
            EncodeIntegration(spinZones, world);
            var fracture = world && Fracture;
            EncodeConstraints(fracture);
            EncodeCollisions();
            // After collisions: a breakable body's constraint crossed by another boundary breaks.
            if (fracture && TearOnCrossing && _hasBreakableMeshConstraints) Run("tearCrossedConstraints");
            if (!world) _recorder.Copy(_focusOff, 0, simulationBuffer, FocusFrozenOffset, 4);
            OnSubstep?.Invoke(_recorder, new SubstepInfo(s, substeps, world, subDt));
        }
        return EncodeFracture();
    }

    private void EncodeConstraintGrid()
    {
        if (ConstraintCount == 0)
        {
            if (_constraintGridDirty)
            {
                Run("clearConstraintGrid");
                _constraintGridDirty = false;
            }
            return;
        }
        // The MPM↔XPBD collision and resolvePenetrations scan the spatial constraint grid. It is rebuilt every
        // substep, because the previous one moved the constraints.
        Run("clearConstraintGrid");
        Run("buildConstraintGrid");
        var sort = _runtime.Buffer("spatial_sort");
        _constraintSort.Sort(_recorder, sort, 0, sort, SortValuesOffset, ConstraintCount, KeyBitsFor(_collisionGridCells));
        Run("finalizeConstraintGrid");
        _constraintGridDirty = true;
    }

    /// <summary>
    /// One MPM substep: particles sorted by grid cell, P2G, grid solve, G2P, declumping, MPM↔XPBD collisions (their
    /// reaction goes into xpbd_acc.forces, which integrate reads next), pumps and zones. No air field yet.
    /// </summary>
    private void EncodeMpmStep()
    {
        if (MpmParticleCount == 0 && _simulation.TransferCount == 0)
        {
            // Once MPM stops, the grid is zeroed once.
            if (_mpmGridDirty) _recorder.Clear("mpm_grid");
            _mpmGridDirty = false;
            return;
        }
        Run("buildMpmSortKeys");
        _mpmSort ??= new RadixSort(_runtime, ENGINE.MPM_MAX_PARTICLES, "MPM sort");
        var sort = _runtime.Buffer("spatial_sort");
        _mpmSort.Sort(_recorder, sort, 0, sort, SortValuesOffset, MpmParticleCount, KeyBitsFor(_mpmGridRes * _mpmGridRes));
        // Cell ranges after the keys and values: MPM_GRID_SIZE + 1 starts and the particle order.
        _recorder.Clear(sort, 2 * SortValuesOffset, (ENGINE.MPM_GRID_SIZE + ENGINE.MPM_MAX_PARTICLES + 1) * sizeof(uint));
        var tiles = _runtime.Buffer("mpm_grid_tiles");
        _recorder.Clear(tiles, 0, MpmGridTilesCodec.Offsets.Tiles);
        _recorder.Update(tiles, 0, System.Runtime.InteropServices.MemoryMarshal.AsBytes<uint>(stackalloc uint[] { 0, 1, 1 }));
        Run("finalizeMpmSortRanges");
        // Only the used part of the grid (the resolution follows MpmCellSize; the buffer holds 512²).
        _recorder.Clear(_runtime.Buffer("mpm_grid"), 0, (uint)(MpmGridNodeCodec.Stride * _mpmGridRes * _mpmGridRes));
        Run("mpmP2g");
        _recorder.DispatchIndirect(_runtime.Program("mpmGridSolve"), tiles);
        Run("mpmG2p");
        Run("mpmReactions");
        if (_simulation.Params.MpmDeclumpSpacing > 0) Run("mpmDeclump");
        Run("solveMpmXpbdCollisions");
        // Pumps: budget, a blocked outlet (the grid after this substep's P2G) and the inlet cell map.
        if (_simulation.TransferCount > 0) Run("prepareTransfers");
        Run("applyZonesMpm");
        _mpmGridDirty = true;
    }

    private void EncodeIntegration(bool spinZones, bool world)
    {
        if (ParticleCount == 0) return;
        // Centre of mass and velocity of bodies under a spin field (applyZonesXpbd reads them this substep).
        if (spinZones) Run("accumulateGroupMotion");
        // applyZonesXpbd before integrate: it adds forces to xpbd_acc, which integrate reads and zeroes.
        Run("applyZonesXpbd");
        // All live constraints spread heat into the accumulator integrate applies at once.
        if (world && ConstraintCount > 0) Run("solveXpbdHeatConduction");
        Run("integrate");
    }

    private void ClearConstraintDeltas() =>
        _recorder.Clear(_runtime.Buffer("xpbd_acc"), XpbdAccumulatorsCodec.Offsets.Deltas,
            XpbdAccumulatorsCodec.Lengths.Deltas * AtomicVec2iCodec.Stride);

    private void EncodeConstraints(bool fracture)
    {
        if (ParticleCount == 0 || ConstraintCount == 0) return;
        // Vertex degree into xpbd_acc.deltas before solving; countConstraintRefs also resets λ every substep.
        ClearConstraintDeltas();
        if (fracture) Run("clearStructuralDegree");
        Run("countConstraintRefs");
        if (fracture)
        {
            // Structural degree snapshot (orphan scan) and dangling constraints (degree ≤ 1) cut off.
            Run("snapshotStructuralDegree");
            Run("peelDanglingMeshConstraints");
        }
        var solve = _runtime.Program("solveConstraints");
        var apply = _runtime.Program("applyJacobi");
        var particles = apply.WorkgroupsFor(ParticleCount);
        var iterations = (int)_simulation.Params.ConstraintIterations;
        var states = JacobiIterations;
        for (var it = 0; it < iterations; it++)
        {
            var k = Math.Min(it, states - 1);
            if (_mainConstraintCount > 0)
            {
                _recorder.Dispatch(solve, solve.WorkgroupsFor(_mainConstraintCount), _iterationStates[k]);
                _recorder.Dispatch(apply, particles, _iterationStates[k]);
            }
            if (_anchorConstraintCount > 0)
            {
                _recorder.Dispatch(solve, solve.WorkgroupsFor(_anchorConstraintCount), _anchorStates[k]);
                _recorder.Dispatch(apply, particles, _anchorStates[k]);
            }
        }
        if (_hasBreakableMeshConstraints && fracture)
        {
            // A face dies when its edges broke; the boundary moves onto the edges it exposed.
            Run("markDeadFaces");
            Run("updateMeshBoundaries");
        }
    }

    private void EncodeCollisions()
    {
        if (ParticleCount == 0)
        {
            if (_collisionGridDirty)
            {
                Run("clearGrid");
                _collisionGridDirty = false;
            }
            return;
        }
        var particles = _runtime.Buffer("particles");
        var sort = _runtime.Buffer("spatial_sort");
        for (var it = 0; it < _simulation.Params.CollisionIterations; it++)
        {
            if (ConstraintCount > 0)
            {
                _recorder.Copy(particles, 0, _runtime.Buffer("particles_snap"), 0,
                    (uint)(Math.Max(1, ParticleCount) * ParticleCodec.Stride));
                ClearConstraintDeltas();
                // Only the particle grid: the edge grid from the start of the substep stays for resolvePenetrations.
                Run("clearGrid");
                Run("buildGridSnap");
                if (GridStrategy == XpbdGridStrategy.Radix)
                {
                    _particleSort ??= new RadixSort(_runtime, ENGINE.MAX_PARTICLES, "particle grid sort");
                    _particleSort.Sort(_recorder, sort, 0, sort, SortValuesOffset, ParticleCount, KeyBitsFor(_collisionGridCells));
                    Run("finalizeGridSnapRadix");
                }
                else
                {
                    Run("scanGridSnap");
                    Run("scatterGridSnap");
                }
                _collisionGridDirty = true;
                // Once per substep: the edge scan per particle is expensive, and the exit mask and exit speed limit
                // hold for the whole substep anyway (later iterations read the mask).
                if (it == 0)
                {
                    Run("accumulateGroupCentroids");
                    Run("resolvePenetrations");
                }
                Run("solveMeshCollisions");
                Run("applyMeshDeltas");
            }
            if (_simulation.ColliderCount > 0) Run("solveColliders");
        }
    }

    /// <summary>Jacobi iterations per substep, one state buffer each; at least one (buffer 0 also serves other passes).</summary>
    private int JacobiIterations => (int)Math.Max(1, Math.Min(_simulation.Params.ConstraintIterations, ENGINE.MAX_SOLVER_ITERATIONS));

    private void UploadStatesAndParams(float subDt)
    {
        ref readonly var p = ref _simulation.Params;
        var (res, dx, origin) = MpmDomain();
        _mpmGridRes = res;
        var maxZoneTear = 0f;
        foreach (var f in _simulation.Forces)
            if (f.Tag == GameObjectTag.Force && f.Force.Enabled && f.Force.AffectXpbd && f.Force.Tear > maxZoneTear)
                maxZoneTear = f.Force.Tear;
        var state = new SimulationState
        {
            Dt = subDt,
            WorldBounds = p.WorldBounds,
            DomainOffset = origin,
            MpmDx = dx,
            MpmInvDx = 1 / dx,
            MpmGridRes = (uint)res,
            MpmGridCellSize = dx,
            MpmParticleCount = (uint)MpmParticleCount,
            CollectSpatialStats = 0,
            Tick = _frameCount,
            MaxZoneTear = maxZoneTear,
        };
        if (_constraintOrderDirty)
        {
            _constraintOrderDirty = false;
            UploadConstraintOrder();
        }
        // State k is iteration k of the substep (phase = k, for the Chebyshev ω); constraint_order is split
        // into [dynamic constraints without anchors, anchors].
        for (var k = 0; k < JacobiIterations; k++)
        {
            state.Phase = (uint)k;
            state.ConstraintOffset = 0;
            state.ConstraintCount = (uint)_mainConstraintCount;
            SimulationStateCodec.Write(_stateBytes, state);
            _recorder.Update(_iterationStateBuffers[k], 0, _stateBytes);
            state.Phase = (uint)k | JacobiAnchorPass;
            state.ConstraintOffset = (uint)_mainConstraintCount;
            state.ConstraintCount = (uint)_anchorConstraintCount;
            SimulationStateCodec.Write(_stateBytes, state);
            _recorder.Update(_anchorStateBuffers[k], 0, _stateBytes);
        }
    }

    /// <summary>MPM grid resolution, cell size and origin for the world bounds (Physics.mpmDomain).</summary>
    private (int Res, float Dx, System.Numerics.Vector2 Origin) MpmDomain()
    {
        var wb = _simulation.Params.WorldBounds;
        double dx = MpmCellSize;
        var res = (int)Math.Min(ENGINE.MPM_GRID_RES, Math.Ceiling(ENGINE.MPM_DOMAIN / dx - 1e-6));
        var domain = res * dx;
        var pad = 4 * dx;
        double Axis(double lo, double hi) => hi - lo + 2 * pad <= domain ? lo - pad : (lo + hi - domain) / 2;
        return (res, (float)dx, new System.Numerics.Vector2((float)Axis(wb.X, wb.Z), (float)Axis(wb.Y, wb.W)));
    }

    /// <summary>
    /// Compact constraint_order: [ordinary dynamic constraints, anchors]. Skips purely static constraints (terrain
    /// edges); the solver would return from them at once.
    /// </summary>
    private void UploadConstraintOrder()
    {
        var order = new byte[Math.Max(1, ConstraintCount) * sizeof(uint)];
        var main = 0;
        var anchors = 0;
        var constraints = CollectionsMarshal.AsSpan(_constraints);
        for (var i = 0; i < ConstraintCount; i++)
        {
            ref readonly var c = ref constraints[i];
            if (c.Tag == ConstraintTag.None || !IsDynamic(c)) continue;
            if (c.Tag == ConstraintTag.AnchorConstraint) anchors++;
            else BinaryPrimitives.WriteUInt32LittleEndian(order.AsSpan(main++ * sizeof(uint)), (uint)i);
        }
        var cursor = main;
        for (var i = 0; i < ConstraintCount && anchors > 0; i++)
        {
            ref readonly var c = ref constraints[i];
            if (c.Tag == ConstraintTag.AnchorConstraint && IsDynamic(c))
                BinaryPrimitives.WriteUInt32LittleEndian(order.AsSpan(cursor++ * sizeof(uint)), (uint)i);
        }
        _mainConstraintCount = main;
        _anchorConstraintCount = anchors;
        if (main + anchors > 0) _recorder.Update("constraint_order", 0, order.AsSpan(0, (main + anchors) * sizeof(uint)));
    }

    /// <summary>Whether the constraint has at least one movable particle.</summary>
    private bool IsDynamic(in Constraint c)
    {
        bool Movable(uint index) => index < _particles.Count && _particles[(int)index] is { IsStatic: false, Mass: > 0 };
        return c.Tag switch
        {
            ConstraintTag.DistanceConstraint => Movable(c.DistanceConstraint.IdxA) || Movable(c.DistanceConstraint.IdxB),
            ConstraintTag.BendingConstraint => Movable(c.BendingConstraint.IdxA) || Movable(c.BendingConstraint.IdxB) ||
                Movable(c.BendingConstraint.IdxC),
            ConstraintTag.AreaConstraint => Movable(c.AreaConstraint.IdxA) || Movable(c.AreaConstraint.IdxB) ||
                Movable(c.AreaConstraint.IdxC),
            ConstraintTag.AngleConstraint => Movable(c.AngleConstraint.IdxA) || Movable(c.AngleConstraint.IdxB) ||
                Movable(c.AngleConstraint.IdxC),
            ConstraintTag.AnchorConstraint => Movable(c.AnchorConstraint.IdxA),
            _ => false,
        };
    }

    /// <summary>Dispatch with the workgroup count of Physics.dispatchWorkgroupsFor.</summary>
    private void Run(string entry)
    {
        var program = _runtime.Program(entry);
        _recorder.Dispatch(program, Workgroups(program), _iterationStates[0]);
    }

    private uint Workgroups(GpuProgram program) => program.Name switch
    {
        "countConstraintRefs" or "solveConstraints" or "solveXpbdHeatConduction" or "solveMeshCollisions" or
            "buildConstraintGrid" or "finalizeConstraintGrid" => program.WorkgroupsFor(ConstraintCount),
        "integrate" or "applyZonesXpbd" or "buildGridSnap" or "scatterGridSnap" or "finalizeGridSnapRadix" or
            "clearMeshDeltas" or "applyMeshDeltas" or "applyJacobi" or "resolvePenetrations" or
            "accumulateGroupCentroids" or "accumulateGroupMotion" or "solveColliders" =>
            program.WorkgroupsFor(ParticleCount),
        "buildMeshTopology" or "markDeadFaces" or "initFaceComponents" or "compressFaceComponents" or
            "findPrimaryFaceComponents" or "claimVertexSplits" or "planVertexSplit" or "applyVertexSplit" =>
            program.WorkgroupsFor(FaceCount),
        "attachMeshTopologyConstraints" or "rewriteSplitConstraints" or "peelDanglingMeshConstraints" or
            "tearCrossedConstraints" => program.WorkgroupsFor(ConstraintCount),
        "updateMeshBoundaries" or "unionFaceComponents" =>
            program.WorkgroupsFor(Math.Min(ENGINE.TOPOLOGY_EDGE_SLOTS, FaceCount * 3)),
        "initVertexSplit" => program.WorkgroupsFor(ENGINE.TOPOLOGY_EDGE_SLOTS),
        "clearStructuralDegree" or "snapshotStructuralDegree" => program.WorkgroupsFor(ParticleCount),
        // Only the used part of the collision grid (nobody reads the rest of the capacity).
        "clearGrid" or "clearConstraintGrid" => program.WorkgroupsFor(_collisionGridCells),
        "buildMpmSortKeys" or "finalizeMpmSortRanges" or "mpmP2g" or "mpmG2p" or "mpmReactions" or "mpmDeclump" or "mpmBallistic" or
            "solveMpmXpbdCollisions" or "solveMpmXpbdCollisionsLite" or "applyZonesMpm" => program.WorkgroupsFor(MpmParticleCount),
        "mpmGridSolve" => program.WorkgroupsFor(_mpmGridRes * _mpmGridRes),
        "scanGridSnap" or "prepareTransfers" => 1,
        "reportObjectAnchors" or "reportObjectParticles" => program.WorkgroupsFor(ParticleCount),
        "reportObjectFinish" => program.WorkgroupsFor(ObjectReportSnapshot.Objects),
        "reportObjectEdges" => program.WorkgroupsFor(ConstraintCount),
        "reportObjectFaces" => program.WorkgroupsFor(FaceCount),
        // One workgroup per sensor.
        "processSensors" => (uint)Math.Max(1, _sensors.Length),
        _ => throw new InvalidOperationException($"No workgroup count for {program.Name}."),
    };

    /// <summary>Sort key bits when keys are indices in [0, n) or 0xffffffff (empty slot).</summary>
    private static int KeyBitsFor(int n) => (int)Math.Ceiling(Math.Log2(n + 1));

    private static byte[] Encode<T>(ReadOnlySpan<T> items, int stride, Writer<T> write)
    {
        var bytes = new byte[items.Length * stride];
        for (var i = 0; i < items.Length; i++) write(bytes.AsSpan(i * stride), items[i]);
        return bytes;
    }

    private delegate void Writer<T>(Span<byte> dst, in T value);

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _runtime.Dispose();
    }
}
