// Bufory trzymają SPAKOWANE słowa (typy z polami bool nie są host-shareable jako
// struct w storage). Czytamy raw array<u32,N> i rozpakowujemy przez unpack_* (jak engine compute).
// Kolory obiektów XPBD 1:1 z excalidraw (background/stroke elementu), indeksowane objectId.
// Alpha 0 = brak wpisu → neutralny fallback w vs_particle. Wypełnia Renderer.setObjectColors.

const OVERLAY_MODE_NONE: u32 = 0u;
const OVERLAY_MODE_THERMAL: u32 = 1u;
const OVERLAY_MODE_TURBO: u32 = 2u;
const OVERLAY_MODE_VELOCITY: u32 = 3u;
const OVERLAY_MODE_WETNESS: u32 = 4u;
const DEBUG_FLAGS_SHOW_CONSTRAINTS: u32 = 1u;
const DEBUG_FLAGS_SHOW_ALL_PARTICLES: u32 = 2u;
const DEBUG_FLAGS_SHOW_STRUCTURAL_DEGREE: u32 = 8u;
const DEBUG_FLAGS_SHOW_BOUNDARIES: u32 = 16u;
// Renderer.showSpill: cząstka z wysypem (flags bity 25–29: MpmType + 1, ENGINE.PARTICLE_SPILL_*) w kolorze swojego MPM.
const DEBUG_FLAGS_SHOW_SPILL: u32 = 256u;
const PARTICLE_SPILL_SHIFT_R: u32 = 25u;
// Renderer.damageTint = false: ściany bez czerwonego tintu uszkodzenia.
const DEBUG_FLAGS_NO_DAMAGE_TINT: u32 = 512u;

/** Tint pęknięcia: narastający damage przyciemnia i czerwieni ścianę ZANIM pęknie (wyłącza Renderer.damageTint). */
fn damage_tint(rgb: vec3<f32>, damage: f32) -> vec3<f32> {
	if ((renderParams.debugFlags & DEBUG_FLAGS_NO_DAMAGE_TINT) != 0u) { return rgb; }
	return mix(rgb, vec3<f32>(0.45, 0.08, 0.05), clamp(damage, 0.0, 1.0) * 0.65);
}
const MESH_TRI_BREAK_RATIO: f32 = 3.0;
const AREA_CONSTRAINT_INVALID_IDX: u32 = 0xFFFFFFFFu;

fn view_proj() -> mat4x4<f32> {
	let m = renderParams.viewProj;
	return mat4x4<f32>(m[0], m[1], m[2], m[3]);
}

// Kolory MPM switchują po WYGENEROWANYCH stałych MpmType_* (schema.wgsl, prependowany przed
// tym plikiem). Wcześniej lokalne stałe (water=0, methane=1, …) były rozjechane z kanonicznym
// enumem (co=0 … water=10) → materiały renderowały się CUDZYMI kolorami.


// Kształty renderables (Renderer.setRenderables): jedna instancja = koło, pudełko, elipsa, odcinek
// (kapsuła) albo trójkąt siatki, wszystkie w jednym draw w kolejności instancji. Koła, pudełka
// i odcinki to SDF z wygładzoną krawędzią. Położenie liczy GPU z bieżącego bufora cząstek:
// kształt przypięty do pary cząstek (Renderable.attach) albo odcinek łańcucha, którego końce
// siedzą na własnych cząstkach — bez opóźnienia odczytu pozycji na CPU.
const SHAPE_CIRCLE: u32 = 0u;
const SHAPE_BOX: u32 = 1u;
const SHAPE_ELLIPSE: u32 = 2u;
const SHAPE_SEGMENT: u32 = 3u;
const SHAPE_TRIANGLE: u32 = 4u;
// Bity nagłówka obok rodzaju (bity 0–3).
const SHAPE_ROTATE: u32 = 16u;
const SHAPE_SCREEN: u32 = 32u;
const SHAPE_CHAIN: u32 = 64u;
const SHAPE_NO_PARTICLE: u32 = 0xFFFFFFFFu;

struct ShapeInput {
	vi: u32,
	// rodzaj | flagi, cząstka a, cząstka b, kolor rgba8
	header: vec4<u32>,
	// koło/pudełko/elipsa: (środek, –); odcinek: (koniec 0, koniec 1); trójkąt: (wierzchołek 0, 1)
	p01: vec4<f32>,
	// koło/pudełko/elipsa: (półwymiary, obrót, –); odcinek: (pół grubości, –); trójkąt: (wierzchołek 2, –)
	ext: vec4<f32>,
};

struct ShapeOutput {
	pos: vec4<f32>,
	color: vec4<f32>,
	// Położenie fragmentu w układzie kształtu (jednostki świata albo px ekranu).
	local: vec2<f32>,
	// koło/pudełko/elipsa: półwymiary; odcinek: (pół długości, pół grubości)
	params: vec2<f32>,
	kind: u32,
	// Szerokość piksela w jednostkach kształtu — szerokość wygładzonej krawędzi.
	aa: f32,
};

