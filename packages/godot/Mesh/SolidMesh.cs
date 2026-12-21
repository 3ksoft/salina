using System;
using System.Collections.Generic;
using Salina.Gpu;
using Vector2 = System.Numerics.Vector2;

namespace Salina.GodotRuntime;

public enum SolidFill
{
    /// <summary>A full triangulated body.</summary>
    Solid,
    /// <summary>One closed loop of particles along the outline (a balloon skin, a hoop).</summary>
    Outline,
    /// <summary>Static one-sided boundary loop(s) only: sharp corners, no interior particles or faces. Drawn by the Polygon2D itself.</summary>
    Boundary,
}

/// <summary>
/// How a solid is built. Defaults are those of the Excalidraw loader. Compliances are bases: the GPU multiplies
/// them by the material's complianceScale (and break thresholds by breakScale).
/// </summary>
public sealed record SolidMeshOptions
{
    public SolidType Material { get; init; } = SolidType.Rock;
    public float Radius { get; init; } = 0.3f;
    /// <summary>Grid step (wu): distance between particles.</summary>
    public float PolyDensity { get; init; } = 1.5f;
    /// <summary>Largest step along the outline of a full mesh; default as inside.</summary>
    public float? BoundarySpacing { get; init; }
    /// <summary>0: the world assigns one when spawning.</summary>
    public byte ObjectId { get; init; }
    public bool IsStatic { get; init; }
    /// <summary>Break strain (fraction; 0 = unbreakable). The loader's default 10 % is 0.1.</summary>
    public float BreakThreshold { get; init; } = SolidMesh.DefaultBreakThreshold;
    public float Temp { get; init; } = 20;
    public SolidFill Fill { get; init; } = SolidFill.Solid;
    /// <summary>Holes (world space); ignored for <see cref="SolidFill.Outline"/>.</summary>
    public IReadOnlyList<IReadOnlyList<Point2>>? Holes { get; init; }
    /// <summary>Stiffness multiplier: divides the base compliance of all constraints of this mesh.</summary>
    public float Stiffness { get; init; } = 1;
    /// <summary>Short grid edges and the whole outline (collision boundary).</summary>
    public bool StructuralConstraints { get; init; } = true;
    /// <summary>Triangulation diagonals and cross-braces; off, quads shear like cloth.</summary>
    public bool ShearConstraints { get; init; } = true;
    public bool AreaConstraints { get; init; } = true;
    /// <summary>Angles along the outline (solid) or the loop (outline).</summary>
    public bool BendingConstraints { get; init; }
    /// <summary>Cross-braces (shear group): a thick body does not need them, and they add ~50 % distance constraints.</summary>
    public bool CrossBrace { get; init; } = true;
    public bool CollidesWithMpm { get; init; } = true;
}

/// <summary>An open rope or wire along a polyline.</summary>
public sealed record RopeOptions
{
    public SolidType Material { get; init; } = SolidType.Rock;
    public float Radius { get; init; } = 0.3f;
    /// <summary>Node spacing is max(PolyDensity, 2·Radius).</summary>
    public float PolyDensity { get; init; } = 1.5f;
    public byte ObjectId { get; init; }
    public bool IsStatic { get; init; }
    public float Temp { get; init; } = 20;
    public float Stiffness { get; init; } = 1;
    public bool CollidesWithMpm { get; init; } = true;
    /// <summary>Angles at inner nodes return to the drawn shape: a wire instead of a string.</summary>
    public bool BendingConstraints { get; init; }
}

/// <summary>A body for <see cref="XpbdWorld.SpawnMeshObject"/>, in local indices.</summary>
public sealed record BuiltMesh(Particle[] Particles, Constraint[] Constraints, MeshFace[] Faces);

/// <summary>
/// XPBD bodies from polygons and polylines (world space, y up): mass from area, structural, shear, area and
/// bending constraints, cross-braces, break thresholds. Port of sandbox/src/loader/solidMesh.ts and
/// xpbdMaterialPhysics.ts; computed in double like the original.
/// </summary>
public static class SolidMesh
{
    /// <summary>Base compliance of distance constraints.</summary>
    public const double ConstraintBaseCompliance = 2.5e-4;
    /// <summary>Base compliance of area constraints (stiffer: the core of the shape).</summary>
    public const double AreaConstraintBaseCompliance = 2.5e-5;
    /// <summary>Base compliance of bending on an outline loop.</summary>
    public const double BendingBaseCompliance = 2.5e-3;
    /// <summary>Base compliance of bending along the outline of a full mesh and on wires.</summary>
    public const double MeshBendingBaseCompliance = 1e-5;
    /// <summary>The loader's default break strain (MESH_CONSTRAINT_DEFAULT_BREAK 10 %).</summary>
    public const float DefaultBreakThreshold = 0.1f;

