// Shared by every shader. The `Params` struct (P) is generated from
// src/params/defs.ts and prepended above this file.

struct Frame {
  viewProj: mat4x4f,
  view: mat4x4f,
  camPos: vec3f,
  time: f32,
  resolution: vec2f,
  dt: f32,
  count: u32,
  projScale: vec2f, // proj[0][0], proj[1][1]
  frame: u32,
  seed: u32,
  focus: f32,      // focus distance (view depth) for depth of field
  trailHead: u32,  // ring-buffer slot written this frame
  trailFill: u32,  // 1 = (re)initialise every trail slot
  shadowStride: u32, // the shadow pass draws one particle in this many (see sampledParticle)
  // Lights (world space, toward the light; computed in Engine.writeFrame)
  lightViewProj: mat4x4f, // key light shadow map: world -> orthographic clip
  keyDir: vec4f,          // w = shadow map texel size (world units)
  fillDir: vec4f,
  backDir: vec4f,
  shadowInfo: vec4f,      // x = shadow depth range (world), y = map size (texels), z = shadow area radius
  prevViewProj: mat4x4f,  // TAA: last frame's view-projection, without its jitter
  taa: vec4f,             // xy = this frame's jitter (pixels), z = 1: history invalid, w = 1: depth valid (Lit)
  voxelBox: vec4f,        // voxel grid (GI / fog): xyz = min corner (world), w = edge length
  voxelInfo: vec4f,       // x = resolution, y = mip count, z = 1: grid built this frame, w = splat stride
  densBox: vec4f,         // neighbour density grid: xyz = min corner (world), w = edge length
  densInfo: vec4f,        // x = resolution, y = splat stride, z = particles per cell at density 1, w = 1: on
}

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<uniform> F: Frame;

const PI: f32 = 3.14159265359;
const TAU: f32 = 6.28318530718;
const ACCUM_SCALE: f32 = 4096.0;
const IMMORTAL: f32 = 1e9;

// 1D particle index from a (possibly 2D) dispatch of 256-wide workgroups.
fn particleIndex(gid: vec3u, nwg: vec3u) -> u32 {
  return gid.x + gid.y * nwg.x * 256u;
}

// One random particle out of each group of `stride` (passes that only need a
// sample of a dense swarm: shadow map, voxel grid). Random within the group so
// grid-like spawns don't lose whole rows.
fn sampledParticle(k: u32, stride: u32) -> u32 {
  if (stride <= 1u) {
    return k;
  }
  return k * stride + pcg(k ^ 0x9e3779b9u) % stride;
}

// ── Hashing ────────────────────────────────────────────────────────────────
fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn rand01(x: u32) -> f32 {
  return f32(pcg(x)) * (1.0 / 4294967296.0);
}

fn rand2(i: u32, salt: u32) -> f32 {
  return rand01(pcg(i) ^ (salt * 2654435769u));
}

// ── Color ──────────────────────────────────────────────────────────────────
fn srgbToLinear(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(2.2));
}

fn ramp(t: f32) -> vec3f {
  let a = srgbToLinear(P.colorA);
  let b = srgbToLinear(P.colorB);
  let c = srgbToLinear(P.colorC);
  let x = clamp(t, 0.0, 1.0);
  if (x < 0.5) {
    return mix(a, b, x * 2.0);
  }
  return mix(b, c, x * 2.0 - 1.0);
}

// p = (pos, age), v = (vel, life), r = (rest, layer)
// Position along the color ramp (before clamping).
fn colorT(i: u32, p: vec4f, v: vec4f, r: vec4f) -> f32 {
  var t: f32;
  switch (u32(P.colorBy)) {
    case 0u: { t = length(p.xyz - r.xyz); }
    case 1u: { t = length(v.xyz); }
    case 2u: { t = r.w; }
    case 3u: { t = p.y * 0.5 + 0.5; }
    default: { t = select(p.w * 0.1, p.w / v.w, v.w < IMMORTAL * 0.5); }
  }
  return t * P.colorScale + P.colorOffset + (rand2(i, 7u) - 0.5) * P.colorJitter;
}

fn particleColor(i: u32, p: vec4f, v: vec4f, r: vec4f) -> vec3f {
  if (fireOn()) {
    return fireRamp(heatOf(i, p));
  }
  return ramp(colorT(i, p, v, r));
}

// ── Fire & smoke ───────────────────────────────────────────────────────────
// A particle is born hot (heat 1) and cools with age; each one burns a
// little longer or shorter than "Burn time". Below SMOKE_HEAT it is smoke.
const SMOKE_HEAT: f32 = 0.15;

