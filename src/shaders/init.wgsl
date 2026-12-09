// Spawns every particle at its rest position.

@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;  // xyz, age
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;  // xyz, life
@group(0) @binding(4) var<storage, read_write> rest: array<vec4f>; // xyz, layer 0..1
@group(0) @binding(5) var<storage, read_write> restNrm: array<u32>; // packed surface normal, 0 = none

// Loaded mesh (see src/mesh/loader.ts): normalised to radius 1.
struct MeshInfo {
  triangles: u32,
  vertices: u32,
  _pad0: u32,
  _pad1: u32,
}
@group(1) @binding(0) var<storage, read> meshTris: array<vec4f>; // 3 per triangle
@group(1) @binding(1) var<storage, read> meshCdf: array<f32>;    // cumulative area, ends at 1
@group(1) @binding(2) var<storage, read> meshVerts: array<vec4f>;
@group(1) @binding(3) var<uniform> M: MeshInfo;
// Packed normals: 3 per triangle first, then 1 per vertex (from M.triangles * 3).
// One buffer, so init stays within 8 storage buffers per shader stage.
@group(1) @binding(4) var<storage, read> meshNrm: array<u32>;

/** Normal written by spawn() for the mesh shapes (0 = use the radial default). */
var<private> spawnNormal: vec3f;

fn unpackOr(packed: u32, fallback: vec3f) -> vec3f {
  return select(fallback, octDecode(packed), packed != 0u);
}

// Y-up as stored, or Z-up files turned so their Z points up.
fn meshAxis(p: vec3f) -> vec3f {
  return select(p, vec3f(p.x, p.z, -p.y), P.meshUpAxis > 0.5);
}

// Uniform random point on the mesh surface: area-weighted triangle, then barycentric.
fn meshSurface(i: u32) -> vec3f {
  let u = rand2(i, 21u);
  var lo = 0u;
  var hi = M.triangles - 1u;
  loop {
    if (lo >= hi) { break; }
    let mid = (lo + hi) / 2u;
    if (meshCdf[mid] < u) { lo = mid + 1u; } else { hi = mid; }
  }
  let a = meshTris[lo * 3u].xyz;
  let b = meshTris[lo * 3u + 1u].xyz;
  let c = meshTris[lo * 3u + 2u].xyz;
  var r1 = rand2(i, 22u);
  var r2 = rand2(i, 23u);
  if (r1 + r2 > 1.0) {
    r1 = 1.0 - r1;
    r2 = 1.0 - r2;
  }
  // Smooth normal: the corner normals blended with the same weights.
  let faceN = normalize(cross(b - a, c - a));
  let na = unpackOr(meshNrm[lo * 3u], faceN);
  let nb = unpackOr(meshNrm[lo * 3u + 1u], faceN);
  let nc = unpackOr(meshNrm[lo * 3u + 2u], faceN);
  let n = na * (1.0 - r1 - r2) + nb * r1 + nc * r2;
  spawnNormal = select(faceN, normalize(n), dot(n, n) > 1e-8);
  return a + (b - a) * r1 + (c - a) * r2;
}

fn randomDir(i: u32) -> vec3f {
  let z = 1.0 - 2.0 * rand2(i, 1u);
  let phi = TAU * rand2(i, 2u);
  let s = sqrt(max(0.0, 1.0 - z * z));
  return vec3f(s * cos(phi), z, s * sin(phi));
}

// Returns spawn position (xyz) and a 0..1 "layer" value (w).
fn spawn(i: u32) -> vec4f {
  let R = P.spawnRadius;
  let n = F.count;
  var result = vec4f(0.0);
  switch (u32(P.spawnShape)) {
    case 0u: { // random points on a sphere: a continuous sheet
      result = vec4f(randomDir(i) * R, rand2(i, 3u));
    }
    case 1u: { // several concentric sheets
      let shells = max(u32(P.shells), 1u);
      let k = i % shells;
      let f = f32(k) / f32(max(shells - 1u, 1u));
      result = vec4f(randomDir(i) * R * (1.0 - 0.55 * f), f);
    }
    case 2u: { // latitude/longitude grid on a sphere
      let rows = max(u32(sqrt(f32(n) * 0.5)), 1u);
      let cols = rows * 2u;
      if (i >= rows * cols) {
        result = vec4f(randomDir(i) * R, rand2(i, 3u));
      } else {
        let row = i / cols;
        let col = i % cols;
        let theta = PI * (f32(row) + 0.5) / f32(rows);
        let phi = TAU * f32(col) / f32(cols);
        let d = vec3f(sin(theta) * cos(phi), cos(theta), sin(theta) * sin(phi));
        result = vec4f(d * R, f32(row) / f32(rows));
      }
    }
    case 3u: { // square grid on the XZ plane
      let side = max(u32(ceil(sqrt(f32(n)))), 1u);
      let gx = i % side;
      let gz = i / side;
      let u = (f32(gx) + 0.5) / f32(side) * 2.0 - 1.0;
      let w = (f32(gz) + 0.5) / f32(side) * 2.0 - 1.0;
      result = vec4f(u * R * 1.6, 0.0, w * R * 1.6, f32(gz) / f32(side));
    }
    case 7u: { // flat disc on the XZ plane (a fire base), slightly thick
      let a = TAU * rand2(i, 5u);
      let rad = R * sqrt(rand2(i, 6u));
      result = vec4f(cos(a) * rad, (rand2(i, 8u) - 0.5) * 0.08 * R, sin(a) * rad, rad / R);
    }
    case 5u, 6u: { // loaded mesh: surface, or vertices (also used when it has no faces)
      var p: vec3f;
      if (u32(P.spawnShape) == 5u && M.triangles > 0u) {
        p = meshSurface(i);
      } else if (M.vertices > 0u) {
        let k = i % M.vertices;
        p = meshVerts[k].xyz;
        spawnNormal = unpackOr(meshNrm[M.triangles * 3u + k], vec3f(0.0)); // point clouds may have none
      } else {
        p = randomDir(i); // nothing loaded yet: sphere surface
      }
      p = meshAxis(p);
      spawnNormal = meshAxis(spawnNormal);
      // Layer = normalised height, so "Color by Layer" gives a bottom-to-top gradient.
      result = vec4f(p * R, clamp(p.y * 0.5 + 0.5, 0.0, 1.0));
    }
    default: { // filled ball
      let rad = R * pow(rand2(i, 4u), 1.0 / 3.0);
      result = vec4f(randomDir(i) * rad, rad / R);
    }
  }
  return result;
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  spawnNormal = vec3f(0.0);
  let s = spawn(i);
  let life = lifeFor(i, 0u);
  // Stagger initial ages so finite-life particles don't all respawn together.
  let age = select(0.0, rand2(i, 5u) * life, life < IMMORTAL * 0.5);
  pos[i] = vec4f(s.xyz, age);
  vel[i] = vec4f(0.0, 0.0, 0.0, life);
  rest[i] = s;
  restNrm[i] = select(0u, packNormal(spawnNormal), dot(spawnNormal, spawnNormal) > 0.5);
}
