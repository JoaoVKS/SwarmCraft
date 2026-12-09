/**
 * Image-based lighting on the CPU: built-in procedural environments, Radiance
 * .hdr parsing, the mip chain used for blurred (rough) reflections, the
 * spherical-harmonics irradiance used for diffuse light, and built-in matcaps.
 *
 * Equirectangular layout (shared with shade.wgsl):
 *   u = atan2(x, -z) / 2π + 0.5,  v = acos(y) / π   (v = 0 is straight up)
 */

export interface EnvImage {
  width: number;
  height: number;
  /** Linear RGB, 3 floats per texel, rows top (up) to bottom. */
  rgb: Float32Array;
}

export interface EnvMaps {
  /** Mip chain, level 0 first, each as RGBA half floats. */
  levels: { width: number; height: number; data: Uint16Array }[];
  /** 9 spherical-harmonics coefficients (RGB) of the radiance. */
  sh: Float32Array;
}

export const ENV_MODES = { Off: 0, 'Studio (built-in)': 1, 'Sky (built-in)': 2, 'Loaded HDRI': 3 };
export const MATCAPS = { Clay: 0, Pearl: 1, Chrome: 2, Gold: 3, 'Loaded image': 4 };

const PI = Math.PI;

/** Direction for the centre of texel (x, y) of a w × h equirect image. */
function texelDir(x: number, y: number, w: number, h: number): [number, number, number] {
  const theta = ((y + 0.5) / h) * PI;
  const phi = ((x + 0.5) / w - 0.5) * 2 * PI;
  const s = Math.sin(theta);
  return [s * Math.sin(phi), Math.cos(theta), -s * Math.cos(phi)];
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Fills an equirect image from a direction -> RGB function. */
function fromFunction(w: number, h: number, f: (d: [number, number, number]) => [number, number, number]): EnvImage {
  const rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = f(texelDir(x, y, w, h));
      const i = (y * w + x) * 3;
      rgb[i] = c[0];
      rgb[i + 1] = c[1];
      rgb[i + 2] = c[2];
    }
  }
  return { width: w, height: h, rgb };
}

