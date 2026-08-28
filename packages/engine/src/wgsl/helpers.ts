import { generic, Hkt, type, type Type } from "arktype";

const BUFFER_BINDING_USAGES = [
	"uniform",
	"storage-read",
	"storage-write",
	"storage",
] as const;

const TEXTURE_VIEW_DIMENSIONS = [
	"1d",
	"2d",
	"2d-array",
	"cube",
	"cube-array",
	"3d",
] as const;

const STORAGE_TEXTURE_VIEW_DIMENSIONS = [
	"1d",
	"2d",
	"2d-array",
	"3d",
] as const;

const STORAGE_TEXTURE_ACCESSES = [
	"write-only",
	"read-only",
	"read-write",
] as const;

const TEXTURE_SAMPLE_TYPES = [
	"float",
	"unfilterable-float",
	"depth",
	"sint",
	"uint",
] as const;

const SAMPLER_TYPES = [
	"filtering",
	"non-filtering",
	"comparison",
] as const;

const STORAGE_TEXTURE_FORMATS = [
	"r32float",
	"r32sint",
	"r32uint",
	"rg32float",
	"rg32sint",
	"rg32uint",
	"rgba16float",
	"rgba16sint",
	"rgba16uint",
	"rgba32float",
	"rgba32sint",
	"rgba32uint",
	"rgba8unorm",
	"rgba8snorm",
	"rgba8uint",
	"rgba8sint",
] as const;

type TextureViewDimension = (typeof TEXTURE_VIEW_DIMENSIONS)[number];
type StorageTextureViewDimension =
	(typeof STORAGE_TEXTURE_VIEW_DIMENSIONS)[number];
type StorageTextureAccess = (typeof STORAGE_TEXTURE_ACCESSES)[number];
type TextureSampleType = (typeof TEXTURE_SAMPLE_TYPES)[number];
type SamplerType = (typeof SAMPLER_TYPES)[number];
type StorageTextureFormat = (typeof STORAGE_TEXTURE_FORMATS)[number];

const TEXTURE_BINDING_USAGES = TEXTURE_VIEW_DIMENSIONS.map(
	(dimension) => `texture-${dimension}` as const,
);

const STORAGE_TEXTURE_BINDING_USAGES = STORAGE_TEXTURE_VIEW_DIMENSIONS.flatMap(
	(dimension) => [
		`storage-texture-${dimension}` as const,
		...STORAGE_TEXTURE_ACCESSES.map(
			(access) => `storage-texture-${dimension}-${access}` as const,
		),
	],
);

const BINDING_USAGES = [
	...BUFFER_BINDING_USAGES,
	"sampler",
	"external-texture",
	...TEXTURE_BINDING_USAGES,
	...STORAGE_TEXTURE_BINDING_USAGES,
] as const;

const BindingUsage = type.enumerated(...BINDING_USAGES);

const TEXTURE_VIEW_DIMENSION_SET = new Set<string>(
	TEXTURE_VIEW_DIMENSIONS,
);
const STORAGE_TEXTURE_VIEW_DIMENSION_SET = new Set<string>(
	STORAGE_TEXTURE_VIEW_DIMENSIONS,
);
const STORAGE_TEXTURE_FORMAT_SET = new Set<string>(
	STORAGE_TEXTURE_FORMATS,
);

function unitNumber(value: unknown, label: string): number {
	const unit = (value as { unit?: unknown } | undefined)?.unit;
	const result = Number(unit);

	if (!Number.isInteger(result) || result < 0) {
		throw new Error(
			`${label} must be a non-negative integer, received ${String(unit)}`,
		);
	}

	return result;
}

function unitString(value: unknown): string | undefined {
	const unit = (value as { unit?: unknown } | undefined)?.unit;
	return typeof unit === "string" ? unit : undefined;
}

function parseTextureSampleType(
	value: string | undefined,
): TextureSampleType {
	switch (value) {
		case undefined:
		case "f32":
		case "float":
			return "float";

		case "unfilterable-float":
			return "unfilterable-float";

		case "i32":
		case "sint":
			return "sint";

		case "u32":
		case "uint":
			return "uint";

		case "depth":
			return "depth";

		default:
			throw new Error(`Unsupported sampled texture type '${value}'`);
	}
}

function parseSamplerType(value: string | undefined): SamplerType {
	switch (value) {
		case undefined:
		case "filtering":
			return "filtering";

		case "non-filtering":
			return "non-filtering";

		case "comparison":
			return "comparison";

		default:
			throw new Error(`Unsupported sampler type '${value}'`);
	}
}

function parseStorageTextureUsage(usage: string): {
	viewDimension: StorageTextureViewDimension;
	access: StorageTextureAccess;
} {
	let tail = usage.slice("storage-texture-".length);
	let access: StorageTextureAccess = "write-only";

	for (const candidate of STORAGE_TEXTURE_ACCESSES) {
		const suffix = `-${candidate}`;

		if (tail.endsWith(suffix)) {
			tail = tail.slice(0, -suffix.length);
			access = candidate;
			break;
		}
	}

	if (!STORAGE_TEXTURE_VIEW_DIMENSION_SET.has(tail)) {
		throw new Error(
			`Unsupported storage texture dimension '${tail}'`,
		);
	}

	return {
		viewDimension: tail as StorageTextureViewDimension,
		access,
	};
}

