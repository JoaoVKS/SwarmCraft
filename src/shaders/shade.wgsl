// Lit mode, pass 2: screen-space lighting.
// Normals come from the depth buffer sampled a few pixels apart, so they
// describe the *sheet* the particles form rather than each tiny dot.
// Ambient occlusion darkens pixels that sit behind nearby particles (crevices).
// Three lights (key, fill, back) plus a sky/ground ambient; the key light casts
// soft shadows from a shadow map (PCSS). Ground pixels (albedo.a = 0.5, see
// litDraw.wgsl) are a shadow catcher or a lit floor.
// Shading models: Classic (wrapped Lambert + Blinn-Phong), PBR (GGX with
// image-based lighting from the environment), Matcap (a sphere image).
// Voxel GI (voxel.wgsl builds the grid): cones traced through it add bounce
// light, occlusion and (PBR) glossy reflections of the swarm itself.
// Volumetric fog is marched along every pixel's view ray, lit by the key
// light through its shadow map (light shafts) and by the voxel grid.

@group(1) @binding(0) var albedoTex: texture_2d<f32>;
@group(1) @binding(1) var depthTex: texture_2d<f32>;
@group(1) @binding(2) var hdrOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var shadowMap: texture_depth_2d;
@group(1) @binding(4) var shadowCmp: sampler_comparison;
@group(1) @binding(5) var envTex: texture_2d<f32>;
@group(1) @binding(6) var envSamp: sampler;
@group(1) @binding(7) var<uniform> E: EnvInfo;
@group(1) @binding(8) var matcapTex: texture_2d<f32>;
@group(1) @binding(9) var voxTex: texture_3d<f32>;
@group(1) @binding(10) var voxSamp: sampler;
// Fog at half resolution: written by fogHalf, read back (upsampled) by main.
@group(1) @binding(11) var fogOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(12) var fogTex: texture_2d<f32>;

/** Environment (gpu/environment.ts): SH radiance coefficients + x = loaded, y = mip count. */
struct EnvInfo {
  sh: array<vec4f, 9>,
  info: vec4f,
}

const AO_SAMPLES: u32 = 12u;
const BLOCKER_SAMPLES: u32 = 12u;
const PCF_SAMPLES: u32 = 16u;
const GOLDEN_ANGLE: f32 = 2.399963;

fn loadDepth(px: vec2i) -> f32 {
  let size = vec2i(F.resolution);
  if (px.x < 0 || px.y < 0 || px.x >= size.x || px.y >= size.y) {
    return 0.0;
  }
  return textureLoad(depthTex, px, 0).r;
}

/** Depth of a particle pixel, 0 for background and ground. */
fn particleDepth(px: vec2i) -> f32 {
  let d = loadDepth(px);
  if (d <= 0.0 || textureLoad(albedoTex, px, 0).a < 0.75) {
    return 0.0;
  }
  return d;
}

fn viewPos(px: vec2i, d: f32) -> vec3f {
  let uv = (vec2f(px) + 0.5) / F.resolution;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return vec3f(ndc.x * d / F.projScale.x, ndc.y * d / F.projScale.y, -d);
}

