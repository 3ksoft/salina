// Bufory trzymają SPAKOWANE słowa (typy z polami bool nie są host-shareable jako
// struct w storage). Czytamy raw array<u32,N> i rozpakowujemy przez unpack_* (jak engine compute).
@group(0) @binding(0) var<storage, read> particles: array<array<u32, 14>>;
@group(0) @binding(1) var<uniform> renderParams: RenderParams;
@group(0) @binding(2) var<storage, read> simulation: Simulation;
@group(0) @binding(3) var<storage, read> constraints: array<Constraint>;
@group(0) @binding(4) var<storage, read> mpm_particles: array<array<u32, 18>>;
// Kolory obiektów XPBD 1:1 z excalidraw (background/stroke elementu), indeksowane objectId.
// Alpha 0 = brak wpisu → neutralny fallback w vs_particle. Wypełnia Renderer.setObjectColors.
@group(0) @binding(5) var<storage, read> object_colors: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> mesh_faces: array<array<u32, 5>>;
@group(0) @binding(7) var<storage, read> structural_degree_window: array<u32>;

const OVERLAY_MODE_NONE: u32 = 0u;
const OVERLAY_MODE_THERMAL: u32 = 1u;
const OVERLAY_MODE_TURBO: u32 = 2u;
const OVERLAY_MODE_VELOCITY: u32 = 3u;
const OVERLAY_MODE_WETNESS: u32 = 4u;
const DEBUG_FLAGS_SHOW_CONSTRAINTS: u32 = 1u;
const DEBUG_FLAGS_SHOW_ALL_PARTICLES: u32 = 2u;
const DEBUG_FLAGS_SHOW_STRUCTURAL_DEGREE: u32 = 8u;
const DEBUG_FLAGS_SHOW_BOUNDARIES: u32 = 16u;
const MESH_TRI_BREAK_RATIO: f32 = 3.0;
const AREA_CONSTRAINT_INVALID_IDX: u32 = 0xFFFFFFFFu;

// Kolory MPM switchują po WYGENEROWANYCH stałych MpmType_* (schema.wgsl, prependowany przed
// tym plikiem). Wcześniej lokalne stałe (water=0, methane=1, …) były rozjechane z kanonicznym
// enumem (co=0 … water=10) → materiały renderowały się CUDZYMI kolorami.

struct RenderParams {
	viewProj: mat4x4<f32>,
	overlayMode: u32,
	minVal: f32,
	maxVal: f32,
	debugFlags: u32,
	viewport: vec2<f32>,
};

struct EditorVertexInput {
	@location(0) position: vec2<f32>,
	@location(1) color: vec4<f32>,
	@location(2) space: f32,
};

struct EditorVertexOutput {
	@builtin(position) pos: vec4<f32>,
	@location(0) color: vec4<f32>,
};

@vertex
fn vs_editor(input: EditorVertexInput) -> EditorVertexOutput {
	var out: EditorVertexOutput;
	if (input.space > 0.5) {
		let viewport = max(renderParams.viewport, vec2<f32>(1.0));
		let clip = vec2<f32>(
			input.position.x / viewport.x * 2.0 - 1.0,
			1.0 - input.position.y / viewport.y * 2.0,
		);
		out.pos = vec4<f32>(clip, 0.0, 1.0);
	} else {
		out.pos = renderParams.viewProj * vec4<f32>(input.position, 0.0, 1.0);
	}
	out.color = input.color;
	return out;
}

@fragment
fn fs_editor(input: EditorVertexOutput) -> @location(0) vec4<f32> {
	return input.color;
}

fn debug_color_from_index(i: u32) -> vec3<f32> {
	let h = fract(f32(i) * 0.6180339887);
	let s = 0.7;
	let v = 0.95;
	let c = v * s;
	let h6 = h * 6.0;
	let x = c * (1.0 - abs(h6 - 2.0 * floor(h6 * 0.5) - 1.0));
	let m = v - c;
	var rgb = vec3<f32>(0.0);
	if (h6 < 1.0)      { rgb = vec3<f32>(c, x, 0.0); }
	else if (h6 < 2.0) { rgb = vec3<f32>(x, c, 0.0); }
	else if (h6 < 3.0) { rgb = vec3<f32>(0.0, c, x); }
	else if (h6 < 4.0) { rgb = vec3<f32>(0.0, x, c); }
	else if (h6 < 5.0) { rgb = vec3<f32>(x, 0.0, c); }
	else               { rgb = vec3<f32>(c, 0.0, x); }
	return rgb + vec3<f32>(m);
}

