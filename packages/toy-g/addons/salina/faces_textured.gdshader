// One textured Salina body from the GPU: vertex 3i + k is corner k of face first_face + i (RecordTexture.Faces), at the
// position of its particle (RecordTexture.Positions), with that corner's texture coordinates from uvs (texel 3i + k,
// computed when the body spawned). A face keeps its slot and corner order when the body splits, so its UVs stay with
// it. Dead faces collapse to a point. The texture is the canvas item's (MeshInstance2D.Texture), so its filter and
// repeat come from the renderer, set like the SalinaSolid2D's.
shader_type canvas_item;

uniform sampler2D positions : filter_nearest, repeat_disable;
uniform sampler2D faces : filter_nearest, repeat_disable;
uniform sampler2D uvs : filter_nearest, repeat_disable;
uniform int first_face;
uniform float pixels_per_unit = 60.0;
uniform vec4 modulate : source_color = vec4(1.0);
varying vec2 texture_uv;
varying float alive;

vec2 particle(int i) {
    int width = textureSize(positions, 0).x;
    return texelFetch(positions, ivec2(i % width, i / width), 0).rg;
}

void vertex() {
    int local_face = VERTEX_ID / 3;
    int corner = VERTEX_ID - local_face * 3;
    int f = first_face + local_face;
    ivec2 size = textureSize(faces, 0);
    vec4 face = f < size.x * size.y ? texelFetch(faces, ivec2(f % size.x, f / size.x), 0) : vec4(0.0, 0.0, 0.0, -1.0);
    VERTEX = vec2(0.0);
    alive = 0.0;
    if (face.w >= 0.0) {
        float index = corner == 0 ? face.x : corner == 1 ? face.y : face.z;
        vec2 p = particle(int(index + 0.5));
        // Simulation space is y up.
        VERTEX = vec2(p.x, -p.y) * pixels_per_unit;
        alive = 1.0;
    }
    int uv_width = textureSize(uvs, 0).x;
    texture_uv = texelFetch(uvs, ivec2(VERTEX_ID % uv_width, VERTEX_ID / uv_width), 0).rg;
}

void fragment() {
    if (alive < 0.5) discard;
    COLOR = texture(TEXTURE, texture_uv) * modulate;
}