    /// <summary>Particle mass of a loop or rope node: density · radius².</summary>
    public static double ParticleMass(SolidType material, double radius) =>
        SalinaDefaults.SolidMaterial(material).Density * radius * radius;

    /// <summary>A full body, an outline loop (<see cref="SolidFill.Outline"/>), or static one-sided boundary loops
    /// (<see cref="SolidFill.Boundary"/>). Null when nothing builds.</summary>
    public static BuiltMesh? Build(IReadOnlyList<Point2> polygon, SolidMeshOptions options)
    {
        if (options.Fill == SolidFill.Outline) return BuildOutlineLoop(polygon, options);
        // Outlines go counter-clockwise and holes clockwise, whatever winding the source had.
        var polygons = new List<IReadOnlyList<Point2>> { PolygonMath.Orient(polygon) };
        foreach (var hole in options.Holes ?? [])
        {
            var oriented = PolygonMath.Orient(hole);
            Array.Reverse(oriented);
            polygons.Add(oriented);
        }
        if (options.Fill == SolidFill.Boundary) return BuildBoundary(polygons, options);
        var mesh = GridMesh.FromPolygons(polygons, options.PolyDensity, options.BoundarySpacing);
        return mesh.Points.Length == 0 ? null : BuildTriangles(mesh.Points, mesh.Indices, options);
    }

    /// <summary>
    /// The outline as points at equal steps along it, neighbours no closer than <paramref name="spacing"/> (as a
    /// chord), so a loop of particles of that diameter does not overlap. At least three points.
    /// </summary>
    public static Point2[] ResamplePerimeter(IReadOnlyList<Point2> polygon, double spacing)
    {
        var n0 = polygon.Count;
        var cum = new double[n0 + 1];
        for (var i = 0; i < n0; i++)
        {
            var a = polygon[i];
            var b = polygon[(i + 1) % n0];
            cum[i + 1] = cum[i] + double.Hypot(b.X - a.X, b.Y - a.Y);
        }
        var total = cum[n0];
        if (total < 1e-6) return [];
        Point2[] Sample(int n)
        {
            var result = new Point2[n];
            var i = 0;
            for (var k = 0; k < n; k++)
            {
                var d = k * total / n;
                while (cum[i + 1] <= d && i < n0 - 1) i++;
                var a = polygon[i];
                var b = polygon[(i + 1) % n0];
                var len = cum[i + 1] - cum[i];
                var t = len > 1e-9 ? (d - cum[i]) / len : 0;
                result[k] = new Point2(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t);
            }
            return result;
        }
        static double MinChord(Point2[] points)
        {
            var m = double.PositiveInfinity;
            for (var k = 0; k < points.Length; k++)
            {
                var a = points[k];
                var b = points[(k + 1) % points.Length];
                m = Math.Min(m, double.Hypot(b.X - a.X, b.Y - a.Y));
            }
            return m;
        }
        var step = Math.Max(spacing, 1e-3);
        Point2[] best = [];
        var bestChord = -1.0;
        for (var n = Math.Max(3, (int)Math.Floor(total / step)); n >= 3; n--)
        {
            var points = Sample(n);
            var m = MinChord(points);
            if (m >= step * (1 - 1e-6)) return points;
            if (m > bestChord) (best, bestChord) = (points, m);
        }
        return best;
    }

