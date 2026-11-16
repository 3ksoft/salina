// Obrazek na bryle (Renderer.setObjectImageAtlas + setObjectImages): obiekt z prostokątem w atlasie rysuje swoją
// bitmapę zamiast tekstury materiału. UV cząstek (Particle.flags, 0..255 na PARTICLE_UV_RANGE) podaje wtedy loader
// jako położenie w obrazku — 0..1 na cały prostokąt — więc odłamki niosą swój kawałek rysunku. Wydzielone z
// render.include.wgsl, bo tylko program ścian ma atlas (grupa 1), a include jest wspólny.

fn fs_mesh_triangle_image(in: MeshTriOut) -> vec4<f32> {
	// Najpierw zwykłe ściany: fwidth w środku musi być w jednorodnym przepływie, a discard (martwa ścianka)
	// i tak kończy fragment.
	let base = fs_mesh_triangle(in);
	let rect = object_images[(in.texInfo >> 8u) & 0xffu];
	// textureSampleLevel: bez pochodnych, więc wolno w przepływie zależnym od obiektu.
	let t = clamp(in.uv / PARTICLE_UV_RANGE, vec2<f32>(0.0), vec2<f32>(1.0));
	let tex = textureSampleLevel(object_atlas, object_atlas_samp, mix(rect.xy, rect.zw, t), 0.0);
	// Brzeg siatki biegnie trochę poza nieprzezroczystymi pikselami — tam zostaje kolor obiektu.
	if ((in.texInfo & 1u) == 0u || rect.z <= rect.x || tex.a < 0.02) { return base; }
	// Atlas jest premultiplied (filtrowanie liniowe bez obwódki z koloru przezroczystych pikseli).
	var rgb = tex.rgb / tex.a * in.color.rgb;
	rgb = mix(rgb, vec3<f32>(0.45, 0.08, 0.05), clamp(in.damage, 0.0, 1.0) * 0.65);
	return vec4<f32>(rgb, in.color.a);
}