/** Rectangular soft box seen from the centre: bright inside an angular rect. */
function softbox(d: [number, number, number], az: number, el: number, halfW: number, halfH: number, soft: number): number {
  const a = (az * PI) / 180;
  const e = (el * PI) / 180;
  // Box centre direction and a local frame around it.
  const c = [Math.cos(e) * Math.sin(a), Math.sin(e), -Math.cos(e) * Math.cos(a)];
  const right = [Math.cos(a), 0, Math.sin(a)];
  const up = [-Math.sin(e) * Math.sin(a), Math.cos(e), Math.sin(e) * Math.cos(a)];
  const dc = d[0] * c[0] + d[1] * c[1] + d[2] * c[2];
  if (dc <= 0) return 0;
  const u = (d[0] * right[0] + d[1] * right[1] + d[2] * right[2]) / dc;
  const v = (d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / dc;
  return smooth(halfW + soft, halfW - soft, Math.abs(u)) * smooth(halfH + soft, halfH - soft, Math.abs(v));
}

/** Dark photo studio: graded walls, a floor, and three soft boxes (key, fill, rim). */
export function studioEnvironment(w = 1024, h = 512): EnvImage {
  return fromFunction(w, h, (d) => {
    const y = d[1];
    const wall = 0.05 + 0.1 * smooth(-0.2, 0.9, y);
    const floor = 0.035 * smooth(0, -0.3, y);
    let r = wall + floor;
    let g = r;
    let b = r * 1.04;
    const key = softbox(d, -50, 35, 0.55, 0.38, 0.06) * 9;
    const fill = softbox(d, 120, 15, 0.7, 0.5, 0.12) * 2.2;
    const rim = softbox(d, 200, 45, 0.25, 0.6, 0.04) * 7;
    const top = softbox(d, 0, 88, 0.6, 0.6, 0.2) * 1.5;
    r += key + fill * 0.92 + rim + top;
    g += key + fill * 0.96 + rim + top;
    b += key * 0.96 + fill + rim + top;
    return [r, g, b];
  });
}

/** Clear afternoon sky with a sun disc and a warm ground. */
export function skyEnvironment(w = 1024, h = 512): EnvImage {
  const sun = [0.55, 0.45, -0.7];
  const sl = Math.hypot(sun[0], sun[1], sun[2]);
  const s: [number, number, number] = [sun[0] / sl, sun[1] / sl, sun[2] / sl];
  return fromFunction(w, h, (d) => {
    const y = d[1];
    const up = Math.max(y, 0);
    // Horizon haze to deep blue overhead.
    let r = 0.55 - 0.35 * Math.pow(up, 0.5);
    let g = 0.7 - 0.3 * Math.pow(up, 0.5);
    let b = 0.95 - 0.1 * up;
    const ground = smooth(0.02, -0.08, y);
    r = r * (1 - ground) + 0.16 * ground;
    g = g * (1 - ground) + 0.13 * ground;
    b = b * (1 - ground) + 0.1 * ground;
    const cosSun = d[0] * s[0] + d[1] * s[1] + d[2] * s[2];
    const disc = smooth(0.9994, 0.9997, cosSun) * 400;
    const glow = Math.pow(Math.max(cosSun, 0), 64) * 2.5 + Math.pow(Math.max(cosSun, 0), 6) * 0.25;
    const above = smooth(-0.05, 0.02, y);
    return [r + (disc + glow) * above, g + (disc * 0.95 + glow * 0.85) * above, b + (disc * 0.85 + glow * 0.6) * above];
  });
}

/** Parses a Radiance RGBE (.hdr / .pic) file, flat or run-length encoded. */
export function parseHdr(buf: ArrayBuffer): EnvImage {
  const bytes = new Uint8Array(buf);
  let pos = 0;
  const line = () => {
    let s = '';
    while (pos < bytes.length && bytes[pos] !== 10) s += String.fromCharCode(bytes[pos++]);
    pos++;
    return s;
  };
  const magic = line();
  if (!magic.startsWith('#?')) throw new Error('not a Radiance .hdr file');
  for (let l = line(); l.trim() !== ''; l = line()) {
    if (l.startsWith('FORMAT=') && !l.includes('32-bit_rle_rgbe')) throw new Error(`unsupported format ${l}`);
    if (pos >= bytes.length) throw new Error('truncated header');
  }
  const res = line().trim().split(/\s+/);
  if (res.length !== 4 || res[0] !== '-Y' || res[2] !== '+X') throw new Error(`unsupported orientation "${res.join(' ')}"`);
  const height = Number(res[1]);
  const width = Number(res[3]);
  if (!(width > 0 && height > 0)) throw new Error('bad image size');

  const rgbe = new Uint8Array(width * height * 4);
  const scan = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const rle = width >= 8 && width < 32768 && bytes[pos] === 2 && bytes[pos + 1] === 2 && (bytes[pos + 2] & 0x80) === 0;
    if (!rle) {
      // Flat scanline (old-style RLE is not supported, it is practically unused).
      rgbe.set(bytes.subarray(pos, pos + width * 4), y * width * 4);
      pos += width * 4;
      continue;
    }
    if (((bytes[pos + 2] << 8) | bytes[pos + 3]) !== width) throw new Error('bad scanline width');
    pos += 4;
    for (let ch = 0; ch < 4; ch++) {
      let x = 0;
      while (x < width) {
        let count = bytes[pos++];
        if (count > 128) {
          count -= 128;
          const v = bytes[pos++];
          for (let k = 0; k < count; k++) scan[(x++) * 4 + ch] = v;
        } else {
          for (let k = 0; k < count; k++) scan[(x++) * 4 + ch] = bytes[pos++];
        }
      }
    }
    rgbe.set(scan, y * width * 4);
    if (pos > bytes.length) throw new Error('truncated pixel data');
  }

  const rgb = new Float32Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const e = rgbe[i * 4 + 3];
    const f = e ? Math.pow(2, e - 136) : 0;
    rgb[i * 3] = rgbe[i * 4] * f;
    rgb[i * 3 + 1] = rgbe[i * 4 + 1] * f;
    rgb[i * 3 + 2] = rgbe[i * 4 + 2] * f;
  }
  return { width, height, rgb };
}

