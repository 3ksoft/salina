using System;
using System.Collections.Generic;
using Godot;
using Salina.GodotRuntime;

/// <summary>
/// Terrain from a TileMapLayer: the collision polygons of physics layer 0 of every tile, merged into outlines and built
/// as static boundary loops (<see cref="SolidMesh.BuildBoundary"/>). The layer keeps drawing itself.
/// </summary>
internal static class SalinaTiles
{
    /// <summary>Distance between terrain particles (wu); the edges between them collide along their whole length.</summary>
    public const float Spacing = 0.3f;
    public const float Radius = 0.05f;

    /// <summary>The layer's terrain, or null when no tile has a collision polygon. Particle friction comes from the physics
    /// material of physics layer 0 when the TileSet has one, else from rock.</summary>
    public static BuiltMesh? Build(TileMapLayer layer, Func<Vector2, Point2> toSim)
    {
        var loops = Loops(layer, toSim);
        if (loops.Count == 0) return null;
        var mesh = SolidMesh.BuildBoundary(loops, new SolidMeshOptions { Radius = Radius, PolyDensity = Spacing });
        if (mesh != null && layer.TileSet.GetPhysicsLayerPhysicsMaterial(0) is { } material)
            for (var i = 0; i < mesh.Particles.Length; i++) mesh.Particles[i].Friction = material.Friction;
        return mesh;
    }

    /// <summary>The merged outlines of the layer's collision polygons in simulation space (solid on the left).</summary>
    public static List<Point2[]> Loops(TileMapLayer layer, Func<Vector2, Point2> toSim)
    {
        if (layer.TileSet is not { } tileSet || tileSet.GetPhysicsLayersCount() == 0) return [];
        var polygons = new List<Point2[]>();
        const int flipH = (int)TileSetAtlasSource.TransformFlipH, flipV = (int)TileSetAtlasSource.TransformFlipV;
        const int transpose = (int)TileSetAtlasSource.TransformTranspose, flags = flipH | flipV | transpose;
        foreach (var cell in layer.GetUsedCells())
        {
            // A tile flipped in the map (the alternative's transform bits): the base tile's polygons, transformed here.
            var sourceId = layer.GetCellSourceId(cell);
            if (!tileSet.HasSource(sourceId) || tileSet.GetSource(sourceId) is not TileSetAtlasSource source) continue;
            var alternative = layer.GetCellAlternativeTile(cell);
            if (source.GetTileData(layer.GetCellAtlasCoords(cell), alternative & ~flags) is not { } data) continue;
            var center = layer.MapToLocal(cell);
            for (var i = 0; i < data.GetCollisionPolygonsCount(0); i++)
            {
                var points = data.GetCollisionPolygonPoints(0, i);
                var polygon = new Point2[points.Length];
                for (var k = 0; k < points.Length; k++)
                    polygon[k] = toSim(layer.ToGlobal(center + Transformed(points[k], alternative & transpose, alternative & flipH,
                        alternative & flipV)));
                polygons.Add(polygon);
            }
        }
        return TileOutline.Merge(polygons, quantum: 1e-4);
    }

    /// <summary>A polygon point of a tile transformed in the map: transposed, then flipped (TileData.get_transformed_vertices).</summary>
    private static Vector2 Transformed(Vector2 p, int transpose, int flipH, int flipV)
    {
        if (transpose != 0) p = new Vector2(p.Y, p.X);
        if (flipH != 0) p.X = -p.X;
        if (flipV != 0) p.Y = -p.Y;
        return p;
    }
}
