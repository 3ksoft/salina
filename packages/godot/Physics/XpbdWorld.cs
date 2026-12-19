using System;
using System.Buffers.Binary;
using System.Linq;
using Godot;
using Salina.Gpu;

namespace Salina.GodotRuntime;

public enum XpbdGridStrategy { Counting, Radix }

/// <summary>What <see cref="XpbdWorld.OnSubstep"/> gets after each substep's collisions.</summary>
public readonly record struct SubstepInfo(int Substep, int Substeps, bool World, float Dt);

/// <summary>
/// XPBD world on the GPU: the step loop of engine/src/physics/Physics.ts for solids, ropes and joints, in
/// the same pass order. Covers zones (forces, heaters), colliders, solid–solid collisions, heat conduction,
/// anchors and focus. Not yet: MPM and air, fracture (the step runs as with disableFractureMachinery),
/// readbacks of events and reports. Render thread only.
/// </summary>
public sealed class XpbdWorld : IDisposable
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
    private Particle[] _particles = [];
    private Constraint[] _constraints = [];
    private bool _constraintOrderDirty = true;
    private int _mainConstraintCount;
    private int _anchorConstraintCount;
    private int _collisionGridCells;
    private uint _frameCount;
    private float _focusWorldAcc;
    private (int ObjectId, float TimeScale)? _activeFocus;
    private bool _disposed;

    public XpbdWorld(Simulation simulation, string assets = "res://generated")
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
            _recorder = new CommandRecorder(_runtime);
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
    public XpbdGridStrategy GridStrategy { get; set; } = XpbdGridStrategy.Counting;

    /// <summary>
    /// Slow motion for one object: the rest of the world takes a substep every 1/TimeScale substeps of the
    /// object and stands still in between. Null or TimeScale ≥ 1: a normal step.
    /// </summary>
    public (int ObjectId, float TimeScale)? Focus { get; set; }

    /// <summary>Game code on the GPU at the end of each substep, after collisions (a character controller).</summary>
    public Action<CommandRecorder, SubstepInfo>? OnSubstep { get; set; }

    /// <summary>
    /// Replaces all XPBD state: particles, constraints and mesh faces, as uploaded by spawning (local indices
    /// already offset, boundary sides and rest areas filled in). Mesh faces are optional.
    /// </summary>
    public void Load(ReadOnlySpan<Particle> particles, ReadOnlySpan<Constraint> constraints, ReadOnlySpan<MeshFace> faces = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (particles.Length > ENGINE.MAX_PARTICLES) throw new ArgumentOutOfRangeException(nameof(particles));
        if (constraints.Length > ENGINE.MAX_CONSTRAINTS) throw new ArgumentOutOfRangeException(nameof(constraints));
        _particles = particles.ToArray();
        _constraints = constraints.ToArray();
        ParticleCount = particles.Length;
        ConstraintCount = constraints.Length;
        FaceCount = faces.Length;
        _recorder.Update("particles", 0, Encode(particles, ParticleCodec.Stride, ParticleCodec.Write));
        _recorder.Update("constraints", 0, Encode(constraints, ConstraintCodec.Stride, ConstraintCodec.Write));
        _recorder.Update("mesh_faces", 0, Encode(faces, MeshFaceCodec.Stride, MeshFaceCodec.Write));
        var allocator = new byte[XpbdAllocatorCodec.Size];
        XpbdAllocatorCodec.Write(allocator, new XpbdAllocator
        {
            ParticleCount = (uint)ParticleCount, ConstraintCount = (uint)ConstraintCount, FaceCount = (uint)FaceCount,
        });
        _recorder.Update("xpbd_alloc", 0, allocator);
        _simulation.XpbdParticles = (uint)ParticleCount;
        _simulationDirty = true;
        _constraintOrderDirty = true;
        _recorder.Flush();
    }

    /// <summary>Raw xpbd_acc (group masks and the other persistent fields), for restoring a snapshot.</summary>
    public void LoadAccumulators(ReadOnlySpan<byte> raw)
    {
        if (raw.Length != XpbdAccumulatorsCodec.Size) throw new ArgumentException("xpbd_acc size differs.", nameof(raw));
        _recorder.Update("xpbd_acc", 0, raw);
        _recorder.Flush();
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
        CommandRecorder.Check(_runtime.Device.BufferGetDataAsync(_runtime.Buffer("particles"), Callable.From((byte[] bytes) =>
        {
            var particles = new Particle[count];
            for (var i = 0; i < count; i++) particles[i] = ParticleCodec.Read(bytes.AsSpan(i * ParticleCodec.Stride));
            receive(particles);
        }), 0, (uint)(count * ParticleCodec.Stride)), "queue particle readback");
    }

    /// <summary>One frame of <paramref name="dt"/> seconds in params.substeps substeps. Physics.step without pause.</summary>
    public void Step(float dt)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ref var p = ref _simulation.Params;
        var substeps = (int)Math.Max(1u, p.Substeps);
        var subDt = dt / substeps;
        UploadStepInputs(subDt);
        EncodeSimulation(substeps, subDt);
        _recorder.Flush();
    }

    private void UploadStepInputs(float subDt)
    {
        ref var p = ref _simulation.Params;
        if (p.Dt != subDt)
        {
            p.Dt = subDt;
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

    private void EncodeSimulation(int substeps, float subDt)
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
            EncodeConstraintGrid();
            EncodeIntegration(spinZones, world);
            EncodeConstraints();
            EncodeCollisions();
            if (!world) _recorder.Copy(_focusOff, 0, simulationBuffer, FocusFrozenOffset, 4);
            OnSubstep?.Invoke(_recorder, new SubstepInfo(s, substeps, world, subDt));
        }
    }

    private void EncodeConstraintGrid()
    {
        // The MPM↔XPBD collision and resolvePenetrations scan the spatial constraint grid. It is rebuilt every
        // substep, because the previous one moved the constraints.
        Run("clearConstraintGrid");
        Run("buildConstraintGrid");
        var sort = _runtime.Buffer("spatial_sort");
        _constraintSort.Sort(_recorder, sort, 0, sort, SortValuesOffset, ConstraintCount, KeyBitsFor(_collisionGridCells));
        Run("finalizeConstraintGrid");
    }

    private void EncodeIntegration(bool spinZones, bool world)
    {
        // Centre of mass and velocity of bodies under a spin field (applyZonesXpbd reads them this substep).
        if (spinZones) Run("accumulateGroupMotion");
        // applyZonesXpbd before integrate: it adds forces to xpbd_acc, which integrate reads and zeroes.
        Run("applyZonesXpbd");
        // All live constraints spread heat into the accumulator integrate applies at once.
        if (world) Run("solveXpbdHeatConduction");
        Run("integrate");
    }

    private void ClearConstraintDeltas() =>
        _recorder.Clear(_runtime.Buffer("xpbd_acc"), XpbdAccumulatorsCodec.Offsets.Deltas,
            XpbdAccumulatorsCodec.Lengths.Deltas * AtomicVec2iCodec.Stride);

    private void EncodeConstraints()
    {
        // Vertex degree into xpbd_acc.deltas before solving; countConstraintRefs also resets λ every substep.
        ClearConstraintDeltas();
        Run("countConstraintRefs");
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
    }

    private void EncodeCollisions()
    {
        var particles = _runtime.Buffer("particles");
        var sort = _runtime.Buffer("spatial_sort");
        for (var it = 0; it < _simulation.Params.CollisionIterations; it++)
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
            // Once per substep: the edge scan per particle is expensive, and the exit mask and exit speed limit
            // hold for the whole substep anyway (later iterations read the mask).
            if (it == 0)
            {
                Run("accumulateGroupCentroids");
                Run("resolvePenetrations");
            }
            Run("solveMeshCollisions");
            Run("applyMeshDeltas");
            if (_simulation.ColliderCount > 0) Run("solveColliders");
        }
    }

    /// <summary>Jacobi iterations per substep, one state buffer each; at least one (buffer 0 also serves other passes).</summary>
    private int JacobiIterations => (int)Math.Max(1, Math.Min(_simulation.Params.ConstraintIterations, ENGINE.MAX_SOLVER_ITERATIONS));

    private void UploadStatesAndParams(float subDt)
    {
        ref readonly var p = ref _simulation.Params;
        var (res, dx, origin) = MpmDomain();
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
            MpmParticleCount = 0,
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
        for (var i = 0; i < ConstraintCount; i++)
        {
            ref readonly var c = ref _constraints[i];
            if (c.Tag == ConstraintTag.None || !IsDynamic(c)) continue;
            if (c.Tag == ConstraintTag.AnchorConstraint) anchors++;
            else BinaryPrimitives.WriteUInt32LittleEndian(order.AsSpan(main++ * sizeof(uint)), (uint)i);
        }
        var cursor = main;
        for (var i = 0; i < ConstraintCount && anchors > 0; i++)
        {
            ref readonly var c = ref _constraints[i];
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
        bool Movable(uint index) => index < ParticleCount && _particles[index] is { IsStatic: false, Mass: > 0 };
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
        // Only the used part of the collision grid (nobody reads the rest of the capacity).
        "clearGrid" or "clearConstraintGrid" => program.WorkgroupsFor(_collisionGridCells),
        "scanGridSnap" => 1,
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