/** Halves an image with a 2×2 box filter (odd sizes clamp). */
function downsample(src: EnvImage): EnvImage {
  const w = Math.max(1, src.width >> 1);
  const h = Math.max(1, src.height >> 1);
  const rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(src.height - 1, y * 2);
    const y1 = Math.min(src.height - 1, y * 2 + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(src.width - 1, x * 2);
      const x1 = Math.min(src.width - 1, x * 2 + 1);
      for (let c = 0; c < 3; c++) {
        rgb[(y * w + x) * 3 + c] =
          0.25 *
          (src.rgb[(y0 * src.width + x0) * 3 + c] +
            src.rgb[(y0 * src.width + x1) * 3 + c] +
            src.rgb[(y1 * src.width + x0) * 3 + c] +
            src.rgb[(y1 * src.width + x1) * 3 + c]);
      }
    }
  }
  return { width: w, height: h, rgb };
}

/** Float32 -> IEEE half bits. */
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function toHalf(v: number): number {
  if (!(v === v)) return 0x7e00;
  f32[0] = Math.min(65504, v);
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const m = (mant | 0x800000) >> (1 - exp);
    return sign | ((m + 0x1000) >> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x1000) >> 13);
}

function toRgbaHalf(img: EnvImage): Uint16Array {
  const out = new Uint16Array(img.width * img.height * 4);
  for (let i = 0; i < img.width * img.height; i++) {
    out[i * 4] = toHalf(img.rgb[i * 3]);
    out[i * 4 + 1] = toHalf(img.rgb[i * 3 + 1]);
    out[i * 4 + 2] = toHalf(img.rgb[i * 3 + 2]);
    out[i * 4 + 3] = 0x3c00;
  }
  return out;
}

/** Projects radiance onto 9 SH coefficients (used for diffuse irradiance). */
function projectSH(img: EnvImage): Float32Array {
  const sh = new Float32Array(27);
  const { width: w, height: h } = img;
  for (let y = 0; y < h; y++) {
    const theta = ((y + 0.5) / h) * PI;
    const dOmega = ((2 * PI) / w) * (PI / h) * Math.sin(theta);
    for (let x = 0; x < w; x++) {
      const [dx, dy, dz] = texelDir(x, y, w, h);
      const basis = [
        0.282095,
        0.488603 * dy,
        0.488603 * dz,
        0.488603 * dx,
        1.092548 * dx * dy,
        1.092548 * dy * dz,
        0.315392 * (3 * dz * dz - 1),
        1.092548 * dx * dz,
        0.546274 * (dx * dx - dy * dy),
      ];
      const i = (y * w + x) * 3;
      for (let k = 0; k < 9; k++) {
        const b = basis[k] * dOmega;
        sh[k * 3] += img.rgb[i] * b;
        sh[k * 3 + 1] += img.rgb[i + 1] * b;
        sh[k * 3 + 2] += img.rgb[i + 2] * b;
      }
    }
  }
  return sh;
}

/**
 * Mip chain (box-filtered: higher levels stand in for rougher reflections)
 * and SH, from an image downscaled to at most `maxWidth` wide first.
 */
