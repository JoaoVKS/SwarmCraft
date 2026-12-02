/**
 * Fast PNG encoder: RGB8, "Sub" row filter, compressed with the browser's
 * native zlib (CompressionStream). Much faster than OffscreenCanvas.convertToBlob,
 * which spends most of its time on maximum compression.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32([typeBytes, data]));
  return out;
}

export async function encodePng(rgba: Uint8Array, w: number, h: number): Promise<Blob> {
  // Filter: each row starts with filter type 1 (Sub): byte - byte one pixel to the left.
  const stride = w * 3 + 1;
  const raw = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const o = y * stride;
    const s = y * w * 4;
    raw[o] = 1;
    raw[o + 1] = rgba[s];
    raw[o + 2] = rgba[s + 1];
    raw[o + 3] = rgba[s + 2];
    for (let x = 1; x < w; x++) {
      const i = s + x * 4;
      const j = o + 1 + x * 3;
      raw[j] = (rgba[i] - rgba[i - 4]) & 255;
      raw[j + 1] = (rgba[i + 1] - rgba[i - 3]) & 255;
      raw[j + 2] = (rgba[i + 2] - rgba[i - 2]) & 255;
    }
  }

  // 'deflate' in the Compression Streams spec is the zlib format PNG expects.
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  const idat = new Uint8Array(await new Response(stream).arrayBuffer());

  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  // compression, filter, interlace = 0

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Blob([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))], {
    type: 'image/png',
  });
}
