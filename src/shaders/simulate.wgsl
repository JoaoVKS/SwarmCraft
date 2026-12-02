// One integration substep: accumulate forces, apply drag, move.

@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;  // xyz, age
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;  // xyz, life
@group(0) @binding(4) var<storage, read_write> rest: array<vec4f>; // xyz, layer
@group(0) @binding(5) var<storage, read_write> restNrm: array<u32>; // packed surface normal, 0 = none

// Curl of a vector potential made of three decorrelated noise fields.
// Divergence-free: particles swirl and stretch but never bunch up.
fn curlAt(q: vec3f, t: f32) -> vec3f {
  let gx = snoiseGrad(q + vec3f(t * 0.31, 17.1, -t * 0.17)).xyz;
  let gy = snoiseGrad(q + vec3f(-31.7, t * 0.23, 9.2 + t * 0.11)).xyz;
  let gz = snoiseGrad(q + vec3f(5.3 + t * 0.19, -13.9, -t * 0.29)).xyz;
  return vec3f(gz.y - gy.z, gx.z - gz.x, gy.x - gx.y);
}

fn curlFbm(p: vec3f, t: f32) -> vec3f {
  var sum = vec3f(0.0);
  var amp = 1.0;
  var freq = P.curlFreq;
  let octaves = u32(clamp(P.curlOctaves, 1.0, 6.0));
  for (var o = 0u; o < octaves; o++) {
    let fo = f32(o);
    sum += amp * curlAt(p * freq + vec3f(fo * 13.7), t * (1.0 + fo * 0.5));
    amp *= 0.5;
    freq *= 2.0;
  }
  return sum;
}

// Pull toward the zero-isosurface of a noise field. Unlike curl, this is
// convergent: particles collapse onto thin folded sheets, which is where the
// layered / speckled structure comes from.
fn sheetForce(p: vec3f, t: f32) -> vec3f {
  let n = snoiseGrad(p * P.sheetFreq + vec3f(41.3, -7.7 + t, 23.1));
  let g = n.xyz;
  return -n.w * g / (dot(g, g) + 0.25) * (P.sheetStrength / P.sheetFreq);
}

// Smooth deformation of the rest shape, sampled at the *rest* position so
// neighbouring particles always get nearly the same offset: the sheet folds
// and stretches coherently instead of fraying. Domain-warped curl noise.
fn warpOffset(r: vec3f, t: f32) -> vec3f {
  let q = r * P.warpFreq;
  var w = curlAt(q, t);
  if (P.warpDetail > 0.0) {
    w += curlAt(q * 2.03 + w * P.warpTwist + vec3f(7.1), t * 1.3) * P.warpDetail;
  }
  // Mean |curlAt| is ~6, so 1/6 makes warpStrength roughly "world units of displacement".
  return w * (P.warpStrength / 6.0);
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let i = particleIndex(gid, nwg);
  if (i >= F.count) {
    return;
  }
  var p = pos[i];
  var v = vel[i];
  let r = rest[i];
  let dt = F.dt;

  // Lifetime: respawn at the rest position.
  p.w += dt;
  if (p.w > v.w) {
    pos[i] = vec4f(r.xyz, 0.0);
    vel[i] = vec4f(0.0, 0.0, 0.0, lifeFor(i, F.frame + 1u));
    return;
  }

  let x = p.xyz;
  var acc = vec3f(0.0);

  if (P.curlStrength > 0.0) {
    acc += curlFbm(x, F.time * P.curlEvolve) * P.curlStrength;
  }
  if (P.sheetStrength > 0.0) {
    acc += sheetForce(x, F.time * P.sheetEvolve);
  }
  acc += cross(vec3f(0.0, 1.0, 0.0), x) * P.vortexStrength;

  let rlen = length(x);
  if (rlen > 1e-5) {
    let dir = x / rlen;
    acc += dir * P.radialForce;
    if (rlen > P.containRadius) {
      acc -= dir * (rlen - P.containRadius) * P.containStrength;
    }
  }

  if (P.restStrength > 0.0) {
    var goal = r.xyz;
    if (P.warpStrength > 0.0) {
      goal += warpOffset(r.xyz, F.time * P.warpEvolve);
    }
    if (P.restDisplace > 0.0) {
      let d = snoiseGrad(r.xyz * P.restDisplaceFreq + vec3f(F.time * P.restDisplaceEvolve, 3.7, -1.9)).w;
      // Loaded meshes carry their real surface normal; built-in shapes use the radial one.
      let packed = restNrm[i];
      let nrm = select(restNormal(r.xyz), octDecode(packed), packed != 0u);
      goal += nrm * d * P.restDisplace;
    }
    acc += (goal - x) * P.restStrength;
  }

  var nv = (v.xyz + acc * dt) * exp(-P.drag * dt);
  let speed = length(nv);
  if (speed > P.maxSpeed) {
    nv *= P.maxSpeed / speed;
  }

  pos[i] = vec4f(x + nv * dt, p.w);
  vel[i] = vec4f(nv, v.w);
}
