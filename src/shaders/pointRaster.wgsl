// Lit mode G-buffer for small particles, rasterized in compute instead of as
// triangles. Millions of 2-3 px quads are limited by the hardware's triangle
// rate, not by pixels; here each particle loops over the few pixels it covers.
//   1. depth:   atomicMax of the inverted view depth per pixel (nearest wins)
//   2. color:   the particle that owns a pixel's depth writes its albedo
//   3. resolve: view depth texture, empty pixels, and the ground plane
// Matches litDraw.wgsl (same coverage, albedo alpha = 1 + emission, ground 0.5).
// Engine picks this path when the point size is small (see Engine.frame).

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

@group(1) @binding(0) var<storage, read_write> depthKey: array<atomic<u32>>;
@group(1) @binding(1) var albedoOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(2) var depthOut: texture_storage_2d<r32float, write>;

struct Footprint {
  lo: vec2i,
  hi: vec2i,
  center: vec2f,
  radius: f32,
  round: bool,
  key: u32,
  ok: bool,
}

/** Pixels covered by particle i: centers inside its square (disc when >= 2.5 px). */
fn footprint(i: u32) -> Footprint {
  var f: Footprint;
  f.ok = false;
  let clip = F.viewProj * vec4f(pos[i].xyz, 1.0);
  if (clip.w < 0.05 || clip.z > clip.w || smokeHidden(i, pos[i]) || flameHidden(i, pos[i])) {
    return f;
  }
  let sizePx = max(P.pointSize * F.resolution.y / 1080.0, 1.0);
  let ndc = clip.xy / clip.w;
  f.center = vec2f((ndc.x * 0.5 + 0.5) * F.resolution.x, (0.5 - ndc.y * 0.5) * F.resolution.y);
  f.radius = sizePx * 0.5;
  f.round = sizePx >= 2.5;
  f.lo = max(vec2i(ceil(f.center - f.radius - 0.5)), vec2i(0));
  f.hi = min(vec2i(floor(f.center + f.radius - 0.5)), vec2i(F.resolution) - 1);
  // Larger key = nearer (positive float bits order like unsigned ints).
  f.key = ~bitcast<u32>(clip.w);
  f.ok = all(f.lo <= f.hi);
  return f;
}

fn covers(f: Footprint, px: vec2i) -> bool {
  if (!f.round) {
    return true;
  }
  let d = (vec2f(px) + 0.5 - f.center) / f.radius;
  return dot(d, d) <= 1.0;
}

fn pixelIndex(px: vec2i) -> u32 {
  return u32(px.y) * u32(F.resolution.x) + u32(px.x);
}

@compute @workgroup_size(256)
fn depth(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  let f = footprint(i);
  if (!f.ok) {
    return;
  }
  for (var y = f.lo.y; y <= f.hi.y; y++) {
    for (var x = f.lo.x; x <= f.hi.x; x++) {
      if (covers(f, vec2i(x, y))) {
        atomicMax(&depthKey[pixelIndex(vec2i(x, y))], f.key);
      }
    }
  }
}

@compute @workgroup_size(256)
fn color(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  let f = footprint(i);
  if (!f.ok) {
    return;
  }
  var albedo = vec4f(-1.0);
  for (var y = f.lo.y; y <= f.hi.y; y++) {
    for (var x = f.lo.x; x <= f.hi.x; x++) {
      let px = vec2i(x, y);
      if (covers(f, px) && atomicLoad(&depthKey[pixelIndex(px)]) == f.key) {
        if (albedo.a < 0.0) {
          let p = pos[i];
          albedo = vec4f(particleColor(i, p, vel[i], rest[i]), 1.0 + emissionOf(i, p, vel[i], rest[i]));
        }
        textureStore(albedoOut, px, albedo);
      }
    }
  }
}

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) gid: vec3u) {
  let px = vec2i(gid.xy);
  if (f32(px.x) >= F.resolution.x || f32(px.y) >= F.resolution.y) {
    return;
  }
  let key = atomicLoad(&depthKey[pixelIndex(px)]);
  var d = select(0.0, bitcast<f32>(~key), key != 0u);

  // Ground plane (litDraw.wgsl vsGround): ray / plane intersection.
  if (P.groundMode > 0.5 && F.camPos.y > P.groundHeight) {
    let uv = (vec2f(px) + 0.5) / F.resolution;
    let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    let rv = vec3f(ndc.x / F.projScale.x, ndc.y / F.projScale.y, -1.0); // view ray, view depth 1
    let rot = mat3x3f(F.view[0].xyz, F.view[1].xyz, F.view[2].xyz);
    let dir = transpose(rot) * rv; // world, per unit of view depth
    if (dir.y < 0.0) {
      let t = (P.groundHeight - F.camPos.y) / dir.y; // = view depth of the hit
      let hit = F.camPos + dir * t;
      let extent = P.groundFade * 1.25;
      if (abs(hit.x) <= extent && abs(hit.z) <= extent && (d == 0.0 || t < d)) {
        d = t;
        textureStore(albedoOut, px, vec4f(srgbToLinear(P.groundColor), 0.5));
      }
    }
  }
  if (d == 0.0) {
    textureStore(albedoOut, px, vec4f(0.0));
  }
  textureStore(depthOut, px, vec4f(d, 0.0, 0.0, 0.0));
}
