/**
 * Loads a 3D file into flat triangle / vertex arrays for the "Mesh surface" and
 * "Mesh vertices" spawn shapes.
 *
 * Parsing uses three.js loaders (imported lazily, so the app does not pay for
 * them until a file is opened). The result is normalised: centred on its
 * bounding box and scaled so the farthest point is at distance 1; Spawn radius
 * scales it from there. Triangles carry a cumulative area table so the GPU can
 * pick points uniformly over the surface.
 */

export const MESH_EXTENSIONS = ['fbx', 'obj', 'glb', 'gltf', 'stl', 'ply', 'dae', '3mf'] as const;
export const MESH_ACCEPT = MESH_EXTENSIONS.map((e) => `.${e}`).join(',');

/** Hard limits so a huge scan cannot exhaust GPU memory. */
const MAX_TRIANGLES = 4_000_000;
const MAX_VERTICES = 8_000_000;

export interface MeshData {
  name: string;
  /** 3 vec4 per triangle (xyz, w unused), normalised. */
  triangles: Float32Array;
  /** Cumulative triangle area, normalised to end at 1. */
  cdf: Float32Array;
  /** Unique vertices as vec4 (xyz, w unused), normalised. */
  vertices: Float32Array;
  /** Smooth normal per triangle corner / per vertex, packed (see packNormal); 0 = none. */
  triangleNormals: Uint32Array;
  vertexNormals: Uint32Array;
  /** 3 vertex indices per triangle (into `vertices`). */
  indices: Uint32Array;
  triangleCount: number;
  vertexCount: number;
  /** Present when the file has animation clips (skeletal, shape keys, object transforms). */
  anim?: MeshAnimation;
}

export interface MeshAnimation {
  clips: { name: string; duration: number }[];
  /**
   * Vertices at `time` seconds into clip `clip`, normalised like the rest of
   * the app expects (radius ~1). One vec4 per vertex: xyz, and w holding the
   * packed smooth normal as raw u32 bits. The returned buffer is reused.
   * `inPlace` removes the root's horizontal travel; `zUp` says which axes are
   * horizontal (x/y instead of x/z).
   */
  pose(clip: number, time: number, inPlace: boolean, zUp: boolean): ArrayBuffer;
}

type Object3D = import('three').Object3D;

/**
 * Unit normal -> u32: octahedral mapping to two snorm16 values (WGSL
 * unpack2x16snorm + octDecode in init.wgsl). 0 is reserved for "no normal".
 */
export function packNormal(x: number, y: number, z: number): number {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (!(l > 1e-12)) return 0;
  let u = x / l;
  let w = y / l;
  if (z < 0) {
    const ou = u;
    u = (1 - Math.abs(w)) * (ou >= 0 ? 1 : -1);
    w = (1 - Math.abs(ou)) * (w >= 0 ? 1 : -1);
  }
  const q = (f: number) => Math.round(Math.min(1, Math.max(-1, f)) * 32767) & 0xffff;
  return (q(u) | (q(w) << 16)) >>> 0 || 1;
}

type Clip = import('three').AnimationClip;

async function parse(name: string, data: ArrayBuffer): Promise<{ root: Object3D; clips: Clip[] }> {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const one = (root: Object3D) => ({ root, clips: root.animations ?? [] });
  const loaded = await parseRoot(ext, name, data);
  return 'root' in loaded ? loaded : one(loaded);
}

