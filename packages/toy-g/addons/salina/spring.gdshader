// A Salina spring from the GPU: one quad (vertices 0..5) between particles end_a and end_b (RecordTexture.Positions),
// with a zigzag coil drawn in the fragment shader. The coil keeps its count as the spring stretches, so its turns
// spread and bunch up; short straight stubs join it to the bodies.
shader_type canvas_item;

uniform sampler2D positions : filter_nearest, repeat_disable;
uniform int end_a;
uniform int end_b;
uniform float pixels_per_unit = 60.0;
// Coil diameter and wire thickness (pixels), number of turns.
uniform float width = 12.0;
uniform float line_width = 2.0;
uniform float coils = 8.0;
// Straight wire at each end (pixels), at most a quarter of the spring.
uniform float stub = 8.0;
uniform vec4 color : source_color = vec4(0.95, 0.75, 0.3, 1.0);
// Position along the axis (from end A) and across it; the spring's length.
varying vec2 local;
varying float spring_length;

vec2 particle(int i) {
    int w = textureSize(positions, 0).x;
    vec2 p = texelFetch(positions, ivec2(i % w, i / w), 0).rg;
    return vec2(p.x, -p.y) * pixels_per_unit;
}

void vertex() {
    vec2 a = particle(end_a);
    vec2 b = particle(end_b);
    vec2 axis = b - a;
    float len = max(length(axis), 1e-4);
    vec2 t = axis / len;
    vec2 n = vec2(-t.y, t.x);
    float r = width * 0.5;
    // Room for the round dots at both ends.
    float cap = line_width * 1.5;
    vec2 corner = VERTEX_ID == 0 || VERTEX_ID == 3 ? vec2(0.0, -1.0) : VERTEX_ID == 1 ? vec2(1.0, -1.0)
        : VERTEX_ID == 2 || VERTEX_ID == 4 ? vec2(1.0, 1.0) : vec2(0.0, 1.0);
    float along = mix(-cap, len + cap, corner.x);
    VERTEX = a + t * along + n * corner.y * r;
    local = vec2(along, corner.y * r);
    spring_length = len;
}

void fragment() {
    float len = spring_length;
    float half_wire = line_width * 0.5;
    float s = min(stub, len * 0.25);
    float coil = len - 2.0 * s;
    float x = local.x;
    float y = local.y;
    float dist;
    if (x < 0.0 || x > len) {
        // The dots at the ends.
        float dx = x < 0.0 ? x : x - len;
        dist = length(vec2(dx, y)) - line_width * 1.5 + half_wire;
    } else if (x < s || x > len - s || coil <= 0.0) {
        dist = abs(y);
    } else {
        // Triangle wave through 0 at both ends of the coil, amplitude up to the quad's edge.
        float amplitude = width * 0.5 - half_wire;
        float phase = (x - s) / coil * coils;
        float wave = 4.0 * abs(fract(phase - 0.25) - 0.5) - 1.0;
        float slope = amplitude * 4.0 * coils / coil;
        dist = abs(y - amplitude * wave) / sqrt(1.0 + slope * slope);
    }
    float edge = max(fwidth(y), 1e-3);
    float alpha = clamp((half_wire - dist) / edge + 0.5, 0.0, 1.0);
    if (alpha <= 0.0) discard;
    COLOR = vec4(color.rgb, color.a * alpha);
}
