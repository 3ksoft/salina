// Pole gęstości płynów i gazów: tent-blur i composite. Wydzielone z render.include.wgsl,
// bo tylko te funkcje samplują teksturę pola — patrz komentarz w scripts/wgsl-transform.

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

fn fs_fluid_blur(in: FullscreenOut) -> vec4<f32> {
	return tent_blur(in.uv, 1.0);
}

// Gazy: ten sam tent, ale rozstrzelony (krok 2 texele) — szersze wygładzenie tłumi
// rozedrganie cząstek gazowych między klatkami.
fn fs_gas_blur(in: FullscreenOut) -> vec4<f32> {
	return tent_blur(in.uv, 2.0);
}

fn fs_fluid_composite(in: FullscreenOut) -> vec4<f32> {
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
fn fs_gas_composite(in: FullscreenOut) -> vec4<f32> {
	let s = textureSample(fluid_tex, fluid_samp, in.uv);
	let d = s.a;
	let alpha = GAS_ALPHA_MAX * smoothstep(GAS_ALPHA_MIN_D, GAS_ALPHA_FULL_D, d);
	if (alpha <= 0.003) { discard; }
	let fill = s.rgb / max(d, 1e-4);
	return vec4<f32>(fill, alpha);
}
