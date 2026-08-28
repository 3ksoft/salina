import { type } from "arktype";

const wgslMeta = type.module({
    BaseGpuBinding: {
        gpuGroup: "number.integer >= 0",
        gpuBinding: "number.integer >= 0",
    },

    GpuBufferBinding: {
        "...": "BaseGpuBinding",
        wgslKind: "'buffer'",
        type: "'uniform' | 'storage' | 'read-only-storage'",
        "hasDynamicOffset?": "boolean",
        "minBindingSize?": "number.integer >= 0",
    },

    GpuTextureBinding: {
        "...": "BaseGpuBinding",
        wgslKind: "'texture'",
        sampleType:
            "'float' | 'unfilterable-float' | 'depth' | 'sint' | 'uint'",
        viewDimension:
            "'1d' | '2d' | '2d-array' | 'cube' | 'cube-array' | '3d'",
        "multisampled?": "boolean",
    },

    GpuStorageTextureBinding: {
        "...": "BaseGpuBinding",
        wgslKind: "'storage-texture'",
        format:
            "'r32float' | 'r32sint' | 'r32uint' | 'rg32float' | 'rg32sint' | 'rg32uint' | 'rgba16float' | 'rgba16sint' | 'rgba16uint' | 'rgba32float' | 'rgba32sint' | 'rgba32uint' | 'rgba8unorm' | 'rgba8snorm' | 'rgba8uint' | 'rgba8sint'",
        viewDimension:
            "'1d' | '2d' | '2d-array' | '3d'",
        access:
            "'write-only' | 'read-only' | 'read-write'",
    },

    GpuExternalTextureBinding: {
        "...": "BaseGpuBinding",
        wgslKind: "'external-texture'",
    },

    GpuSamplerBinding: {
        "...": "BaseGpuBinding",
        wgslKind: "'sampler'",
        type:
            "'filtering' | 'non-filtering' | 'comparison'",
    },

    GpuBinding:
        "GpuBufferBinding | GpuTextureBinding | GpuStorageTextureBinding | GpuSamplerBinding | GpuExternalTextureBinding",

    GpuOverride: {
        wgslKind: "'override'",
        name: "string",
        "id?": "number.integer >= 0",
        type: "'bool' | 'f32' | 'i32' | 'u32' | 'f16'",
        "hasDefault?": "boolean",
    },

    GpuBuiltin: {
        wgslKind: "'builtin'",
        name: "string",
        builtin:
            "'position' | 'vertex_index' | 'instance_index' | 'front_facing' | 'frag_depth' | 'sample_index' | 'sample_mask' | 'local_invocation_id' | 'local_invocation_index' | 'global_invocation_id' | 'workgroup_id' | 'num_workgroups' | 'clip_distances'",
        type: "string",
    },

    BaseGpuShader: {
        wgslKind: "'shader'",
        entryPoint: "string",
        shaderBindings: /^(?:\d+:\d+(?:,\d+)*(?:;\d+:\d+(?:,\d+)*)*)?$/,
    },

    GpuComputeShader: {
        "...": "BaseGpuShader",
        stage: "'compute'",
        workgroupSize: "(number.integer >= 1)[] == 3",
    },

    GpuRenderShader: {
        "...": "BaseGpuShader",
        stage: "'vertex' | 'fragment'",
    },

    GpuShader:
        "GpuComputeShader | GpuRenderShader",

    WgslMeta: {
        "wgsl?": "GpuBinding | GpuShader | GpuOverride | GpuBuiltin"
    }
});

export const WgslMeta = wgslMeta.WgslMeta;