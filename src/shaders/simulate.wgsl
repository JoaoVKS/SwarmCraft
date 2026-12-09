// One integration substep: accumulate forces, apply drag, move.

@group(0) @binding(2) var<storage, read_write> pos: array<vec4f>;  // xyz, age
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;  // xyz, life
@group(0) @binding(4) var<storage, read_write> rest: array<vec4f>; // xyz, layer
@group(0) @binding(5) var<storage, read_write> restNrm: array<u32>; // packed surface normal, 0 = none
@group(1) @binding(0) var<storage, read> dens: array<f32>;           // neighbour density (density.wgsl)

fn densAt(c: vec3i, res: i32) -> f32 {
  let k = clamp(c, vec3i(0), vec3i(res - 1));
  return dens[u32((k.z * res + k.y) * res + k.x)];
}

/** Density (w) and its gradient (xyz, per world unit), trilinear between cell centres. */
fn densitySample(x: vec3f) -> vec4f {
  let res = i32(F.densInfo.x);
  let g = (x - F.densBox.xyz) / F.densBox.w * f32(res) - 0.5;
  let b = vec3i(floor(g));
  let f = g - floor(g);
  let c000 = densAt(b, res);
  let c100 = densAt(b + vec3i(1, 0, 0), res);
  let c010 = densAt(b + vec3i(0, 1, 0), res);
  let c110 = densAt(b + vec3i(1, 1, 0), res);
  let c001 = densAt(b + vec3i(0, 0, 1), res);
  let c101 = densAt(b + vec3i(1, 0, 1), res);
  let c011 = densAt(b + vec3i(0, 1, 1), res);
  let c111 = densAt(b + vec3i(1, 1, 1), res);
  // Edges along x, then the faces they span.
  let x00 = mix(c000, c100, f.x);
  let x10 = mix(c010, c110, f.x);
  let x01 = mix(c001, c101, f.x);
  let x11 = mix(c011, c111, f.x);
  let y0 = mix(x00, x10, f.y);
  let y1 = mix(x01, x11, f.y);
  let d = mix(y0, y1, f.z);
  let dx = mix(mix(c100 - c000, c110 - c010, f.y), mix(c101 - c001, c111 - c011, f.y), f.z);
  let dy = mix(x10 - x00, x11 - x01, f.z);
  let dz = y1 - y0;
  return vec4f(vec3f(dx, dy, dz) * (f32(res) / F.densBox.w), d);
}

/**
 * Neighbour interaction: above the target density particles are pushed down
 * the density gradient (they spread apart), below it they are pulled up it
 * (they gather into clumps), so the cloud settles into blobs at the target.
 */
fn interactionForce(x: vec3f) -> vec3f {
  let s = densitySample(x);
  let goal = max(P.interactTarget, 0.01);
  let excess = (s.w - goal) / goal;
  // Gradient scaled to "density change across one cell", relative to the target.
  let g = s.xyz * (F.densBox.w / F.densInfo.x) / goal;
  if (excess > 0.0) {
    return -g * min(excess, 4.0) * P.interactSeparation;
  }
  return g * (-excess) * P.interactCohesion;
}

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
    // Buoyant particles leave the source already rising, so they don't pile up there.
    vel[i] = vec4f(0.0, max(P.fireBuoyancy, 0.0) * 0.12, 0.0, lifeFor(i, F.frame + 1u));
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
  if (F.densInfo.w > 0.5) {
    acc += interactionForce(x);
  }
  if (P.fireBuoyancy != 0.0) {
    // Hot particles rise; once cooled to smoke they keep drifting up more slowly.
    let h = heatOf(i, p);
    acc.y += P.fireBuoyancy * (h + P.smokeRise * (1.0 - h));
  }
  if (P.fireTaper > 0.0) {
    // Flames narrow toward the axis while they burn.
    acc -= vec3f(x.x, 0.0, x.z) * P.fireTaper * heatOf(i, p);
  }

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
