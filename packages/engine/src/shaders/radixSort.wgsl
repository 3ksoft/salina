struct SortParams {
    count: u32,
    bitShift: u32,
    numWorkgroups: u32,
    _pad: u32,
}

@group(0) @binding(0) var<uniform> params: SortParams;

// --- PASS 1: HISTOGRAM ---
@group(1) @binding(0) var<storage, read> keys_in: array<u32>;
@group(1) @binding(1) var<storage, read_write> global_histograms: array<u32>;

var<workgroup> wg_histogram: array<atomic<u32>, 16>;

@compute @workgroup_size(128)
fn radixHistogram(
    @builtin(global_invocation_id) global_id: vec3<u32>,
    @builtin(local_invocation_id) local_id: vec3<u32>,
    @builtin(workgroup_id) wg_id: vec3<u32>
) {
    let tid = local_id.x;
    if (tid < 16u) {
        atomicStore(&wg_histogram[tid], 0u);
    }
    workgroupBarrier();

    let idx = global_id.x;
    if (idx < params.count) {
        let key = keys_in[idx];
        let digit = (key >> params.bitShift) & 0xFu;
        atomicAdd(&wg_histogram[digit], 1u);
    }
    workgroupBarrier();

    if (tid < 16u) {
        let count_bin = atomicLoad(&wg_histogram[tid]);
        global_histograms[wg_id.x * 16u + tid] = count_bin;
    }
}

// --- PASS 2: PREFIX SUM / SCAN ---
@group(1) @binding(0) var<storage, read> in_histograms: array<u32>;
@group(1) @binding(1) var<storage, read_write> out_offsets: array<u32>;

var<workgroup> bin_totals: array<u32, 16>;
var<workgroup> bin_offsets: array<u32, 16>;

@compute @workgroup_size(256)
fn radixScanGlobal(
    @builtin(local_invocation_id) local_id: vec3<u32>
) {
    let tid = local_id.x;
    
    if (tid < 16u) {
        let bin = tid;
        var sum = 0u;
        for (var wg = 0u; wg < params.numWorkgroups; wg++) {
            sum += in_histograms[wg * 16u + bin];
        }
        bin_totals[bin] = sum;
    }
    workgroupBarrier();

    if (tid == 0u) {
        var running = 0u;
        for (var bin = 0u; bin < 16u; bin++) {
            bin_offsets[bin] = running;
            running += bin_totals[bin];
        }
    }
    workgroupBarrier();

    if (tid < 16u) {
        let bin = tid;
        var running_wg_offset = bin_offsets[bin];
        for (var wg = 0u; wg < params.numWorkgroups; wg++) {
            let idx = wg * 16u + bin;
            let count_val = in_histograms[idx];
            out_offsets[idx] = running_wg_offset;
            running_wg_offset += count_val;
        }
    }
}

// --- PASS 3: SCATTER ---
@group(1) @binding(0) var<storage, read> keys_scatter_in: array<u32>;
@group(1) @binding(1) var<storage, read> values_scatter_in: array<u32>;
@group(1) @binding(2) var<storage, read> scanned_offsets: array<u32>;
@group(1) @binding(3) var<storage, read_write> keys_scatter_out: array<u32>;
@group(1) @binding(4) var<storage, read_write> values_scatter_out: array<u32>;

var<workgroup> wg_keys: array<u32, 128>;
var<workgroup> wg_values: array<u32, 128>;
var<workgroup> wg_digit_start: array<u32, 16>;

@compute @workgroup_size(128)
fn radixScatter(
    @builtin(global_invocation_id) global_id: vec3<u32>,
    @builtin(local_invocation_id) local_id: vec3<u32>,
    @builtin(workgroup_id) wg_id: vec3<u32>
) {
    let tid = local_id.x;
    let idx = global_id.x;

    if (tid < 16u) {
        wg_digit_start[tid] = scanned_offsets[wg_id.x * 16u + tid];
    }
    
    var key = 0xffffffffu;
    var val = 0u;
    var digit = 15u;

    if (idx < params.count) {
        key = keys_scatter_in[idx];
        val = values_scatter_in[idx];
        digit = (key >> params.bitShift) & 0xFu;
    }
    
    wg_keys[tid] = key;
    wg_values[tid] = val;
    workgroupBarrier();

    var local_rank = 0u;
    if (idx < params.count) {
        for (var i = 0u; i < tid; i++) {
            let prev_key = wg_keys[i];
            let prev_digit = (prev_key >> params.bitShift) & 0xFu;
            if (prev_digit == digit) {
                local_rank += 1u;
            }
        }
    }
    workgroupBarrier();

    if (idx < params.count) {
        let global_dst = wg_digit_start[digit] + local_rank;
        keys_scatter_out[global_dst] = key;
        values_scatter_out[global_dst] = val;
    }
}
