// Lit mode, pass 1: draw every particle as a small camera-facing disc into a
// G-buffer (albedo + linear view depth). Shading happens in shade.wgsl.
// Albedo alpha = 1 + emission strength for particles, 0.5 for the ground.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) viewDepth: f32,
  @location(3) roundMask: f32,
  @location(4) emission: f32,
  @location(5) center: vec3f,  // world position (sphere droplets)
  @location(6) radiusW: f32,   // world radius of the disc (sphere droplets)
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  // Triangle strip, 4 vertices per particle (fewer vertex shader runs than a 6-vertex list).
  var corners = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
  var o: VOut;
  let p = pos[ii];
  let clip = F.viewProj * vec4f(p.xyz, 1.0);
  if (clip.w < 0.05 || smokeHidden(ii, p) || flameHidden(ii, p)) {
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0); // behind the camera: clipped
    return o;
  }
  let c = corners[vi];
  // Size is specified at 1080p and scaled with resolution, so 4K renders match previews.
  let sizePx = max(P.pointSize * F.resolution.y / 1080.0, 1.0);
  o.clip = vec4f(clip.xy + c * sizePx / F.resolution * clip.w, clip.zw);
  o.uv = c;
  o.color = particleColor(ii, p, vel[ii], rest[ii]);
  o.emission = emissionOf(ii, p, vel[ii], rest[ii]);
  o.viewDepth = clip.w;
  o.roundMask = select(0.0, 1.0, sizePx >= 2.5);
  o.center = p.xyz;
  // Half the disc width in world units at this depth.
  o.radiusW = sizePx * clip.w / (F.projScale.y * F.resolution.y);
  return o;
}

struct FOut {
  @location(0) albedo: vec4f,
  @location(1) depth: f32,
}

@fragment
fn fs(v: VOut) -> FOut {
  if (v.roundMask > 0.5 && dot(v.uv, v.uv) > 1.0) {
    discard;
  }
  var o: FOut;
  // alpha: 1 + emission marks particles (the ground writes 0.5).
  o.albedo = vec4f(v.color, 1.0 + v.emission);
  o.depth = v.viewDepth;
  return o;
}

// Sphere droplets: the disc becomes a ball. Each pixel gets the depth of the
// sphere's front surface (also into the depth buffer, so balls intersect
// properly), and shade.wgsl's depth-derived normals turn into sphere normals.
struct FOutSphere {
  @location(0) albedo: vec4f,
  @location(1) depth: f32,
  @builtin(frag_depth) z: f32,
}

@fragment
fn fsSphere(v: VOut) -> FOutSphere {
  let r2 = dot(v.uv, v.uv);
  if (r2 > 1.0) {
    discard;
  }
  let bulge = sqrt(1.0 - r2) * v.radiusW;
  let wp = v.center + normalize(F.camPos - v.center) * bulge;
  let c = F.viewProj * vec4f(wp, 1.0);
  var o: FOutSphere;
  o.albedo = vec4f(v.color, 1.0 + v.emission);
  o.depth = c.w;
  o.z = c.z / c.w;
  return o;
}

// ── Key light shadow map: the same discs, seen from the light ──────────────
// Each disc gets the world size it has on screen, so the shadow matches what
// the camera sees (at least most of a texel, so dense surfaces stay closed).

struct SOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vsShadow(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SOut {
  var corners = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
  var o: SOut;
  let i = sampledParticle(ii, F.shadowStride);
  if (i >= F.count || flameHidden(i, pos[i])) { // flames are light, they cast no shadow
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0);
    return o;
  }
  let p = pos[i].xyz;
  let camDepth = max((F.viewProj * vec4f(p, 1.0)).w, length(p - F.camPos) * 0.25);
  let pxSize = max(P.pointSize / 1080.0, 1.0 / F.resolution.y);
  // Fewer discs when sampled: grow them so they still cover the same area.
  let radius = max(pxSize * camDepth / F.projScale.y, F.keyDir.w * 0.75) * sqrt(f32(F.shadowStride));
  let lc = F.lightViewProj * vec4f(p, 1.0);
  let c = corners[vi];
  o.clip = vec4f(lc.xy + c * radius / F.shadowInfo.z, lc.z, 1.0);
  o.uv = c;
  return o;
}

@fragment
fn fsShadow(v: SOut) {
  if (dot(v.uv, v.uv) > 1.0) {
    discard;
  }
}

// ── Ground plane (Shadows & ground): a big quad in the G-buffer ────────────
// albedo.a = 0.5 marks ground pixels for shade.wgsl (particles write 1).

struct GOut {
  @builtin(position) clip: vec4f,
  @location(0) viewDepth: f32,
}

@vertex
fn vsGround(@builtin(vertex_index) vi: u32) -> GOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let extent = P.groundFade * 1.25;
  let c = corners[vi] * extent;
  var o: GOut;
  o.clip = F.viewProj * vec4f(c.x, P.groundHeight, c.y, 1.0);
  o.viewDepth = o.clip.w;
  return o;
}

@fragment
fn fsGround(v: GOut) -> FOut {
  var o: FOut;
  o.albedo = vec4f(srgbToLinear(P.groundColor), 0.5);
  o.depth = v.viewDepth;
  return o;
}
