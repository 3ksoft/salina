@compute @workgroup_size(64)
fn initVertexSplit(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i < MESH_TOPOLOGY_SPLITKEYS_LEN) {
        mesh_topology_set_splitKeys(i, 0u);
        mesh_topology_set_splitValues(i, 0u);
    }
    if (i < MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN) {
        mesh_topology_set_primaryComponent(i, 0xffffffffu);
    }
}
