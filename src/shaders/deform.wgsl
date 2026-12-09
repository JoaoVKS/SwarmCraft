// Animated meshes: each particle is anchored to a point of the mesh (triangle +
// barycentric weights, or a vertex), and its rest position / normal follow the
// posed mesh every frame. Forces and the rest spring then work as usual, so
// the swarm trails behind fast motion.

@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;  // xyz, age
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;  // xyz, life
@group(0) @binding(4) var<storage, read_write> rest: array<vec4f>; // xyz, layer 0..1
@group(0) @binding(5) var<storage, read_write> restNrm: array<u32>;

struct MeshInfo {
  triangles: u32,
  vertices: u32,
  _pad0: u32,
  _pad1: u32,
}
/** x = triangle (or VERTEX_ANCHOR), y = pack2x16unorm(barycentric) or the vertex index. */
@group(1) @binding(0) var<storage, read_write> anchors: array<vec2u>;
@group(1) @binding(1) var<storage, read> meshCdf: array<f32>;
/** Posed vertices: xyz, w = packed smooth normal (u32 bits). */
@group(1) @binding(2) var<storage, read> animVerts: array<vec4f>;
@group(1) @binding(3) var<storage, read> meshIdx: array<u32>; // 3 per triangle
@group(1) @binding(4) var<uniform> M: MeshInfo;

const VERTEX_ANCHOR: u32 = 0xffffffffu;

fn meshAxis(p: vec3f) -> vec3f {
  return select(p, vec3f(p.x, p.z, -p.y), P.meshUpAxis > 0.5);
}

/**
 * The same choice of triangle and barycentric point that init.wgsl's spawn()
 * made for particle i (same random streams), stored so the deform pass does
 * not repeat the search every frame.
 */
@compute @workgroup_size(256)
fn bind(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  if (u32(P.spawnShape) == 5u && M.triangles > 0u) {
    let u = rand2(i, 21u);
    var lo = 0u;
    var hi = M.triangles - 1u;
    loop {
      if (lo >= hi) { break; }
      let mid = (lo + hi) / 2u;
      if (meshCdf[mid] < u) { lo = mid + 1u; } else { hi = mid; }
    }
    var r1 = rand2(i, 22u);
    var r2 = rand2(i, 23u);
    if (r1 + r2 > 1.0) {
      r1 = 1.0 - r1;
      r2 = 1.0 - r2;
    }
    anchors[i] = vec2u(lo, pack2x16unorm(vec2f(r1, r2)));
  } else {
    anchors[i] = vec2u(VERTEX_ANCHOR, i % max(M.vertices, 1u));
  }
}

fn unpackOr(bits: f32, fallback: vec3f) -> vec3f {
  let packed = bitcast<u32>(bits);
  return select(fallback, octDecode(packed), packed != 0u);
}

fn follow(i: u32) {
  let a = anchors[i];
  var p: vec3f;
  var n: vec3f;
  if (a.x == VERTEX_ANCHOR) {
    let v = animVerts[a.y];
    p = v.xyz;
    n = unpackOr(v.w, vec3f(0.0));
  } else {
    let uv = unpack2x16unorm(a.y);
    let va = animVerts[meshIdx[a.x * 3u]];
    let vb = animVerts[meshIdx[a.x * 3u + 1u]];
    let vc = animVerts[meshIdx[a.x * 3u + 2u]];
    p = va.xyz + (vb.xyz - va.xyz) * uv.x + (vc.xyz - va.xyz) * uv.y;
    let faceN = cross(vb.xyz - va.xyz, vc.xyz - va.xyz);
    let fallback = select(vec3f(0.0), normalize(faceN), dot(faceN, faceN) > 1e-20);
    n = unpackOr(va.w, fallback) * (1.0 - uv.x - uv.y) + unpackOr(vb.w, fallback) * uv.x + unpackOr(vc.w, fallback) * uv.y;
  }
  p = meshAxis(p) * P.spawnRadius;
  n = meshAxis(n);
  // The layer (w) stays what spawn() gave it, so colours do not shift while it moves.
  rest[i] = vec4f(p, rest[i].w);
  restNrm[i] = select(0u, packNormal(normalize(n)), dot(n, n) > 1e-8);
}

@compute @workgroup_size(256)
fn deform(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  follow(i);
}

/** After a respawn: particles start on the current pose, not the file's rest pose. */
@compute @workgroup_size(256)
fn deformSnap(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  follow(i);
  pos[i] = vec4f(rest[i].xyz, pos[i].w);
  vel[i] = vec4f(0.0, 0.0, 0.0, vel[i].w);
}