struct ShapeFrame {
	origin: vec2<f32>,
	ex: vec2<f32>,
};

const SHAPE_QUAD = array<vec2<f32>, 6>(
	vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
	vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
);

fn shape_perp(v: vec2<f32>) -> vec2<f32> {
	return vec2<f32>(-v.y, v.x);
}

// Renderable.attach: współrzędne lokalne względem środka odcinka a–b; z obrotem osie idą za
// kierunkiem a→b, bez — zostają osiami świata. Bez przypięcia układ świata.
fn shape_frame(h: vec4<u32>) -> ShapeFrame {
	var f: ShapeFrame;
	f.origin = vec2<f32>(0.0);
	f.ex = vec2<f32>(1.0, 0.0);
	if (h.y == SHAPE_NO_PARTICLE) { return f; }
	let pa = particles_pos(h.y);
	var pb = pa;
	if (h.z != SHAPE_NO_PARTICLE) { pb = particles_pos(h.z); }
	f.origin = (pa + pb) * 0.5;
	let d = pb - pa;
	if ((h.x & SHAPE_ROTATE) != 0u && dot(d, d) > 1e-12) { f.ex = normalize(d); }
	return f;
}

fn shape_apply(f: ShapeFrame, p: vec2<f32>) -> vec2<f32> {
	return f.origin + f.ex * p.x + shape_perp(f.ex) * p.y;
}

// Koniec odcinka łańcucha: na cząstce (z przesunięciem) albo w świecie.
fn shape_chain_end(particle: u32, p: vec2<f32>) -> vec2<f32> {
	if (particle == SHAPE_NO_PARTICLE) { return p; }
	return particles_pos(particle) + p;
}

fn vs_shape(input: ShapeInput) -> ShapeOutput {
	var out: ShapeOutput;
	let h = input.header;
	let kind = h.x & 15u;
	let screen = (h.x & SHAPE_SCREEN) != 0u;
	let viewport = max(renderParams.viewport, vec2<f32>(1.0));
	// Jednostki świata na piksel (macierz ortho: skala y w [1][1]); na ekranie 1 px.
	var px = 1.0;
	if (!screen) { px = 2.0 / (abs(view_proj()[1][1]) * viewport.y); }
	out.color = unpack4x8unorm(h.w);
	out.kind = kind;
	out.aa = px;
	out.local = vec2<f32>(0.0);
	out.params = vec2<f32>(0.0);
	var world: vec2<f32>;
	if (kind == SHAPE_TRIANGLE) {
		// Trzy wierzchołki; wierzchołki 3–5 instancji składają się w zdegenerowany trójkąt.
		let f = shape_frame(h);
		var c = input.ext.xy;
		if (input.vi == 0u) { c = input.p01.xy; } else if (input.vi == 1u) { c = input.p01.zw; }
		if (input.vi > 2u) { c = input.ext.xy; }
		world = shape_apply(f, c);
	} else if (kind == SHAPE_SEGMENT) {
		var a: vec2<f32>;
		var b: vec2<f32>;
		if ((h.x & SHAPE_CHAIN) != 0u) {
			a = shape_chain_end(h.y, input.p01.xy);
			b = shape_chain_end(h.z, input.p01.zw);
		} else {
			let f = shape_frame(h);
			a = shape_apply(f, input.p01.xy);
			b = shape_apply(f, input.p01.zw);
		}
		let r = input.ext.x;
		let d = b - a;
		let len = length(d);
		var ex = vec2<f32>(1.0, 0.0);
		if (len > 1e-9) { ex = d / len; }
		let half = vec2<f32>(len * 0.5 + r + px, r + px);
		let q = SHAPE_QUAD[input.vi] * half;
		world = (a + b) * 0.5 + ex * q.x + shape_perp(ex) * q.y;
		out.local = q;
		out.params = vec2<f32>(len * 0.5, r);
	} else {
		let f = shape_frame(h);
		let center = shape_apply(f, input.p01.xy);
		var size = input.ext.xy;
		if (kind == SHAPE_CIRCLE) { size = vec2<f32>(input.ext.x); }
		let c = cos(input.ext.z);
		let s = sin(input.ext.z);
		let ex = vec2<f32>(f.ex.x * c - f.ex.y * s, f.ex.x * s + f.ex.y * c);
		let half = size + vec2<f32>(px);
		let q = SHAPE_QUAD[input.vi] * half;
		world = center + ex * q.x + shape_perp(ex) * q.y;
		out.local = q;
		out.params = size;
	}
	if (screen) {
		out.pos = vec4<f32>(world.x / viewport.x * 2.0 - 1.0, 1.0 - world.y / viewport.y * 2.0, 0.0, 1.0);
	} else {
		out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
	}
	return out;
}