async function parseRoot(ext: string, name: string, data: ArrayBuffer): Promise<Object3D | { root: Object3D; clips: Clip[] }> {
  const THREE = await import('three');
  const text = () => new TextDecoder().decode(data);
  switch (ext) {
    case 'fbx': {
      const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js');
      return new FBXLoader().parse(data, '');
    }
    case 'obj': {
      const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
      return new OBJLoader().parse(text());
    }
    case 'glb':
    case 'gltf': {
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      const gltf = await new GLTFLoader().parseAsync(data, '');
      return { root: gltf.scene, clips: gltf.animations };
    }
    case 'stl': {
      const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
      return new THREE.Mesh(new STLLoader().parse(data));
    }
    case 'ply': {
      const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js');
      const geo = new PLYLoader().parse(data);
      // Point clouds (no faces) become Points so they spawn on their vertices.
      return geo.index ? new THREE.Mesh(geo) : new THREE.Points(geo);
    }
    case 'dae': {
      const { ColladaLoader } = await import('three/addons/loaders/ColladaLoader.js');
      const dae = new ColladaLoader().parse(text(), '');
      if (!dae) throw new Error('Could not read the Collada file');
      return dae.scene;
    }
    case '3mf': {
      const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
      return new ThreeMFLoader().parse(data);
    }
    default:
      throw new Error(`Unsupported format ".${ext}" (${name}). Use ${MESH_EXTENSIONS.join(', ')}.`);
  }
}

/** One mesh (or point set) of the file, welded. */
interface Part {
  obj: import('three').Mesh;
  /** Welded geometry (positions + smooth normals, indexed when a mesh). */
  geo: import('three').BufferGeometry;
  mesh: boolean;
  /** Welded vertex -> one original vertex of the source geometry (for posing). */
  rep: Uint32Array;
  /** First welded vertex of this part in the shared arrays. */
  base: number;
}

/**
 * Merges vertices that share a position (UV / normal seams), so the surface is
 * continuous for smooth normals, and keeps which original vertex each merged
 * one came from.
 */
function weld(THREE: typeof import('three'), src: import('three').BufferGeometry): { geo: import('three').BufferGeometry; rep: Uint32Array } {
  const pos = src.getAttribute('position');
  src.computeBoundingBox();
  const tol = Math.max(src.boundingBox!.getSize(new THREE.Vector3()).length() * 1e-6, 1e-9);
  const map = new Map<string, number>();
  const weldOf = new Uint32Array(pos.count);
  const rep: number[] = [];
  const xyz: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const key = `${Math.round(x / tol)},${Math.round(y / tol)},${Math.round(z / tol)}`;
    let w = map.get(key);
    if (w === undefined) {
      w = rep.length;
      map.set(key, w);
      rep.push(i);
      xyz.push(x, y, z);
    }
    weldOf[i] = w;
  }
  const n = src.index ? src.index.count : pos.count;
  const index = new Uint32Array(n - (n % 3));
  for (let k = 0; k < index.length; k++) index[k] = weldOf[src.index ? src.index.getX(k) : k];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(xyz, 3));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.computeVertexNormals();
  return { geo, rep: Uint32Array.from(rep) };
}