fn fireOn() -> bool {
  return P.fireColors > 0.5;
}

fn heatOf(i: u32, p: vec4f) -> f32 {
  var burn = max(P.fireBurnTime, 0.01) * (0.6 + 0.8 * rand2(i, 59u));
  if (P.fireFlicker > 0.0) {
    // Burn time varies across the fire and over time: where it is long, a
    // tongue licks up higher; the pattern shifts, so the flames flicker.
    let n = snoiseGrad(vec3f(p.x * 1.7, p.z * 1.7, F.time * 1.8)).w;
    burn *= max(1.0 + P.fireFlicker * n, 0.15);
  }
  return exp(-p.w / burn);
}

/** Flame colors by heat (linear): pale yellow core, yellow, orange, deep red, then smoke. */
fn fireRamp(h: f32) -> vec3f {
  let smoke = srgbToLinear(P.smokeColor);
  let ember = vec3f(0.3, 0.03, 0.0);
  let red = vec3f(1.0, 0.16, 0.01);
  let orange = vec3f(1.0, 0.42, 0.05);
  let yellow = vec3f(1.0, 0.72, 0.22);
  let core = vec3f(1.0, 0.88, 0.62);
  if (h < SMOKE_HEAT) {
    return smoke;
  }
  if (h < 0.28) {
    return mix(smoke, ember, (h - SMOKE_HEAT) / (0.28 - SMOKE_HEAT));
  }
  if (h < 0.42) {
    return mix(ember, red, (h - 0.28) / 0.14);
  }
  if (h < 0.6) {
    return mix(red, orange, (h - 0.42) / 0.18);
  }
  if (h < 0.8) {
    return mix(orange, yellow, (h - 0.6) / 0.2);
  }
  return mix(yellow, core, (h - 0.8) / 0.2);
}

/**
 * How much a burning particle glows (0..1): fades in over its first moments
 * (so the source reads as fuel, not a white-hot disc) and out toward smoke.
 */
fn flameGlow(h: f32, age: f32) -> f32 {
  return smoothstep(SMOKE_HEAT, 0.4, h) * smoothstep(0.0, 0.35 * max(P.fireBurnTime, 0.05), age);
}

/**
 * Lit mode with Fire colors: particles still burning are drawn as additive
 * flame sprites (flameDraw.wgsl), not as lit discs, and cast no shadow.
 */
fn flameHidden(i: u32, p: vec4f) -> bool {
  return fireOn() && heatOf(i, p) >= SMOKE_HEAT;
}

/**
 * Lit mode with "Smoke volume": smoke particles inside the voxel grid are
 * drawn only into it (the volume), not as discs. Needs the grid built this frame.
 */
fn smokeHidden(i: u32, p: vec4f) -> bool {
  if (!fireOn() || P.smokeVolume <= 0.0 || F.voxelInfo.z < 0.5 || heatOf(i, p) >= SMOKE_HEAT) {
    return false;
  }
  // Outside the grid the volume can't show it: keep the particle.
  let uvw = (p.xyz - F.voxelBox.xyz) / F.voxelBox.w;
  return all(uvw > vec3f(0.0)) && all(uvw < vec3f(1.0));
}

// Lit mode: how strongly particle i glows (emitted light = color * this).
fn emissionOf(i: u32, p: vec4f, v: vec4f, r: vec4f) -> f32 {
  if (fireOn()) {
    let h = heatOf(i, p);
    return P.fireBrightness * flameGlow(h, p.w) * h;
  }
  if (P.emission <= 0.0) {
    return 0.0;
  }
  var w = 1.0;
  switch (u32(P.emissionMask)) {
    case 1u: {
      let th = P.emissionThreshold;
      w = smoothstep(th, th + 0.2, colorT(i, p, v, r));
    }
    case 2u: {
      // A share of the particles (fewer with a higher threshold) that twinkle.
      let share = (1.0 - P.emissionThreshold) * (1.0 - P.emissionThreshold) * 0.4;
      let twinkle = 0.6 + 0.4 * sin(F.time * 5.0 + rand2(i, 43u) * TAU);
      w = select(0.0, twinkle, rand2(i, 41u) < share);
    }
    default: {}
  }
  return w * P.emission;
}

// ── Depth of field ─────────────────────────────────────────────────────────
// Circle-of-confusion radius in pixels for a point at view depth d.
// bokehSize is the blur of a point at infinity; nearer than focus grows fast.
fn cocPx(d: f32) -> f32 {
  let scale = F.resolution.y / 1080.0;
  let k = abs(1.0 - F.focus / max(d, 1e-4));
  return min(P.bokehSize * k, P.maxCoc) * scale;
}