struct VertexOutput {
	@builtin(position) pos: vec4<f32>,
	@location(0) uv: vec2<f32>,
	@location(1) @interpolate(flat) material: u32,
	@location(2) @interpolate(flat) alive: u32,
	@location(3) color: vec4<f32>,
};

fn colormap_turbo(t_raw: f32) -> vec4<f32> {
	let t = clamp(t_raw, 0.0, 1.0);
	let r = clamp(3.0 - abs(t * 6.0 - 4.5) - abs(t * 6.0 - 4.5), 0.0, 1.0);
	let g = clamp(2.0 - abs(t * 6.0 - 3.0), 0.0, 1.0);
	let b = clamp(3.0 - abs(t * 6.0 - 1.5) - abs(t * 6.0 - 1.5), 0.0, 1.0);
	return vec4<f32>(r, g, b, 1.0);
}

fn colormap_thermal(t_raw: f32) -> vec4<f32> {
	let t = clamp(t_raw, 0.0, 1.0);
	var r = 0.0;
	var g = 0.0;
	var b = 0.0;
	if (t < 0.33) {
		r = (t / 0.33);
	} else if (t < 0.66) {
		r = 1.0;
		g = ((t - 0.33) / 0.33);
	} else {
		r = 1.0;
		g = 1.0;
		b = ((t - 0.66) / 0.34);
	}
	return vec4<f32>(r, g, b, 1.0);
}

fn colormap_wetness(t_raw: f32) -> vec4<f32> {
	let t = clamp(t_raw, 0.0, 1.0);
	return mix(vec4<f32>(0.6, 0.8, 1.0, 0.3), vec4<f32>(0.0, 0.1, 0.6, 1.0), t);
}

fn get_overlay_color(base_color: vec4<f32>, value: f32, min_v: f32, max_v: f32, mode: u32) -> vec4<f32> {
	if (mode == 0u) { return base_color; }
	let t = (value - min_v) / max(max_v - min_v, 1e-5);
	if (mode == 1u) {
		return colormap_thermal(t);
	}
	if (mode == 2u) {
		return colormap_turbo(t);
	}
	if (mode == 3u) {
		return colormap_turbo(t);
	}
	if (mode == 4u) {
		return colormap_wetness(t);
	}
	return base_color;
}

@vertex
fn vs_particle(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VertexOutput {
	let p = unpack_particle(particles[ii]);
	let pos = p.pos;
	let prevPos = p.prevPos;
	let mass = p.mass;
	let radius = p.radius;
	let temp = p.temp;
	let material = p.material;
	let objectId = p.objectId;
	let wetness = p.wetness;

	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	let uv = quad[vi];
	let r = radius + 0.05;
	let world = pos + uv * r;

	var out: VertexOutput;
	out.pos = renderParams.viewProj * vec4<f32>(world, 0.0, 1.0);
	out.uv = uv;
	out.material = material;
	// Cząstki z masą zawsze widoczne (mesh-triangles usunięto w reorg → mesh renderujemy jako cząstki).
	out.alive = select(OVERLAY_MODE_NONE, 1u, mass > 0.0);

	var val: f32 = 0.0;
	if (renderParams.overlayMode == OVERLAY_MODE_THERMAL) {
		val = temp;
	} else if (renderParams.overlayMode == OVERLAY_MODE_TURBO) {
		val = mass;
	} else if (renderParams.overlayMode == OVERLAY_MODE_VELOCITY) {
		val = length(pos - prevPos) / 0.016f;
	} else if (renderParams.overlayMode == OVERLAY_MODE_WETNESS) {
		val = f32(wetness);
	}
	var base_color = object_base_color(objectId);
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_ALL_PARTICLES) != 0u) {
		base_color = vec4<f32>(debug_color_from_index(objectId), 1.0);
	}
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_STRUCTURAL_DEGREE) != 0u) {
		let degreeRaw = structural_degree_window[ii];
		let degree = degreeRaw & 0xffffu;
		if ((degreeRaw & 0x80000000u) != 0u) {
			base_color = vec4<f32>(0.25, 0.55, 1.0, 1.0); // line/rope
		} else if ((degreeRaw & 0x40000000u) != 0u) {
			base_color = vec4<f32>(0.20, 0.90, 1.0, 1.0); // anchor
		} else if (degree == 0u) {
			base_color = vec4<f32>(1.0, 0.15, 0.10, 1.0); // sierota
		} else if (degree == 1u) {
			base_color = vec4<f32>(1.0, 0.50, 0.05, 1.0); // dangler
		} else if (degree == 2u) {
			base_color = vec4<f32>(1.0, 0.90, 0.10, 1.0);
		} else {
			base_color = vec4<f32>(0.20, 0.90, 0.35, 1.0);
		}
	}
	out.color = get_overlay_color(base_color, val, renderParams.minVal, renderParams.maxVal, renderParams.overlayMode);

	return out;
}

