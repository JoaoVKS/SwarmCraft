// Bloom: dual-filter (Kawase) downsample chain, then upsample-and-add back up.
//   downFirst: HDR -> D0 (half res) with a soft luminance threshold
//   downRest:  D(i-1) -> D(i)
//   up:        U(i) = D(i) + upsample(U(i+1) or D(last)) * radius
// present.wgsl adds U0 * bloomStrength.

@group(1) @binding(0) var srcTex: texture_2d<f32>;
@group(1) @binding(1) var addTex: texture_2d<f32>;
@group(1) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var samp: sampler;

fn S(uv: vec2f) -> vec3f {
  return textureSampleLevel(srcTex, samp, uv, 0.0).rgb;
}

fn inDst(px: vec2u) -> bool {
  let size = textureDimensions(dstTex);
  return px.x < size.x && px.y < size.y;
}

fn dstUv(px: vec2u) -> vec2f {
  return (vec2f(px) + 0.5) / vec2f(textureDimensions(dstTex));
}

fn downsample(px: vec2u) -> vec3f {
  let uv = dstUv(px);
  let t = 1.0 / vec2f(textureDimensions(srcTex));
  return (S(uv) * 4.0 + S(uv - t) + S(uv + t) + S(uv + vec2f(t.x, -t.y)) + S(uv - vec2f(t.x, -t.y))) / 8.0;
}

@compute @workgroup_size(8, 8)
fn downFirst(@builtin(global_invocation_id) gid: vec3u) {
  if (!inDst(gid.xy)) {
    return;
  }
  var c = downsample(gid.xy);
  // Drop NaN/inf (a single bad pixel would otherwise flood the whole bloom) and tame fireflies.
  if (any(c != c) || any(abs(c) > vec3f(1e4))) {
    c = vec3f(0.0);
  }
  c = min(c, vec3f(64.0));
  let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  c *= max(l - P.bloomThreshold, 0.0) / max(l, 1e-4);
  textureStore(dstTex, gid.xy, vec4f(c, 1.0));
}

@compute @workgroup_size(8, 8)
fn downRest(@builtin(global_invocation_id) gid: vec3u) {
  if (!inDst(gid.xy)) {
    return;
  }
  textureStore(dstTex, gid.xy, vec4f(downsample(gid.xy), 1.0));
}

@compute @workgroup_size(8, 8)
fn up(@builtin(global_invocation_id) gid: vec3u) {
  if (!inDst(gid.xy)) {
    return;
  }
  let uv = dstUv(gid.xy);
  let t = 1.0 / vec2f(textureDimensions(srcTex));
  var s = S(uv + vec2f(-2.0 * t.x, 0.0)) + S(uv + vec2f(2.0 * t.x, 0.0))
        + S(uv + vec2f(0.0, -2.0 * t.y)) + S(uv + vec2f(0.0, 2.0 * t.y));
  s += 2.0 * (S(uv + vec2f(-t.x, t.y)) + S(uv + vec2f(t.x, t.y)) + S(uv + vec2f(-t.x, -t.y)) + S(uv + vec2f(t.x, -t.y)));
  s /= 12.0;
  let base = textureLoad(addTex, gid.xy, 0).rgb;
  textureStore(dstTex, gid.xy, vec4f(base + s * P.bloomRadius, 1.0));
}
