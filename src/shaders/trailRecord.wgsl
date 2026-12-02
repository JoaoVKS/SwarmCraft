// Trails, step 1: write each trailed particle's position into its ring buffer.
// Trailed particles are spread evenly over all particles (not just the first N).

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(1) @binding(0) var<storage, read_write> hist: array<vec4f>; // xyz, age

fn trailSource(t: u32) -> u32 {
  return min(u32(f32(t) * f32(F.count) / max(P.trailCount, 1.0)), F.count - 1u);
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let t = particleIndex(gid, nwg);
  if (t >= u32(P.trailCount)) {
    return;
  }
  let L = u32(P.trailLength);
  let p = pos[trailSource(t)];
  if (F.trailFill == 1u) {
    for (var k = 0u; k < L; k++) {
      hist[t * L + k] = p;
    }
  } else {
    hist[t * L + F.trailHead] = p;
  }
}
