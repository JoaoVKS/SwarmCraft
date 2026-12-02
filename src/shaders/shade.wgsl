// Lit mode, pass 2: screen-space lighting.
// Normals come from the depth buffer sampled a few pixels apart, so they
// describe the *sheet* the particles form rather than each tiny dot.
// Ambient occlusion darkens pixels that sit behind nearby particles (crevices).

@group(1) @binding(0) var albedoTex: texture_2d<f32>;
@group(1) @binding(1) var depthTex: texture_2d<f32>;
@group(1) @binding(2) var hdrOut: texture_storage_2d<rgba16float, write>;

const AO_SAMPLES: u32 = 12u;

fn loadDepth(px: vec2i) -> f32 {
  let size = vec2i(F.resolution);
  if (px.x < 0 || px.y < 0 || px.x >= size.x || px.y >= size.y) {
    return 0.0;
  }
  return textureLoad(depthTex, px, 0).r;
}

fn viewPos(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / F.resolution;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return vec3f(ndc.x * d / F.projScale.x, ndc.y * d / F.projScale.y, -d);
}

// Tangent along `dir`, preferring the side without a depth discontinuity.
fn tangent(px: vec2i, d: f32, dir: vec2i) -> vec3f {
  let dPlus = loadDepth(px + dir);
  let dMinus = loadDepth(px - dir);
  let thr = 0.08 * d;
  let okP = dPlus > 0.0 && abs(dPlus - d) < thr;
  let okM = dMinus > 0.0 && abs(dMinus - d) < thr;
  if (okP && okM) {
    return viewPos(px + dir, dPlus) - viewPos(px - dir, dMinus);
  }
  if (okP) {
    return viewPos(px + dir, dPlus) - viewPos(px, d);
  }
  if (okM) {
    return viewPos(px, d) - viewPos(px - dir, dMinus);
  }
  return vec3f(0.0);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let px = vec2i(gid.xy);
  if (f32(px.x) >= F.resolution.x || f32(px.y) >= F.resolution.y) {
    return;
  }
  let d = loadDepth(px);
  if (d <= 0.0) {
    textureStore(hdrOut, px, vec4f(srgbToLinear(P.background), 1.0));
    return;
  }
  let albedo = textureLoad(albedoTex, px, 0).rgb;
  let scale = F.resolution.y / 1080.0;

  // Normal
  let r = max(i32(round(P.normalRadius * scale)), 1);
  let tx = tangent(px, d, vec2i(r, 0));
  let ty = tangent(px, d, vec2i(0, -r)); // one pixel up = +y in view space
  let vp = viewPos(px, d);
  let V = normalize(-vp);
  var n = V;
  let c = cross(tx, ty);
  if (dot(c, c) > 1e-14) {
    n = normalize(c);
  }
  if (dot(n, V) < 0.0) {
    n = -n;
  }

  // Light (defined in world space, used in view space)
  let az = radians(P.lightAzimuth);
  let el = radians(P.lightElevation);
  let Lw = vec3f(cos(el) * cos(az), sin(el), cos(el) * sin(az));
  let L = normalize((F.view * vec4f(Lw, 0.0)).xyz);
  let ndl = dot(n, L);
  let diff = max((ndl + P.wrap) / (1.0 + P.wrap), 0.0);
  let H = normalize(L + V);
  let spec = pow(max(dot(n, H), 0.0), P.shininess) * P.specular * step(0.0, ndl);
  // clamp: dot(n, V) can round to slightly above 1, and pow(negative, y) is NaN.
  let rim = pow(clamp(1.0 - dot(n, V), 0.0, 1.0), 3.0) * P.rim;

  // Ambient occlusion: spiral of depth samples around the pixel
  let focal = F.projScale.y * F.resolution.y * 0.5;
  let radPx = P.aoRadius * focal / d;
  let jitter = rand01(u32(px.x) * 1973u + u32(px.y) * 9277u) * TAU;
  var occ = 0.0;
  for (var k = 0u; k < AO_SAMPLES; k++) {
    let fk = f32(k);
    let ang = fk * 2.399963 + jitter;
    let dist = radPx * sqrt((fk + 0.5) / f32(AO_SAMPLES));
    let sp = px + vec2i(round(vec2f(cos(ang), sin(ang)) * dist));
    let ds = loadDepth(sp);
    if (ds > 0.0) {
      let dz = d - ds;
      if (dz > 0.01 * P.aoRadius + 0.0005) {
        occ += clamp(P.aoRadius * 2.0 / dz, 0.0, 1.0);
      }
    }
  }
  let ao = clamp(1.0 - occ / f32(AO_SAMPLES) * P.aoStrength, 0.0, 1.0);

  let lit = albedo * (P.ambient * ao + P.lightIntensity * diff * mix(1.0, ao, 0.5))
          + vec3f(spec) * ao
          + albedo * rim;
  textureStore(hdrOut, px, vec4f(lit, 1.0));
}