// ── Particle helpers ───────────────────────────────────────────────────────
fn lifeFor(i: u32, gen: u32) -> f32 {
  if (P.lifetime <= 0.0) {
    return IMMORTAL;
  }
  return P.lifetime * (1.0 - P.lifeJitter * rand2(i, gen * 3u + 11u));
}

// Octahedral-encoded unit normal (see packNormal in src/mesh/loader.ts).
fn packNormal(n: vec3f) -> u32 {
  var e = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) {
    e = (1.0 - abs(e.yx)) * select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
  }
  return max(pack2x16snorm(e), 1u);
}

fn octDecode(packed: u32) -> vec3f {
  let e = unpack2x16snorm(packed);
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let xy = (1.0 - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n = vec3f(xy, n.z);
  }
  return normalize(n);
}

// Built-in shapes: outward from the centre (up for the plane).
fn restNormal(r: vec3f) -> vec3f {
  if (u32(P.spawnShape) == 3u || u32(P.spawnShape) == 7u) {
    return vec3f(0.0, 1.0, 0.0);
  }
  let l = length(r);
  return select(vec3f(0.0, 1.0, 0.0), r / max(l, 1e-6), l > 1e-5);
}

// ── Simplex noise with analytic gradient ───────────────────────────────────
// Port of Ashima Arts / Stefan Gustavson's webgl-noise (MIT).
// Returns vec4(gradient.xyz, value), value roughly in [-1, 1].
fn mod289_3(x: vec3f) -> vec3f { return x - floor(x * (1.0 / 289.0)) * 289.0; }
fn mod289_4(x: vec4f) -> vec4f { return x - floor(x * (1.0 / 289.0)) * 289.0; }
fn permute4(x: vec4f) -> vec4f { return mod289_4(((x * 34.0) + 10.0) * x); }
fn taylorInvSqrt4(r: vec4f) -> vec4f { return 1.79284291400159 - 0.85373472095314 * r; }

fn snoiseGrad(v: vec3f) -> vec4f {
  let C = vec2f(1.0 / 6.0, 1.0 / 3.0);
  let D = vec4f(0.0, 0.5, 1.0, 2.0);

  var i = floor(v + dot(v, C.yyy));
  let x0 = v - i + dot(i, C.xxx);

  let g = step(x0.yzx, x0.xyz);
  let l = 1.0 - g;
  let i1 = min(g.xyz, l.zxy);
  let i2 = max(g.xyz, l.zxy);

  let x1 = x0 - i1 + C.xxx;
  let x2 = x0 - i2 + C.yyy;
  let x3 = x0 - D.yyy;

  i = mod289_3(i);
  let p = permute4(permute4(permute4(
            i.z + vec4f(0.0, i1.z, i2.z, 1.0))
          + i.y + vec4f(0.0, i1.y, i2.y, 1.0))
          + i.x + vec4f(0.0, i1.x, i2.x, 1.0));

  let n_ = 0.142857142857;
  let ns = n_ * D.wyz - D.xzx;

  let j = p - 49.0 * floor(p * ns.z * ns.z);
  let x_ = floor(j * ns.z);
  let y_ = floor(j - 7.0 * x_);

  let x = x_ * ns.x + ns.yyyy;
  let y = y_ * ns.x + ns.yyyy;
  let h = 1.0 - abs(x) - abs(y);

  let b0 = vec4f(x.xy, y.xy);
  let b1 = vec4f(x.zw, y.zw);
  let s0 = floor(b0) * 2.0 + 1.0;
  let s1 = floor(b1) * 2.0 + 1.0;
  let sh = -step(h, vec4f(0.0));

  let a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  let a1 = b1.xzyw + s1.xzyw * sh.zzww;

  var p0 = vec3f(a0.xy, h.x);
  var p1 = vec3f(a0.zw, h.y);
  var p2 = vec3f(a1.xy, h.z);
  var p3 = vec3f(a1.zw, h.w);

  let norm = taylorInvSqrt4(vec4f(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x;
  p1 *= norm.y;
  p2 *= norm.z;
  p3 *= norm.w;

  let m = max(0.5 - vec4f(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), vec4f(0.0));
  let m2 = m * m;
  let m4 = m2 * m2;
  let pdotx = vec4f(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3));

  let temp = m2 * m * pdotx;
  var grad = -8.0 * (temp.x * x0 + temp.y * x1 + temp.z * x2 + temp.w * x3);
  grad += m4.x * p0 + m4.y * p1 + m4.z * p2 + m4.w * p3;
  grad *= 105.0;

  return vec4f(grad, 105.0 * dot(m4, pdotx));
}