// Tangent along `dir`, preferring the side without a depth discontinuity.
fn tangent(px: vec2i, d: f32, dir: vec2i) -> vec3f {
  let dPlus = particleDepth(px + dir);
  let dMinus = particleDepth(px - dir);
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

/** View-space rotation, and its inverse (the transpose) for view -> world. */
fn viewRot() -> mat3x3f {
  return mat3x3f(F.view[0].xyz, F.view[1].xyz, F.view[2].xyz);
}

fn toWorld(vp: vec3f) -> vec3f {
  return transpose(viewRot()) * (vp - F.view[3].xyz);
}

/**
 * Key light visibility at world position `wp` (1 = lit, 0 = shadowed).
 * Percentage-closer soft shadows: the average blocker depth sets the filter
 * width, so shadows are sharp at contact and soften with distance.
 */
fn keyShadow(wp: vec3f, nW: vec3f, jitter: f32) -> f32 {
  if (P.shadows < 0.5) {
    return 1.0;
  }
  let texel = F.keyDir.w;
  let range = F.shadowInfo.x;
  let res = F.shadowInfo.y;
  // Normal offset, more where the surface turns away from the light.
  let ndl = dot(nW, F.keyDir.xyz);
  let bias = P.shadowBias * texel;
  let lc = F.lightViewProj * vec4f(wp + nW * bias * (1.0 + 2.0 * (1.0 - abs(ndl))), 1.0);
  let uv = vec2f(lc.x * 0.5 + 0.5, 0.5 - lc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || lc.z >= 1.0) {
    return 1.0;
  }
  let zr = lc.z - bias / range;
  let tanSize = tan(radians(P.shadowSoftness * 0.5));

  // Blocker search over the largest penumbra an occluder within the area could cast.
  let searchTex = clamp(tanSize * F.shadowInfo.z / texel, 1.0, 32.0);
  var blockSum = 0.0;
  var blockN = 0.0;
  for (var k = 0u; k < BLOCKER_SAMPLES; k++) {
    let fk = f32(k);
    let ang = fk * GOLDEN_ANGLE + jitter;
    let r = searchTex * sqrt((fk + 0.5) / f32(BLOCKER_SAMPLES));
    let tp = vec2i(uv * res + vec2f(cos(ang), sin(ang)) * r);
    let z = textureLoad(shadowMap, clamp(tp, vec2i(0), vec2i(i32(res) - 1)), 0);
    if (z < zr) {
      blockSum += z;
      blockN += 1.0;
    }
  }
  if (blockN == 0.0) {
    return 1.0;
  }
  let zb = blockSum / blockN;
  let penumbra = clamp((zr - zb) * range * tanSize / texel, 1.0, 32.0);

  var lit = 0.0;
  for (var k = 0u; k < PCF_SAMPLES; k++) {
    let fk = f32(k);
    let ang = fk * GOLDEN_ANGLE + jitter;
    let r = penumbra * sqrt((fk + 0.5) / f32(PCF_SAMPLES));
    let o = vec2f(cos(ang), sin(ang)) * r / res;
    lit += textureSampleCompareLevel(shadowMap, shadowCmp, uv + o, zr);
  }
  return lit / f32(PCF_SAMPLES);
}

/**
 * Subsurface light from the key: how much matter the light crossed before
 * reaching `wp` (shadow map depth of the first surface vs this point), turned
 * into colored transmittance. Thin parts glow, thick parts stay dark; red
 * travels further than blue with a skin-like color. Needs the shadow map.
 */
fn keyTranslucency(wp: vec3f, V: vec3f, Lv: vec3f, jitter: f32) -> vec3f {
  if (P.shadows < 0.5 || P.sss <= 0.0) {
    return vec3f(0.0);
  }
  let texel = F.keyDir.w;
  let range = F.shadowInfo.x;
  let res = F.shadowInfo.y;
  let lc = F.lightViewProj * vec4f(wp, 1.0);
  let uv = vec2f(lc.x * 0.5 + 0.5, 0.5 - lc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || lc.z >= 1.0) {
    return vec3f(0.0);
  }
  // Where the light enters: the nearest surface over the scatter footprint
  // (the nearest, not the average, so gaps between discs in the map don't
  // read as thin spots and sparkle).
  let footprint = clamp(P.sssDepth * 0.5 / texel, 2.0, 16.0);
  var entry = lc.z;
  for (var k = 0u; k < 8u; k++) {
    let fk = f32(k);
    let ang = fk * GOLDEN_ANGLE + jitter;
    let r = footprint * sqrt((fk + 0.5) / 8.0);
    let tp = vec2i(uv * res + vec2f(cos(ang), sin(ang)) * r);
    entry = min(entry, textureLoad(shadowMap, clamp(tp, vec2i(0), vec2i(i32(res) - 1)), 0));
  }
  let thickness = max(lc.z - entry, 0.0) * range;
  let tint = max(srgbToLinear(P.sssColor), vec3f(0.02));
  let transmit = exp(-thickness / (P.sssDepth * tint)) * tint;
  // Isotropic glow plus forward scattering when looking toward the light.
  let forward = pow(clamp(dot(V, -Lv), 0.0, 1.0), 4.0) * 3.0;
  let phase = mix(0.35, forward + 0.1, P.sssForward);
  return transmit * phase * srgbToLinear(P.lightColor) * P.lightIntensity * P.sss;
}

/** Diffuse (wrapped Lambert) and Blinn-Phong highlight of one light, unscaled. */
fn lightTerm(n: vec3f, V: vec3f, L: vec3f) -> vec2f {
  let ndl = dot(n, L);
  let diff = max((ndl + P.wrap) / (1.0 + P.wrap), 0.0);
  let H = normalize(L + V);
  let spec = pow(max(dot(n, H), 0.0), P.shininess) * step(0.0, ndl);
  return vec2f(diff, spec);
}

/**
 * GGX / Smith / Schlick highlight of one light (scaled like the diffuse term:
 * a light of intensity I gives albedo * I * n·L on a white matte surface).
 */
fn ggxTerm(n: vec3f, V: vec3f, L: vec3f, rough: f32, F0: vec3f) -> vec3f {
  let nl = dot(n, L);
  if (nl <= 0.0) {
    return vec3f(0.0);
  }
  let H = normalize(L + V);
  let nv = max(dot(n, V), 1e-4);
  let nh = max(dot(n, H), 0.0);
  let vh = max(dot(V, H), 0.0);
  let a = rough * rough;
  let a2 = a * a;
  let dd = nh * nh * (a2 - 1.0) + 1.0;
  let D = a2 / (PI * dd * dd);
  let k = (rough + 1.0) * (rough + 1.0) / 8.0;
  let G = nl / (nl * (1.0 - k) + k) * nv / (nv * (1.0 - k) + k);
  let F = F0 + (1.0 - F0) * pow(1.0 - vh, 5.0);
  return min(D * G * F / (4.0 * nl * nv) * nl * PI, vec3f(64.0));
}

/** Split-sum environment BRDF, analytic fit (Karis, "Physically Based Shading on Mobile"). */
fn envBrdf(F0: vec3f, rough: f32, nv: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = rough * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return F0 * ab.x + ab.y;
}

fn envRotate(d: vec3f) -> vec3f {
  let a = radians(P.envRotation);
  let c = cos(a);
  let s = sin(a);
  return vec3f(c * d.x + s * d.z, d.y, -s * d.x + c * d.z);
}

/** Environment radiance toward world direction `d`, blurred by mip level `lod`. */
fn envRadiance(d: vec3f, lod: f32) -> vec3f {
  let r = envRotate(normalize(d));
  let uv = vec2f(atan2(r.x, -r.z) / TAU + 0.5, acos(clamp(r.y, -1.0, 1.0)) / PI);
  return textureSampleLevel(envTex, envSamp, uv, lod).rgb;
}

/** Cosine-weighted irradiance / π around world normal `n` (from 9 SH coefficients). */
fn envDiffuse(nIn: vec3f) -> vec3f {
  let n = envRotate(nIn);
  let x = n.x;
  let y = n.y;
  let z = n.z;
  let c1 = 0.429043;
  let c2 = 0.511664;
  let c3 = 0.743125;
  let c4 = 0.886227;
  let c5 = 0.247708;
  let L = E.sh;
  let e = c1 * L[8].rgb * (x * x - y * y) + c3 * L[6].rgb * z * z + c4 * L[0].rgb - c5 * L[6].rgb
        + 2.0 * c1 * (L[4].rgb * x * y + L[7].rgb * x * z + L[5].rgb * y * z)
        + 2.0 * c2 * (L[3].rgb * x + L[1].rgb * y + L[2].rgb * z);
  return max(e, vec3f(0.0)) / PI;
}

// ── Voxel cone tracing ────────────────────────────────────────────────────

fn voxelsOn() -> bool {
  return F.voxelInfo.z > 0.5;
}

fn voxelSize() -> f32 {
  return F.voxelBox.w / F.voxelInfo.x;
}

/**
 * Light gathered along a cone from `origin` (premultiplied rgb, a = opacity).
 * `aperture` is tan(half angle): the sample footprint grows with distance
 * and is read from the matching mip level.
 */
fn coneTrace(origin: vec3f, dir: vec3f, aperture: f32, maxDist: f32) -> vec4f {
  let vs = voxelSize();
  let maxLod = F.voxelInfo.y - 1.0;
  var dist = vs;
  var acc = vec4f(0.0);
  for (var k = 0u; k < 32u; k++) {
    if (dist > maxDist || acc.a > 0.97) {
      break;
    }
    let diam = max(vs, 2.0 * aperture * dist);
    let lod = log2(diam / vs);
    if (lod > maxLod) {
      break;
    }
    let uvw = (origin + dir * dist - F.voxelBox.xyz) / F.voxelBox.w;
    if (any(uvw < vec3f(0.0)) || any(uvw > vec3f(1.0))) {
      break;
    }
    let s = textureSampleLevel(voxTex, voxSamp, uvw, lod);
    // Opacity is per cell crossed; steps are half a footprint long.
    let a = 1.0 - sqrt(max(1.0 - s.a, 0.0));
    let c = s.rgb * (a / max(s.a, 1e-4));
    acc += (1.0 - acc.a) * vec4f(c, a);
    dist += diam * 0.5;
  }
  return acc;
}

/** Diffuse bounce light around world normal `n` (rgb) and its occlusion (a): six 60° cones. */
fn voxelDiffuse(wp: vec3f, n: vec3f, jitter: f32) -> vec4f {
  let origin = wp + n * voxelSize() * 1.5;
  let maxDist = F.voxelBox.w * 0.6;
  let t = normalize(cross(n, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9)));
  let b = cross(n, t);
  var sum = coneTrace(origin, n, 0.577, maxDist) * 0.25;
  for (var k = 0u; k < 5u; k++) {
    let ang = f32(k) * (TAU / 5.0) + jitter;
    let dir = normalize(n * 0.5 + (t * cos(ang) + b * sin(ang)) * 0.866);
    sum += coneTrace(origin, dir, 0.577, maxDist) * 0.15;
  }
  return sum;
}

