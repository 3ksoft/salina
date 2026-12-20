using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Salina.GodotRuntime;
using Salina.Gpu;

/// <summary>
/// SolidMesh against sandbox/src/loader/solidMesh.ts on the inputs dump.suite.ts wrote to generated/mesh-parity/.
/// Outline loops, ropes and ready triangulations must match record by record (floats within an ulp or so: V8 and
/// .NET may round hypot and atan2 differently). The grid mesh uses Godot's Delaunay instead of d3-delaunay, so it is
/// compared by its points, total mass, faces and constraint counts.
/// </summary>
public static class MeshParity
{
    public static void Run(string root, List<string> report, List<string> failures)
    {
        if (!Directory.Exists(root))
        {
            failures.Add("No mesh dumps. Run bun run test --suite godot.");
            return;
        }
        foreach (var dir in Directory.GetDirectories(root).Order())
        {
            var name = Path.GetFileName(dir);
            try { Case(dir, name, report, failures); }
            catch (Exception error) { failures.Add($"mesh {name}: {error}"); }
        }
    }

    /// <summary>
    /// TileOutline on unit tiles (y up): an L of three squares with a half tile against one of them (the shared edge
    /// splits at the half tile's corner), a ramp triangle, a ring of eight squares around a hole, and two squares touching
    /// at a corner (two loops, not a figure eight). Signed areas say solid on the left: outers positive, the hole negative.
    /// Then the terrain built from it: one-sided boundary edges, solid side 1, corners kept.
    /// </summary>
    public static void TileOutlineCheck(List<string> report, List<string> failures)
    {
        static Point2[] Square(double x, double y, double w = 1, double h = 1) => [new(x, y), new(x + w, y), new(x + w, y + h), new(x, y + h)];
        var tiles = new List<Point2[]>
        {
            Square(0, 0), Square(1, 0), Square(1, 1), Square(0, 1, 0.5, 0.5), // L + half tile: one polygon, area 3.25
            new Point2[] { new(2, 0), new(3, 0), new(2, 1) }, // ramp down from the L's right side: area 0.5, merges with it
        };
        for (var x = 10; x < 13; x++)
        for (var y = 0; y < 3; y++)
            if (x != 11 || y != 1) tiles.Add(Square(x, y)); // ring: outer 9, hole 1
        tiles.Add(Square(20, 0));
        tiles.Add(Square(21, 1)); // touching (20, 0)'s corner
        var loops = TileOutline.Merge(tiles);
        var areas = loops.Select(PolygonMath.Area).OrderBy(a => a).ToArray();
        var line = $"tile outline: {loops.Count} loops, signed areas {string.Join(", ", areas.Select(a => a.ToString("F2")))}";
        report.Add(line);
        double[] expected = [-1, 1, 1, 3.75, 9];
        if (areas.Length != expected.Length || areas.Zip(expected).Any(p => Math.Abs(p.First - p.Second) > 1e-6))
            failures.Add($"{line}: expected {string.Join(", ", expected)}");
        // A unit square of terrain at spacing 0.3: four corners, each side in ceil(1 / 0.3) = 4 steps.
        var terrain = SolidMesh.BuildBoundary([Square(0, 0)], new SolidMeshOptions { PolyDensity = 0.3f, Radius = 0.05f });
        var edges = terrain?.Constraints.Select(c => c.DistanceConstraint).ToArray() ?? [];
        var corners = new[] { new Point2(0, 0), new(1, 0), new(1, 1), new(0, 1) }
            .All(q => terrain!.Particles.Any(p => Math.Abs(p.Pos.X - q.X) < 1e-6 && Math.Abs(p.Pos.Y - q.Y) < 1e-6));
        if (terrain is null || terrain.Particles.Length != 16 || edges.Length != 16 || !corners ||
            !edges.All(e => e.IsBoundary && e.OneSided && e.SolidSide == 1) || !terrain.Particles.All(p => p.IsStatic))
            failures.Add($"terrain boundary: {terrain?.Particles.Length} particles, {edges.Length} edges, corners kept {corners}");
    }

