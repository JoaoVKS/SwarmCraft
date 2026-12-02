// Glow mode with depth of field: every particle is an additive sprite whose
// size is its circle of confusion. Energy is divided by the sprite's area, so
// a defocused particle spreads the same light over a bigger disc/hexagon.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) radiusPx: f32,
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
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0);
    return o;
  }
  let r = max(cocPx(clip.w), 1.0);
  let c = corners[vi];
  o.clip = vec4f(clip.xy + c * (r * 2.0 / F.resolution) * clip.w, clip.zw);
  o.uv = c;
  o.radiusPx = r;
  let shapeArea = select(PI, 2.598076, u32(P.bokehShape) == 1u) * r * r;
  let resArea = (F.resolution.y / 1080.0) * (F.resolution.y / 1080.0);
  o.color = particleColor(ii, p, vel[ii], rest[ii]) * (P.glowGain * resArea / shapeArea);
  return o;
}

@fragment
fn fs(v: VOut) -> @location(0) vec4f {
  let a = abs(v.uv);
  // 0 at the centre, 1 at the edge
  var dist = length(v.uv);
  if (u32(P.bokehShape) == 1u) {
    dist = max(a.x, a.x * 0.5 + a.y * 0.866025);
  }
  let edgePx = (1.0 - dist) * v.radiusPx;
  var mask = clamp(edgePx + 0.5, 0.0, 1.0);
  // Brighter rim, like real lens bokeh.
  mask *= mix(1.0, 0.55 + 0.9 * smoothstep(0.55, 1.0, dist), P.bokehRim);
  return vec4f(v.color * mask, 0.0);
}