// ── Volumetric fog ─────────────────────────────────────────────────────────

const FOG_STEPS: u32 = 32u;

/** Henyey-Greenstein phase, normalized so isotropic scattering = 1. */
fn phaseHG(cosT: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * cosT, 1e-4), 1.5);
}

/** Key light reaching a point in the air (one filtered shadow map tap). */
fn fogShadow(wp: vec3f) -> f32 {
  if (P.shadows < 0.5) {
    return 1.0;
  }
  let lc = F.lightViewProj * vec4f(wp, 1.0);
  let uv = vec2f(lc.x * 0.5 + 0.5, 0.5 - lc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || lc.z >= 1.0) {
    return 1.0;
  }
  return textureSampleCompareLevel(shadowMap, shadowCmp, uv, lc.z - F.keyDir.w / F.shadowInfo.x);
}

fn fogOn() -> bool {
  return P.fog > 0.5 && P.fogDensity > 0.0;
}

/** Particles rendered as a volume (smoke) through the voxel grid. */
fn smokeOn() -> bool {
  return P.smokeVolume > 0.0 && voxelsOn();
}

/** Fog and/or the smoke volume: what the half-resolution volume pass computes. */
fn volumeOn() -> bool {
  return fogOn() || smokeOn();
}

/** Per-pixel ray offset in [0, 1): interleaved gradient noise, moving every frame under TAA. */
fn rayNoise(px: vec2i) -> f32 {
  var noise = fract(52.9829189 * fract(dot(vec2f(px), vec2f(0.06711056, 0.00583715))));
  if (F.taa.x != 0.0 || F.taa.y != 0.0) {
    noise = fract(noise + f32(F.frame % 64u) * 0.618034);
  }
  return noise;
}