    /// <summary>
    /// ImageOutline on a drawn image: an opaque disc (r 40) with a transparent hole (r 15), a cyan (chroma key)
    /// wedge cut out of the disc and a small island; then a solid with the hole built from it.
    /// </summary>
    public static void ImageCheck(List<string> report, List<string> failures)
    {
        const int size = 128;
        var image = Godot.Image.CreateEmpty(size, size, false, Godot.Image.Format.Rgba8);
        var opaque = 0;
        for (var y = 0; y < size; y++)
        for (var x = 0; x < size; x++)
        {
            double dx = x + 0.5 - 60, dy = y + 0.5 - 60, r = Math.Sqrt(dx * dx + dy * dy);
            var color = new Godot.Color(0.6f, 0.3f, 0.1f, 0);
            if (r < 40 && r >= 15) color.A = 1;
            if (r < 40 && dx > 20 && Math.Abs(dy) < 6) color = new Godot.Color(0, 1, 1);
            if (color.A > 0 && color != new Godot.Color(0, 1, 1)) opaque++;
            if (x >= 110 && x < 120 && y >= 110 && y < 120) color.A = 1;
            image.SetPixel(x, y, color);
        }
        var outline = ImageOutline.Extract(image);
        if (outline is null)
        {
            failures.Add("image outline: nothing found");
            return;
        }
        var outer = Math.Abs(PolygonMath.Area(outline.Outer));
        var holes = outline.Holes.Select(h => Math.Abs(PolygonMath.Area(h))).ToArray();
        // The outline encloses the ring's pixels and the hole: compare outer − hole with the opaque pixel count.
        var line = $"image outline: outer {outline.Outer.Length} points, {outline.Holes.Length} holes; outer − holes " +
            $"{outer - holes.Sum():F0} px², {opaque} opaque pixels; hole {string.Join(", ", holes.Select(a => a.ToString("F0")))} px² " +
            $"(circle {Math.PI * 225:F0})";
        report.Add(line);
        if (holes.Length != 1 || Math.Abs(outer - holes.Sum() - opaque) > 0.06 * opaque ||
            Math.Abs(holes[0] - Math.PI * 225) > 0.12 * Math.PI * 225)
            failures.Add($"{line}: unexpected outline");
        // Pixels to world (y up, 0.05 wu/px), then a solid: no particle may sit in the hole.
        Point2 World(Point2 p) => new(p.X * 0.05, -p.Y * 0.05);
        var mesh = SolidMesh.Build(outline.Outer.Select(World).ToArray(), new SolidMeshOptions
        {
            PolyDensity = 0.25f, Radius = 0.1f,
            Holes = outline.Holes.Select(h => (IReadOnlyList<Point2>)h.Select(World).ToArray()).ToArray(),
        });
        // Hole radius 15 px = 0.75 wu; particles on its simplified edge sit slightly inside that.
        var inHole = mesh?.Particles.Count(p => Math.Sqrt(Math.Pow(p.Pos.X - 3, 2) + Math.Pow(p.Pos.Y + 3, 2)) < 0.6) ?? -1;
        report.Add($"image solid: {mesh?.Particles.Length ?? 0} particles, {mesh?.Faces.Length ?? 0} faces, {inHole} inside the hole");
        if (mesh is null || inHole != 0) failures.Add("image solid: built nothing or filled the hole");
    }

