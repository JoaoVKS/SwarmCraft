// Glow mode, pass 2: fixed-point accumulation -> HDR texture.

@group(1) @binding(0) var<storage, read> accum: array<u32>;
@group(1) @binding(1) var hdrOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let px = vec2i(gid.xy);
  let w = i32(F.resolution.x);
  if (px.x >= w || f32(px.y) >= F.resolution.y) {
    return;
  }
  let idx = u32(px.y * w + px.x) * 3u;
  let c = vec3f(f32(accum[idx]), f32(accum[idx + 1u]), f32(accum[idx + 2u])) / ACCUM_SCALE;
  // More pixels spread the same particles thinner; compensate so brightness
  // stays constant across render scales and export resolutions.
  let area = (F.resolution.y / 1080.0) * (F.resolution.y / 1080.0);
  textureStore(hdrOut, px, vec4f(srgbToLinear(P.background) + c * area, 1.0));
}
