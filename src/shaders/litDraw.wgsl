// Lit mode, pass 1: draw every particle as a small camera-facing disc into a
// G-buffer (albedo + linear view depth). Shading happens in shade.wgsl.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) viewDepth: f32,
  @location(3) roundMask: f32,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  var o: VOut;
  let p = pos[ii];
  let clip = F.viewProj * vec4f(p.xyz, 1.0);
  if (clip.w < 0.05) {
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0); // behind the camera: clipped
    return o;
  }
  let c = corners[vi];
  // Size is specified at 1080p and scaled with resolution, so 4K renders match previews.
  let sizePx = max(P.pointSize * F.resolution.y / 1080.0, 1.0);
  o.clip = vec4f(clip.xy + c * sizePx / F.resolution * clip.w, clip.zw);
  o.uv = c;
  o.color = particleColor(ii, p, vel[ii], rest[ii]);
  o.viewDepth = clip.w;
  o.roundMask = select(0.0, 1.0, sizePx >= 2.5);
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
  o.albedo = vec4f(v.color, 1.0);
  o.depth = v.viewDepth;
  return o;
}
