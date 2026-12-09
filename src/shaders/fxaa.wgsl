// Last pass: FXAA on the tonemapped, sRGB-encoded image (Look → Anti-aliasing
// FXAA or TAA + FXAA), or a plain copy, then optional sharpening. Follows Timothy Lottes' FXAA 3.11 "quality"
// algorithm: find the local edge direction, walk along the edge to its ends,
// and blend across it by how far this pixel is from the nearer end.

@group(1) @binding(0) var ldrTex: texture_2d<f32>;
@group(1) @binding(1) var ldrSamp: sampler;

var<private> EDGE_STEPS: array<f32, 10> = array<f32, 10>(1.0, 1.5, 2.0, 2.0, 2.0, 2.0, 2.0, 2.0, 4.0, 8.0);

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}

fn lumaAt(px: vec2i, size: vec2i) -> f32 {
  return luma(textureLoad(ldrTex, clamp(px, vec2i(0), size - 1), 0).rgb);
}

fn lumaUv(uv: vec2f) -> f32 {
  return luma(textureSampleLevel(ldrTex, ldrSamp, uv, 0.0).rgb);
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(ldrTex));
  let px = vec2i(fc.xy);
  let mode = u32(P.antialias);
  var c = textureLoad(ldrTex, px, 0).rgb;
  if (mode == 1u || mode == 3u) {
    c = fxaa(fc.xy, px, size);
  }
  if (P.sharpen > 0.0) {
    // Unsharp mask against the 4 neighbours, limited so edges don't ring.
    let nb = (textureLoad(ldrTex, clamp(px + vec2i(1, 0), vec2i(0), size - 1), 0).rgb
            + textureLoad(ldrTex, clamp(px - vec2i(1, 0), vec2i(0), size - 1), 0).rgb
            + textureLoad(ldrTex, clamp(px + vec2i(0, 1), vec2i(0), size - 1), 0).rgb
            + textureLoad(ldrTex, clamp(px - vec2i(0, 1), vec2i(0), size - 1), 0).rgb) * 0.25;
    c = clamp(c + clamp(c - nb, vec3f(-0.15), vec3f(0.15)) * P.sharpen * 1.5, vec3f(0.0), vec3f(1.0));
  }
  return vec4f(c, 1.0);
}

fn fxaa(fragCoord: vec2f, px: vec2i, size: vec2i) -> vec3f {
  let center = textureLoad(ldrTex, px, 0);
  let texel = 1.0 / vec2f(size);
  let uv = fragCoord * texel;

  let m = luma(center.rgb);
  let n = lumaAt(px + vec2i(0, -1), size);
  let s = lumaAt(px + vec2i(0, 1), size);
  let e = lumaAt(px + vec2i(1, 0), size);
  let w = lumaAt(px + vec2i(-1, 0), size);
  let hi = max(m, max(max(n, s), max(e, w)));
  let lo = min(m, min(min(n, s), min(e, w)));
  let range = hi - lo;
  if (range < max(0.0312, hi * 0.125)) {
    return center.rgb;
  }
  let ne = lumaAt(px + vec2i(1, -1), size);
  let nw = lumaAt(px + vec2i(-1, -1), size);
  let se = lumaAt(px + vec2i(1, 1), size);
  let sw = lumaAt(px + vec2i(-1, 1), size);

  // Sub-pixel aliasing (isolated dots, thin lines): blend toward the neighbourhood.
  var filt = (2.0 * (n + e + s + w) + ne + nw + se + sw) / 12.0;
  filt = clamp(abs(filt - m) / range, 0.0, 1.0);
  let sub = smoothstep(0.0, 1.0, filt);
  let subBlend = sub * sub * P.fxaaSubpixel;

  // Edge direction, and which side of this pixel the edge lies on.
  let horiz = 2.0 * abs(n + s - 2.0 * m) + abs(ne + se - 2.0 * e) + abs(nw + sw - 2.0 * w);
  let vert = 2.0 * abs(e + w - 2.0 * m) + abs(ne + nw - 2.0 * n) + abs(se + sw - 2.0 * s);
  let isH = horiz >= vert;
  let pLum = select(e, s, isH);
  let nLum = select(w, n, isH);
  let pGrad = abs(pLum - m);
  let nGrad = abs(nLum - m);
  var pixelStep = select(texel.x, texel.y, isH);
  var opposite = pLum;
  var gradient = pGrad;
  if (pGrad < nGrad) {
    pixelStep = -pixelStep;
    opposite = nLum;
    gradient = nGrad;
  }

  // Walk along the edge in both directions until the contrast changes.
  var uvEdge = uv;
  if (isH) {
    uvEdge.y += pixelStep * 0.5;
  } else {
    uvEdge.x += pixelStep * 0.5;
  }
  let edgeStep = select(vec2f(0.0, texel.y), vec2f(texel.x, 0.0), isH);
  let edgeLum = (m + opposite) * 0.5;
  let threshold = gradient * 0.25;

  var puv = uvEdge + edgeStep;
  var pDelta = lumaUv(puv) - edgeLum;
  var pEnd = abs(pDelta) >= threshold;
  var nuv = uvEdge - edgeStep;
  var nDelta = lumaUv(nuv) - edgeLum;
  var nEnd = abs(nDelta) >= threshold;
  for (var i = 0u; i < 10u && !(pEnd && nEnd); i++) {
    if (!pEnd) {
      puv += edgeStep * EDGE_STEPS[i];
      pDelta = lumaUv(puv) - edgeLum;
      pEnd = abs(pDelta) >= threshold;
    }
    if (!nEnd) {
      nuv -= edgeStep * EDGE_STEPS[i];
      nDelta = lumaUv(nuv) - edgeLum;
      nEnd = abs(nDelta) >= threshold;
    }
  }
  let pDist = select(puv.y - uv.y, puv.x - uv.x, isH);
  let nDist = select(uv.y - nuv.y, uv.x - nuv.x, isH);
  let pCloser = pDist <= nDist;
  let shortest = min(pDist, nDist);
  let deltaSign = select(nDelta >= 0.0, pDelta >= 0.0, pCloser);
  var edgeBlend = 0.0;
  if (deltaSign != (m - edgeLum >= 0.0)) {
    edgeBlend = 0.5 - shortest / (pDist + nDist);
  }

  let blend = max(subBlend, edgeBlend);
  var suv = uv;
  if (isH) {
    suv.y += pixelStep * blend;
  } else {
    suv.x += pixelStep * blend;
  }
  return textureSampleLevel(ldrTex, ldrSamp, suv, 0.0).rgb;
}
