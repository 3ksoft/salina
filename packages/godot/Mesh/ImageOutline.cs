using System;
using System.Collections.Generic;
using System.Linq;
using Godot;

namespace Salina.GodotRuntime;

/// <summary>The largest opaque island of an image with its holes, in image pixels (y down).</summary>
public sealed record ImagePolygons(Point2[] Outer, Point2[][] Holes, int Width, int Height);

/// <summary>
/// Image → physics outline (sandbox/src/loader/imageMesh.ts): pixels below the alpha threshold or near the chroma
/// key (cyan) are empty; the opaque mask is traced and simplified by Godot's BitMap.OpaqueToPolygons instead of
/// marching squares and simplify-js. Takes the largest island and its holes; smaller islands are dropped.
/// </summary>
public static class ImageOutline
{
    public const int AlphaThreshold = 50;
    public const double ColorTolerance = 80;
    public static readonly Color ChromaKey = new(0, 1, 1);
    /// <summary>Simplification tolerance (px): larger, fewer outline points.</summary>
    public const float SimplifyTolerance = 2.5f;
    /// <summary>Islands and holes smaller than this (px²) are ignored.</summary>
    public const double MinAreaPx = 64;

    public static ImagePolygons? Extract(Image image)
    {
        var source = (Image)image.Duplicate();
        if (source.IsCompressed()) source.Decompress();
        source.Convert(Image.Format.Rgba8);
        int width = source.GetWidth(), height = source.GetHeight();
        var rgba = source.GetData();
        // A one-pixel empty frame around the image, so a fully opaque image still has an outline.
        int w = width + 2, h = height + 2;
        var mask = new byte[w * h * 2];
        var key = (R: ChromaKey.R8, G: ChromaKey.G8, B: ChromaKey.B8);
        for (var y = 0; y < height; y++)
        for (var x = 0; x < width; x++)
        {
            var i = (y * width + x) * 4;
            int r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
            var empty = a < AlphaThreshold ||
                Math.Sqrt((r - key.R) * (r - key.R) + (g - key.G) * (g - key.G) + (b - key.B) * (b - key.B)) < ColorTolerance;
            mask[((y + 1) * w + x + 1) * 2 + 1] = empty ? (byte)0 : (byte)255;
        }
        // OpaqueToPolygons traces outer outlines only, so holes come from the inverted mask: its islands that do
        // not touch the frame are empty regions enclosed by opaque pixels.
        var islands = Trace(mask, w, h, invert: false);
        if (islands.Length == 0) return null;
        var best = islands.MaxBy(p => Math.Abs(PolygonMath.Area(p)))!;
        if (islands.Length > 1) GD.PushWarning($"ImageOutline: the image has {islands.Length} islands, using the largest.");
        var holes = Trace(mask, w, h, invert: true)
            .Where(p => PolygonMath.Bounds(p) is { MinX: > -0.5, MinY: > -0.5 } b && b.MaxX < width - 0.5 && b.MaxY < height - 0.5)
            .Where(p => PolygonMath.Contains(best, p[0]))
            .ToArray();
        return new ImagePolygons(best, holes, width, height);
    }

    /// <summary>Outlines of the opaque (or, inverted, the empty) regions of the framed mask, in image pixels.</summary>
    private static Point2[][] Trace(byte[] mask, int w, int h, bool invert)
    {
        var data = mask;
        if (invert)
        {
            data = (byte[])mask.Clone();
            for (var i = 1; i < data.Length; i += 2) data[i] = (byte)(255 - data[i]);
        }
        var bitmap = new Bitmap();
        bitmap.CreateFromImageAlpha(Image.CreateFromData(w, h, false, Image.Format.La8, data), 0.5f);
        return bitmap.OpaqueToPolygons(new Rect2I(0, 0, w, h), SimplifyTolerance)
            .Select(p => p.Select(v => new Point2(v.X - 1, v.Y - 1)).ToArray())
            .Where(p => p.Length >= 3 && Math.Abs(PolygonMath.Area(p)) > MinAreaPx)
            .ToArray();
    }
}
