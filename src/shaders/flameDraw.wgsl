// Lit mode with Fire colors: every particle still burning is drawn as a soft
// additive sprite on top of the shaded image (hdrA), colored by its heat.
// Flames are light, not lit material: overlapping sprites add up to the
// bright core, sparse ones fade into glowing licks. Hidden behind surfaces
// using the G-buffer's view depth, with a soft fade where they meet them.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(1) @binding(0) var viewDepthTex: texture_2d<f32>;

/** Brightness of one sprite at "Flame brightness" 1 (many overlap). */
const FLAME_GAIN: f32 = 0.012;
/** Most sprites drawn; past this a sample is drawn, each one brighter. Keep in sync with engine.ts. */
const FLAME_MAX_SPRITES: u32 = 400000u;

fn flameStride() -> u32 {
  return max(1u, (F.count + FLAME_MAX_SPRITES - 1u) / FLAME_MAX_SPRITES);
}

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
  @location(2) viewDepth: f32,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var corners = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
  var o: VOut;
  let stride = flameStride();
  let i = sampledParticle(ii, stride);
  if (i >= F.count) {
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0);
    return o;
  }
  let p = pos[i];
  let clip = F.viewProj * vec4f(p.xyz, 1.0);
  let h = heatOf(i, p);
  if (clip.w < 0.05 || h < SMOKE_HEAT) {
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0);
    return o;
  }
  let c = corners[vi];
  // Hotter = a little bigger, so the core blooms and the tips thin out.
  let sizePx = max(P.flameSize * F.resolution.y / 1080.0 * (0.5 + 0.7 * h), 1.0);
  o.clip = vec4f(clip.xy + c * sizePx / F.resolution * clip.w, clip.zw);
  o.uv = c;
  // Fades in from the smoke threshold so flames don't pop into smoke, and in
  // over the first moments of life so the base reads as fuel, not a white disc.
  let fade = flameGlow(h, p.w);
  o.color = fireRamp(h) * (P.fireBrightness * FLAME_GAIN * fade * f32(stride));
  o.viewDepth = clip.w;
  return o;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let r2 = dot(in.uv, in.uv);
  if (r2 >= 1.0) {
    discard;
  }
  let falloff = exp(-4.0 * r2) - 0.0183; // gaussian, 0 at the edge
  // Behind a surface: hidden, with a soft fade near it (soft particles).
  let d = textureLoad(viewDepthTex, vec2i(in.clip.xy), 0).r;
  var occl = 1.0;
  if (d > 0.0) {
    occl = clamp((d - in.viewDepth) / (0.05 * in.viewDepth) + 1.0, 0.0, 1.0);
  }
  return vec4f(in.color * falloff * occl, 0.0);
}
