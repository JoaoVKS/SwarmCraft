// Packs particles into the .ptc cache layout (see blender/swarmcraft_cache_importer.py).
// Every section is a run of u32 words; one thread writes one word, so 16-bit and
// 8-bit fields that straddle particles need no cross-thread coordination.

@group(0) @binding(2) var<storage, read> pos: array<vec4f>;
@group(0) @binding(3) var<storage, read> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;

struct ExportParams {
  count: u32,       // particles exported
  stride: u32,      // export every Nth particle
  posFormat: u32,   // 0 f32, 1 u16 quantized to bbox, 2 f16
  posOffset: u32,   // section offsets, in words
  colorOffset: u32,
  velOffset: u32,
  ageOffset: u32,
  _pad: u32,
}

@group(1) @binding(0) var<uniform> X: ExportParams;
@group(1) @binding(1) var<storage, read_write> outWords: array<u32>;
// Order-preserving u32 keys: [minX, minY, minZ, maxX, maxY, maxZ]
@group(1) @binding(2) var<storage, read_write> bbox: array<atomic<u32>, 6>;

var<workgroup> wbox: array<atomic<u32>, 6>;

fn orderKey(f: f32) -> u32 {
  let u = bitcast<u32>(f);
  return select(u | 0x80000000u, ~u, (u & 0x80000000u) != 0u);
}

fn keyToFloat(k: u32) -> f32 {
  return bitcast<f32>(select(~k, k & 0x7fffffffu, (k & 0x80000000u) != 0u));
}

fn srcIndex(j: u32) -> u32 {
  return j * X.stride;
}

fn comp(v: vec4f, c: u32) -> f32 {
  if (c == 0u) { return v.x; }
  if (c == 1u) { return v.y; }
  return v.z;
}

// ── Bounding box ───────────────────────────────────────────────────────────
@compute @workgroup_size(256)
fn bounds(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) nwg: vec3u,
  @builtin(local_invocation_index) li: u32,
) {
  if (li < 3u) {
    atomicStore(&wbox[li], 0xffffffffu);
  } else if (li < 6u) {
    atomicStore(&wbox[li], 0u);
  }
  workgroupBarrier();
  let j = particleIndex(gid, nwg);
  if (j < X.count) {
    let p = pos[srcIndex(j)];
    let kx = orderKey(p.x);
    let ky = orderKey(p.y);
    let kz = orderKey(p.z);
    atomicMin(&wbox[0], kx);
    atomicMin(&wbox[1], ky);
    atomicMin(&wbox[2], kz);
    atomicMax(&wbox[3], kx);
    atomicMax(&wbox[4], ky);
    atomicMax(&wbox[5], kz);
  }
  workgroupBarrier();
  if (li < 3u) {
    atomicMin(&bbox[li], atomicLoad(&wbox[li]));
  } else if (li < 6u) {
    atomicMax(&bbox[li], atomicLoad(&wbox[li]));
  }
}

// ── Positions ──────────────────────────────────────────────────────────────
fn posElem(e: u32) -> f32 {
  if (e >= X.count * 3u) {
    return 0.0;
  }
  return comp(pos[srcIndex(e / 3u)], e % 3u);
}

fn quantElem(e: u32, lo: vec3f, ext: vec3f) -> u32 {
  if (e >= X.count * 3u) {
    return 0u;
  }
  let c = e % 3u;
  let l = comp(vec4f(lo, 0.0), c);
  let x = max(comp(vec4f(ext, 0.0), c), 1e-20);
  return u32(clamp(round((posElem(e) - l) / x * 65535.0), 0.0, 65535.0));
}

@compute @workgroup_size(256)
fn packPos(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let w = particleIndex(gid, nwg);
  let n3 = X.count * 3u;
  if (X.posFormat == 0u) {
    if (w < n3) {
      outWords[X.posOffset + w] = bitcast<u32>(posElem(w));
    }
    return;
  }
  if (w >= (n3 + 1u) / 2u) {
    return;
  }
  if (X.posFormat == 1u) {
    let lo = vec3f(keyToFloat(atomicLoad(&bbox[0])), keyToFloat(atomicLoad(&bbox[1])), keyToFloat(atomicLoad(&bbox[2])));
    let hi = vec3f(keyToFloat(atomicLoad(&bbox[3])), keyToFloat(atomicLoad(&bbox[4])), keyToFloat(atomicLoad(&bbox[5])));
    let ext = hi - lo;
    outWords[X.posOffset + w] = quantElem(2u * w, lo, ext) | (quantElem(2u * w + 1u, lo, ext) << 16u);
  } else {
    outWords[X.posOffset + w] = pack2x16float(vec2f(posElem(2u * w), posElem(2u * w + 1u)));
  }
}

// ── Color: sRGB, 8 bits per channel ────────────────────────────────────────
fn colorByte(e: u32) -> u32 {
  if (e >= X.count * 3u) {
    return 0u;
  }
  let i = srcIndex(e / 3u);
  let lin = particleColor(i, pos[i], vel[i], rest[i]);
  let v = pow(clamp(comp(vec4f(lin, 0.0), e % 3u), 0.0, 1.0), 1.0 / 2.2);
  return u32(round(v * 255.0));
}

@compute @workgroup_size(256)
fn packColor(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let w = particleIndex(gid, nwg);
  if (w >= (X.count * 3u + 3u) / 4u) {
    return;
  }
  let e = w * 4u;
  outWords[X.colorOffset + w] =
    colorByte(e) | (colorByte(e + 1u) << 8u) | (colorByte(e + 2u) << 16u) | (colorByte(e + 3u) << 24u);
}

// ── Velocity: f16 ──────────────────────────────────────────────────────────
fn velElem(e: u32) -> f32 {
  if (e >= X.count * 3u) {
    return 0.0;
  }
  return comp(vel[srcIndex(e / 3u)], e % 3u);
}

@compute @workgroup_size(256)
fn packVel(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let w = particleIndex(gid, nwg);
  if (w >= (X.count * 3u + 1u) / 2u) {
    return;
  }
  outWords[X.velOffset + w] = pack2x16float(vec2f(velElem(2u * w), velElem(2u * w + 1u)));
}

// ── Age (seconds) + layer (0..1): f16 pair ─────────────────────────────────
@compute @workgroup_size(256)
fn packAge(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let w = particleIndex(gid, nwg);
  if (w >= X.count) {
    return;
  }
  let i = srcIndex(w);
  outWords[X.ageOffset + w] = pack2x16float(vec2f(min(pos[i].w, 60000.0), rest[i].w));
}
