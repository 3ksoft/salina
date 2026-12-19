// A Salina rope from the GPU: vertices 6s..6s+5 are the quad of segment s between particles first + s and first + s + 1
// (RecordTexture.Positions); the round joints are drawn in the fragment shader from the quad's extended caps.
shader_type canvas_item;

uniform sampler2D positions : filter_nearest, repeat_disable;
uniform int first;
uniform float pixels_per_unit = 60.0;
uniform float width = 6.0;
uniform vec4 color : source_color = vec4(1.0);
// Position along the segment's axis (in half-widths past each end) and across it.
varying vec2 local;
varying float half_length;

vec2 particle(int i) {
    int w = textureSize(positions, 0).x;
    vec2 p = texelFetch(positions, ivec2(i % w, i / w), 0).rg;
    return vec2(p.x, -p.y) * pixels_per_unit;
}

void vertex() {
    int s = VERTEX_ID / 6;
    int k = VERTEX_ID - s * 6;
    vec2 a = particle(first + s);
    vec2 b = particle(first + s + 1);
    vec2 axis = b - a;
    float len = max(length(axis), 1e-4);
    vec2 t = axis / len;
    vec2 n = vec2(-t.y, t.x);
    float r = width * 0.5;
    // Corners: (0,-1) (1,-1) (1,1) / (0,-1) (1,1) (0,1), with caps of one radius at both ends.
    vec2 corner = k == 0 || k == 3 ? vec2(0.0, -1.0) : k == 1 ? vec2(1.0, -1.0) : k == 2 || k == 4 ? vec2(1.0, 1.0) : vec2(0.0, 1.0);
    float along = mix(-r, len + r, corner.x);
    VERTEX = a + t * along + n * corner.y * r;
    local = vec2(along, corner.y * r);
    half_length = len;
}

void fragment() {
    // Round caps: outside the straight part, keep the disc around the end particle.
    float x = local.x < 0.0 ? local.x : local.x > half_length ? local.x - half_length : 0.0;
    if (x * x + local.y * local.y > width * width * 0.25) discard;
    COLOR = color;
}
