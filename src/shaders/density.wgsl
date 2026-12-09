// Neighbour interaction: a particle density field on a grid around the origin
// (Frame.densBox). Particles are counted into their cell (splat), the counts
// are smoothed with a 3×3×3 kernel and normalized so 1 = the average density
// of the cloud spread over the contain sphere (resolve). simulate.wgsl then
// pushes particles down the density gradient where it is above the target
// (separation) and up it where it is below (clumping).

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;

@group(1) @binding(0) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(1) var<storage, read_write> field: array<f32>;

fn densRes() -> u32 {
  return u32(F.densInfo.x);
}

@compute @workgroup_size(256)
fn splat(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let stride = u32(F.densInfo.y);
  let i = sampledParticle(particleIndex(gid, nwg), stride);
  if (i >= F.count) {
    return;
  }
  let res = densRes();
  let g = (pos[i].xyz - F.densBox.xyz) / F.densBox.w * f32(res);
  if (any(g < vec3f(0.0)) || any(g >= vec3f(f32(res)))) {
    return;
  }
  let c = vec3u(g);
  atomicAdd(&counts[(c.z * res + c.y) * res + c.x], 1u);
}

@compute @workgroup_size(4, 4, 4)
fn resolve(@builtin(global_invocation_id) gid: vec3u) {
  let res = densRes();
  if (any(gid >= vec3u(res))) {
    return;
  }
  // Binomial (1 2 1)³ / 64 kernel; cells past the edge count as empty.
  var sum = 0.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let c = vec3i(gid) + vec3i(dx, dy, dz);
        if (any(c < vec3i(0)) || any(c >= vec3i(i32(res)))) {
          continue;
        }
        let w = f32((2 - abs(dx)) * (2 - abs(dy)) * (2 - abs(dz)));
        let u = vec3u(c);
        sum += w * f32(atomicLoad(&counts[(u.z * res + u.y) * res + u.x]));
      }
    }
  }
  // Each counted particle stands for `stride` of them; z = particles per cell at density 1.
  field[(gid.z * res + gid.y) * res + gid.x] = sum / 64.0 * F.densInfo.y / F.densInfo.z;
}