// Kolor cząstki XPBD: 1:1 z excalidraw (object_colors[objectId], alpha>0 = wpis istnieje),
// fallback neutralna szarość dla cząstek bez elementu źródłowego (np. spawnowane z kodu).
fn object_base_color(object_id: u32) -> vec4<f32> {
	if (object_id < arrayLength(&object_colors)) {
		let c = object_colors[object_id];
		if (c.a > 0.0) { return c; }
	}
	return vec4<f32>(0.80, 0.82, 0.88, 1.0);
}

// Paleta MPM na kanonicznym MpmType (co=0 … water=10). Rozgrzane >400° przechodzi w żar
// niezależnie od materiału (lava w spoczynku ~1200° = hot-path).
fn material_color_mpm(m: u32, temp: f32) -> vec3<f32> {
	if (temp > 400.0) {
		let t = clamp((temp - 400.0) / 800.0, 0.0, 1.0);
		let hot = vec3<f32>(1.00, 0.95, 0.40);
		let mid = vec3<f32>(1.00, 0.35, 0.00);
		let cold = vec3<f32>(0.75, 0.05, 0.00);
		return mix(mix(cold, mid, t), hot, max(0.0, t - 0.5));
	}
	switch (m) {
		// Płyny
		case MpmType_water: { return vec3<f32>(0.392, 0.710, 0.965); }
		case MpmType_oil: { return vec3<f32>(0.820, 0.640, 0.220); }
		case MpmType_lava: { return vec3<f32>(0.850, 0.300, 0.050); }
		// Granulaty
		case MpmType_gravel: { return vec3<f32>(0.560, 0.560, 0.590); }
		case MpmType_junk: { return vec3<f32>(0.470, 0.430, 0.400); }
		case MpmType_splinter: { return vec3<f32>(0.720, 0.550, 0.350); }
		// Gazy (pastelowe; fs obniża im alpha)
		case MpmType_steam: { return vec3<f32>(0.914, 0.925, 0.937); }
		case MpmType_oxygen: { return vec3<f32>(0.698, 0.949, 0.733); }
		case MpmType_nitrogen: { return vec3<f32>(0.600, 0.914, 0.949); }
		case MpmType_methane: { return vec3<f32>(0.816, 0.749, 1.000); }
		case MpmType_co: { return vec3<f32>(0.933, 0.745, 0.980); }
		default: { return vec3<f32>(1.00, 0.00, 1.00); }
	}
}

@fragment
fn fs_particle(in: VertexOutput) -> @location(0) vec4<f32> {
	if (in.alive == 0u) { discard; }
	let d = length(in.uv) - 1.0;
	if (d > 0.0) { discard; }
	let edge = smoothstep(0.05, -0.05, d);
	return vec4<f32>(in.color.rgb, in.color.a * edge);
}

struct MpmOut {
	@builtin(position) pos: vec4<f32>,
	@location(0) uv: vec2<f32>,
	@location(1) @interpolate(flat) material: u32,
	@location(2) @interpolate(flat) alive: u32,
	@location(3) temp: f32,
	@location(4) color: vec4<f32>,
};