/** Parses a 3D file and flattens every mesh (in its rest pose, world space) into triangles. */
export async function loadMesh(name: string, data: ArrayBuffer): Promise<MeshData> {
  const THREE = await import('three');
  const { root, clips } = await parse(name, data);
  root.updateMatrixWorld(true);

  // Pass 1: find geometry and count, so the arrays are allocated once.
  // Meshes are welded (shared positions merged) and get smooth vertex
  // normals, so displacement along the normal is continuous across faces.
  const parts: Part[] = [];
  let vertexCount = 0;
  let triangleCount = 0;
  root.traverse((obj) => {
    const o = obj as import('three').Mesh & { isMesh?: boolean; isPoints?: boolean };
    if (!o.isMesh && !o.isPoints) return;
    const src = o.geometry as import('three').BufferGeometry | undefined;
    if (!src?.getAttribute('position')) return;
    const mesh = Boolean(o.isMesh);
    let geo = src;
    let rep: Uint32Array;
    if (mesh) {
      ({ geo, rep } = weld(THREE, src));
    } else {
      rep = Uint32Array.from({ length: src.getAttribute('position').count }, (_, i) => i);
    }
    parts.push({ obj: o, geo, mesh, rep, base: vertexCount });
    vertexCount += geo.getAttribute('position').count;
    if (mesh) triangleCount += geo.index!.count / 3;
  });
  if (!vertexCount) throw new Error('The file has no mesh or point geometry.');
  if (vertexCount > MAX_VERTICES) throw new Error(`Too many vertices (limit ${MAX_VERTICES.toLocaleString()}).`);
  if (triangleCount > MAX_TRIANGLES) throw new Error(`Too many triangles (limit ${MAX_TRIANGLES.toLocaleString()}).`);

  // Pass 2: world-space vertices and normals, then triangles copied from them.
  const vertices = new Float32Array(vertexCount * 4);
  const vertexNormals = new Uint32Array(vertexCount);
  const triangles = new Float32Array(triangleCount * 12);
  const triangleNormals = new Uint32Array(triangleCount * 3);
  const indices = new Uint32Array(triangleCount * 3);
  const v = new THREE.Vector3();
  const nrm = new THREE.Matrix3();
  let vb = 0;
  let tb = 0;
  for (const p of parts) {
    const pos = p.geo.getAttribute('position');
    const normal = p.geo.getAttribute('normal');
    nrm.getNormalMatrix(p.obj.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(p.obj.matrixWorld);
      vertices[vb * 4] = v.x;
      vertices[vb * 4 + 1] = v.y;
      vertices[vb * 4 + 2] = v.z;
      if (normal) {
        v.fromBufferAttribute(normal, i).applyMatrix3(nrm);
        vertexNormals[vb] = packNormal(v.x, v.y, v.z);
      }
      vb++;
    }
    if (!p.mesh) continue;
    const index = p.geo.index!;
    for (let k = 0; k < index.count; k++) {
      const vi = p.base + index.getX(k);
      indices[tb] = vi;
      triangles.set(vertices.subarray(vi * 4, vi * 4 + 3), tb * 4);
      triangleNormals[tb] = vertexNormals[vi];
      tb++;
    }
  }

  // Normalise in place: centre the bounding box, farthest vertex at distance 1.
  const { centre, k } = normalisation(vertices);
  for (const arr of [vertices, triangles]) {
    for (let i = 0; i < arr.length; i += 4) {
      for (let c = 0; c < 3; c++) arr[i + c] = (arr[i + c] - centre[c]) * k;
    }
  }

  // Area-weighted CDF for uniform surface sampling.
  const cdf = new Float32Array(triangleCount);
  let total = 0;
  for (let t = 0; t < triangleCount; t++) {
    const o = t * 12;
    const ax = triangles[o + 4] - triangles[o];
    const ay = triangles[o + 5] - triangles[o + 1];
    const az = triangles[o + 6] - triangles[o + 2];
    const bx = triangles[o + 8] - triangles[o];
    const by = triangles[o + 9] - triangles[o + 1];
    const bz = triangles[o + 10] - triangles[o + 2];
    total += 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    cdf[t] = total;
  }
  if (total > 0) for (let t = 0; t < triangleCount; t++) cdf[t] /= total;

  const usable = clips.filter((c) => c.duration > 0 && c.tracks.length > 0);
  return {
    name,
    triangles,
    cdf,
    vertices,
    triangleNormals,
    vertexNormals,
    indices,
    triangleCount: total > 0 ? triangleCount : 0,
    vertexCount,
    anim: usable.length ? await makeAnimation(THREE, root, usable, parts, indices, vertexCount) : undefined,
  };
}

/** Bounding-box centre and the scale that puts the farthest vertex at distance 1. */
function normalisation(vertices: Float32Array): { centre: number[]; k: number } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], vertices[i + c]);
      max[c] = Math.max(max[c], vertices[i + c]);
    }
  }
  const centre = [0, 1, 2].map((c) => (min[c] + max[c]) / 2);
  let radius = 0;
  for (let i = 0; i < vertices.length; i += 4) {
    radius = Math.max(radius, Math.hypot(vertices[i] - centre[0], vertices[i + 1] - centre[1], vertices[i + 2] - centre[2]));
  }
  return { centre, k: radius > 0 ? 1 / radius : 1 };
}

