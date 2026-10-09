fn rotate(v: vec2<f32>, angle: f32) -> vec2<f32> {
    let s = sin(angle); let c = cos(angle);
    return vec2<f32>(v.x * c - v.y * s, v.x * s + v.y * c);
}

// Test przynależności punktu do kształtu SDF (znak dystansu <= 0). Wspólny mechanizm dla
// wszystkich stref (heater/absorber/force); kształt bierze się z size+shape+rotation.
fn sdfInside(worldP: vec2<f32>, pos: vec2<f32>, rotation: f32, shape: u32, size: vec4<f32>) -> bool {
    let p = rotate(worldP - pos, -rotation);
    if (shape == SdfShape_circle) {
        return dot(p, p) <= size.x * size.x;
    } else if (shape == SdfShape_box) {
        return abs(p.x) <= size.x && abs(p.y) <= size.y;
    } else if (shape == SdfShape_rounded_box) {
        let q = abs(p) - size.xy + size.z;
        let dist = min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0))) - size.z;
        return dist <= 0.0;
    } else if (shape == SdfShape_ellipse) {
        let k = p / size.xy;
        return dot(k, k) <= 1.0;
    } else if (shape == SdfShape_rhombus) {
        // |x|/bx + |y|/by <= 1  →  |x|*by + |y|*bx <= bx*by
        let q = abs(p);
        return q.x * size.y + q.y * size.x <= size.x * size.y;
    }
    return false;
}

// Kolider (Collider): odległość ze znakiem od brzegu (ujemna w środku) i normalna na zewnątrz
// w świecie — (d, nx, ny). circle: size.x = promień; box: size.xy = połówki boków;
// rounded_box: jak box, size.z = promień rogu. Inne kształty liczą się jak box.
fn colliderSdf(c: Collider, worldP: vec2<f32>) -> vec3<f32> {
    let p = rotate(worldP - c.pos, -c.rotation);
    var d = 0.0;
    var n = vec2<f32>(0.0, 1.0);
    if (c.shape == SdfShape_circle) {
        let l = length(p);
        d = l - c.size.x;
        if (l > 1e-6) { n = p / l; }
    } else {
        let r = select(0.0, clamp(c.size.z, 0.0, min(c.size.x, c.size.y)), c.shape == SdfShape_rounded_box);
        let q = abs(p) - (c.size.xy - vec2<f32>(r));
        let s = vec2<f32>(select(-1.0, 1.0, p.x >= 0.0), select(-1.0, 1.0, p.y >= 0.0));
        if (q.x > 0.0 || q.y > 0.0) {
            let o = max(q, vec2<f32>(0.0));
            let l = length(o);
            d = l - r;
            n = (o / max(l, 1e-6)) * s;
        } else {
            // W środku: najbliższy bok.
            d = max(q.x, q.y) - r;
            n = select(vec2<f32>(0.0, s.y), vec2<f32>(s.x, 0.0), q.x > q.y);
        }
    }
    return vec3<f32>(d, rotate(n, c.rotation));
}

// Kratka: przepuszcza cząstkę MPM materiału `material` (passMpm = każdą, passMask — wybrane).
fn colliderPassesMpm(c: Collider, material: u32) -> bool {
    return c.passMpm != 0u || ((c.passMask >> min(material, 31u)) & 1u) != 0u;
}

// Siatka MPM nie widzi kratki, przez którą cokolwiek przelatuje (węzeł miesza materiały).
fn colliderGridBlind(c: Collider) -> bool {
    return c.passMpm != 0u || c.passMask != 0u;
}

// Półka (oneWay): ile punkt jest nad górną krawędzią (lokalne +y) i czy leży w jej zakresie
// w poprzek (|x| ≤ połówka + zapas). Zwraca (wysokość nad krawędzią, 1 = w zakresie).
fn colliderShelf(c: Collider, worldP: vec2<f32>, margin: f32) -> vec2<f32> {
    let p = rotate(worldP - c.pos, -c.rotation);
    return vec2<f32>(p.y - c.size.y, select(0.0, 1.0, abs(p.x) <= c.size.x + margin));
}
