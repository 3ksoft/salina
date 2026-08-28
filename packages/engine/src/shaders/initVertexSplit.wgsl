@compute @workgroup_size(64)
fn initVertexSplit(@builtin(global_invocation_id) id: vec3<u32>) {
    let i = id.x;
    if (i < MESH_TOPOLOGY_SPLITKEYS_LEN) {
        atomicStore(&mesh_topology.splitKeys[i], 0u);
        atomicStore(&mesh_topology.splitValues[i], 0u);
    }
    if (i < MESH_TOPOLOGY_PRIMARYCOMPONENT_LEN) {
        atomicStore(&mesh_topology.primaryComponent[i], 0xffffffffu);
    }
}
