// Salina mesh faces from the GPU: vertex 3f + k is corner k of face f (RecordTexture.Faces), at the position of its
// particle (RecordTexture.Positions). Dead and unused faces collapse to a point. Colors by objectId (row 0 of colors).
shader_type canvas_item;

uniform sampler2D positions : filter_nearest, repeat_disable;
uniform sampler2D faces : filter_nearest, repeat_disable;
uniform sampler2D colors : filter_nearest, repeat_disable;
uniform float pixels_per_unit = 60.0;
varying vec4 face_color;

vec2 particle(int i) {
    int width = textureSize(positions, 0).x;
    return texelFetch(positions, ivec2(i % width, i / width), 0).rg;
}

void vertex() {
    int f = VERTEX_ID / 3;
    int corner = VERTEX_ID - f * 3;
    ivec2 size = textureSize(faces, 0);
    vec4 face = f < size.x * size.y ? texelFetch(faces, ivec2(f % size.x, f / size.x), 0) : vec4(0.0, 0.0, 0.0, -1.0);
    face_color = vec4(0.0);
    VERTEX = vec2(0.0);
    if (face.w >= 0.0) {
        float index = corner == 0 ? face.x : corner == 1 ? face.y : face.z;
        vec2 p = particle(int(index + 0.5));
        // Simulation space is y up.
        VERTEX = vec2(p.x, -p.y) * pixels_per_unit;
        face_color = texelFetch(colors, ivec2(int(face.w + 0.5), 0), 0);
    }
}

void fragment() {
    if (face_color.a <= 0.0) discard;
    COLOR = face_color;
}