    private static void Case(string dir, string name, List<string> report, List<string> failures)
    {
        using var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir, "input.json")));
        var input = json.RootElement;
        var opts = input.GetProperty("opts");
        var expected = new BuiltMesh(
            Decode(dir, "particles", ParticleCodec.Stride, b => ParticleCodec.Read(b)),
            Decode(dir, "constraints", ConstraintCodec.Stride, b => ConstraintCodec.Read(b)),
            Decode(dir, "faces", MeshFaceCodec.Stride, b => MeshFaceCodec.Read(b)));
        var kind = input.GetProperty("kind").GetString();
        var exact = kind != "solid" || Str(opts, "fill") == "outline";
        BuiltMesh? actual = kind switch
        {
            "solid" => SolidMesh.Build(Points(input.GetProperty("polygon")), SolidOptions(opts)),
            "triangles" => SolidMesh.BuildTriangles(Points(input.GetProperty("points")),
                input.GetProperty("indices").EnumerateArray().Select(e => e.GetInt32()).ToArray(), SolidOptions(opts)),
            "rope" => SolidMesh.BuildRope(Points(input.GetProperty("points")), new RopeOptions
            {
                Material = Material(opts), Radius = F(opts, "radius"), PolyDensity = F(opts, "polyDensity"),
                ObjectId = (byte)opts.GetProperty("objectId").GetInt32(), IsStatic = B(opts, "isStatic", false),
                Temp = F(opts, "temp"), Stiffness = F(opts, "stiffness"), CollidesWithMpm = B(opts, "collidesWithMpm", true),
                BendingConstraints = B(opts, "bendingConstraints", false),
            }),
            _ => throw new InvalidOperationException($"Unknown case kind {kind}"),
        };
        if (actual is null)
        {
            failures.Add($"mesh {name}: C# built nothing");
            return;
        }
        if (exact) CompareExact(name, expected, actual, report, failures);
        else CompareGrid(name, expected, actual, report, failures);
    }

    /// <summary>Same records in the same order: words equal, or both normal floats within 4e-7 relative.</summary>
    private static void CompareExact(string name, BuiltMesh expected, BuiltMesh actual, List<string> report, List<string> failures)
    {
        var worst = 0.0;
        void Records<T>(string what, T[] e, T[] a, int stride, Action<Span<byte>, T> write)
        {
            if (e.Length != a.Length)
            {
                failures.Add($"mesh {name}: {a.Length} {what}, TS {e.Length}");
                return;
            }
            Span<byte> be = stackalloc byte[stride], ba = stackalloc byte[stride];
            for (var i = 0; i < e.Length; i++)
            {
                be.Clear();
                ba.Clear();
                write(be, e[i]);
                write(ba, a[i]);
                for (var w = 0; w + 4 <= stride; w += 4)
                {
                    var we = BitConverter.ToUInt32(be[w..]);
                    var wa = BitConverter.ToUInt32(ba[w..]);
                    if (we == wa) continue;
                    float fe = BitConverter.UInt32BitsToSingle(we), fa = BitConverter.UInt32BitsToSingle(wa);
                    var diff = Math.Abs((double)fe - fa) / Math.Max(1e-30, Math.Abs((double)fe));
                    if (float.IsNormal(fe) && float.IsNormal(fa) && diff < 4e-7)
                    {
                        worst = Math.Max(worst, diff);
                        continue;
                    }
                    failures.Add($"mesh {name}: {what} {i} differs at byte {w}: {wa:x8} (C#) vs {we:x8} (TS)");
                    return;
                }
            }
        }
        Records("particles", expected.Particles, actual.Particles, ParticleCodec.Stride, (b, v) => ParticleCodec.Write(b, v));
        Records("constraints", expected.Constraints, actual.Constraints, ConstraintCodec.Stride, (b, v) => ConstraintCodec.Write(b, v));
        Records("faces", expected.Faces, actual.Faces, MeshFaceCodec.Stride, (b, v) => MeshFaceCodec.Write(b, v));
        report.Add($"mesh {name}: {actual.Particles.Length} particles, {actual.Constraints.Length} constraints, " +
            $"{actual.Faces.Length} faces; max relative float difference {worst:E1}");
    }

    /// <summary>Grid mesh: every point on both sides has a match, and the mass, faces and constraint counts agree.</summary>
    private static void CompareGrid(string name, BuiltMesh expected, BuiltMesh actual, List<string> report, List<string> failures)
    {
        static double Unmatched(Particle[] from, Particle[] to) =>
            from.Max(p => to.Min(q => (double)(p.Pos - q.Pos).Length()));
        var missing = Unmatched(expected.Particles, actual.Particles);
        var extra = Unmatched(actual.Particles, expected.Particles);
        double massE = expected.Particles.Sum(p => (double)p.Mass), massA = actual.Particles.Sum(p => (double)p.Mass);
        static string Counts(BuiltMesh m) => string.Join(", ", m.Constraints
            .GroupBy(c => c.Tag == ConstraintTag.DistanceConstraint ? (c.DistanceConstraint.IsBoundary ? "boundary" : "distance") : c.Tag.ToString())
            .OrderBy(g => g.Key).Select(g => $"{g.Key} {g.Count()}"));
        var line = $"mesh {name}: {actual.Particles.Length} particles (TS {expected.Particles.Length}), faces {actual.Faces.Length} " +
            $"(TS {expected.Faces.Length}), mass {massA:F4} (TS {massE:F4}), farthest unmatched point {Math.Max(missing, extra):E1}; " +
            $"C# [{Counts(actual)}], TS [{Counts(expected)}]";
        report.Add(line);
        if (expected.Particles.Length != actual.Particles.Length || missing > 1e-5 || extra > 1e-5)
            failures.Add($"{line}: points differ");
        if (Math.Abs(massA - massE) > 1e-3 * massE) failures.Add($"{line}: mass differs");
        if (expected.Faces.Length != actual.Faces.Length) failures.Add($"{line}: face count differs");
        if (Counts(expected) != Counts(actual)) failures.Add($"{line}: constraint counts differ");
    }

    private static SolidMeshOptions SolidOptions(JsonElement o) => new()
    {
        Material = Material(o), Radius = F(o, "radius"), PolyDensity = F(o, "polyDensity"),
        BoundarySpacing = o.TryGetProperty("boundarySpacing", out var bs) ? bs.GetSingle() : null,
        ObjectId = (byte)o.GetProperty("objectId").GetInt32(), IsStatic = B(o, "isStatic", false),
        BreakThreshold = F(o, "breakThreshold"), Temp = o.TryGetProperty("temp", out var t) ? t.GetSingle() : 20,
        Fill = Str(o, "fill") == "outline" ? SolidFill.Outline : SolidFill.Solid,
        Holes = o.TryGetProperty("holes", out var holes) ? holes.EnumerateArray().Select(h => (IReadOnlyList<Point2>)Points(h)).ToArray() : null,
        Stiffness = o.TryGetProperty("stiffness", out var s) ? s.GetSingle() : 1,
        StructuralConstraints = B(o, "structuralConstraints", true), ShearConstraints = B(o, "shearConstraints", true),
        AreaConstraints = B(o, "areaConstraints", true), BendingConstraints = B(o, "bendingConstraints", false),
        CrossBrace = B(o, "crossBrace", true), CollidesWithMpm = B(o, "collidesWithMpm", true),
    };

    private static SolidType Material(JsonElement o) => Enum.Parse<SolidType>(o.GetProperty("material").GetString()!, ignoreCase: true);
    private static float F(JsonElement o, string key) => o.GetProperty(key).GetSingle();
    private static bool B(JsonElement o, string key, bool fallback) => o.TryGetProperty(key, out var v) ? v.GetBoolean() : fallback;
    private static string? Str(JsonElement o, string key) => o.TryGetProperty(key, out var v) ? v.GetString() : null;

    private static Point2[] Points(JsonElement array) =>
        array.EnumerateArray().Select(p => new Point2(p.GetProperty("x").GetDouble(), p.GetProperty("y").GetDouble())).ToArray();

    private static T[] Decode<T>(string dir, string part, int stride, Func<byte[], T> read)
    {
        var bytes = File.ReadAllBytes(Path.Combine(dir, $"{part}.bin"));
        var items = new T[bytes.Length / stride];
        for (var i = 0; i < items.Length; i++) items[i] = read(bytes[(i * stride)..((i + 1) * stride)]);
        return items;
    }
}
