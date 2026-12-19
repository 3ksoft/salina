shader_type canvas_item;

uniform sampler2D positions : filter_nearest, repeat_disable;
uniform int first_particle;
uniform float pixels_per_unit;
uniform vec3 local_x;
uniform vec3 local_y;
uniform bool handles = false;
uniform int held = -1;
varying flat int vertex_index;

void vertex() {
    vertex_index = handles ? INSTANCE_ID : VERTEX_ID;
    int i = first_particle + vertex_index;
    int width = textureSize(positions, 0).x;
    vec2 position = texelFetch(positions, ivec2(i % width, i / width), 0).rg;
    vec3 world = vec3(position * pixels_per_unit, 1.0);
    vec2 local = vec2(dot(local_x, world), dot(local_y, world));
    VERTEX = handles ? local + VERTEX : local;
}

void fragment() {
    if (handles) {
        float radius = length(UV - 0.5) * 12.0;
        if (radius > 6.0) discard;
        vec3 fill = vertex_index == held ? vec3(1.0, 0.65, 0.0) : vec3(1.0);
        COLOR = vec4(radius > 4.0 ? vec3(0.08, 0.14, 0.2) : fill, 1.0);
    }
}