@vertex
fn vs_mpm_particle(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> MpmOut {
	let mp = unpack_mpm_particle(mpm_particles[ii]);
	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	let uv = quad[vi];
	let r = mp.radius * sqrt(max(mp.J, 0.0)) + 0.02;
	let world = mp.pos + uv * r;
	var out: MpmOut;
	out.pos = renderParams.viewProj * vec4<f32>(world, 0.0, 1.0);
	out.uv = uv;
	out.material = mp.material;
	out.alive = select(0u, 1u, mp.mass > 0.0);
	// W widoku domyślnym płyny i gazy renderuje composite metaballs — dyski tylko w overlayach.
	if (renderParams.overlayMode == OVERLAY_MODE_NONE &&
		(is_mpm_fluid(mp.material) || is_mpm_gas(mp.material))) {
		out.alive = 0u;
	}
	out.temp = mp.temp;

	var val: f32 = 0.0;
	if (renderParams.overlayMode == 1u) {
		val = mp.temp;
	} else if (renderParams.overlayMode == 2u) {
		val = mp.J;
	} else if (renderParams.overlayMode == 3u) {
		val = length(mp.vel);
	} else if (renderParams.overlayMode == 4u) {
		val = 0.0;
	}
	var phase_color = material_color_mpm(mp.material, mp.temp);
	if (mp.material == MpmType_water) {
		phase_color = mix(phase_color, vec3<f32>(0.72, 0.88, 1.0), clamp(mp.solidFraction, 0.0, 1.0));
	}
	let mpm_base_color = vec4<f32>(phase_color, 1.0);
	out.color = get_overlay_color(mpm_base_color, val, renderParams.minVal, renderParams.maxVal, renderParams.overlayMode);

	return out;
}

// ===== Płyny i gazy: screen-space metaballs (splat gęstości → blur → composite) =====
// Pass 1 (vs/fs_mpm_splat, MRT): każda cząstka płynu/gazu addytywnie akumuluje ważony kolor
// i wagę kernela do half-res RGBA16F (rgb = kolor·w, a = w) — płyny do target 0, gazy do
// target 1 (osobne pola gęstości: para nie może podbijać gęstości wodzie). Pass 2: tent-blur
// (gazy dostają szerszy, rozstrzelony — tłumi rozedrganie cząstek gazowych). Pass 3
// (fullscreen): płyny = próg izopowierzchni + kontur (ciemniejszy fill, spójnie z krawędziami
// trójkątów XPBD); gazy = miękka chmura bez progu i konturu, alpha ∝ gęstość, rysowana POD
// płynami. Kanał a (gęstość) zostaje dostępny pod przyszły efekt zależny od głębokości.
// Sypkie renderują się nadal jako dyski (vs_mpm_particle); w trybach overlay wszystko wraca
// do dysków (debug ma pokazywać cząstki).

fn is_mpm_fluid(m: u32) -> bool {
	return m == MpmType_water || m == MpmType_oil || m == MpmType_lava;
}

fn is_mpm_gas(m: u32) -> bool {
	return m == MpmType_steam || m == MpmType_oxygen || m == MpmType_nitrogen ||
		m == MpmType_methane || m == MpmType_co;
}

// Promień kernela splatu względem promienia wizualnego cząstki: >1, żeby sąsiednie cząstki
// zlewały się w ciągłą powierzchnię zanim się dotkną. Gazy szerzej — są rzadsze i rozedrgane,
// szeroki kernel uśrednia je w spokojną chmurę.
const FLUID_KERNEL_SCALE: f32 = 3.2;
const GAS_KERNEL_SCALE: f32 = 4.0;
// Próg gęstości izopowierzchni płynu (kernel poly6-like ma 1.0 w centrum cząstki).
const FLUID_ISO_THRESHOLD: f32 = 0.55;
// Szerokość konturu w pikselach ekranu (niezależna od zoomu dzięki fwidth).
const FLUID_STROKE_PX: f32 = 2.5;
// Gazy: rampa alpha na gęstości (próg widoczności → pełne krycie) i maksymalne krycie chmury.
const GAS_ALPHA_MIN_D: f32 = 0.12;
const GAS_ALPHA_FULL_D: f32 = 1.4;
const GAS_ALPHA_MAX: f32 = 0.5;

struct MpmSplatOut {
	@builtin(position) pos: vec4<f32>,
	@location(0) uv: vec2<f32>,
	@location(1) color: vec3<f32>,
	@location(2) @interpolate(flat) is_gas: u32,
};

struct MpmSplatFrag {
	@location(0) fluid: vec4<f32>,
	@location(1) gas: vec4<f32>,
};

@vertex
fn vs_mpm_splat(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> MpmSplatOut {
	let mp = unpack_mpm_particle(mpm_particles[ii]);
	let fluid = is_mpm_fluid(mp.material);
	let gas = is_mpm_gas(mp.material);
	var out: MpmSplatOut;
	if ((!fluid && !gas) || mp.mass <= 0.0) {
		// Degeneracja: wszystkie wierzchołki w jednym punkcie → zero fragmentów.
		out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
		out.uv = vec2<f32>(0.0);
		out.color = vec3<f32>(0.0);
		out.is_gas = 0u;
		return out;
	}
	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	let uv = quad[vi];
	// Clamp J: gazy przy ekspansji potrafią mocno odjechać — kernel nie może eksplodować.
	let scale = select(FLUID_KERNEL_SCALE, GAS_KERNEL_SCALE, gas);
	let r = (mp.radius * sqrt(clamp(mp.J, 0.0, 4.0)) + 0.02) * scale;
	let world = mp.pos + uv * r;
	out.pos = renderParams.viewProj * vec4<f32>(world, 0.0, 1.0);
	out.uv = uv;
	var phase_color = material_color_mpm(mp.material, mp.temp);
	if (mp.material == MpmType_water) {
		phase_color = mix(phase_color, vec3<f32>(0.72, 0.88, 1.0), clamp(mp.solidFraction, 0.0, 1.0));
	}
	out.color = phase_color;
	out.is_gas = select(0u, 1u, gas);
	return out;
}

@fragment
fn fs_mpm_splat(in: MpmSplatOut) -> MpmSplatFrag {
	let r2 = dot(in.uv, in.uv);
	if (r2 >= 1.0) { discard; }
	// Kernel poly6-like: gładki, 1.0 w centrum, 0 na brzegu — pole gęstości bez blura.
	let t = 1.0 - r2;
	let w = t * t;
	let splat = vec4<f32>(in.color * w, w);
	var out: MpmSplatFrag;
	// Blend addytywny: zera = brak wkładu do drugiego targetu.
	out.fluid = select(splat, vec4<f32>(0.0), in.is_gas == 1u);
	out.gas = select(vec4<f32>(0.0), splat, in.is_gas == 1u);
	return out;
}

@group(1) @binding(0) var fluid_tex: texture_2d<f32>;
@group(1) @binding(1) var fluid_samp: sampler;

struct FullscreenOut {
	@builtin(position) pos: vec4<f32>,
	@location(0) uv: vec2<f32>,
};

@vertex
fn vs_fullscreen(@builtin(vertex_index) vi: u32) -> FullscreenOut {
	// Fullscreen triangle bez vertex buffera.
	let p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
	var out: FullscreenOut;
	out.pos = vec4<f32>(p[vi], 0.0, 1.0);
	out.uv = vec2<f32>(p[vi].x * 0.5 + 0.5, 0.5 - p[vi].y * 0.5);
	return out;
}

// Tent-blur 3×3 pola gęstości (half-res) między splatem a composite: gęstość z cząstek jest
// szumowa wokół progu (nierówne rozmieszczenie, J), co robi pinhole'e w tafli — a stroke
// obrysowuje każdą mikrodziurę i ją uwypukla. Blur zamyka dziury i wygładza izolinię.
fn tent_blur(uv: vec2<f32>, step_texels: f32) -> vec4<f32> {
	let texel = step_texels / vec2<f32>(textureDimensions(fluid_tex));
	var acc = vec4<f32>(0.0);
	for (var dy = -1; dy <= 1; dy++) {
		for (var dx = -1; dx <= 1; dx++) {
			let w = f32((2 - abs(dx)) * (2 - abs(dy))); // tent: 4/2/1
			acc += w * textureSample(fluid_tex, fluid_samp, uv + vec2<f32>(f32(dx), f32(dy)) * texel);
		}
	}
	return acc / 16.0;
}

@fragment
fn fs_fluid_blur(in: FullscreenOut) -> @location(0) vec4<f32> {
	return tent_blur(in.uv, 1.0);
}

// Gazy: ten sam tent, ale rozstrzelony (krok 2 texele) — szersze wygładzenie tłumi
// rozedrganie cząstek gazowych między klatkami.
@fragment
fn fs_gas_blur(in: FullscreenOut) -> @location(0) vec4<f32> {
	return tent_blur(in.uv, 2.0);
}

@fragment
fn fs_fluid_composite(in: FullscreenOut) -> @location(0) vec4<f32> {
	let s = textureSample(fluid_tex, fluid_samp, in.uv);
	let d = s.a;
	// Odległość od izolinii w ~pikselach ekranu (fwidth → niezależne od zoomu i half-res).
	let px = (d - FLUID_ISO_THRESHOLD) / max(fwidth(d), 1e-4);
	let alpha = clamp(px + 0.5, 0.0, 1.0);
	if (alpha <= 0.003) { discard; }
	// Średni kolor zakumulowanych kernelów — płyny mieszają się na granicach.
	let fill = s.rgb / max(d, 1e-4);
	let stroke = 1.0 - smoothstep(FLUID_STROKE_PX * 0.6, FLUID_STROKE_PX, px);
	let rgb = mix(fill, fill * 0.42, stroke);
	return vec4<f32>(rgb, alpha);
}

// Miękka chmura gazu: bez progu i konturu, krycie rośnie z gęstością do GAS_ALPHA_MAX.
// smoothstep od GAS_ALPHA_MIN_D odcina szumowy ogon pojedynczych rozedrganych cząstek.
@fragment
fn fs_gas_composite(in: FullscreenOut) -> @location(0) vec4<f32> {
	let s = textureSample(fluid_tex, fluid_samp, in.uv);
	let d = s.a;
	let alpha = GAS_ALPHA_MAX * smoothstep(GAS_ALPHA_MIN_D, GAS_ALPHA_FULL_D, d);
	if (alpha <= 0.003) { discard; }
	let fill = s.rgb / max(d, 1e-4);
	return vec4<f32>(fill, alpha);
}

@fragment
fn fs_mpm_particle(in: MpmOut) -> @location(0) vec4<f32> {
	if (in.alive == 0u) { discard; }
	let d = length(in.uv) - 1.0;
	if (d > 0.0) { discard; }
	let color = in.color.rgb;
	var alpha = smoothstep(0.05, -0.05, d) * in.color.a;
	if (in.material == MpmType_methane ||
	    in.material == MpmType_co      ||
	    in.material == MpmType_steam   ||
	    in.material == MpmType_oxygen  ||
	    in.material == MpmType_nitrogen) {
		alpha = alpha * 0.45;
	}
	return vec4<f32>(color, alpha);
}

struct ConstraintLineOut {
	@builtin(position) pos: vec4<f32>,
	@location(0) @interpolate(flat) color: vec3<f32>,
	@location(1) @interpolate(flat) alive: u32,
};

@vertex
fn vs_constraint(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ConstraintLineOut {
	let c = constraints[ii];
	let tag = get_constraint_tag(c);
	var out: ConstraintLineOut;
	out.alive = 1u;
	var pA = vec2<f32>(0.0);
	var pB = vec2<f32>(0.0);
	var colorIdx: u32 = 0u;
	var broken = false;
	var is_boundary = false;
	if (tag == ConstraintTag_DistanceConstraint) {
		let dc = unpack_constraint_as_distance_constraint(c);
		broken = dc.broken != 0u;
		pA = unpack_particle(particles[dc.idxA]).pos;
		pB = unpack_particle(particles[dc.idxB]).pos;
		colorIdx = dc.color;
		is_boundary = dc.isBoundary != 0u;
		if (vi >= 2u) { out.alive = 0u; }
	} else if (tag == ConstraintTag_AreaConstraint) {
		let ac = unpack_constraint_as_area_constraint(c);
		broken = ac.broken != 0u;
		let edge = vi / 2u;
		var ia = ac.idxA;
		var ib = ac.idxB;
		if (edge == 1u) { ia = ac.idxB; ib = ac.idxC; }
		else if (edge == 2u) { ia = ac.idxC; ib = ac.idxA; }
		pA = unpack_particle(particles[ia]).pos;
		pB = unpack_particle(particles[ib]).pos;
		colorIdx = ac.color;
	} else if (tag == ConstraintTag_BendingConstraint) {
		let bc = unpack_constraint_as_bending_constraint(c);
		broken = bc.broken != 0u;
		if (vi < 2u) {
			pA = unpack_particle(particles[bc.idxA]).pos;
			pB = unpack_particle(particles[bc.idxB]).pos;
		} else if (vi < 4u) {
			pA = unpack_particle(particles[bc.idxB]).pos;
			pB = unpack_particle(particles[bc.idxC]).pos;
		} else {
			out.alive = 0u;
		}
		colorIdx = bc.color;
	} else {
		out.alive = 0u;
	}
	// Zerwany constraint może nadal reprezentować boundary pęknięcia. Ukrywamy go
	// w zwykłym widoku constraintów, ale pokazujemy w dedykowanym trybie Bounds.
	if (broken && (!is_boundary || (renderParams.debugFlags & DEBUG_FLAGS_SHOW_BOUNDARIES) == 0u)) {
		out.alive = 0u;
	}
	let p = select(pA, pB, (vi & 1u) == 1u);
	out.pos = renderParams.viewProj * vec4<f32>(p, 0.0, 1.0);
	// Faktyczny kolor grafu używany przez solveConstraints. Constrainty o tym samym
	// kolorze są rozwiązywane w jednym dispatchu, więc nie mogą współdzielić cząstki.
	out.color = debug_color_from_index(colorIdx);
	// Tryb boundaries: brzegowe distance-constrainty (isBoundary — kolizje z MPM) na magenta;
	// reszta widoczna tylko gdy równolegle włączony pełny widok constraintów.
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_BOUNDARIES) != 0u) {
		if (is_boundary) {
			out.color = vec3<f32>(1.0, 0.15, 0.65);
		} else if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_CONSTRAINTS) == 0u) {
			out.alive = 0u;
		}
	}
	return out;
}

