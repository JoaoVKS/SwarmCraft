// Trails, step 2: draw each history as a screen-space ribbon (one quad per
// segment), additive, fading from the particle's head to its tail.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;
@group(1) @binding(0) var<storage, read> hist: array<vec4f>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) color: vec3f,
  @location(1) side: f32,
}

fn trailSource(t: u32) -> u32 {
  return min(u32(f32(t) * f32(F.count) / max(P.trailCount, 1.0)), F.count - 1u);
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var o: VOut;
  o.clip = vec4f(0.0, 0.0, 2.0, 1.0); // default: culled
  let L = u32(P.trailLength);
  let seg = vi / 6u;
  let corner = vi % 6u;
  if (seg + 1u >= L) {
    return o;
  }
  // Segment from slot `newer` (towards the head) to `older`.
  let newer = (F.trailHead + L - seg) % L;
  let older = (F.trailHead + 2u * L - seg - 1u) % L;
  let a = hist[ii * L + newer];
  let b = hist[ii * L + older];
  if (b.w > a.w + 1e-4) {
    return o; // the particle respawned between these samples
  }
  let ca = F.viewProj * vec4f(a.xyz, 1.0);
  let cb = F.viewProj * vec4f(b.xyz, 1.0);
  if (ca.w < 0.05 || cb.w < 0.05) {
    return o;
  }
  let halfRes = F.resolution * 0.5;
  let sa = ca.xy / ca.w * halfRes;
  let sb = cb.xy / cb.w * halfRes;
  var dir = sa - sb;
  let len = length(dir);
  dir = select(vec2f(1.0, 0.0), dir / len, len > 1e-3);
  let normal = vec2f(-dir.y, dir.x);
  let halfWidth = max(P.trailWidth * F.resolution.y / 1080.0 * 0.5, 0.5);

  // corners: (a,-) (a,+) (b,-) | (b,-) (a,+) (b,+)
  let atB = corner == 2u || corner == 3u || corner == 5u;
  let side = select(-1.0, 1.0, corner == 1u || corner == 4u || corner == 5u);
  let c = select(ca, cb, atB);
  let s = select(sa, sb, atB) + normal * side * (halfWidth + 0.5);
  o.clip = vec4f(s / halfRes * c.w, c.z, c.w);
  o.side = side * (halfWidth + 0.5) / max(halfWidth, 0.5);

  let along = (f32(seg) + select(0.0, 1.0, atB)) / f32(L - 1u);
  let fade = pow(max(1.0 - along, 0.0), P.trailFade);
  let src = trailSource(ii);
  // Thin ribbons carry less light; keep brightness per unit length roughly constant.
  o.color = particleColor(src, pos[src], vel[src], rest[src]) * (P.trailIntensity * fade);
  return o;
}

@fragment
fn fs(v: VOut) -> @location(0) vec4f {
  let edge = clamp((1.0 - abs(v.side)) * 2.0 + 0.5, 0.0, 1.0);
  return vec4f(v.color * edge, 0.0);
}
