/**
 * Minimal OpenEXR writer: single-part scanline image, HALF channels B, G, R,
 * ZIP compression (16 scanlines per block, zlib via CompressionStream).
 *
 * Input is the raw uncompressed pixel data in EXR order, as produced on the
 * GPU by composite.wgsl `packHalf`: for each scanline, all B halves, then all
 * G, then all R (little-endian).
 */

const LINES_PER_BLOCK = 16; // ZIP_COMPRESSION
const COMPRESSION_ZIP = 3;
const HALF = 1;

async function zlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** EXR ZIP pre-filter: split even/odd bytes, then byte-wise delta. */
function zipFilter(raw: Uint8Array): Uint8Array {
  const n = raw.length;
  const t = new Uint8Array(n);
  const half = (n + 1) >> 1;
  for (let i = 0, a = 0, b = half; i < n; i += 2) {
    t[a++] = raw[i];
    if (i + 1 < n) t[b++] = raw[i + 1];
  }
  let p = t[0];
  for (let i = 1; i < n; i++) {
    const v = t[i];
    t[i] = (v - p + 384) & 0xff;
    p = v;
  }
  return t;
}

class ByteWriter {
  private parts: number[] = [];
  str(s: string) {
    for (let i = 0; i < s.length; i++) this.parts.push(s.charCodeAt(i));
    this.parts.push(0);
  }
  u8(v: number) {
    this.parts.push(v & 0xff);
  }
  i32(v: number) {
    for (let i = 0; i < 4; i++) this.parts.push((v >>> (8 * i)) & 0xff);
  }
  f32(v: number) {
    const b = new Uint8Array(new Float32Array([v]).buffer);
    this.parts.push(...b);
  }
  attr(name: string, type: string, body: (w: ByteWriter) => void) {
    const inner = new ByteWriter();
    body(inner);
    const bytes = inner.bytes();
    this.str(name);
    this.str(type);
    this.i32(bytes.length);
    this.parts.push(...bytes);
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function header(w: number, h: number): Uint8Array {
  const hw = new ByteWriter();
  hw.i32(20000630); // magic 0x762f3101
  hw.i32(2); // version 2, single-part scanline
  hw.attr('channels', 'chlist', (c) => {
    for (const name of ['B', 'G', 'R']) {
      c.str(name);
      c.i32(HALF);
      c.u8(0); // pLinear
      c.u8(0);
      c.u8(0);
      c.u8(0);
      c.i32(1); // x sampling
      c.i32(1); // y sampling
    }
    c.u8(0);
  });
  hw.attr('compression', 'compression', (c) => c.u8(COMPRESSION_ZIP));
  const box = (c: ByteWriter) => {
    c.i32(0);
    c.i32(0);
    c.i32(w - 1);
    c.i32(h - 1);
  };
  hw.attr('dataWindow', 'box2i', box);
  hw.attr('displayWindow', 'box2i', box);
  hw.attr('lineOrder', 'lineOrder', (c) => c.u8(0)); // increasing y
  hw.attr('pixelAspectRatio', 'float', (c) => c.f32(1));
  hw.attr('screenWindowCenter', 'v2f', (c) => {
    c.f32(0);
    c.f32(0);
  });
  hw.attr('screenWindowWidth', 'float', (c) => c.f32(1));
  hw.u8(0); // end of header
  return hw.bytes();
}

export async function encodeExr(halfPixels: Uint8Array, w: number, h: number): Promise<Uint8Array<ArrayBuffer>> {
  const lineBytes = w * 3 * 2;
  if (halfPixels.length < lineBytes * h) throw new Error('EXR: pixel data too short');
  const blocks = Math.ceil(h / LINES_PER_BLOCK);

  const chunks = await Promise.all(
    Array.from({ length: blocks }, async (_, b) => {
      const y0 = b * LINES_PER_BLOCK;
      const lines = Math.min(LINES_PER_BLOCK, h - y0);
      const raw = halfPixels.subarray(y0 * lineBytes, (y0 + lines) * lineBytes);
      const packed = await zlib(zipFilter(raw));
      // Stored uncompressed when compression does not help (the format allows it).
      return { y0, data: packed.length < raw.length ? packed : raw };
    }),
  );

  const head = header(w, h);
  const tableBytes = blocks * 8;
  let size = head.length + tableBytes;
  for (const c of chunks) size += 8 + c.data.length;

  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(head, 0);
  let offset = head.length + tableBytes;
  chunks.forEach((c, i) => {
    view.setBigUint64(head.length + i * 8, BigInt(offset), true);
    view.setInt32(offset, c.y0, true);
    view.setInt32(offset + 4, c.data.length, true);
    out.set(c.data, offset + 8);
    offset += 8 + c.data.length;
  });
  return out;
}