function parseBindingUsage(
	group: number,
	binding: number,
	usageRaw: string,
	typeRaw: unknown,
) {
	const base = {
		gpuGroup: group,
		gpuBinding: binding,
	};

	const usage = usageRaw.toLowerCase();
	const typeValue = unitString(typeRaw)?.toLowerCase();

	switch (usage) {
		case "uniform":
			return {
				...base,
				wgslKind: "buffer" as const,
				type: "uniform" as const,
			};

		case "storage-read":
			return {
				...base,
				wgslKind: "buffer" as const,
				type: "read-only-storage" as const,
			};

		case "storage":
		case "storage-write":
			return {
				...base,
				wgslKind: "buffer" as const,
				type: "storage" as const,
			};

		case "sampler":
			return {
				...base,
				wgslKind: "sampler" as const,
				type: parseSamplerType(typeValue),
			};

		case "external-texture":
			return {
				...base,
				wgslKind: "external-texture" as const,
			};
	}

	if (usage.startsWith("storage-texture-")) {
		const { viewDimension, access } =
			parseStorageTextureUsage(usage);

		if (
			!typeValue ||
			!STORAGE_TEXTURE_FORMAT_SET.has(typeValue)
		) {
			throw new Error(
				`Storage texture '${usageRaw}' requires a supported format literal, received '${typeValue ?? "unknown"}'`,
			);
		}

		return {
			...base,
			wgslKind: "storage-texture" as const,
			format: typeValue as StorageTextureFormat,
			viewDimension,
			access,
		};
	}

	if (usage.startsWith("texture-")) {
		const viewDimension = usage.slice("texture-".length);

		if (!TEXTURE_VIEW_DIMENSION_SET.has(viewDimension)) {
			throw new Error(
				`Unsupported sampled texture dimension '${viewDimension}'`,
			);
		}

		return {
			...base,
			wgslKind: "texture" as const,
			sampleType: parseTextureSampleType(typeValue),
			viewDimension: viewDimension as TextureViewDimension,
			multisampled: false,
		};
	}

	throw new Error(`Unsupported GPU binding usage '${usageRaw}'`);
}

/**
 * Declares a WebGPU resource binding.
 *
 * Examples:
 * - Binding<0, 0, 'uniform', SimulationConfig>
 * - Binding<0, 1, 'storage-read', Particle[]>
 * - Binding<0, 2, 'texture-2d', 'float'>
 * - Binding<0, 3, 'storage-texture-3d', 'rgba16float'>
 * - Binding<0, 4, 'storage-texture-3d-read-write', 'rgba16float'>
 * - Binding<0, 5, 'sampler', 'filtering'>
 * - Binding<0, 6, 'external-texture', unknown>
 */
export const Binding = generic(
	["group", "number.integer >= 0"],
	["index", "number.integer >= 0"],
	["usage", BindingUsage],
	["t", "unknown"],
)(
	(args) => {
		const group = unitNumber(args.group, "Binding group");
		const binding = unitNumber(args.index, "Binding index");
		const usage = unitString(args.usage);

		if (!usage) {
			throw new Error(
				"Binding usage must be a string literal",
			);
		}

		return (args.t as Type).configure({
			wgsl: parseBindingUsage(
				group,
				binding,
				usage,
				args.t,
			),
		});
	},
	class extends Hkt<
		[group: number, index: number, usage: string, t: unknown]
	> {
		declare body: this[3];
	},
);

function shaderMarker(
	stage: "compute" | "vertex" | "fragment",
	entryPointRaw: unknown,
	bindGroupsRaw: unknown,
	workgroupSize?: [number, number, number],
) {
	const entryPoint = unitString(entryPointRaw);
	const shaderBindings = unitString(bindGroupsRaw);

	if (!entryPoint) {
		throw new Error(
			"Shader entry point must be a string literal",
		);
	}

	if (shaderBindings === undefined) {
		throw new Error(
			"Shader bindings must be a string literal",
		);
	}

	return type("string").configure({
		wgsl:
			stage === "compute"
				? {
						wgslKind: "shader",
						stage,
						entryPoint,
						shaderBindings,
						workgroupSize: workgroupSize!,
					}
				: {
						wgslKind: "shader",
						stage,
						entryPoint,
						shaderBindings,
					},
	});
}

/**
 * Declares a compute entry point. The scalar workgroup size is normalized
 * to the canonical [x, y, z] representation stored in WGSL metadata.
 */
export const ComputeShader = generic(
	["entryPoint", "string"],
	["bindGroups", "string"],
	["workgroupSize", "number.integer >= 1"],
)(
	(args) => {
		const size = unitNumber(
			args.workgroupSize,
			"Compute workgroup size",
		);

		return shaderMarker(
			"compute",
			args.entryPoint,
			args.bindGroups,
			[size, 1, 1],
		);
	},
	class extends Hkt<
		[
			entryPoint: string,
			bindGroups: string,
			workgroupSize: number,
		]
	> {
		declare body: string;
	},
);

export const VertexShader = generic(
	["entryPoint", "string"],
	["bindGroups", "string"],
)(
	(args) =>
		shaderMarker(
			"vertex",
			args.entryPoint,
			args.bindGroups,
		),
	class extends Hkt<
		[entryPoint: string, bindGroups: string]
	> {
		declare body: string;
	},
);

export const FragmentShader = generic(
	["entryPoint", "string"],
	["bindGroups", "string"],
)(
	(args) =>
		shaderMarker(
			"fragment",
			args.entryPoint,
			args.bindGroups,
		),
	class extends Hkt<
		[entryPoint: string, bindGroups: string]
	> {
		declare body: string;
	},
);