    /// <summary>
    /// One layer of particles along the outline in a closed distance loop (collision boundary). Floppy on its own;
    /// bending keeps the shape (a hoop). Null when the outline is too small for a loop.
    /// </summary>
    public static BuiltMesh? BuildOutlineLoop(IReadOnlyList<Point2> polygon, SolidMeshOptions options)
    {
        var loop = ResamplePerimeter(PolygonMath.Orient(polygon), options.PolyDensity);
        if (loop.Length < 3) return null;
        var mass = ParticleMass(options.Material, options.Radius);
        var particles = Array.ConvertAll(loop, p => MakeParticle(p, mass, options.Material, options.Radius, options.IsStatic,
            options.ObjectId, options.Temp));
        var constraints = new List<Constraint>();
        var invStiffness = InvStiffness(options.Stiffness);
        var n = loop.Length;
        if (options.StructuralConstraints)
            for (var i = 0; i < n; i++)
            {
                var j = (i + 1) % n;
                constraints.Add(Distance(i, j, double.Hypot(loop[i].X - loop[j].X, loop[i].Y - loop[j].Y), isBoundary: true,
                    options.CollidesWithMpm, ConstraintBaseCompliance * invStiffness, options.BreakThreshold));
            }
        if (options.BendingConstraints)
            for (var i = 0; i < n; i++)
            {
                int ia = (i - 1 + n) % n, ic = (i + 1) % n;
                constraints.Add(Bending(ia, i, ic, LoopAngle(loop[ia], loop[i], loop[ic]), BendingBaseCompliance * invStiffness,
                    options.BreakThreshold));
            }
        return new BuiltMesh(particles, [.. constraints], []);
    }

    /// <summary>
    /// Static terrain from closed loops with the solid on their left (outer outlines counter-clockwise, holes
    /// clockwise, as <see cref="TileOutline.Merge"/> gives them): particles on every corner and along the edges at most
    /// <see cref="SolidMeshOptions.PolyDensity"/> apart, joined by one-sided boundary edges that push out of the solid
    /// also what got behind them. Corners stay sharp (no resampling). No faces: nothing to draw or break. Null for no loop.
    /// </summary>
    public static BuiltMesh? BuildBoundary(IReadOnlyList<IReadOnlyList<Point2>> loops, SolidMeshOptions options)
    {
        var particles = new List<Particle>();
        var constraints = new List<Constraint>();
        var mass = ParticleMass(options.Material, options.Radius);
        var spacing = Math.Max(options.PolyDensity, 1e-3);
        foreach (var loop in loops)
        {
            if (loop.Count < 3) continue;
            var first = particles.Count;
            for (var i = 0; i < loop.Count; i++)
            {
                var (a, b) = (loop[i], loop[(i + 1) % loop.Count]);
                var steps = Math.Max(1, (int)Math.Ceiling(double.Hypot(b.X - a.X, b.Y - a.Y) / spacing));
                for (var k = 0; k < steps; k++)
                {
                    var t = (double)k / steps;
                    particles.Add(MakeParticle(new Point2(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t), mass, options.Material,
                        options.Radius, isStatic: true, options.ObjectId, options.Temp));
                }
            }
            var n = particles.Count - first;
            for (var i = 0; i < n; i++)
            {
                int a = first + i, b = first + (i + 1) % n;
                var edge = Distance(a, b, Vector2.Distance(particles[a].Pos, particles[b].Pos), isBoundary: true,
                    options.CollidesWithMpm, ConstraintBaseCompliance, breakThreshold: 0).DistanceConstraint;
                edge.OneSided = true;
                edge.SolidSide = 1;
                constraints.Add(Constraint.FromDistanceConstraint(edge));
            }
        }
        return particles.Count == 0 ? null : new BuiltMesh([.. particles], [.. constraints], []);
    }