export function buildEnvMaps(src: EnvImage, maxWidth = 2048): EnvMaps {
  let img = src;
  while (img.width > maxWidth) img = downsample(img);
  const levels: EnvMaps['levels'] = [];
  let shSource: EnvImage | null = null;
  for (;;) {
    levels.push({ width: img.width, height: img.height, data: toRgbaHalf(img) });
    if (!shSource && img.width <= 128) shSource = img;
    if (img.width === 1 && img.height === 1) break;
    img = downsample(img);
  }
  return { levels, sh: projectSH(shSource ?? img) };
}

// ── Matcaps ─────────────────────────────────────────────────────────────────

/** RGBA8 (sRGB) matcap: what a sphere looks like, indexed by view-space normal. */
export function builtinMatcap(kind: number, size = 256): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const env = studioEnvironment(256, 128);
  const envAt = (d: [number, number, number]): [number, number, number] => {
    const u = Math.atan2(d[0], -d[2]) / (2 * PI) + 0.5;
    const v = Math.acos(Math.max(-1, Math.min(1, d[1]))) / PI;
    const x = Math.min(env.width - 1, Math.floor(u * env.width));
    const y = Math.min(env.height - 1, Math.floor(v * env.height));
    const i = (y * env.width + x) * 3;
    return [env.rgb[i], env.rgb[i + 1], env.rgb[i + 2]];
  };
  const L = [-0.45, 0.6, 0.66];
  const ll = Math.hypot(L[0], L[1], L[2]);
  const enc = (c: number) => Math.round(255 * Math.min(1, Math.pow(Math.max(0, c / (1 + c)) * 1.25, 1 / 2.2)));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = ((px + 0.5) / size) * 2 - 1;
      const y = 1 - ((py + 0.5) / size) * 2;
      const r2 = x * x + y * y;
      const z = Math.sqrt(Math.max(0, 1 - r2));
      const ndl = (x * L[0] + y * L[1] + z * L[2]) / ll;
      // Reflection of the view ray (0, 0, -1) about n, in a camera looking down -z.
      const rv: [number, number, number] = [2 * z * x, 2 * z * y, 2 * z * z - 1];
      const fres = Math.pow(1 - z, 5);
      let c: [number, number, number];
      if (kind === 0) {
        const d = Math.max(0, (ndl + 0.3) / 1.3);
        const v = 0.12 + 0.85 * d + 0.25 * Math.pow(1 - z, 3);
        c = [v * 0.95, v * 0.86, v * 0.78];
      } else if (kind === 1) {
        const d = Math.max(0, (ndl + 0.5) / 1.5);
        const e = envAt(rv);
        const sheen = Math.pow(1 - z, 2);
        c = [
          0.25 + 0.6 * d + 0.1 * e[0] + sheen * 0.35,
          0.24 + 0.55 * d + 0.1 * e[1] + sheen * 0.25,
          0.26 + 0.6 * d + 0.1 * e[2] + sheen * 0.45,
        ];
      } else {
        const e = envAt(rv);
        const tint = kind === 3 ? [1, 0.76, 0.36] : [0.95, 0.95, 0.97];
        const k = 0.6 + 0.4 * fres;
        c = [e[0] * tint[0] * k, e[1] * tint[1] * k, e[2] * tint[2] * k];
      }
      const o = (py * size + px) * 4;
      out[o] = enc(c[0]);
      out[o + 1] = enc(c[1]);
      out[o + 2] = enc(c[2]);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Decodes an image file to RGBA8 at `size` × `size` (matcaps are square). */
export async function decodeMatcap(data: ArrayBuffer, size = 512): Promise<{ data: Uint8Array; size: number }> {
  const bitmap = await createImageBitmap(new Blob([data]));
  const s = Math.min(size, Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(s, s);
  const g = canvas.getContext('2d')!;
  g.drawImage(bitmap, 0, 0, s, s);
  bitmap.close();
  return { data: new Uint8Array(g.getImageData(0, 0, s, s).data.buffer), size: s };
}