@fragment
fn fs_constraint(in: ConstraintLineOut) -> @location(0) vec4<f32> {
	if (in.alive == 0u) { discard; }
	return vec4<f32>(in.color, 0.85);
}

struct MeshTriOut {
	@builtin(position) pos: vec4<f32>,
	@location(0) @interpolate(flat) material: u32,
	@location(1) color: vec4<f32>,
	@location(2) @interpolate(flat) alive: u32,
	@location(3) bary: vec3<f32>,
	@location(4) @interpolate(flat) damage: f32,
};

@vertex
fn vs_mesh_triangle(@builtin(vertex_index) vi: u32) -> MeshTriOut {
	// Render czyta dokładnie tę samą topologię, którą seam split przepisuje na GPU
	// i updateMeshBoundaries wykorzystuje do kolizji. Constraint area nie jest geometrią.
	let faceIdx = vi / 3u;
	let vtxInTri = vi % 3u;

	var out: MeshTriOut;
	out.alive = 0u;
	out.pos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
	out.bary = vec3<f32>(0.0);
	out.damage = 0.0;

	let face = unpack_mesh_face(mesh_faces[faceIdx]);
	if (face.alive == 0u) { return out; }

	var pi: u32 = face.idxA;
	if (vtxInTri == 1u) { pi = face.idxB; }
	else if (vtxInTri == 2u) { pi = face.idxC; }
	let p = unpack_particle(particles[pi]);

	out.pos = renderParams.viewProj * vec4<f32>(p.pos, 0.0, 1.0);
	out.material = p.material;
	out.alive = 1u;
	// Barycentryki do cieniowania krawędzi (1 na "swoim" wierzchołku, 0 na przeciwległej krawędzi).
	if (vtxInTri == 0u) { out.bary = vec3<f32>(1.0, 0.0, 0.0); }
	else if (vtxInTri == 1u) { out.bary = vec3<f32>(0.0, 1.0, 0.0); }
	else { out.bary = vec3<f32>(0.0, 0.0, 1.0); }
	let pa = unpack_particle(particles[face.idxA]);
	let pb = unpack_particle(particles[face.idxB]);
	let pc = unpack_particle(particles[face.idxC]);
	out.damage = f32(max(pa.damage, max(pb.damage, pc.damage))) / 255.0;

	var val: f32 = 0.0;
	if (renderParams.overlayMode == OVERLAY_MODE_THERMAL) {
		val = p.temp;
	} else if (renderParams.overlayMode == OVERLAY_MODE_TURBO) {
		val = p.mass;
	} else if (renderParams.overlayMode == OVERLAY_MODE_VELOCITY) {
		val = length(p.pos - p.prevPos) / 0.016f;
	} else if (renderParams.overlayMode == OVERLAY_MODE_WETNESS) {
		val = f32(p.wetness);
	}
	var base_color = object_base_color(p.objectId);
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_ALL_PARTICLES) != 0u) {
		base_color = vec4<f32>(debug_color_from_index(p.objectId), 1.0);
	}
	out.color = get_overlay_color(base_color, val, renderParams.minVal, renderParams.maxVal, renderParams.overlayMode);

	return out;
}

