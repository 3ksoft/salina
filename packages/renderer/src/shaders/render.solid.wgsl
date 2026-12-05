// ===== Bryły XPBD: paleta materiałów, tekstury proceduralne, kontur =====
// Doklejane do render.include.wgsl przez scripts/build-artifact.ts.
//
// Paleta: rodziny hue z loadera (sandbox/src/loader/palette.ts: gray=rock, blue=metal,
// bronze=wood, …), ale przygaszone ku temu, czym materiał JEST — stal ma być stalowa, nie
// neonowo niebieska. Kolor materiału jest fallbackiem object_base_color: obiekt z
// excalidraw ma własny kolor (object_colors), spawn z kodu dostaje kolor materiału.

const DEBUG_FLAGS_HIDE_MESH_PARTICLES: u32 = 32u;
// Lustro ENGINE.PARTICLE_FLAG_MESH / PARTICLE_FLAG_UV / PARTICLE_UV_RANGE (schema/src/engine.ts).
const PARTICLE_FLAG_MESH: u32 = 1u;
const PARTICLE_FLAG_UV: u32 = 0x1000000u;
const PARTICLE_UV_RANGE: f32 = 32.0;
// Grubość konturu bryły w pikselach ekranu (niezależna od zoomu).
const OUTLINE_PX: f32 = 2.0;

fn material_color_solid(m: u32) -> vec3<f32> {
	switch (m) {
		case SolidType_rock: { return vec3<f32>(0.52, 0.50, 0.48); }
		case SolidType_metal: { return vec3<f32>(0.56, 0.61, 0.68); }
		case SolidType_wood: { return vec3<f32>(0.64, 0.45, 0.28); }
		case SolidType_plastic: { return vec3<f32>(0.66, 0.44, 0.74); }
		case SolidType_glass: { return vec3<f32>(0.58, 0.84, 0.90); }
		case SolidType_rubber: { return vec3<f32>(0.44, 0.38, 0.66); }
		case SolidType_jello: { return vec3<f32>(0.90, 0.36, 0.42); }
		case SolidType_flesh: { return vec3<f32>(0.81, 0.45, 0.51); }
		case SolidType_food: { return vec3<f32>(0.82, 0.64, 0.35); }
		case SolidType_ice: { return vec3<f32>(0.74, 0.92, 0.94); }
		case SolidType_styrofoam: { return vec3<f32>(0.94, 0.94, 0.91); }
		// Sól kamienna: szarobiała, lekko ciepła.
		case SolidType_salt: { return vec3<f32>(0.80, 0.78, 0.74); }
		// Ceramika: kremowobiała glazura.
		case SolidType_ceramic: { return vec3<f32>(0.88, 0.84, 0.76); }
		// Tkanina: przygaszona czerwień filcu.
		case SolidType_fabric: { return vec3<f32>(0.72, 0.40, 0.38); }
		// Papier i karton: szarobrązowy karton.
		case SolidType_paper: { return vec3<f32>(0.78, 0.68, 0.52); }
		default: { return vec3<f32>(0.80, 0.82, 0.88); }
	}
}

// Kontur jest JAŚNIEJSZY od wypełnienia: ciemny rant ginie na ciemnym tle.
fn material_outline_color(base: vec3<f32>) -> vec3<f32> {
	return mix(base, vec3<f32>(1.0), 0.45);
}

// Kolor cząstki/trójkąta: 1:1 z excalidraw (object_colors[objectId], alpha>0 = wpis
// istnieje), inaczej kolor materiału.
fn object_base_color(object_id: u32, material: u32) -> vec4<f32> {
	if (object_id < arrayLength(&object_colors)) {
		let c = object_colors[object_id];
		if (c.a > 0.0) { return c; }
	}
	return vec4<f32>(material_color_solid(material), 1.0);
}

fn particle_has_uv(flags: u32) -> bool {
	return (flags & PARTICLE_FLAG_UV) != 0u;
}

// UV w jednostkach świata od rogu bboxa mesha (stała gęstość wzoru na każdej bryle).
fn particle_uv(flags: u32) -> vec2<f32> {
	let u = f32((flags >> 8u) & 0xffu);
	let v = f32((flags >> 16u) & 0xffu);
	return vec2<f32>(u, v) * (PARTICLE_UV_RANGE / 255.0);
}