    /// <summary>
    /// A body from a ready triangulation (any winding): lumped vertex masses from triangle areas, distance constraints
    /// on edges (outline edges structural and boundary, long inner ones shear), optional bending along the outline,
    /// cross-braces across inner edges, area constraints and faces. Null for no triangles.
    /// </summary>
    public static BuiltMesh? BuildTriangles(IReadOnlyList<Point2> points, IReadOnlyList<int> indices, SolidMeshOptions options)
    {
        if (points.Count == 0 || indices.Count < 3) return null;
        var density = SalinaDefaults.SolidMaterial(options.Material).Density;
        // Each triangle spreads density · area evenly over its vertices: the total mass does not depend on the spacing.
        var masses = new double[points.Count];
        for (var i = 0; i + 2 < indices.Count; i += 3)
        {
            int ia = indices[i], ib = indices[i + 1], ic = indices[i + 2];
            Point2 a = points[ia], b = points[ib], c = points[ic];
            var share = density * (Math.Abs((b.X - a.X) * (c.Y - a.Y) - (b.Y - a.Y) * (c.X - a.X)) * 0.5) / 3;
            masses[ia] += share;
            masses[ib] += share;
            masses[ic] += share;
        }
        var particles = new Particle[points.Count];
        for (var i = 0; i < particles.Length; i++)
            particles[i] = MakeParticle(points[i], Math.Max(masses[i], 1e-8), options.Material, options.Radius, options.IsStatic,
                options.ObjectId, options.Temp);

        var invStiffness = InvStiffness(options.Stiffness);
        var constraints = new List<Constraint>();
        // Edge → number of triangles, and the vertices opposite to it; lists keep the insertion order of the original's Maps.
        var useCount = new Dictionary<long, int>();
        var opposite = new Dictionary<long, List<int>>();
        var edgeOrder = new List<long>();
        static long Key(int a, int b) => a < b ? (long)a << 32 | (uint)b : (long)b << 32 | (uint)a;
        for (var i = 0; i + 2 < indices.Count; i += 3)
        {
            int[] triangle = [indices[i], indices[i + 1], indices[i + 2]];
            for (var e = 0; e < 3; e++)
            {
                var key = Key(triangle[e], triangle[(e + 1) % 3]);
                if (!useCount.TryGetValue(key, out var count))
                {
                    edgeOrder.Add(key);
                    opposite[key] = [];
                }
                useCount[key] = count + 1;
                opposite[key].Add(triangle[(e + 2) % 3]);
            }
        }
        // Outline edges (one triangle) are always structural; inner ones longer than ~1.25 spacing are triangulation
        // diagonals (shear). Cross-braces are shear by definition.
        var shearLenSq = Math.Pow(1.25 * options.PolyDensity, 2);
        var structuralOn = options.StructuralConstraints;
        var shearOn = options.ShearConstraints;
        var seen = new HashSet<long>();
        void AddEdge(int am, int bm, bool forceShear = false)
        {
            var key = Key(am, bm);
            if (!seen.Add(key)) return;
            Point2 pa = points[am], pb = points[bm];
            double dx = pa.X - pb.X, dy = pa.Y - pb.Y;
            var boundary = useCount.GetValueOrDefault(key) == 1;
            var isShear = forceShear || (!boundary && dx * dx + dy * dy > shearLenSq);
            if (isShear ? !shearOn : !structuralOn) return;
            // An edge of one triangle is the outline; one shared by two stays a mechanical constraint but cannot collide with MPM.
            constraints.Add(Distance(am, bm, double.Hypot(dx, dy), boundary, options.CollidesWithMpm,
                ConstraintBaseCompliance * invStiffness, options.BreakThreshold));
        }

        // Bending along the outline: outline edges joined into closed loops, an angle constraint at every node.
        // Stiffens bending of the surface itself where cross-braces are not enough (long thin beams).
        if (options.BendingConstraints)
        {
            var neighbours = new Dictionary<int, List<int>>();
            var nodeOrder = new List<int>();
            void Link(int a, int b)
            {
                if (!neighbours.TryGetValue(a, out var list))
                {
                    neighbours[a] = list = [];
                    nodeOrder.Add(a);
                }
                list.Add(b);
            }
            foreach (var key in edgeOrder)
            {
                if (useCount[key] != 1) continue;
                int a = (int)(key >> 32), b = (int)(uint)key;
                Link(a, b);
                Link(b, a);
            }
            var visited = new HashSet<int>();
            foreach (var start in nodeOrder)
            {
                var ns = neighbours[start];
                if (visited.Contains(start) || ns.Count != 2) continue;
                // Walk the loop back to the start; a non-manifold node (≠ 2 neighbours) drops it.
                var loop = new List<int> { start };
                visited.Add(start);
                int prev = start, curr = ns[0];
                var closed = false;
                while (true)
                {
                    if (curr == start)
                    {
                        closed = true;
                        break;
                    }
                    if (!visited.Add(curr)) break;
                    loop.Add(curr);
                    if (!neighbours.TryGetValue(curr, out var nn) || nn.Count != 2) break;
                    var next = nn[0] == prev ? nn[1] : nn[0];
                    prev = curr;
                    curr = next;
                }
                if (!closed || loop.Count < 3) continue;
                for (var k = 0; k < loop.Count; k++)
                {
                    int ia = loop[(k - 1 + loop.Count) % loop.Count], ib = loop[k], ic = loop[(k + 1) % loop.Count];
                    constraints.Add(Bending(ia, ib, ic, LoopAngle(points[ia], points[ib], points[ic]),
                        MeshBendingBaseCompliance * invStiffness, options.BreakThreshold));
                }
            }
        }

        // Cross-braces: across every inner edge, a distance constraint between the opposite vertices. Without them a
        // thin strip of triangles bends for free at the shared edges.
        if (shearOn && options.CrossBrace)
            foreach (var key in edgeOrder)
            {
                var opp = opposite[key];
                if (useCount[key] == 2 && opp.Count == 2 && opp[0] != opp[1]) AddEdge(opp[0], opp[1], forceShear: true);
            }

        var faces = new List<MeshFace>();
        for (var i = 0; i + 2 < indices.Count; i += 3)
        {
            int i0 = indices[i], i1 = indices[i + 1], i2 = indices[i + 2];
            if (structuralOn || shearOn)
            {
                AddEdge(i0, i1);
                AddEdge(i1, i2);
                AddEdge(i2, i0);
            }
            faces.Add(new MeshFace { IdxA = (uint)i0, IdxB = (uint)i1, IdxC = (uint)i2, ObjectId = options.ObjectId, Alive = true });
            if (!options.AreaConstraints) continue;
            Point2 p0 = points[i0], p1 = points[i1], p2 = points[i2];
            // Signed area: the shader uses the sign, so the rest value must match the winding.
            var restArea = 0.5 * ((p1.X - p0.X) * (p2.Y - p0.Y) - (p1.Y - p0.Y) * (p2.X - p0.X));
            constraints.Add(Constraint.FromAreaConstraint(new AreaConstraint
            {
                IdxA = (uint)i0, IdxB = (uint)i1, IdxC = (uint)i2,
                RestValue = (float)restArea, OriginalRest = (float)restArea,
                Compliance = (float)(AreaConstraintBaseCompliance * invStiffness),
                // Area constraints break on their own strain, so surviving ones do not hold stretched triangles.
                BreakThreshold = options.BreakThreshold,
            }));
        }
        return new BuiltMesh(particles, [.. constraints], [.. faces]);
    }

