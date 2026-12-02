// Glow mode, pass 1: additively splat every particle into a fixed-point
// accumulation buffer (3 x u32 per pixel) with bilinear weights.
// WebGPU has no float atomics, hence the ACCUM_SCALE fixed point.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;
@group(1) @binding(0) var<storage, read_write> accum: array<atomic<u32>>;

fn addPx(x: i32, y: i32, c: vec3f) {
  let w = i32(F.resolution.x);
  let h = i32(F.resolution.y);
  if (x < 0 || y < 0 || x >= w || y >= h) {
    return;
  }
  let idx = u32(y * w + x) * 3u;
  atomicAdd(&accum[idx], u32(c.r + 0.5));
  atomicAdd(&accum[idx + 1u], u32(c.g + 0.5));
  atomicAdd(&accum[idx + 2u], u32(c.b + 0.5));
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  let p = pos[i];
  let clip = F.viewProj * vec4f(p.xyz, 1.0);
  if (clip.w < 0.05) {
    return;
  }
  let ndc = clip.xyz / clip.w;
  if (abs(ndc.x) > 1.01 || abs(ndc.y) > 1.01 || ndc.z < 0.0 || ndc.z > 1.0) {
    return;
  }
  let sp = vec2f((ndc.x * 0.5 + 0.5) * F.resolution.x, (0.5 - ndc.y * 0.5) * F.resolution.y) - 0.5;
  let base = floor(sp);
  let f = sp - base;
  let c = particleColor(i, p, vel[i], rest[i]) * (P.glowGain * ACCUM_SCALE);
  let x0 = i32(base.x);
  let y0 = i32(base.y);
  addPx(x0, y0, c * ((1.0 - f.x) * (1.0 - f.y)));
  addPx(x0 + 1, y0, c * (f.x * (1.0 - f.y)));
  addPx(x0, y0 + 1, c * ((1.0 - f.x) * f.y));
  addPx(x0 + 1, y0 + 1, c * (f.x * f.y));
}