@fragment
fn fs_mesh_triangle(in: MeshTriOut) -> @location(0) vec4<f32> {
	if (in.alive == 0u) { discard; }
	// Cieniowanie krawędzi: delikatnie ciemniejszy rant każdego trójkąta → bryła ma czytelną
	// wewnętrzną strukturę zamiast płaskiej plamy. fwidth = AA niezależne od zoomu.
	let edge_dist = min(in.bary.x, min(in.bary.y, in.bary.z));
	let w = fwidth(edge_dist) * 1.5;
	let edge = smoothstep(0.0, w * 2.0, edge_dist);
	var rgb = in.color.rgb * mix(0.72, 1.0, edge);
	// Tint pęknięcia: narastający damage przyciemnia i czerwieni trójkąt ZANIM pęknie —
	// widać, gdzie mesh zaraz się rozsypie.
	rgb = mix(rgb, vec3<f32>(0.45, 0.08, 0.05), clamp(in.damage, 0.0, 1.0) * 0.65);
	return vec4<f32>(rgb, in.color.a);
}

struct ZoneVertex {
	@builtin(position) pos: vec4<f32>,
	@location(0) localPos: vec2<f32>,
	@location(1) @interpolate(flat) params: vec4<f32>,
	@location(2) @interpolate(flat) shape: u32,
	@location(3) @interpolate(flat) alive: u32,
	@location(4) color: vec4<f32>,
};