    /// <summary>
    /// The polyline resampled every ~<paramref name="spacing"/>, keeping both ends and every drawn corner: each edge
    /// is cut into round(len/spacing) pieces, so rope ends land exactly on particles.
    /// </summary>
    public static Point2[] ResamplePolyline(IReadOnlyList<Point2> points, double spacing)
    {
        if (points.Count < 2) return [.. points];
        var step = Math.Max(spacing, 1e-3);
        var result = new List<Point2>();
        for (var i = 0; i < points.Count - 1; i++)
        {
            Point2 a = points[i], b = points[i + 1];
            var segs = Math.Max(1, (int)RoundHalfUp(double.Hypot(b.X - a.X, b.Y - a.Y) / step));
            for (var s = 0; s < segs; s++)
            {
                var t = (double)s / segs;
                result.Add(new Point2(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t));
            }
        }
        result.Add(points[^1]);
        return [.. result];
    }

    /// <summary>
    /// A rope: particles along the polyline joined by unbreakable rope segments (collision boundary), optionally
    /// bending at inner nodes (a wire). TopoIndex.X numbers the nodes so collisions skip neighbours. Null for fewer
    /// than two points.
    /// </summary>
    public static BuiltMesh? BuildRope(IReadOnlyList<Point2> points, RopeOptions options)
    {
        if (points.Count < 2) return null;
        var nodes = ResamplePolyline(points, Math.Max(options.PolyDensity, options.Radius * 2.0));
        var mass = ParticleMass(options.Material, options.Radius);
        var particles = new Particle[nodes.Length];
        for (var i = 0; i < nodes.Length; i++)
        {
            particles[i] = MakeParticle(nodes[i], mass, options.Material, options.Radius, options.IsStatic, options.ObjectId, options.Temp);
            particles[i].TopoIndex = new Vector2(i, 0);
        }
        var invStiffness = InvStiffness(options.Stiffness);
        var constraints = new List<Constraint>();
        for (var i = 0; i < nodes.Length - 1; i++)
        {
            Point2 a = nodes[i], b = nodes[i + 1];
            var c = Distance(i, i + 1, double.Hypot(a.X - b.X, a.Y - b.Y), isBoundary: true, options.CollidesWithMpm,
                ConstraintBaseCompliance * invStiffness, 0);
            c.DistanceConstraint.IsRope = true;
            c.DistanceConstraint.OriginalRest = 0;
            constraints.Add(c);
        }
        if (options.BendingConstraints)
            for (var i = 1; i < nodes.Length - 1; i++)
                constraints.Add(Bending(i - 1, i, i + 1, LoopAngle(nodes[i - 1], nodes[i], nodes[i + 1]),
                    MeshBendingBaseCompliance * invStiffness, 0));
        return new BuiltMesh(particles, [.. constraints], []);
    }

