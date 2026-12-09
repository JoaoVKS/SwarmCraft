// Temporal anti-aliasing (Look → Anti-aliasing TAA / TAA + FXAA), live view only.
// Every frame the camera is shifted by a different fraction of a pixel (see
// Engine.frame); this pass blends the new image with the previous result,
// reprojected through the depth buffer so the history follows camera motion.
// The history is clamped to the colors around the pixel in the new frame, so
// moving particles don't leave ghosts.

@group(1) @binding(0) var curTex: texture_2d<f32>;
@group(1) @binding(1) var histTex: texture_2d<f32>;
@group(1) @binding(2) var depthTex: texture_2d<f32>;
@group(1) @binding(3) var linSamp: sampler;

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

// YCoCg: clamping in this space hugs the neighbourhood colors more tightly.
fn toYcocg(c: vec3f) -> vec3f {
  return vec3f(dot(c, vec3f(0.25, 0.5, 0.25)), dot(c, vec3f(0.5, 0.0, -0.5)), dot(c, vec3f(-0.25, 0.5, -0.25)));
}

fn fromYcocg(c: vec3f) -> vec3f {
  return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(curTex));
  let px = vec2i(fc.xy);
  let cur = textureLoad(curTex, px, 0).rgb;
  if (F.taa.z > 0.5) {
    return vec4f(cur, 1.0);
  }

  // Where this pixel was last frame: through its depth (Lit), or as a
  // direction at infinity (background, Glow mode).
  let uv = fc.xy / vec2f(size);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  var d = 0.0;
  if (F.taa.w > 0.5) {
    d = textureLoad(depthTex, px, 0).r;
  }
  let far = d <= 0.0;
  let dv = select(d, 1.0, far);
  let vp = vec3f(ndc.x * dv / F.projScale.x, ndc.y * dv / F.projScale.y, -dv);
  let rot = mat3x3f(F.view[0].xyz, F.view[1].xyz, F.view[2].xyz);
  var prevClip: vec4f;
  if (far) {
    prevClip = F.prevViewProj * vec4f(transpose(rot) * vp, 0.0);
  } else {
    prevClip = F.prevViewProj * vec4f(transpose(rot) * (vp - F.view[3].xyz), 1.0);
  }
  let pndc = prevClip.xy / prevClip.w;
  let puv = vec2f(pndc.x * 0.5 + 0.5, 0.5 - pndc.y * 0.5);
  if (prevClip.w <= 0.0 || any(puv < vec2f(0.0)) || any(puv > vec2f(1.0))) {
    return vec4f(cur, 1.0);
  }

  // Neighbourhood box (mean ± deviation) in YCoCg.
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let c = toYcocg(textureLoad(curTex, clamp(px + vec2i(x, y), vec2i(0), size - 1), 0).rgb);
      m1 += c;
      m2 += c * c;
    }
  }
  let mean = m1 / 9.0;
  let dev = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0)));
  let lo = mean - dev * 1.25;
  let hi = mean + dev * 1.25;

  let hist = toYcocg(textureSampleLevel(histTex, linSamp, puv, 0.0).rgb);
  let clamped = fromYcocg(clamp(hist, lo, hi));
  // Moving pixels trust the new frame more (less smearing).
  let motion = length((puv - uv) * vec2f(size));
  let feedback = P.taaFeedback * mix(1.0, 0.8, clamp(motion / 8.0, 0.0, 1.0));
  return vec4f(mix(cur, clamped, feedback), 1.0);
}
