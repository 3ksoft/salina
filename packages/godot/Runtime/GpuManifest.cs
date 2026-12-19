using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using Godot;
using FileAccess = Godot.FileAccess;

namespace Salina.GodotRuntime;

/// <summary>A buffer of the physics artifact: record stride and capacity in records.</summary>
public sealed record BufferSpec(string Name, int Stride, int Count)
{
    public uint Size => checked((uint)((long)Stride * Count));
}

/// <summary>One shader binding kept by the compiled SPIR-V. Kind is "storage" or "uniform".</summary>
public sealed record BindingSpec(string Name, uint Group, [property: JsonPropertyName("binding")] int Binding,
    string Kind = "storage")
{
    public bool IsUniform => Kind == "uniform";
}

public sealed record ProgramSpec(string Name, int WorkgroupSize, BindingSpec[] Bindings);

public sealed record SolverSettings(float JacobiRelaxation, float ChebyshevRho, uint ChebyshevDelay,
    int MaxIterations, float ContactFriction, uint CollisionIterations);

/// <summary>physics.json written by packages/godot/build-shaders.ts next to the SPIR-V files.</summary>
public sealed record GpuManifest(BufferSpec[] Buffers, ProgramSpec[] Programs, Dictionary<string, string>? Skipped,
    SolverSettings Solver)
{
    private static readonly JsonSerializerOptions Options = new() { PropertyNameCaseInsensitive = true };

    public static GpuManifest Load(string assets)
    {
        var manifest = JsonSerializer.Deserialize<GpuManifest>(ReadAsset($"{assets}/physics.json"), Options)
            ?? throw new InvalidOperationException("Missing physics manifest.");
        if (manifest.Solver is not { MaxIterations: > 0 })
            throw new InvalidOperationException("Rebuild the physics manifest with bun run build:godot.");
        return manifest;
    }

    public BufferSpec Buffer(string name) => Buffers.SingleOrDefault(b => b.Name == name)
        ?? throw new InvalidOperationException($"Buffer {name} is not bound by any compiled program.");

    public ProgramSpec Program(string name)
    {
        var program = Programs.SingleOrDefault(p => p.Name == name);
        if (program != null) return program;
        if (Skipped != null && Skipped.TryGetValue(name, out var reason))
            throw new InvalidOperationException($"Program {name} is not compiled for Godot: {reason}.");
        throw new InvalidOperationException($"Unknown program {name}. Run bun run build:godot.");
    }

    /// <summary>Throws when the C# codec of a record disagrees with the artifact layout.</summary>
    public void CheckLayout(string name, int stride, int count = 1)
    {
        var spec = Buffer(name);
        if (spec.Stride != stride || count > spec.Count)
            throw new InvalidOperationException(
                $"Incompatible layout for {name}: stride {spec.Stride} (C# {stride}), capacity {spec.Count} (needed {count}).");
    }

    internal static byte[] ReadAsset(string path)
    {
        using var file = FileAccess.Open(path, FileAccess.ModeFlags.Read);
        if (file == null) throw new InvalidOperationException($"Missing {path}. Run bun run build:godot.");
        return file.GetBuffer((long)file.GetLength());
    }
}