fn make_zone_vertex(
	vi: u32,
	center: vec2<f32>,
	rotation: f32,
	size: vec4<f32>,
	shape: u32,
	color: vec4<f32>,
	alive: bool,
) -> ZoneVertex {
	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	var ext = size.xy;
	if (shape == SdfShape_circle) {
		ext = vec2<f32>(size.x, size.x);
	}
	let local = quad[vi] * (ext + vec2<f32>(0.05));
	let c = cos(rotation);
	let s = sin(rotation);
	let world = center + vec2<f32>(local.x * c - local.y * s, local.x * s + local.y * c);
	var out: ZoneVertex;
	out.pos = renderParams.viewProj * vec4<f32>(world, 0.0, 1.0);
	out.localPos = local;
	out.params = size;
	out.shape = shape;
	out.alive = select(0u, 1u, alive);
	out.color = color;
	return out;
}

@vertex
fn vs_force_zone(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ZoneVertex {
	let obj = simulation.forces[ii];
	let f = unpack_game_object_as_force(obj);
	return make_zone_vertex(
		vi,
		f.pos,
		f.rotation,
		f.size,
		f.shape,
		vec4<f32>(0.35, 0.58, 1.0, 0.22),
		get_game_object_tag(obj) == GameObjectTag_Force && f.enabled != 0u,
	);
}

@vertex
fn vs_heater_zone(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ZoneVertex {
	let obj = simulation.heaters[ii];
	let h = unpack_game_object_as_heater(obj);
	return make_zone_vertex(
		vi,
		h.pos,
		h.rotation,
		h.size,
		h.shape,
		vec4<f32>(1.0, 0.42, 0.12, 0.24),
		get_game_object_tag(obj) == GameObjectTag_Heater && h.enabled != 0u,
	);
}

@vertex
fn vs_absorber_zone(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ZoneVertex {
	let obj = simulation.absorbers[ii];
	let a = unpack_game_object_as_absorber(obj);
	return make_zone_vertex(
		vi,
		a.pos,
		a.rotation,
		a.size,
		a.shape,
		vec4<f32>(0.20, 0.92, 0.65, 0.24),
		get_game_object_tag(obj) == GameObjectTag_Absorber && a.enabled != 0u,
	);
}

@fragment
fn fs_zone(in: ZoneVertex) -> @location(0) vec4<f32> {
	if (in.alive == 0u) { discard; }
	var d: f32;
	let s = in.params;
	if (in.shape == SdfShape_circle) {
		d = length(in.localPos) - s.x;
	} else if (in.shape == SdfShape_ellipse) {
		let k0 = length(in.localPos / s.xy);
		let k1 = length(in.localPos / (s.xy * s.xy));
		d = k0 * (k0 - 1.0) / max(k1, 1e-6);
	} else if (in.shape == SdfShape_rhombus) {
		let b = s.xy;
		let q = abs(in.localPos);
		let hh = clamp((-2.0 * (q.x * b.x - q.y * b.y) + (b.x * b.x - b.y * b.y)) / dot(b, b), -1.0, 1.0);
		let dv = q - 0.5 * b * vec2<f32>(1.0 - hh, 1.0 + hh);
		d = length(dv) * sign(q.x * b.y + q.y * b.x - b.x * b.y);
	} else {
		// box / rounded_box — prostokątny fill (SDF boxa)
		let q = abs(in.localPos) - s.xy;
		d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
	}
	if (d > 0.0) { discard; }
	let edge = smoothstep(0.25, 0.0, abs(d));
	return vec4<f32>(in.color.rgb, max(in.color.a, edge * 0.45));
}
