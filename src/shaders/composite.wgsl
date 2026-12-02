// Offline-render compositing in linear light (before tonemapping).
//
//   composite  (hdr + bloom * strength) * exposure, weighted, into a float
//              accumulation buffer. Several sub-frame samples added together
//              give motion blur; the sum is also the source for EXR output.
//   packHalf   accumulation buffer -> half floats laid out exactly like an
//              uncompressed EXR scanline file (per line: all B, all G, all R).

struct Composite {
  weight: f32,  // this sample's share of the frame (1 / samples)
  reset: u32,   // 1 = overwrite instead of add (first sample)
  width: u32,
  height: u32,
}

@group(1) @binding(0) var hdrTex: texture_2d<f32>;
@group(1) @binding(1) var bloomTex: texture_2d<f32>;
@group(1) @binding(2) var linearSamp: sampler;
@group(1) @binding(3) var<storage, read_write> acc: array<vec4f>;
@group(1) @binding(4) var<uniform> C: Composite;

@compute @workgroup_size(8, 8)
fn composite(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= C.width || gid.y >= C.height) {
    return;
  }
  let px = vec2i(gid.xy);
  let uv = (vec2f(gid.xy) + 0.5) / vec2f(f32(C.width), f32(C.height));
  var c = textureLoad(hdrTex, px, 0).rgb;
  c += textureSampleLevel(bloomTex, linearSamp, uv, 0.0).rgb * P.bloomStrength;
  c *= P.exposure;
  // Never let one bad pixel poison the frame (NaN / inf).
  c = select(c, vec3f(0.0), (c != c) | (abs(c) > vec3f(1e30)));
  let i = gid.y * C.width + gid.x;
  let prev = select(acc[i].rgb, vec3f(0.0), C.reset == 1u);
  acc[i] = vec4f(prev + c * C.weight, 1.0);
}

// ── Half-float packing for EXR ──

@group(1) @binding(5) var<storage, read_write> halfWords: array<u32>;

fn halfSource(h: u32) -> f32 {
  let lineHalves = 3u * C.width;
  let y = h / lineHalves;
  let r = h - y * lineHalves;
  let ch = r / C.width;          // 0 = B, 1 = G, 2 = R (EXR sorts channels by name)
  let x = r - ch * C.width;
  let v = acc[y * C.width + x];
  let s = select(select(v.r, v.g, ch == 1u), v.b, ch == 0u);
  return clamp(s, -65504.0, 65504.0);
}

@compute @workgroup_size(256)
fn packHalf(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let w = particleIndex(gid, nwg);
  let total = 3u * C.width * C.height;
  let words = (total + 1u) / 2u;
  if (w >= words) {
    return;
  }
  let h0 = 2u * w;
  let a = halfSource(h0);
  let b = select(0.0, halfSource(h0 + 1u), h0 + 1u < total);
  halfWords[w] = pack2x16float(vec2f(a, b));
}