fn fs_shape(input: ShapeOutput) -> vec4<f32> {
	if (input.kind == SHAPE_TRIANGLE) { return input.color; }
	let p = input.local;
	let s = input.params;
	var d: f32;
	if (input.kind == SHAPE_CIRCLE) {
		d = length(p) - s.x;
	} else if (input.kind == SHAPE_BOX) {
		let q = abs(p) - s;
		d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
	} else if (input.kind == SHAPE_ELLIPSE) {
		let k0 = length(p / s);
		let k1 = length(p / (s * s));
		d = k0 * (k0 - 1.0) / max(k1, 1e-6);
	} else {
		d = length(vec2<f32>(max(abs(p.x) - s.x, 0.0), p.y)) - s.y;
	}
	let cover = clamp(0.5 - d / input.aa, 0.0, 1.0);
	if (cover <= 0.0) { discard; }
	return vec4<f32>(input.color.rgb, input.color.a * cover);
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
	pos: vec4<f32>,
	uv: vec2<f32>,
	material: u32,
	alive: u32,
	color: vec4<f32>,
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

fn vs_particle(vi: u32, ii: u32) -> VertexOutput {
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
	// Kropka większa od cząstki (widać drobne), w trybie obiektów (debug) — prawdziwy promień.
	let r = select(radius + 0.05, radius, (renderParams.debugFlags & DEBUG_FLAGS_SHOW_ALL_PARTICLES) != 0u);
	let world = pos + uv * r;

	var out: VertexOutput;
	out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
	out.uv = uv;
	out.material = material;
	out.alive = select(0u, 1u, mass > 0.0);
	// Kropki na meshach robią z bryły „koronkę" — przy włączonym konturze gra je chowa.
	if ((renderParams.debugFlags & DEBUG_FLAGS_HIDE_MESH_PARTICLES) != 0u &&
		(p.flags & PARTICLE_FLAG_MESH) != 0u) {
		out.alive = 0u;
	}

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
	var base_color = object_base_color(objectId, material);
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_ALL_PARTICLES) != 0u) {
		base_color = vec4<f32>(debug_color_from_index(objectId), 1.0);
	}
	let spill = (p.flags >> PARTICLE_SPILL_SHIFT_R) & 0x1fu;
	if ((renderParams.debugFlags & DEBUG_FLAGS_SHOW_SPILL) != 0u && spill > 0u) {
		base_color = vec4<f32>(material_color_mpm(spill - 1u, 20.0), 1.0);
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

// Paleta MPM na kanonicznym MpmType (brine=0 … water=12). Rozgrzane >400° przechodzi w żar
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
		// Solanka: woda, tylko ciemniejsza i mniej nasycona.
		case MpmType_brine: { return vec3<f32>(0.235, 0.440, 0.590); }
		// Kwas: jadowita żółtozielona.
		case MpmType_acid: { return vec3<f32>(0.620, 0.880, 0.180); }
		case MpmType_oil: { return vec3<f32>(0.820, 0.640, 0.220); }
		case MpmType_lava: { return vec3<f32>(0.850, 0.300, 0.050); }
		// Granulaty
		case MpmType_gravel: { return vec3<f32>(0.560, 0.560, 0.590); }
		case MpmType_glass_shard: { return vec3<f32>(0.56, 0.82, 0.90); }
		case MpmType_junk: { return vec3<f32>(0.470, 0.430, 0.400); }
		case MpmType_splinter: { return vec3<f32>(0.720, 0.550, 0.350); }
		case MpmType_saltgrain: { return vec3<f32>(0.900, 0.890, 0.860); }
		case MpmType_crumbs: { return vec3<f32>(0.890, 0.760, 0.480); }
		case MpmType_gunpowder: { return vec3<f32>(0.150, 0.140, 0.150); }
		case MpmType_scrap: { return vec3<f32>(0.780, 0.820, 0.860); }
		// Pianka montażowa: kremowożółta.
		case MpmType_foam: { return vec3<f32>(0.950, 0.860, 0.560); }
		// Gazy (pastelowe; fs obniża im alpha)
		case MpmType_steam: { return vec3<f32>(0.914, 0.925, 0.937); }
		case MpmType_oxygen: { return vec3<f32>(0.698, 0.949, 0.733); }
		case MpmType_nitrogen: { return vec3<f32>(0.600, 0.914, 0.949); }
		case MpmType_methane: { return vec3<f32>(0.816, 0.749, 1.000); }
		// Tlenek węgla = dym spalania (olej spala się głównie w co) — ciemnoszary, nie pastelowy.
		case MpmType_co: { return vec3<f32>(0.290, 0.275, 0.290); }
		default: { return vec3<f32>(1.00, 0.00, 1.00); }
	}
}

