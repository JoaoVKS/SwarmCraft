// Spawns every particle at its rest position.

@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;  // xyz, age
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;  // xyz, life
@group(0) @binding(4) var<storage, read_write> rest: array<vec4f>; // xyz, layer 0..1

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
  let s = spawn(i);
  let life = lifeFor(i, 0u);
  // Stagger initial ages so finite-life particles don't all respawn together.
  let age = select(0.0, rand2(i, 5u) * life, life < IMMORTAL * 0.5);
  pos[i] = vec4f(s.xyz, age);
  vel[i] = vec4f(0.0, 0.0, 0.0, life);
  rest[i] = s;
}
