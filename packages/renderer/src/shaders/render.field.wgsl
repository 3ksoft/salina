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

// Samocień gazu (jak light march chmur 3D, tylko w płaszczyźnie): głębokość optyczna wzdłuż
// GAS_LIGHT_DIR do GAS_SHADOW_REACH wu, odcinki rosną kwadratowo — gęsto przy pikselu, rzadziej
// dalej. Krok w wu przeliczany na uv z view_proj, więc cień nie zależy od zoomu.
fn gas_light(uv: vec2<f32>) -> f32 {
	let vp = view_proj();
	// Ekran ma y w dół: góra świata to mniejsze uv.y.
	let uv_per_wu = vec2<f32>(0.5 * vp[0][0], -0.5 * vp[1][1]);
	let dir = GAS_LIGHT_DIR * uv_per_wu;
	var tau = 0.0;
	for (var k = 0; k < GAS_SHADOW_STEPS; k++) {
		let a = f32(k) / f32(GAS_SHADOW_STEPS);
		let b = f32(k + 1) / f32(GAS_SHADOW_STEPS);
		let t0 = GAS_SHADOW_REACH * a * a;
		let t1 = GAS_SHADOW_REACH * b * b;
		tau += textureSampleLevel(fluid_tex, fluid_samp, uv + dir * (0.5 * (t0 + t1)), 0.0).a * (t1 - t0);
	}
	return exp(-GAS_SHADOW_SIGMA * tau);
}

// Gaz jako ośrodek pochłaniający, bez izolinii: krycie 1 − exp(−σ·gęstość) do GAS_ALPHA_MAX. Brzeg
// chmury i dziury w rozrzedzonym gazie przechodzą miękko (ostra izolinia obrysowywała każde pasmo
// cząstek), gęsty środek się nasyca. smoothstep do GAS_FADE_D wygasza szumowy ogon pojedynczych
// cząstek. Bryłę daje samocień: strona od światła jasna, głąb i spód chmury ciemniejsze.
fn fs_gas_composite(in: FullscreenOut) -> vec4<f32> {
	let s = textureSample(fluid_tex, fluid_samp, in.uv);
	let d = s.a;
	let alpha = GAS_ALPHA_MAX * (1.0 - exp(-GAS_SIGMA * d)) * smoothstep(0.0, GAS_FADE_D, d);
	if (alpha <= 0.003) { discard; }
	let fill = s.rgb / max(d, 1e-4);
	let rgb = fill * mix(GAS_SHADE_MIN, GAS_SHADE_MAX, gas_light(in.uv));
	return vec4<f32>(rgb, alpha);
}
