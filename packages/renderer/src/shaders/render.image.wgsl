// Obrazek na bryle (Renderer.setObjectImageAtlas + setObjectImages): obiekt z prostokątem w atlasie rysuje swoją
// bitmapę zamiast tekstury materiału. UV cząstek (Particle.flags, 0..255 na PARTICLE_UV_RANGE) podaje wtedy loader
// jako położenie w obrazku — 0..1 na cały prostokąt — więc odłamki niosą swój kawałek rysunku. Wydzielone z
// render.include.wgsl, bo tylko program ścian ma atlas (grupa 1), a include jest wspólny.

/** Najwięcej próbek na bok przy pomniejszaniu (IMAGE_MAX_TAPS² na piksel). Atlas nie ma mipmap: bez tego kafelek
 * 256 px na bryle wielkości ~100 px gubi cienkie kontury (aliasing). */
const IMAGE_MAX_TAPS: i32 = 4;

fn fs_mesh_triangle_image(in: MeshTriOut) -> vec4<f32> {
	// Pochodne UV przed wszystkim innym: tylko w jednorodnym przepływie.
	let duvdx = dpdx(in.uv);
	let duvdy = dpdy(in.uv);
	// Zwykłe ściany: fwidth w środku też musi być w jednorodnym przepływie, a discard (martwa ścianka) i tak kończy
	// fragment.
	let base = fs_mesh_triangle(in);
	let foreground = (in.texInfo & 2u) != 0u;
	let objectId = (in.texInfo >> 8u) & 0xffu;
	let rect = object_images[objectId + select(0u, 256u, foreground)];
	if (foreground && rect.z <= rect.x) { return vec4<f32>(0.0); }
	if ((in.texInfo & 1u) == 0u || rect.z <= rect.x) { return base; }
	// Ślad piksela w UV atlasu; przy pomniejszaniu średnia n×n próbek po tym śladzie (zamiast mipmap), przy
	// powiększeniu jedna. textureSampleLevel: bez pochodnych, więc wolno w przepływie zależnym od obiektu.
	let scale = (rect.zw - rect.xy) / PARTICLE_UV_RANGE;
	let dx = duvdx * scale;
	let dy = duvdy * scale;
	let atlasSize = vec2<f32>(textureDimensions(object_atlas));
	let footprint = max(length(dx * atlasSize), length(dy * atlasSize));
	let n = clamp(i32(ceil(footprint)), 1, IMAGE_MAX_TAPS);
	let center = mix(rect.xy, rect.zw, clamp(in.uv / PARTICLE_UV_RANGE, vec2<f32>(0.0), vec2<f32>(1.0)));
	var tex = vec4<f32>(0.0);
	for (var i = 0; i < n; i++) {
		for (var j = 0; j < n; j++) {
			let o = (vec2<f32>(f32(i), f32(j)) + 0.5) / f32(n) - 0.5;
			let at = clamp(center + o.x * dx + o.y * dy, rect.xy, rect.zw);
			tex += textureSampleLevel(object_atlas, object_atlas_samp, at, 0.0);
		}
	}
	tex /= f32(n * n);
	// Brzeg siatki biegnie trochę poza nieprzezroczystymi pikselami (promień cząstek za konturem) — tam bryła jest
	// przezroczysta, więc sylwetka to sylwetka rysunku, a krawędź wygładza alfa obrazka. Dawniej zostawał tam kolor
	// obiektu i jasna obwódka ze schodkami.
	if (tex.a < 0.004) { return vec4<f32>(base.rgb, 0.0); }
	// Atlas jest premultiplied (filtrowanie liniowe bez obwódki z koloru przezroczystych pikseli).
	var rgb = tex.rgb / tex.a * in.color.rgb;
	rgb = damage_tint(rgb, in.damage);
	return vec4<f32>(rgb, in.color.a * clamp(tex.a, 0.0, 1.0));
}
