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
  triangleCount: number;
  vertexCount: number;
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

async function parse(name: string, data: ArrayBuffer): Promise<Object3D> {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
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
      return gltf.scene;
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
      throw new Error(`Unsupported format ".${ext}". Use ${MESH_EXTENSIONS.join(', ')}.`);
  }
}

/** Parses a 3D file and flattens every mesh (in its rest pose, world space) into triangles. */
export async function loadMesh(name: string, data: ArrayBuffer): Promise<MeshData> {
  const THREE = await import('three');
  const root = await parse(name, data);
  root.updateMatrixWorld(true);

  // Pass 1: find geometry and count, so the arrays are allocated once.
  // Meshes are welded (shared positions merged) and get smooth vertex
  // normals, so displacement along the normal is continuous across faces.
  const { mergeVertices } = await import('three/addons/utils/BufferGeometryUtils.js');
  interface Part {
    obj: import('three').Object3D;
    geo: import('three').BufferGeometry;
    mesh: boolean;
  }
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
    if (mesh) {
      geo = new THREE.BufferGeometry();
      geo.setAttribute('position', src.getAttribute('position'));
      if (src.index) geo.setIndex(src.index);
      geo.computeBoundingBox();
      const size = geo.boundingBox!.getSize(new THREE.Vector3()).length();
      geo = mergeVertices(geo, Math.max(size * 1e-6, 1e-9));
      geo.computeVertexNormals();
    }
    parts.push({ obj: o, geo, mesh });
    const pos = geo.getAttribute('position');
    vertexCount += pos.count;
    if (mesh) triangleCount += Math.floor((geo.index ? geo.index.count : pos.count) / 3);
  });
  if (!vertexCount) throw new Error('The file has no mesh or point geometry.');
  if (vertexCount > MAX_VERTICES) throw new Error(`Too many vertices (limit ${MAX_VERTICES.toLocaleString()}).`);
  if (triangleCount > MAX_TRIANGLES) throw new Error(`Too many triangles (limit ${MAX_TRIANGLES.toLocaleString()}).`);

  // Pass 2: world-space vertices and normals, then triangles copied from them.
  const vertices = new Float32Array(vertexCount * 4);
  const vertexNormals = new Uint32Array(vertexCount);
  const triangles = new Float32Array(triangleCount * 12);
  const triangleNormals = new Uint32Array(triangleCount * 3);
  const v = new THREE.Vector3();
  const nrm = new THREE.Matrix3();
  let vb = 0;
  let tb = 0;
  for (const p of parts) {
    const base = vb;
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
    const index = p.geo.index;
    const n = index ? index.count : pos.count;
    for (let k = 0; k + 2 < n; k += 3) {
      for (let c = 0; c < 3; c++) {
        const vi = base + (index ? index.getX(k + c) : k + c);
        triangles.set(vertices.subarray(vi * 4, vi * 4 + 3), tb * 4);
        triangleNormals[tb] = vertexNormals[vi];
        tb++;
      }
    }
  }

  // Normalise in place: centre the bounding box, farthest vertex at distance 1.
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
  const k = radius > 0 ? 1 / radius : 1;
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

  return {
    name,
    triangles,
    cdf,
    vertices,
    triangleNormals,
    vertexNormals,
    triangleCount: total > 0 ? triangleCount : 0,
    vertexCount,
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

export async function saveMeshFile(name: string, data: ArrayBuffer): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ name, data }, 'mesh');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  d.close();
}

export async function loadMeshFile(): Promise<{ name: string; data: ArrayBuffer } | null> {
  const d = await db();
  const r = await new Promise<{ name: string; data: ArrayBuffer } | undefined>((resolve, reject) => {
    const req = d.transaction(STORE, 'readonly').objectStore(STORE).get('mesh');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  d.close();
  return r ?? null;
}

export async function clearMeshFile(): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete('mesh');
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  d.close();
}