const SMOKE_STEPS: u32 = 48u;

/**
 * Smoke volume: the voxel grid read as a participating medium. A cell's
 * opacity becomes extinction, its color (the particles' lit color plus
 * their emission) the light it sends toward the camera, so smoke is lit by
 * the key light (with shadows) and by the flames inside it.
 */
fn smokeIntegrate(dir: vec3f, tMax: f32, noise: f32) -> vec4f {
  let bmin = F.voxelBox.xyz;
  let bmax = bmin + vec3f(F.voxelBox.w);
  let inv = 1.0 / select(dir, vec3f(1e-6), abs(dir) < vec3f(1e-6));
  let ta = (bmin - F.camPos) * inv;
  let tb = (bmax - F.camPos) * inv;
  let t0 = max(max(max(min(ta.x, tb.x), min(ta.y, tb.y)), min(ta.z, tb.z)), 0.0);
  let t1 = min(min(min(max(ta.x, tb.x), max(ta.y, tb.y)), max(ta.z, tb.z)), tMax);
  if (t1 <= t0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let lod = clamp(P.smokeSoftness, 0.0, F.voxelInfo.y - 1.0);
  let cell = F.voxelBox.w / F.voxelInfo.x * exp2(lod);
  let dt = (t1 - t0) / f32(SMOKE_STEPS);
  var trans = 1.0;
  var light = vec3f(0.0);
  for (var k = 0u; k < SMOKE_STEPS; k++) {
    let p = F.camPos + dir * (t0 + (f32(k) + noise) * dt);
    let s = textureSampleLevel(voxTex, voxSamp, (p - bmin) / F.voxelBox.w, lod);
    if (s.a <= 0.002) {
      continue;
    }
    // Opacity across one cell -> extinction per world unit.
    let sigma = -log(max(1.0 - s.a, 1e-3)) / cell * P.smokeVolume;
    let stepT = exp(-sigma * dt);
    light += trans * (1.0 - stepT) * (s.rgb / s.a);
    trans *= stepT;
    if (trans < 0.01) {
      break;
    }
  }
  return vec4f(light, trans);
}

/**
 * Fog between the camera and the surface at distance `tMax` along world
 * direction `dir`, inside a sphere around the orbit target that fades at
 * its edge: rgb = light scattered toward the camera, a = transmittance.
 * `px` seeds the per-pixel noise.
 */
fn fogIntegrate(dir: vec3f, tMax: f32, px: vec2i) -> vec4f {
  let noise = rayNoise(px);
  var fog = vec4f(0.0, 0.0, 0.0, 1.0);
  if (fogOn()) {
    fog = fogOnly(dir, tMax, noise);
  }
  if (!smokeOn()) {
    return fog;
  }
  // Smoke counted behind the fog (they rarely overlap much).
  let smoke = smokeIntegrate(dir, tMax, noise);
  return vec4f(smoke.rgb * fog.a + fog.rgb, smoke.a * fog.a);
}

fn fogOnly(dir: vec3f, tMax: f32, noise: f32) -> vec4f {
  let center = F.voxelBox.xyz + F.voxelBox.w * 0.5;
  let radius = F.shadowInfo.z * P.fogSize;
  let oc = F.camPos - center;
  let bq = dot(oc, dir);
  let disc = bq * bq - (dot(oc, oc) - radius * radius);
  if (disc <= 0.0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let h = sqrt(disc);
  let t0 = max(-bq - h, 0.0);
  let t1 = min(-bq + h, tMax);
  if (t1 <= t0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let dt = (t1 - t0) / f32(FOG_STEPS);
  let keyC = srgbToLinear(P.lightColor) * P.lightIntensity * phaseHG(dot(dir, F.keyDir.xyz), P.fogAnisotropy);
  var ambient = (srgbToLinear(P.ambientSky) + srgbToLinear(P.ambientGround)) * 0.5 * P.ambient;
  if (E.info.x > 0.5) {
    ambient += E.sh[0].rgb * (0.886227 / PI) * P.envIntensity;
  }
  let tint = srgbToLinear(P.fogColor);
  let glowLod = min(2.0, F.voxelInfo.y - 1.0);
  var trans = 1.0;
  var light = vec3f(0.0);
  for (var k = 0u; k < FOG_STEPS; k++) {
    let t = t0 + (f32(k) + noise) * dt;
    let p = F.camPos + dir * t;
    let edge = 1.0 - smoothstep(0.55, 1.0, length(p - center) / radius);
    // Density is optical depth per scene-area radius, so it reads the same at any scale.
    let sigma = P.fogDensity / F.shadowInfo.z * edge;
    if (sigma <= 0.0) {
      continue;
    }
    var inscatter = keyC * fogShadow(p) + ambient;
    if (voxelsOn() && P.fogGlow > 0.0) {
      // Light from nearby particles (mostly the glowing ones), blurred.
      let uvw = (p - F.voxelBox.xyz) / F.voxelBox.w;
      if (all(uvw >= vec3f(0.0)) && all(uvw <= vec3f(1.0))) {
        inscatter += textureSampleLevel(voxTex, voxSamp, uvw, glowLod).rgb * P.fogGlow;
      }
    }
    let stepT = exp(-sigma * dt);
    light += trans * (1.0 - stepT) * inscatter * tint;
    trans *= stepT;
  }
  return vec4f(light, trans);
}

/** World direction and distance to the surface (view depth d, 0 = background) for pixel `px`. */
fn fogRay(px: vec2i, d: f32) -> vec4f {
  let ray = viewPos(px, 1.0); // view depth 1 along this pixel
  let dir = transpose(viewRot()) * normalize(ray);
  return vec4f(dir, select(1e9, d * length(ray), d > 0.0));
}

/** Fog pass, half resolution: one ray per 2×2 block, through its top-left pixel. */
@compute @workgroup_size(8, 8)
fn fogHalf(@builtin(global_invocation_id) gid: vec3u) {
  let hp = vec2i(gid.xy);
  if (any(hp >= vec2i(textureDimensions(fogOut)))) {
    return;
  }
  let px = min(hp * 2, vec2i(F.resolution) - 1);
  let r = fogRay(px, loadDepth(px));
  textureStore(fogOut, hp, fogIntegrate(r.xyz, r.w, hp));
}

/**
 * Half-resolution fog at full-resolution pixel `px` (view depth d): the four
 * nearest half-res rays, weighted bilinearly and only where they hit a
 * surface at a similar depth. At silhouettes, where none match, the ray is
 * marched here at full resolution.
 */
fn fogAt(px: vec2i, d: f32) -> vec4f {
  let dims = vec2i(textureDimensions(fogTex));
  let h = px / 2;
  let o = select(vec2i(-1), vec2i(1), (px & vec2i(1)) == vec2i(1));
  var sum = vec4f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 4; k++) {
    let step = vec2i(k & 1, k >> 1);
    let hq = clamp(h + o * step, vec2i(0), dims - 1);
    let w = select(1.0, 3.0, step.x == 0) * select(1.0, 3.0, step.y == 0);
    let dq = loadDepth(min(hq * 2, vec2i(F.resolution) - 1));
    let same = (d <= 0.0 && dq <= 0.0) || (d > 0.0 && dq > 0.0 && abs(dq - d) < 0.04 * d);
    if (same) {
      sum += textureLoad(fogTex, hq, 0) * w;
      wsum += w;
    }
  }
  if (wsum > 0.0) {
    return sum / wsum;
  }
  let r = fogRay(px, d);
  return fogIntegrate(r.xyz, r.w, px);
}

/** Writes the final color of pixel `px` (surface at view depth d, 0 = background) with fog. */
fn finish(px: vec2i, col: vec3f, d: f32) {
  var c = col;
  if (volumeOn()) {
    let fog = fogAt(px, d);
    c = col * fog.a + fog.rgb;
  }
  textureStore(hdrOut, px, vec4f(c, 1.0));
}

/** Background seen through pixel `px`: the environment, or the flat background color. */
fn background(px: vec2i) -> vec3f {
  if (E.info.x > 0.5 && P.envBackground > 0.5) {
    let dir = transpose(viewRot()) * normalize(viewPos(px, 1.0));
    return envRadiance(dir, P.envBlur * (E.info.y - 1.0)) * P.envIntensity;
  }
  return srgbToLinear(P.background);
}

/**
 * Direction a view ray leaves a ball of index `ior` that it enters at normal
 * `n` (view space): refracted in, across the chord, refracted out. This is
 * what turns the world upside down inside a water drop.
 */
fn refractThroughBall(d: vec3f, n: vec3f, ior: f32) -> vec3f {
  let t1 = refract(d, n, 1.0 / ior);
  // Exit point normal of a sphere: the chord from the entry point along t1.
  let n2 = n - 2.0 * dot(n, t1) * t1;
  let t2 = refract(t1, -n2, ior);
  if (dot(t2, t2) < 1e-6) {
    return reflect(t1, -n2); // total internal reflection
  }
  return t2;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let px = vec2i(gid.xy);
  if (f32(px.x) >= F.resolution.x || f32(px.y) >= F.resolution.y) {
    return;
  }
  let bg = background(px);
  let d = loadDepth(px);
  if (d <= 0.0) {
    finish(px, bg, 0.0);
    return;
  }
  let gbuf = textureLoad(albedoTex, px, 0);
  let albedo = gbuf.rgb;
  let isGround = gbuf.a < 0.75;
  let emitted = albedo * max(gbuf.a - 1.0, 0.0);
  let scale = F.resolution.y / 1080.0;
  let vp = viewPos(px, d);
  let V = normalize(-vp);
  let wp = toWorld(vp);
  let jitter = rand01(u32(px.x) * 1973u + u32(px.y) * 9277u) * TAU;
  let model = u32(P.shadingModel);
  let envOn = E.info.x > 0.5;

  // Normal (view space). Particles also get the depth of the sheet in front:
  // pixels seen through gaps between discs take the shadow of that sheet, so
  // shadows don't turn every gap into a dark speckle.
  var n = V;
  var sheetD = d;
  // Translucency looks through holes even between separate layers: a back
  // layer seen through a gap would glow as a bright speckle.
  var frontD = d;
  if (isGround) {
    n = viewRot() * vec3f(0.0, 1.0, 0.0);
  } else {
    let r = max(i32(round(P.normalRadius * scale)), 1);
    let tx = tangent(px, d, vec2i(r, 0));
    let ty = tangent(px, d, vec2i(0, -r)); // one pixel up = +y in view space
    let c = cross(tx, ty);
    if (dot(c, c) > 1e-14) {
      n = normalize(c);
    }
    if (dot(n, V) < 0.0) {
      n = -n;
    }
    for (var k = 0u; k < 8u; k++) {
      let ang = f32(k) * (TAU / 8.0);
      let dir = vec2f(cos(ang), sin(ang));
      let ds = particleDepth(px + vec2i(round(dir * f32(r))));
      if (ds > 0.0 && ds < sheetD && d - ds < 0.08 * d) {
        sheetD = ds;
      }
      if (P.sss > 0.0) {
        let ds2 = particleDepth(px + vec2i(round(dir * f32(2 * r))));
        frontD = min(frontD, select(frontD, ds, ds > 0.0));
        frontD = min(frontD, select(frontD, ds2, ds2 > 0.0));
      }
    }
  }
  let nW = transpose(viewRot()) * n;

  // Ambient occlusion: spiral of depth samples around the pixel. Only particles
  // occlude (the ground would darken itself), which also gives contact shadows
  // where particles sit near the floor.
  let focal = F.projScale.y * F.resolution.y * 0.5;
  let radPx = P.aoRadius * focal / d;
  var occ = 0.0;
  for (var k = 0u; k < AO_SAMPLES; k++) {
    let fk = f32(k);
    let ang = fk * GOLDEN_ANGLE + jitter;
    let dist = radPx * sqrt((fk + 0.5) / f32(AO_SAMPLES));
    let sp = px + vec2i(round(vec2f(cos(ang), sin(ang)) * dist));
    let ds = particleDepth(sp);
    if (ds > 0.0) {
      let dz = d - ds;
      if (dz > 0.01 * P.aoRadius + 0.0005) {
        occ += clamp(P.aoRadius * 2.0 / dz, 0.0, 1.0);
      }
    }
  }
  let ao = clamp(1.0 - occ / f32(AO_SAMPLES) * P.aoStrength, 0.0, 1.0);

  let shadow = keyShadow(toWorld(viewPos(px, sheetD)), nW, jitter);

  // Voxel GI: bounce light and occlusion from the rest of the swarm.
  var gi = vec4f(0.0);
  if (voxelsOn() && P.gi > 0.5) {
    gi = voxelDiffuse(toWorld(viewPos(px, sheetD)), nW, jitter);
  }
  let giOcc = 1.0 - gi.a * P.giOcclusion;
  let bounce = gi.rgb * P.giIntensity;

  // Ground fades into the background with distance (no hard horizon).
  let fade = 1.0 - smoothstep(P.groundFade * 0.55, P.groundFade, length(wp.xz));
  if (isGround && u32(P.groundMode) == 1u) {
    // Shadow catcher: the background, darkened by key shadows and contact AO.
    let dark = (1.0 - (1.0 - shadow) * P.groundShadow) * ao * mix(1.0, giOcc, P.groundShadow);
    finish(px, bg * mix(1.0, dark, fade), d);
    return;
  }

  // Matcap: the material is a picture of a lit sphere, looked up by the view normal.
  if (model == 2u && !isGround) {
    let muv = vec2f(n.x, -n.y) * 0.485 + 0.5;
    let mc = srgbToLinear(textureSampleLevel(matcapTex, envSamp, muv, 0.0).rgb);
    let tint = mix(vec3f(1.0), albedo * 1.6, P.matcapTint);
    let lit = mc * tint * ao * giOcc * mix(1.0, shadow, P.shadowStrength * 0.6) + emitted;
    finish(px, lit, d);
    return;
  }

  // Lights (world directions -> view space)
  let R = viewRot();
  let keyL = normalize(R * F.keyDir.xyz);
  let fillL = normalize(R * F.fillDir.xyz);
  let backL = normalize(R * F.backDir.xyz);
  let key = lightTerm(n, V, keyL);
  let sss = keyTranslucency(toWorld(viewPos(px, frontD)), V, keyL, jitter);
  let fill = lightTerm(n, V, fillL);
  let back = lightTerm(n, V, backL);
  let keyC = srgbToLinear(P.lightColor) * P.lightIntensity * mix(1.0, shadow, P.shadowStrength);
  let fillC = srgbToLinear(P.fillColor) * P.fillIntensity;
  let backC = srgbToLinear(P.backColor) * P.backIntensity;
  let sky = mix(srgbToLinear(P.ambientGround), srgbToLinear(P.ambientSky), nW.y * 0.5 + 0.5);
  var ambient = sky * P.ambient;
  if (envOn) {
    ambient += envDiffuse(nW) * P.envIntensity;
  }
  // Occluded ambient plus the light bounced off nearby particles.
  ambient = ambient * giOcc + bounce;

  let diffuse = keyC * key.x + fillC * fill.x + backC * back.x;
  // clamp: dot(n, V) can round to slightly above 1, and pow(negative, y) is NaN.
  let rim = pow(clamp(1.0 - dot(n, V), 0.0, 1.0), 3.0) * P.rim;

  var lit: vec3f;
  if (model == 1u && !isGround) {
    // PBR: metals have no diffuse and tint their reflections with the albedo.
    let rough = clamp(P.roughness, 0.03, 1.0);
    let F0 = mix(vec3f(0.04 * P.specular / 0.35), albedo, P.metallic);
    let kd = albedo * (1.0 - P.metallic);
    let spec = ggxTerm(n, V, keyL, rough, F0) * keyC
             + ggxTerm(n, V, fillL, rough, F0) * fillC
             + ggxTerm(n, V, backL, rough, F0) * backC;
    var reflection = vec3f(0.0);
    let nv = clamp(dot(n, V), 1e-4, 1.0);
    let rW = transpose(R) * reflect(-V, n);
    if (envOn) {
      let lod = sqrt(rough) * (E.info.y - 1.0) * 0.85;
      reflection = envRadiance(rW, lod) * P.envIntensity;
    } else {
      // No environment: reflect the hemisphere ambient so metals aren't black.
      reflection = sky * P.ambient;
    }
    if (voxelsOn() && P.gi > 0.5 && P.giReflections > 0.5) {
      // Glossy reflection of the swarm: a cone as wide as the highlight, in
      // front of the environment.
      let origin = toWorld(viewPos(px, sheetD)) + nW * voxelSize() * 2.0;
      let cone = coneTrace(origin, rW, clamp(rough * rough * 1.2, 0.03, 0.9), F.voxelBox.w);
      reflection = reflection * (1.0 - cone.a) + cone.rgb * P.giIntensity;
    }
    reflection *= envBrdf(F0, rough, nv);
    var body = kd * (ambient * ao + diffuse * mix(1.0, ao, 0.5)) + kd * sss * ao;
    if (P.transmission > 0.0) {
      // Glass / water: the background seen through the particle, shifted by
      // the refracted ray and tinted by the color, where it isn't reflected.
      let fresnel = F0 + (1.0 - F0) * pow(1.0 - nv, 5.0);
      let exitDir = refractThroughBall(-V, n, max(P.ior, 1.0));
      var behind: vec3f;
      if (envOn && P.envBackground > 0.5) {
        behind = envRadiance(transpose(R) * exitDir, P.envBlur * (E.info.y - 1.0)) * P.envIntensity;
      } else {
        let shift = vec2f(exitDir.x, -exitDir.y) * 60.0 * scale;
        behind = background(px + vec2i(round(shift)));
      }
      let through = behind * mix(vec3f(1.0), albedo, 0.85) * (1.0 - fresnel);
      body = mix(body, through, P.transmission);
    }
    lit = body
        + spec * ao
        + reflection * ao
        + albedo * rim
        + emitted;
  } else {
    // Highlights scaled so the default key light (1.8) keeps its historical strength.
    let specular = (keyC * key.y + fillC * fill.y + backC * back.y) * (P.specular / 1.8);
    lit = albedo * (ambient * ao + diffuse * mix(1.0, ao, 0.5))
        + specular * ao
        + albedo * rim
        + albedo * sss * ao
        + emitted;
  }
  if (isGround) {
    // Visible floor: matte (no highlight or rim), faded into the background.
    lit = mix(bg, albedo * (ambient * ao + diffuse * mix(1.0, ao, 0.5)), fade);
  }
  finish(px, lit, d);
}
