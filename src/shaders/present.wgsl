// Final pass: add bloom, exposure, ACES tonemap, contrast, sRGB encode, dither.

@group(1) @binding(0) var hdrTex: texture_2d<f32>;
@group(1) @binding(1) var bloomTex: texture_2d<f32>;
@group(1) @binding(2) var linearSamp: sampler;

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

fn aces(x: vec3f) -> vec3f {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
}

fn linearToSrgb(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}

// Linear, exposed color -> display.
fn display(lin: vec3f, px: vec2i) -> vec4f {
  var c = aces(lin);
  c = pow(c, vec3f(P.contrast));
  var s = linearToSrgb(c);
  s += (rand01(u32(px.x) * 1973u + u32(px.y) * 9277u) - 0.5) / 255.0;
  return vec4f(s, 1.0);
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let px = vec2i(fc.xy);
  let uv = fc.xy / vec2f(textureDimensions(hdrTex));
  var c = textureLoad(hdrTex, px, 0).rgb;
  c += textureSampleLevel(bloomTex, linearSamp, uv, 0.0).rgb * P.bloomStrength;
  return display(c * P.exposure, px);
}

// Offline: tonemaps the accumulation buffer (already exposed, see composite.wgsl).
@group(1) @binding(3) var<storage, read> accIn: array<vec4f>;

@fragment
fn fsAccum(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let px = vec2i(fc.xy);
  let i = u32(px.y) * u32(F.resolution.x) + u32(px.x);
  return display(accIn[i].rgb, px);
}