fn fs_particle(in: VertexOutput) -> vec4<f32> {
	if (in.alive == 0u) { discard; }
	let d = length(in.uv) - 1.0;
	if (d > 0.0) { discard; }
	let edge = smoothstep(0.05, -0.05, d);
	return vec4<f32>(in.color.rgb, in.color.a * edge);
}

struct MpmOut {
	pos: vec4<f32>,
	uv: vec2<f32>,
	material: u32,
	alive: u32,
	temp: f32,
	color: vec4<f32>,
	// Slot cząstki — stały przez całe jej życie (bufor MPM nie jest przestawiany), więc kształt
	// i odcień ziarna z jego hasha nie migają.
	seed: u32,
};

// Ziarno sypkiego (widok domyślny) względem promienia cząstki. Promień MPM sięga dalej, niż leżą
// sąsiednie cząstki, więc pełne dyski zlewały się w płaską plamę o falistym brzegu — mniejsze ziarna
// z obrysem czytają się jako kupka kamyczków czy wiórów.
const GRAIN_SCALE: f32 = 0.6;
const CHIP_SCALE: f32 = 0.85;
// Obrys ziarna w pikselach ekranu (fwidth — niezależny od zoomu).
const GRAIN_OUTLINE_PX: f32 = 1.3;

fn is_mpm_grain(m: u32) -> bool {
	return !is_mpm_fluid(m) && !is_mpm_gas(m);
}

