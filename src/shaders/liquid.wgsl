// Lit mode, "Liquid smoothing": screen-space fluid. The particle depth in the
// G-buffer is blurred with a bilateral filter (separable: horizontal, then
// vertical) that only mixes particle pixels at a similar depth, so droplets
// that touch melt into one smooth surface while separate blobs, and the
// background, stay apart. shade.wgsl then derives normals from it.

@group(1) @binding(0) var albedoTex: texture_2d<f32>;
@group(1) @binding(1) var srcDepth: texture_2d<f32>;
@group(1) @binding(2) var dstDepth: texture_storage_2d<r32float, write>;

const MAX_RADIUS: i32 = 32;

fn isParticle(px: vec2i) -> bool {
  return textureLoad(albedoTex, px, 0).a >= 0.75;
}

fn blur(px: vec2i, dir: vec2i) {
  let size = vec2i(F.resolution);
  if (any(px >= size)) {
    return;
  }
  let d = textureLoad(srcDepth, px, 0).r;
  if (d <= 0.0 || !isParticle(px)) {
    textureStore(dstDepth, px, vec4f(d, 0.0, 0.0, 0.0));
    return;
  }
  let radius = min(i32(round(P.liquidSmoothing * F.resolution.y / 1080.0)), MAX_RADIUS);
  let sigma = max(f32(radius) * 0.5, 0.5);
  // Depth tolerance: neighbours farther than a few % of the distance are another surface.
  let range = 0.03 * d;
  var sum = 0.0;
  var wsum = 0.0;
  for (var k = -radius; k <= radius; k++) {
    let q = clamp(px + dir * k, vec2i(0), size - 1);
    let dq = textureLoad(srcDepth, q, 0).r;
    if (dq <= 0.0 || !isParticle(q)) {
      continue;
    }
    let dz = (dq - d) / range;
    let fk = f32(k) / sigma;
    let w = exp(-0.5 * fk * fk - dz * dz);
    sum += dq * w;
    wsum += w;
  }
  textureStore(dstDepth, px, vec4f(sum / max(wsum, 1e-6), 0.0, 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn blurH(@builtin(global_invocation_id) gid: vec3u) {
  blur(vec2i(gid.xy), vec2i(1, 0));
}

@compute @workgroup_size(8, 8)
fn blurV(@builtin(global_invocation_id) gid: vec3u) {
  blur(vec2i(gid.xy), vec2i(0, 1));
}