// Jeden hash + value noise: tanie, bez tekstur i bez pętli — ma chodzić na Adreno.
fn hash21(p: vec2<f32>) -> f32 {
	var q = fract(p * vec2<f32>(123.34, 456.21));
	q += dot(q, q + 45.32);
	return fract(q.x * q.y);
}

fn value_noise(p: vec2<f32>) -> f32 {
	let i = floor(p);
	let f = fract(p);
	let u = f * f * (3.0 - 2.0 * f);
	let a = hash21(i);
	let b = hash21(i + vec2<f32>(1.0, 0.0));
	let c = hash21(i + vec2<f32>(0.0, 1.0));
	let d = hash21(i + vec2<f32>(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Mnożnik jasności wypełnienia (~1) dla punktu `p` (wu) bryły; `seed` różnicuje obiekty.
fn material_texture(m: u32, p_in: vec2<f32>, seed: f32) -> f32 {
	let p = p_in + vec2<f32>(seed * 17.0, seed * 31.0);
	switch (m) {
		case SolidType_wood: {
			// Słoje: pasma wzdłuż x, zafalowane szumem; rzadkie ciemniejsze sęki.
			let warp = value_noise(p * vec2<f32>(0.35, 1.6)) * 1.8;
			let rings = 0.5 + 0.5 * sin((p.y + warp) * 5.0);
			let knot = smoothstep(0.82, 0.95, value_noise(p * 0.45));
			return mix(0.86, 1.06, rings) - knot * 0.12;
		}
		case SolidType_rock: {
			// Plamy w dwóch skalach + drobny pieprz.
			let blotch = value_noise(p * 0.9) * 0.6 + value_noise(p * 2.3) * 0.4;
			let speck = step(0.93, hash21(floor(p * 6.0)));
			return mix(0.82, 1.10, blotch) - speck * 0.10;
		}
		case SolidType_metal: {
			// Szczotkowanie: szum mocno rozciągnięty w x + szeroki połysk po przekątnej.
			let brush = value_noise(vec2<f32>(p.x * 0.4, p.y * 14.0));
			let sheen = 0.5 + 0.5 * sin((p.x - p.y) * 0.35 + seed * 6.0);
			return 0.90 + brush * 0.10 + sheen * 0.08;
		}
		case SolidType_glass: {
			// Ukośne pasma odblasku.
			let band = fract((p.x + p.y) * 0.16);
			return 1.0 + smoothstep(0.0, 0.05, band) * smoothstep(0.16, 0.08, band) * 0.22;
		}
		case SolidType_ice: {
			// Rysy: cienkie jasne linie wzdłuż zafalowanych izolinii szumu.
			let n = value_noise(p * 0.6) * 4.0;
			let line = abs(fract(n) - 0.5);
			return 0.97 + smoothstep(0.04, 0.0, line) * 0.14;
		}
		case SolidType_styrofoam: {
			// Granulki: komórki o losowej jasności z ciemniejszą szczeliną.
			let cell = p * 2.2;
			let g = hash21(floor(cell));
			let e = fract(cell) - 0.5;
			let gap = smoothstep(0.38, 0.5, max(abs(e.x), abs(e.y)));
			return 0.96 + g * 0.05 - gap * 0.06;
		}
		case SolidType_salt: {
			// Kryształy: duże komórki o różnej jasności (ściany łupliwości) i ciemniejsze wtrącenia.
			let cell = p * 1.3;
			let g = hash21(floor(cell));
			let e = fract(cell) - 0.5;
			let seam = smoothstep(0.44, 0.5, max(abs(e.x), abs(e.y)));
			let speck = step(0.95, hash21(floor(p * 5.0)));
			return 0.90 + g * 0.14 - seam * 0.05 - speck * 0.12;
		}
		case SolidType_ceramic: {
			// Glazura: gładka, z szerokim połyskiem i rzadką siatką spękań (krakelura).
			let sheen = 0.5 + 0.5 * sin((p.x + p.y * 0.6) * 0.3 + seed * 5.0);
			let n = value_noise(p * 0.9) * 3.0;
			let craze = smoothstep(0.03, 0.0, abs(fract(n) - 0.5));
			return 0.98 + sheen * 0.07 - craze * 0.06;
		}
		case SolidType_fabric: {
			// Splot: drobna kratka osnowy i wątku plus miękkie plamy.
			let weave = abs(sin(p.x * 9.0)) * abs(sin(p.y * 9.0));
			return 0.92 + weave * 0.08 + value_noise(p * 0.7) * 0.05;
		}
		case SolidType_paper: {
			// Karton: włókna (szum rozciągnięty) i fala tektury w pasmach.
			let fibre = value_noise(vec2<f32>(p.x * 3.0, p.y * 0.6));
			let flute = 0.5 + 0.5 * sin(p.y * 3.0);
			return 0.93 + fibre * 0.06 + flute * 0.03;
		}
		default: {
			return 0.97 + value_noise(p * 0.8) * 0.06;
		}
	}
}

// Kontur bryły: quad wzdłuż każdego brzegowego (isBoundary) distance-constraintu. Brzeg
// niesie już solver i przeżywa vertex-split, więc sylwetka jest za darmo. Końce przedłużone
// o pół grubości i zaokrąglone we fragmencie — sąsiednie odcinki łączą się bez szpar.
struct OutlineOut {
	pos: vec4<f32>,
	// x wzdłuż odcinka (0..len, poza = zaślepka), y w poprzek (±hw) — w jednostkach świata.
	local: vec2<f32>,
	len: f32,
	hw: f32,
	color: vec4<f32>,
	alive: u32,
};

fn vs_outline(vi: u32, ii: u32) -> OutlineOut {
	var out: OutlineOut;
	out.alive = 0u;
	out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
	out.local = vec2<f32>(0.0);
	out.len = 0.0;
	out.hw = 0.0;
	out.color = vec4<f32>(0.0);
	let c = constraints[ii];
	if (get_constraint_tag(c) != ConstraintTag_DistanceConstraint) { return out; }
	let dc = unpack_constraint_as_distance_constraint(c);
	if (dc.isBoundary == 0u || dc.broken != 0u) { return out; }
	let pa = unpack_particle(particles[dc.idxA]);
	let pb = unpack_particle(particles[dc.idxB]);
	if (pa.mass <= 0.0 || pb.mass <= 0.0) { return out; }
	let d = pb.pos - pa.pos;
	let len = length(d);
	if (len < 1e-5) { return out; }
	let dir = d / len;
	let nrm = vec2<f32>(-dir.y, dir.x);
	// viewProj[1][1] = 1 / półwysokość widoku → jednostki świata na piksel.
	let world_per_px = 2.0 / (renderParams.viewProj[1][1] * max(renderParams.viewport.y, 1.0));
	let hw = OUTLINE_PX * 0.5 * world_per_px;
	let corners = array<vec2<f32>, 6>(
		vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(0.0, 1.0),
		vec2(0.0,  1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
	);
	let k = corners[vi];
	let along = mix(-hw, len + hw, k.x);
	let across = k.y * hw;
	let world = pa.pos + dir * along + nrm * across;
	out.pos = view_proj() * vec4<f32>(world, 0.0, 1.0);
	out.local = vec2<f32>(along, across);
	out.len = len;
	out.hw = hw;
	let base = object_base_color(pa.objectId, pa.material);
	out.color = vec4<f32>(material_outline_color(base.rgb), base.a);
	out.alive = 1u;
	return out;
}

fn fs_outline(in: OutlineOut) -> vec4<f32> {
	if (in.alive == 0u) { discard; }
	var dist = abs(in.local.y);
	if (in.local.x < 0.0) {
		dist = length(in.local);
	} else if (in.local.x > in.len) {
		dist = length(vec2<f32>(in.local.x - in.len, in.local.y));
	}
	let aa = max(fwidth(dist), 1e-5);
	let a = smoothstep(in.hw, in.hw - aa, dist);
	if (a <= 0.0) { discard; }
	return vec4<f32>(in.color.rgb, in.color.a * a);
}