fn vs_mpm_particle(vi: u32, ii: u32) -> MpmOut {
	let mp = unpack_mpm_particle(mpm_particles[ii]);
	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	let uv = quad[vi];
	var r = mp.radius * sqrt(max(mp.J, 0.0)) + 0.02;
	if (renderParams.overlayMode == OVERLAY_MODE_NONE && is_mpm_grain(mp.material)) {
		r = mp.radius * select(GRAIN_SCALE, CHIP_SCALE, mp.material == MpmType_splinter || mp.material == MpmType_scrap || mp.material == MpmType_glass_shard);
	}
	let world = mp.pos + uv * r;
	var out: MpmOut;
	out.seed = ii;
	out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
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
// target 1 (osobne pola gęstości: para nie może podbijać gęstości wodzie), sypkie do target 2. Pass 2: tent-blur
// (gazy dostają szerszy, rozstrzelony — tłumi rozedrganie cząstek gazowych). Pass 3
// (fullscreen): płyny = próg izopowierzchni + kontur (ciemniejszy fill, spójnie z krawędziami
// trójkątów XPBD); gazy = miękka chmura bez izolinii: krycie Beer–Lambert z gęstości, bryła
// z samocienia (march po polu ku światłu), rysowane POD płynami.
// Sypkie renderują się jako osobne ziarna (vs_mpm_particle, grain_color); w trybach overlay wszystko
// wraca do dysków (debug ma pokazywać cząstki). Na życzenie (DEBUG_FLAGS_GRAIN_FIELD, Renderer.grainFieldOn)
// sypkie akumulują się też do trzeciego pola gęstości (target 2): składanie saliny go nie używa — bierze je gra
// (Renderer.grainField), która wie, co leży pod wodą: w polu płynów w miejscu kopca jest dziura.

fn is_mpm_fluid(m: u32) -> bool {
	return m == MpmType_water || m == MpmType_brine || m == MpmType_oil || m == MpmType_lava;
}

fn is_mpm_gas(m: u32) -> bool {
	return m == MpmType_steam || m == MpmType_oxygen || m == MpmType_nitrogen ||
		m == MpmType_methane || m == MpmType_co;
}

// Promień kernela splatu względem promienia wizualnego cząstki: >1, żeby sąsiednie cząstki
// zlewały się w ciągłą powierzchnię zanim się dotkną. Gazy szerzej — są rzadsze i rozedrgane,
// szeroki kernel uśrednia je w spokojną chmurę. J rozlanego gazu zostaje ~1 (kernel nie rośnie
// z rozprężeniem), a cząstki układają się w pasma co ~0.25–0.3 wu: kernel musi je przykryć.
const FLUID_KERNEL_SCALE: f32 = 3.2;
const GAS_KERNEL_SCALE: f32 = 6.0;
// Sypkie: kernel względem promienia cząstki (bez J). Ziarno ma promień 1.4 odstępu (mpmGrainSpacing), więc kernel
// to ~2.5 odstępu — jak u wody; pełny kopiec ma wtedy w polu tyle, co pełna woda (~6.6), i oba pola można sumować.
const GRAIN_KERNEL_SCALE: f32 = 1.8;
const DEBUG_FLAGS_GRAIN_FIELD: u32 = 64u;
// Pole ruchu płynów (Renderer.motionField): czwarty cel splatu, rg = prędkość·w, b = |prędkość|·w, a = w.
const DEBUG_FLAGS_MOTION_FIELD: u32 = 128u;
// Pole, do którego trafia splat cząstki (MpmSplatOut.field).
const SPLAT_FLUID: u32 = 0u;
const SPLAT_GAS: u32 = 1u;
const SPLAT_GRAIN: u32 = 2u;
// Kernel każdej cząstki gazu innej wielkości (hash slotu, w tych granicach × GAS_KERNEL_SCALE): brzeg
// chmury składa się z kul różnej wielkości — kłęby, które płyną razem z gazem.
const GAS_PUFF_MIN: f32 = 0.6;
const GAS_PUFF_MAX: f32 = 1.4;
// Próg gęstości izopowierzchni płynu (kernel poly6-like ma 1.0 w centrum cząstki).
const FLUID_ISO_THRESHOLD: f32 = 0.55;
// Szerokość konturu w pikselach ekranu (niezależna od zoomu dzięki fwidth).
const FLUID_STROKE_PX: f32 = 2.5;
// Gazy: gęstość optyczna krycia (σ), krycie gęstego środka, wygaszenie szumowego ogona.
const GAS_SIGMA: f32 = 2.5;
const GAS_ALPHA_MAX: f32 = 0.78;
const GAS_FADE_D: f32 = 0.08;
// Samocień: kierunek do światła (świat, jak ziarna — z lewej-góry), zasięg w wu, liczba próbek,
// gęstość optyczna cienia i jasność od pełnego cienia do pełnego światła.
const GAS_LIGHT_DIR: vec2<f32> = vec2<f32>(-0.54, 0.84);
const GAS_SHADOW_REACH: f32 = 1.2;
const GAS_SHADOW_STEPS: i32 = 6;
const GAS_SHADOW_SIGMA: f32 = 0.25;
const GAS_SHADE_MIN: f32 = 0.62;
const GAS_SHADE_MAX: f32 = 1.12;

struct MpmSplatOut {
	pos: vec4<f32>,
	uv: vec2<f32>,
	color: vec3<f32>,
	field: u32,
	// Mnożnik wkładu do pola (gęstość obrazu): para gęstsza niż inne gazy, stygnąc rzednie.
	weight: f32,
	// Prędkość cząstki (wu/s) do pola ruchu.
	vel: vec2<f32>,
};

// Para: kłęby widać mocniej niż inne gazy, a stygnąc rzedną (do STEAM_COOL_VIS przy ~45°) — znikają,
// zanim się skropli, więc widać, skąd bucha.
const STEAM_VIS: f32 = 3.0;
const STEAM_COOL_VIS: f32 = 0.45;

struct MpmSplatFrag {
	fluid: vec4<f32>,
	gas: vec4<f32>,
	grain: vec4<f32>,
	motion: vec4<f32>,
};

fn vs_mpm_splat(vi: u32, ii: u32) -> MpmSplatOut {
	let mp = unpack_mpm_particle(mpm_particles[ii]);
	let fluid = is_mpm_fluid(mp.material);
	let gas = is_mpm_gas(mp.material);
	let grain = !fluid && !gas && (renderParams.debugFlags & DEBUG_FLAGS_GRAIN_FIELD) != 0u;
	var out: MpmSplatOut;
	if ((!fluid && !gas && !grain) || mp.mass <= 0.0) {
		// Degeneracja: wszystkie wierzchołki w jednym punkcie → zero fragmentów.
		out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
		out.uv = vec2<f32>(0.0);
		out.color = vec3<f32>(0.0);
		out.field = SPLAT_FLUID;
		out.weight = 0.0;
		out.vel = vec2<f32>(0.0);
		return out;
	}
	let quad = array<vec2<f32>, 6>(
		vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
		vec2(-1.0,  1.0), vec2(1.0, -1.0), vec2( 1.0, 1.0),
	);
	let uv = quad[vi];
	// Clamp J: gazy przy ekspansji potrafią mocno odjechać — kernel nie może eksplodować.
	var scale = select(FLUID_KERNEL_SCALE, GAS_KERNEL_SCALE, gas);
	if (gas) { scale *= mix(GAS_PUFF_MIN, GAS_PUFF_MAX, hash21(vec2<f32>(f32(ii), 7.0))); }
	var r = (mp.radius * sqrt(clamp(mp.J, 0.0, 4.0)) + 0.02) * scale;
	if (grain) { r = mp.radius * GRAIN_KERNEL_SCALE; }
	let world = mp.pos + uv * r;
	out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
	out.uv = uv;
	var phase_color = material_color_mpm(mp.material, mp.temp);
	if (mp.material == MpmType_water) {
		phase_color = mix(phase_color, vec3<f32>(0.72, 0.88, 1.0), clamp(mp.solidFraction, 0.0, 1.0));
	}
	out.color = phase_color;
	out.field = select(select(SPLAT_FLUID, SPLAT_GAS, gas), SPLAT_GRAIN, grain);
	out.weight = 1.0;
	out.vel = mp.vel;
	if (mp.material == MpmType_steam) {
		out.weight = STEAM_VIS * mix(STEAM_COOL_VIS, 1.0, smoothstep(45.0, 110.0, mp.temp));
	}
	return out;
}

fn fs_mpm_splat(in: MpmSplatOut) -> MpmSplatFrag {
	let r2 = dot(in.uv, in.uv);
	if (r2 >= 1.0) { discard; }
	// Kernel poly6-like: gładki, 1.0 w centrum, 0 na brzegu — pole gęstości bez blura.
	let t = 1.0 - r2;
	let w = t * t * in.weight;
	let splat = vec4<f32>(in.color * w, w);
	var out: MpmSplatFrag;
	// Blend addytywny: zera = brak wkładu do pozostałych targetów.
	out.fluid = select(vec4<f32>(0.0), splat, in.field == SPLAT_FLUID);
	out.gas = select(vec4<f32>(0.0), splat, in.field == SPLAT_GAS);
	out.grain = select(vec4<f32>(0.0), splat, in.field == SPLAT_GRAIN);
	// Ruch tylko płynów i tylko na życzenie: średnia prędkość = rg/a, średnia szybkość = b/a (po blurze).
	let moving = in.field == SPLAT_FLUID && (renderParams.debugFlags & DEBUG_FLAGS_MOTION_FIELD) != 0u;
	out.motion = select(vec4<f32>(0.0), vec4<f32>(in.vel * w, length(in.vel) * w, w), moving);
	return out;
}


struct FullscreenOut {
	pos: vec4<f32>,
	uv: vec2<f32>,
};

fn vs_fullscreen(vi: u32) -> FullscreenOut {
	// Fullscreen triangle bez vertex buffera.
	let p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
	var out: FullscreenOut;
	out.pos = vec4<f32>(p[vi], 0.0, 1.0);
	out.uv = vec2<f32>(p[vi].x * 0.5 + 0.5, 0.5 - p[vi].y * 0.5);
	return out;
}

// Ziarno sypkiego: kształt i odcień z hasha slotu. Żwir (i złom) — nieregularny kamyczek, drzazgi —
// wydłużony wiór pod losowym kątem ze słojem. Światło z lewej-góry, ciemny obrys oddziela ziarna
// w kupce. AA i obrys przez fwidth — w pikselach ekranu.
fn grain_color(uv: vec2<f32>, seed: u32, m: u32, base: vec3<f32>) -> vec4<f32> {
	let s = f32(seed);
	let r0 = hash21(vec2<f32>(s, 1.0));
	let r1 = hash21(vec2<f32>(s, 2.0));
	let r2 = hash21(vec2<f32>(s, 3.0));
	let r3 = hash21(vec2<f32>(s, 4.0));
	let light = vec2<f32>(-0.54, 0.84);
	var col = base * (0.86 + 0.28 * r3);
	var d: f32;
	if (m == MpmType_glass_shard) {
		let a = r0 * 6.2832;
		let c = cos(a);
		let sn = sin(a);
		let p = vec2<f32>(c * uv.x + sn * uv.y, -sn * uv.x + c * uv.y);
		d = max(-p.y - 0.32, 0.65 * abs(p.x + (r1 - 0.5) * p.y) + 0.52 * p.y - 0.37);
		col = mix(col, vec3<f32>(0.88, 0.97, 1.0), 0.4 * smoothstep(-0.15, 0.3, p.x));
	} else if (m == MpmType_splinter || m == MpmType_scrap) {
		let a = r0 * 6.2832;
		let c = cos(a);
		let sn = sin(a);
		let p = vec2<f32>(c * uv.x + sn * uv.y, -sn * uv.x + c * uv.y);
		let half = vec2<f32>(0.78 + 0.17 * r1, 0.26 + 0.12 * r2);
		d = (length(p / half) - 1.0) * half.y;
		let grain_line = 1.0 - smoothstep(0.0, 0.2, abs(p.y / half.y - (r1 - 0.5) * 0.7));
		col *= 1.0 - 0.2 * grain_line;
	} else {
		let th = atan2(uv.y, uv.x);
		let rr = 0.76 * (1.0 + (0.05 + 0.12 * r1) * cos(2.0 * th + r0 * 6.2832) + 0.07 * cos(3.0 * th + r2 * 6.2832));
		d = length(uv) - rr;
		let spot = 1.0 - smoothstep(0.08, 0.26, length(uv - light * 0.36));
		col = mix(col, vec3<f32>(1.0), 0.22 * spot);
	}
	col *= 1.0 + 0.16 * clamp(dot(uv, light) / 0.8, -1.0, 1.0);
	let w = max(fwidth(d), 1e-4);
	let alpha = clamp(0.5 - d / w, 0.0, 1.0);
	let rim = clamp((d + GRAIN_OUTLINE_PX * w) / w, 0.0, 1.0);
	col = mix(col, select(base * 0.42, vec3<f32>(0.83, 0.94, 0.98), m == MpmType_glass_shard), rim);
	return vec4<f32>(col, alpha * select(1.0, 0.68, m == MpmType_glass_shard));
}

fn fs_mpm_particle(in: MpmOut) -> vec4<f32> {
	// Ziarno liczone zawsze — fwidth w środku musi być w jednolitym przepływie sterowania.
	let g = grain_color(in.uv, in.seed, in.material, in.color.rgb);
	if (in.alive == 0u) { discard; }
	if (renderParams.overlayMode == OVERLAY_MODE_NONE && is_mpm_grain(in.material)) {
		if (g.a <= 0.0) { discard; }
		return g;
	}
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
	pos: vec4<f32>,
	color: vec3<f32>,
	alive: u32,
};

fn vs_constraint(vi: u32, ii: u32) -> ConstraintLineOut {
	let c = constraints[ii];
	let tag = get_constraint_tag(c);
	var out: ConstraintLineOut;
	out.alive = 1u;
	var pA = vec2<f32>(0.0);
	var pB = vec2<f32>(0.0);
	var colorIdx: u32 = 0u;
	var broken = false;
	var is_boundary = false;
	var stale = false;
	if (tag == ConstraintTag_DistanceConstraint) {
		let dc = unpack_constraint_as_distance_constraint(c);
		broken = dc.broken != 0u;
		pA = unpack_particle(particles[dc.idxA]).pos;
		pB = unpack_particle(particles[dc.idxB]).pos;
		colorIdx = dc.color;
		is_boundary = dc.isBoundary != 0u;
		// Zerwana krawędź szczeliny koliduje tylko do 1.5× długości ze spawnu (silnik: boundaryEdgeLive,
		// FRACTURE_EDGE_MAX_STRETCH) — dłuższej nie ma też w widoku.
		let rest = select(dc.restValue, dc.originalRest, dc.originalRest > 1e-6);
		stale = broken && length(pB - pA) > 1.5 * rest;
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
	} else if (tag == ConstraintTag_AngleConstraint) {
		// Staw rysowany jak bending: dwa ramiona A–B i B–C.
		let jc = unpack_constraint_as_angle_constraint(c);
		broken = jc.broken != 0u;
		if (vi < 2u) {
			pA = unpack_particle(particles[jc.idxA]).pos;
			pB = unpack_particle(particles[jc.idxB]).pos;
		} else if (vi < 4u) {
			pA = unpack_particle(particles[jc.idxB]).pos;
			pB = unpack_particle(particles[jc.idxC]).pos;
		} else {
			out.alive = 0u;
		}
		colorIdx = jc.color;
	} else {
		out.alive = 0u;
	}
	// Zerwany constraint może nadal reprezentować boundary pęknięcia. Ukrywamy go
	// w zwykłym widoku constraintów, ale pokazujemy w dedykowanym trybie Bounds.
	if (broken && (stale || !is_boundary || (renderParams.debugFlags & DEBUG_FLAGS_SHOW_BOUNDARIES) == 0u)) {
		out.alive = 0u;
	}
	let p = select(pA, pB, (vi & 1u) == 1u);
	out.pos = view_proj() * vec4<f32>(p, 0.0, 1.0);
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

fn fs_constraint(in: ConstraintLineOut) -> vec4<f32> {
	if (in.alive == 0u) { discard; }
	return vec4<f32>(in.color, 0.85);
}

struct MeshTriOut {
	pos: vec4<f32>,
	material: u32,
	color: vec4<f32>,
	alive: u32,
	bary: vec3<f32>,
	damage: f32,
	// UV tekstury (wu, render.solid.wgsl) i info: bit 0 = UV ważne, bit 1 = warstwa przed płynem,
	// bity 8+ = objectId (ziarno wzoru).
	uv: vec2<f32>,
	texInfo: u32,
};

// Lustro ENGINE.PARTICLE_FLAG_BEHIND_FLUID. Flaga jedzie z wierzchołkami po rozpadzie.
const PARTICLE_FLAG_BEHIND_FLUID: u32 = 1u << 30u;

fn mesh_triangle(vi: u32, behindFluid: bool) -> MeshTriOut {
	// Render czyta dokładnie tę samą topologię, którą seam split przepisuje na GPU
	// i updateMeshBoundaries wykorzystuje do kolizji. Constraint area nie jest geometrią.
	let faceIdx = vi / 3u;
	let vtxInTri = vi % 3u;

	var out: MeshTriOut;
	out.alive = 0u;
	out.pos = vec4<f32>(0.0, 0.0, 0.0, 1.0);
	out.bary = vec3<f32>(0.0);
	out.damage = 0.0;
	out.uv = vec2<f32>(0.0);
	out.texInfo = 0u;

	let face = unpack_mesh_face(mesh_faces[faceIdx]);
	if (face.alive == 0u) { return out; }

	var pi: u32 = face.idxA;
	if (vtxInTri == 1u) { pi = face.idxB; }
	else if (vtxInTri == 2u) { pi = face.idxC; }
	let p = unpack_particle(particles[pi]);
	let layered = (p.flags & PARTICLE_FLAG_BEHIND_FLUID) != 0u;
	if (behindFluid && !layered) { return out; }
	let foreground = layered && !behindFluid;

	let pa = unpack_particle(particles[face.idxA]);
	let pb = unpack_particle(particles[face.idxB]);
	let pc = unpack_particle(particles[face.idxC]);
	let debug = (renderParams.debugFlags & DEBUG_FLAGS_SHOW_ALL_PARTICLES) != 0u;
	let textured = particle_has_uv(pa.flags) && particle_has_uv(pb.flags) && particle_has_uv(pc.flags) &&
		renderParams.overlayMode == OVERLAY_MODE_NONE && !debug;
	if (foreground && !textured) { return out; }

	out.pos = view_proj() * vec4<f32>(p.pos, 0.0, 1.0);
	out.material = p.material;
	out.alive = 1u;
	// Barycentryki do cieniowania krawędzi (1 na "swoim" wierzchołku, 0 na przeciwległej krawędzi).
	if (vtxInTri == 0u) { out.bary = vec3<f32>(1.0, 0.0, 0.0); }
	else if (vtxInTri == 1u) { out.bary = vec3<f32>(0.0, 1.0, 0.0); }
	else { out.bary = vec3<f32>(0.0, 0.0, 1.0); }
	// Uszkodzenie albo korozja od kwasu (Particle.salinity) — ten sam odcień rdzy.
	let worst = max(max(pa.damage, pa.salinity), max(max(pb.damage, pb.salinity), max(pc.damage, pc.salinity)));
	out.damage = f32(worst) / 255.0;
	// Tekstura tylko gdy WSZYSTKIE trzy wierzchołki mają UV — mieszany trójkąt rozmazałby wzór.
	out.uv = particle_uv(p.flags);
	if (textured) {
		out.texInfo = 1u | select(0u, 2u, foreground) | (p.objectId << 8u);
	}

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
	var base_color = object_base_color(p.objectId, p.material);
	if (debug) {
		base_color = vec4<f32>(debug_color_from_index(p.objectId), 1.0);
	}
	out.color = get_overlay_color(base_color, val, renderParams.minVal, renderParams.maxVal, renderParams.overlayMode);

	return out;
}

fn vs_mesh_triangle(vi: u32) -> MeshTriOut {
	return mesh_triangle(vi, false);
}

fn vs_mesh_triangle_behind_fluid(vi: u32) -> MeshTriOut {
	return mesh_triangle(vi, true);
}

fn fs_mesh_triangle(in: MeshTriOut) -> vec4<f32> {
	if (in.alive == 0u) { discard; }
	// Cieniowanie krawędzi: delikatnie ciemniejszy rant każdego trójkąta → bryła ma czytelną
	// wewnętrzną strukturę zamiast płaskiej plamy. fwidth = AA niezależne od zoomu.
	let edge_dist = min(in.bary.x, min(in.bary.y, in.bary.z));
	let w = fwidth(edge_dist) * 1.5;
	let edge = smoothstep(0.0, w * 2.0, edge_dist);
	var rgb = in.color.rgb;
	if ((in.texInfo & 1u) != 0u) {
		// Z teksturą siatka ma być ledwo widoczna — przy res=2 przekątna quada przecinała
		// bryłę jak przekreślenie.
		let seed = fract(f32(in.texInfo >> 8u) * 0.6180339887);
		rgb = rgb * material_texture(in.material, in.uv, seed) * mix(0.96, 1.0, edge);
	} else {
		rgb = rgb * mix(0.72, 1.0, edge);
	}
	// Tint pęknięcia: widać, gdzie mesh zaraz się rozsypie.
	rgb = damage_tint(rgb, in.damage);
	return vec4<f32>(rgb, in.color.a);
}

struct ZoneVertex {
	pos: vec4<f32>,
	localPos: vec2<f32>,
	params: vec4<f32>,
	shape: u32,
	alive: u32,
	color: vec4<f32>,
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
	out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
	out.localPos = local;
	out.params = size;
	out.shape = shape;
	out.alive = select(0u, 1u, alive);
	out.color = color;
	return out;
}

fn vs_force_zone(vi: u32, ii: u32) -> ZoneVertex {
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

fn vs_heater_zone(vi: u32, ii: u32) -> ZoneVertex {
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

fn vs_absorber_zone(vi: u32, ii: u32) -> ZoneVertex {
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

fn fs_zone(in: ZoneVertex) -> vec4<f32> {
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