/** Samples per clip when measuring the animation's extent (for a fixed normalisation). */
const EXTENT_SAMPLES = 24;

/**
 * Animation playback: three.js' AnimationMixer poses bones / shape keys /
 * object transforms, and the vertices are skinned here on the CPU (only the
 * welded vertices, with per-bone matrices built once per pose).
 */
async function makeAnimation(
  THREE: typeof import('three'),
  root: Object3D,
  clips: Clip[],
  parts: Part[],
  indices: Uint32Array,
  vertexCount: number,
): Promise<MeshAnimation> {
  const mixer = new THREE.AnimationMixer(root);
  let action: import('three').AnimationAction | null = null;
  let actionClip = -1;

  // Root used for "Keep in place": the first skeleton's root bone (hips for
  // Mixamo-style rigs), else the scene root.
  let rootBone: Object3D | null = null;
  root.traverse((o) => {
    const sk = (o as import('three').SkinnedMesh).skeleton;
    if (!rootBone && sk?.bones.length) rootBone = sk.bones[0];
  });

  // Per-part constant data: morph-free base positions and skin attributes.
  interface PoseData {
    part: Part;
    skinned: import('three').SkinnedMesh | null;
    pos: Float32Array; // welded vertex positions in the source geometry's space
    morphs: Float32Array[]; // per morph target, welded, as offsets from pos
    skinIndex: Uint16Array | null;
    skinWeight: Float32Array | null;
  }
  const data: PoseData[] = parts.map((part) => {
    const g = part.obj.geometry as import('three').BufferGeometry;
    const src = g.getAttribute('position');
    const n = part.rep.length;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const r = part.rep[i];
      pos[i * 3] = src.getX(r);
      pos[i * 3 + 1] = src.getY(r);
      pos[i * 3 + 2] = src.getZ(r);
    }
    const morphs = (g.morphAttributes.position ?? []).map((m) => {
      const out = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const r = part.rep[i];
        const rel = g.morphTargetsRelative;
        out[i * 3] = m.getX(r) - (rel ? 0 : src.getX(r));
        out[i * 3 + 1] = m.getY(r) - (rel ? 0 : src.getY(r));
        out[i * 3 + 2] = m.getZ(r) - (rel ? 0 : src.getZ(r));
      }
      return out;
    });
    const sm = part.obj as import('three').SkinnedMesh;
    const skinned = sm.isSkinnedMesh && g.getAttribute('skinIndex') && g.getAttribute('skinWeight') ? sm : null;
    let skinIndex: Uint16Array | null = null;
    let skinWeight: Float32Array | null = null;
    if (skinned) {
      const si = g.getAttribute('skinIndex');
      const sw = g.getAttribute('skinWeight');
      skinIndex = new Uint16Array(n * 4);
      skinWeight = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        const r = part.rep[i];
        for (let c = 0; c < 4; c++) {
          skinIndex[i * 4 + c] = si.getComponent(r, c);
          skinWeight[i * 4 + c] = sw.getComponent(r, c);
        }
      }
    }
    return { part, skinned, pos, morphs, skinIndex, skinWeight };
  });

  const out = new ArrayBuffer(vertexCount * 16);
  const f32 = new Float32Array(out);
  const u32 = new Uint32Array(out);
  const nx = new Float32Array(vertexCount * 3);
  const m = new THREE.Matrix4();
  const toWorld = new THREE.Matrix4();
  const rootPos = new THREE.Vector3();

  /** Poses the scene and writes raw world-space vertices into f32 (xyz). Returns the root position. */
  function poseRaw(clip: number, time: number): [number, number, number] {
    if (clip !== actionClip) {
      mixer.stopAllAction();
      action = mixer.clipAction(clips[clip]);
      action.play();
      actionClip = clip;
    }
    action!.time = time;
    mixer.update(0);
    root.updateMatrixWorld(true);
    for (const d of data) {
      const { part, skinned, pos, morphs } = d;
      const n = part.rep.length;
      const infl = part.obj.morphTargetInfluences ?? [];
      const o = part.base * 4;
      if (skinned) {
        // Per bone: world * bindMatrixInverse * boneWorld * boneInverse * bindMatrix.
        const bones = skinned.skeleton.bones;
        const inv = skinned.skeleton.boneInverses;
        toWorld.multiplyMatrices(skinned.matrixWorld, skinned.bindMatrixInverse);
        const mats = new Float32Array(bones.length * 16);
        for (let b = 0; b < bones.length; b++) {
          m.multiplyMatrices(bones[b].matrixWorld, inv[b]).premultiply(toWorld).multiply(skinned.bindMatrix);
          mats.set(m.elements, b * 16);
        }
        const si = d.skinIndex!;
        const sw = d.skinWeight!;
        for (let i = 0; i < n; i++) {
          let x = pos[i * 3];
          let y = pos[i * 3 + 1];
          let z = pos[i * 3 + 2];
          for (let t = 0; t < morphs.length; t++) {
            const w = infl[t];
            if (!w) continue;
            x += morphs[t][i * 3] * w;
            y += morphs[t][i * 3 + 1] * w;
            z += morphs[t][i * 3 + 2] * w;
          }
          let rx = 0;
          let ry = 0;
          let rz = 0;
          for (let c = 0; c < 4; c++) {
            const w = sw[i * 4 + c];
            if (!w) continue;
            const e = si[i * 4 + c] * 16;
            rx += w * (mats[e] * x + mats[e + 4] * y + mats[e + 8] * z + mats[e + 12]);
            ry += w * (mats[e + 1] * x + mats[e + 5] * y + mats[e + 9] * z + mats[e + 13]);
            rz += w * (mats[e + 2] * x + mats[e + 6] * y + mats[e + 10] * z + mats[e + 14]);
          }
          f32[o + i * 4] = rx;
          f32[o + i * 4 + 1] = ry;
          f32[o + i * 4 + 2] = rz;
        }
      } else {
        const e = part.obj.matrixWorld.elements;
        for (let i = 0; i < n; i++) {
          let x = pos[i * 3];
          let y = pos[i * 3 + 1];
          let z = pos[i * 3 + 2];
          for (let t = 0; t < morphs.length; t++) {
            const w = infl[t];
            if (!w) continue;
            x += morphs[t][i * 3] * w;
            y += morphs[t][i * 3 + 1] * w;
            z += morphs[t][i * 3 + 2] * w;
          }
          f32[o + i * 4] = e[0] * x + e[4] * y + e[8] * z + e[12];
          f32[o + i * 4 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
          f32[o + i * 4 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
        }
      }
    }
    (rootBone ?? root).getWorldPosition(rootPos);
    return [rootPos.x, rootPos.y, rootPos.z];
  }

  // Fixed normalisation over every clip, with and without "Keep in place"
  // (and for both up axes), so the shape never changes size while it plays.
  const horiz = (zUp: boolean) => (zUp ? [0, 1] : [0, 2]);
  const extent = new Map<string, { centre: number[]; k: number }>();
  const startRoot = clips.map((_, c) => poseRaw(c, 0));
  function norm(inPlace: boolean, zUp: boolean) {
    const key = `${inPlace}|${zUp}`;
    let e = extent.get(key);
    if (e) return e;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const pts: number[] = [];
    for (let c = 0; c < clips.length; c++) {
      for (let s = 0; s < EXTENT_SAMPLES; s++) {
        const r = poseRaw(c, (clips[c].duration * s) / EXTENT_SAMPLES);
        const shift = [0, 0, 0];
        if (inPlace) for (const a of horiz(zUp)) shift[a] = r[a] - startRoot[c][a];
        // A sparse subset of vertices is plenty for the extent.
        const step = Math.max(1, Math.floor(vertexCount / 4000));
        for (let i = 0; i < vertexCount; i += step) {
          for (let a = 0; a < 3; a++) {
            const val = f32[i * 4 + a] - shift[a];
            min[a] = Math.min(min[a], val);
            max[a] = Math.max(max[a], val);
            pts.push(val);
          }
        }
      }
    }
    const centre = [0, 1, 2].map((a) => (min[a] + max[a]) / 2);
    let radius = 0;
    for (let i = 0; i < pts.length; i += 3) {
      radius = Math.max(radius, Math.hypot(pts[i] - centre[0], pts[i + 1] - centre[1], pts[i + 2] - centre[2]));
    }
    e = { centre, k: radius > 0 ? 1 / radius : 1 };
    extent.set(key, e);
    return e;
  }

  return {
    clips: clips.map((c) => ({ name: c.name || 'clip', duration: c.duration })),
    pose(clip, time, inPlace, zUp) {
      clip = Math.max(0, Math.min(clips.length - 1, Math.round(clip)));
      const { centre, k } = norm(inPlace, zUp);
      const r = poseRaw(clip, time);
      const shift = [centre[0], centre[1], centre[2]];
      if (inPlace) for (const a of horiz(zUp)) shift[a] += r[a] - startRoot[clip][a];
      for (let i = 0; i < vertexCount; i++) {
        for (let a = 0; a < 3; a++) f32[i * 4 + a] = (f32[i * 4 + a] - shift[a]) * k;
      }
      // Smooth normals of the deformed surface (area-weighted face normals).
      nx.fill(0);
      for (let t = 0; t < indices.length; t += 3) {
        const a = indices[t] * 4;
        const b = indices[t + 1] * 4;
        const c = indices[t + 2] * 4;
        const ux = f32[b] - f32[a];
        const uy = f32[b + 1] - f32[a + 1];
        const uz = f32[b + 2] - f32[a + 2];
        const vx = f32[c] - f32[a];
        const vy = f32[c + 1] - f32[a + 1];
        const vz = f32[c + 2] - f32[a + 2];
        const cx = uy * vz - uz * vy;
        const cy = uz * vx - ux * vz;
        const cz = ux * vy - uy * vx;
        for (const vi of [indices[t], indices[t + 1], indices[t + 2]]) {
          nx[vi * 3] += cx;
          nx[vi * 3 + 1] += cy;
          nx[vi * 3 + 2] += cz;
        }
      }
      for (let i = 0; i < vertexCount; i++) u32[i * 4 + 3] = packNormal(nx[i * 3], nx[i * 3 + 1], nx[i * 3 + 2]);
      return out;
    },
  };
}

// ── Persistence: the last file is kept in IndexedDB so a reload restores it ──

const DB = 'swarmcraft';
const STORE = 'files';

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Keeps a file under `key` (mesh, hdri, matcap) so a reload restores it. */
export async function saveStoredFile(key: string, name: string, data: ArrayBuffer): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ name, data }, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  d.close();
}

export async function loadStoredFile(key: string): Promise<{ name: string; data: ArrayBuffer } | null> {
  const d = await db();
  const r = await new Promise<{ name: string; data: ArrayBuffer } | undefined>((resolve, reject) => {
    const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  d.close();
  return r ?? null;
}

export async function clearStoredFile(key: string): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  d.close();
}

export const saveMeshFile = (name: string, data: ArrayBuffer) => saveStoredFile('mesh', name, data);
export const loadMeshFile = () => loadStoredFile('mesh');
export const clearMeshFile = () => clearStoredFile('mesh');
