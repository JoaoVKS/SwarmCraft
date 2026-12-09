// Lit mode: voxel grid for global illumination and volumetric fog.
// Every particle adds the light it reflects (direct lights with the key
// shadow, ambient) plus what it emits into the voxel it falls in; the grid
// then becomes a 3D texture (premultiplied radiance, opacity) with a mip
// chain. shade.wgsl traces cones through it: wide cones around the normal
// give bounce light and occlusion, a narrow one gives glossy reflections,
// and the fog marcher reads it for light scattered from glowing particles.
// The grid is a cube around the orbit target (Frame.voxelBox).

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

// splat: per voxel (r, g, b, count), radiance in fixed point.
@group(1) @binding(0) var<storage, read_write> vox: array<atomic<u32>>;
@group(1) @binding(1) var shadowMap: texture_depth_2d;
@group(1) @binding(2) var<uniform> E: EnvInfo;
// resolve: grid -> mip 0
@group(1) @binding(3) var voxOut: texture_storage_3d<rgba16float, write>;
// downsample: mip n-1 -> mip n
@group(1) @binding(4) var voxSrc: texture_3d<f32>;
@group(1) @binding(5) var voxDst: texture_storage_3d<rgba16float, write>;

struct EnvInfo {
  sh: array<vec4f, 9>,
  info: vec4f,
}

const VOX_SCALE: f32 = 256.0;
const MAX_RADIANCE: f32 = 64.0;

fn voxRes() -> u32 {
  return u32(F.voxelInfo.x);
}

/** Key light visibility of a particle (2×2 taps of the shadow map, no filtering). */
fn keyVisibility(wp: vec3f) -> f32 {
  if (P.shadows < 0.5) {
    return 1.0;
  }
  let lc = F.lightViewProj * vec4f(wp, 1.0);
  let uv = vec2f(lc.x * 0.5 + 0.5, 0.5 - lc.y * 0.5);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || lc.z >= 1.0) {
    return 1.0;
  }
  let res = i32(F.shadowInfo.y);
  // Its own disc is in the map: allow a few texels of depth.
  let zr = lc.z - 3.0 * F.keyDir.w / F.shadowInfo.x;
  let base = vec2i(uv * F.shadowInfo.y - 0.5);
  var lit = 0.0;
  for (var k = 0; k < 4; k++) {
    let tp = clamp(base + vec2i(k & 1, k >> 1), vec2i(0), vec2i(res - 1));
    lit += select(0.0, 1.0, textureLoad(shadowMap, tp, 0) >= zr);
  }
  return lit * 0.25;
}

@compute @workgroup_size(256)
fn splat(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let stride = u32(F.voxelInfo.w);
  let i = sampledParticle(particleIndex(gid, nwg), stride);
  if (i >= F.count) {
    return;
  }
  let p = pos[i];
  let res = voxRes();
  let g = (p.xyz - F.voxelBox.xyz) / F.voxelBox.w * f32(res);
  if (any(g < vec3f(0.0)) || any(g >= vec3f(f32(res)))) {
    return;
  }
  let v = vel[i];
  let r = rest[i];
  let albedo = particleColor(i, p, v, r);

  // Light arriving at the particle. Particles have no normal here: lights
  // count at roughly the average cosine of a surface facing them.
  let vis = mix(1.0, keyVisibility(p.xyz), P.shadowStrength);
  var light = srgbToLinear(P.lightColor) * P.lightIntensity * vis
            + srgbToLinear(P.fillColor) * P.fillIntensity
            + srgbToLinear(P.backColor) * P.backIntensity;
  light *= 0.6;
  light += (srgbToLinear(P.ambientSky) + srgbToLinear(P.ambientGround)) * 0.5 * P.ambient;
  if (E.info.x > 0.5) {
    light += E.sh[0].rgb * (0.886227 / PI) * P.envIntensity; // irradiance of the SH constant term
  }
  let radiance = min(albedo * (light + emissionOf(i, p, v, r)), vec3f(MAX_RADIANCE));

  let c = vec3u(g);
  let idx = ((c.z * res + c.y) * res + c.x) * 4u;
  // Each sampled particle stands for `stride` of them.
  let q = vec3u(radiance * VOX_SCALE + 0.5);
  atomicAdd(&vox[idx], q.r);
  atomicAdd(&vox[idx + 1u], q.g);
  atomicAdd(&vox[idx + 2u], q.b);
  atomicAdd(&vox[idx + 3u], 1u);
}

@compute @workgroup_size(4, 4, 4)
fn resolve(@builtin(global_invocation_id) gid: vec3u) {
  let res = voxRes();
  if (any(gid >= vec3u(res))) {
    return;
  }
  let idx = ((gid.z * res + gid.y) * res + gid.x) * 4u;
  let n = f32(atomicLoad(&vox[idx + 3u]));
  var out = vec4f(0.0);
  if (n > 0.0) {
    let sum = vec3f(f32(atomicLoad(&vox[idx])), f32(atomicLoad(&vox[idx + 1u])), f32(atomicLoad(&vox[idx + 2u])));
    let color = sum / (VOX_SCALE * n);
    // More particles in a cell = more of it blocked. Scaled by the cell size
    // so the look holds across grid resolutions.
    let a = 1.0 - exp(-n * F.voxelInfo.w * P.giDensity * 0.1 * (64.0 / f32(res)));
    out = vec4f(color * a, a);
  }
  textureStore(voxOut, gid, out);
}

/**
 * 2×2×2 -> 1. Opacity is what a ray crossing the block along an axis sees
 * (two cells composited), averaged over the three axes: a plain average
 * would let thin sheets fade out at coarse levels and leak light.
 */
@compute @workgroup_size(4, 4, 4)
fn downsample(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(voxDst);
  if (any(gid >= dims)) {
    return;
  }
  var s: array<vec4f, 8>;
  var mean = vec4f(0.0);
  for (var k = 0u; k < 8u; k++) {
    s[k] = textureLoad(voxSrc, gid * 2u + vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u), 0);
    mean += s[k];
  }
  mean *= 0.125;
  // Pairs of cells along x (bit 0), y (bit 1) and z (bit 2).
  var blocked = 0.0;
  for (var axis = 0u; axis < 3u; axis++) {
    let bit = 1u << axis;
    for (var k = 0u; k < 8u; k++) {
      if ((k & bit) == 0u) {
        blocked += 1.0 - (1.0 - s[k].a) * (1.0 - s[k | bit].a);
      }
    }
  }
  let a = blocked / 12.0;
  let rgb = select(vec3f(0.0), mean.rgb * (a / mean.a), mean.a > 1e-5);
  textureStore(voxDst, gid, vec4f(rgb, a));
}
