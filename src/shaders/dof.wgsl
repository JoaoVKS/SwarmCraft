// Lit mode depth of field: "scatter as gather". Each pixel looks at samples
// in a disc and accepts those whose own blur circle reaches it. Samples behind
// the pixel may blur no further than the pixel itself, so blurry background
// does not bleed over sharp foreground.

@group(1) @binding(0) var srcTex: texture_2d<f32>;
@group(1) @binding(1) var depthTex: texture_2d<f32>;
@group(1) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;

const FAR: f32 = 1e6;

fn clampPx(px: vec2i) -> vec2i {
  return clamp(px, vec2i(0), vec2i(F.resolution) - 1);
}

fn depthAt(px: vec2i) -> f32 {
  let d = textureLoad(depthTex, clampPx(px), 0).r;
  return select(FAR, d, d > 0.0); // empty pixels are background: infinitely far
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let px = vec2i(gid.xy);
  if (f32(px.x) >= F.resolution.x || f32(px.y) >= F.resolution.y) {
    return;
  }
  let scale = F.resolution.y / 1080.0;
  let dp = depthAt(px);
  let cp = cocPx(dp);
  let radius = clamp(max(cp, P.bokehSize * scale), 1.0, P.maxCoc * scale);
  let n = u32(clamp(P.dofSamples, 1.0, 512.0));

  var w0 = 1.0 / max(cp * cp, 1.0);
  var sum = textureLoad(srcTex, px, 0).rgb * w0;
  var wsum = w0;
  let jitter = rand01(u32(px.x) * 7919u + u32(px.y) * 104729u) * TAU;

  for (var k = 0u; k < n; k++) {
    let fk = f32(k);
    let r = radius * sqrt((fk + 0.5) / f32(n));
    let ang = fk * 2.399963 + jitter;
    let q = clampPx(px + vec2i(round(vec2f(cos(ang), sin(ang)) * r)));
    let dq = depthAt(q);
    var cq = cocPx(dq);
    if (dq > dp) {
      cq = min(cq, cp);
    }
    // Shape mask: hexagonal aperture if requested.
    var reach = cq;
    if (u32(P.bokehShape) == 1u) {
      let a = abs(ang % (PI / 3.0) - PI / 6.0);
      reach = cq * cos(PI / 6.0) / cos(a);
    }
    let w = clamp(reach - r + 1.0, 0.0, 1.0) / max(cq * cq, 1.0);
    sum += textureLoad(srcTex, q, 0).rgb * w;
    wsum += w;
  }
  textureStore(dstTex, px, vec4f(sum / wsum, 1.0));
}
