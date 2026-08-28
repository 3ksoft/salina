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