    /// <summary>A rectangle centred at (cx, cy), rotated by <paramref name="rotation"/> (radians, y up).</summary>
    public static Point2[] Rectangle(double cx, double cy, double width, double height, double rotation = 0)
    {
        double hw = width / 2, hh = height / 2;
        return Rotated(cx, cy, rotation, [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)]);
    }

    /// <summary>A rhombus inscribed in the box: top, right, bottom, left.</summary>
    public static Point2[] Diamond(double cx, double cy, double width, double height, double rotation = 0)
    {
        double hw = width / 2, hh = height / 2;
        return Rotated(cx, cy, rotation, [(0, hh), (hw, 0), (0, -hh), (-hw, 0)]);
    }

    /// <summary>
    /// An ellipse as an N-gon. Without <paramref name="segments"/>, N follows the perimeter over the grid step
    /// (8..256), so the outline gets as many particles as the interior density implies.
    /// </summary>
    public static Point2[] Ellipse(double cx, double cy, double rx, double ry, double rotation = 0, int? segments = null,
        double polyDensity = 1.5)
    {
        var perimeter = Math.PI * (3 * (rx + ry) - Math.Sqrt((3 * rx + ry) * (rx + 3 * ry)));
        var n = segments ?? Math.Max(8, Math.Min(256, (int)Math.Ceiling(perimeter / Math.Max(polyDensity, 1e-3))));
        var local = new (double, double)[n];
        for (var i = 0; i < n; i++)
        {
            var a = (double)i / n * 2 * Math.PI;
            local[i] = (rx * Math.Cos(a), ry * Math.Sin(a));
        }
        return Rotated(cx, cy, rotation, local);
    }

    private static Point2[] Rotated(double cx, double cy, double rotation, (double X, double Y)[] corners)
    {
        double c = Math.Cos(rotation), s = Math.Sin(rotation);
        return Array.ConvertAll(corners, p => new Point2(cx + p.X * c - p.Y * s, cy + p.X * s + p.Y * c));
    }

    private static double InvStiffness(float stiffness) => 1 / Math.Max((double)stiffness, 1e-3);

    /// <summary>JavaScript Math.round.</summary>
    private static double RoundHalfUp(double v) => Math.Floor(v + 0.5);

    /// <summary>Angle at node B of a loop (A previous, C next): atan2(cross, dot), as the bending solver.</summary>
    private static double LoopAngle(Point2 a, Point2 b, Point2 c)
    {
        double ax = a.X - b.X, ay = a.Y - b.Y, cx = c.X - b.X, cy = c.Y - b.Y;
        return Math.Atan2(ax * cy - ay * cx, ax * cx + ay * cy);
    }

    private static Particle MakeParticle(Point2 p, double mass, SolidType material, float radius, bool isStatic, byte objectId,
        float temp)
    {
        var pos = p.ToVector2();
        return new Particle
        {
            Pos = pos, PrevPos = pos, Mass = (float)mass, Friction = SalinaDefaults.SolidMaterial(material).Friction,
            Radius = radius, IsStatic = isStatic, Material = material, ObjectId = objectId, CollisionGroupId = objectId,
            Temp = temp,
        };
    }

    private static Constraint Distance(int a, int b, double rest, bool isBoundary, bool collidesWithMpm, double compliance,
        float breakThreshold) => Constraint.FromDistanceConstraint(new DistanceConstraint
    {
        IdxA = (uint)a, IdxB = (uint)b, IsBoundary = isBoundary, CollidesWithMpm = collidesWithMpm,
        RestValue = (float)rest, OriginalRest = (float)rest, Compliance = (float)compliance, BreakThreshold = breakThreshold,
    });

    private static Constraint Bending(int a, int b, int c, double angle, double compliance, float breakThreshold) =>
        Constraint.FromBendingConstraint(new BendingConstraint
        {
            IdxA = (uint)a, IdxB = (uint)b, IdxC = (uint)c, RestValue = (float)angle, OriginalRest = (float)angle,
            Compliance = (float)compliance, BreakThreshold = breakThreshold,
        });
}
