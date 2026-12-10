// OpenEXR writer for the Karma ROP: single-part scanline RGB, half or float, uncompressed or ZIP (16-line blocks,
// OpenEXR's byte interleave + delta predictor, zlib from CompressionStream or stored deflate blocks). No DOM.
import { DataUtils } from 'three';

const enc = new TextEncoder();

function adler32(d: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < d.length; i++) { a = (a + d[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

/** zlib stream of uncompressed ("stored") deflate blocks: valid everywhere, no size gain. */
export function zlibStored(d: Uint8Array): Uint8Array {
  const n = Math.max(1, Math.ceil(d.length / 65535)), out = new Uint8Array(2 + d.length + n * 5 + 4);
  out[0] = 0x78, out[1] = 0x01;
  let o = 2;
  for (let i = 0; i < n; i++) {
    const a = i * 65535, len = Math.min(65535, d.length - a);
    out.set([i === n - 1 ? 1 : 0, len & 255, len >> 8, ~len & 255, (~len >> 8) & 255], o);
    out.set(d.subarray(a, a + len), o + 5);
    o += 5 + len;
  }
  new DataView(out.buffer).setUint32(o, adler32(d));
  return out;
}

/** zlib (RFC 1950) compression: CompressionStream('deflate') when the platform has it, else stored blocks. */
export async function zlib(d: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') return zlibStored(d);
  const s = new Blob([d as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export type ExrOpts = { half?: boolean; zip?: boolean };

/**
 * OpenEXR file of an RGB image: `rgb` holds 3 floats per pixel, top row first. Channels B, G, R (sorted, as the format
 * requires), INCREASING_Y line order, data window = display window = the image.
 */
export async function writeEXR(rgb: Float32Array, w: number, h: number, o: ExrOpts = {}): Promise<Uint8Array> {
  const half = o.half ?? true, ptype = half ? 1 : 2, bpc = half ? 2 : 4, lines = o.zip ? 16 : 1;
  // header
  const H: number[] = [];
  const bytes = (...b: number[]) => H.push(...b);
  const i32 = (v: number) => bytes(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
  const f32 = (v: number) => bytes(...new Uint8Array(new Float32Array([v]).buffer));
  const str = (s: string) => bytes(...enc.encode(s), 0);
  const attr = (name: string, type: string, size: number) => (str(name), str(type), i32(size));
  bytes(0x76, 0x2f, 0x31, 0x01), i32(2);
  attr('channels', 'chlist', 3 * (2 + 4 + 4 + 4 + 4) + 1);
  for (const c of ['B', 'G', 'R']) str(c), i32(ptype), bytes(0, 0, 0, 0), i32(1), i32(1);
  bytes(0);
  attr('compression', 'compression', 1), bytes(o.zip ? 3 : 0);
  attr('dataWindow', 'box2i', 16), i32(0), i32(0), i32(w - 1), i32(h - 1);
  attr('displayWindow', 'box2i', 16), i32(0), i32(0), i32(w - 1), i32(h - 1);
  attr('lineOrder', 'lineOrder', 1), bytes(0);
  attr('pixelAspectRatio', 'float', 4), f32(1);
  attr('screenWindowCenter', 'v2f', 8), f32(0), f32(0);
  attr('screenWindowWidth', 'float', 4), f32(1);
  bytes(0);
  // scanline blocks: per line, each channel's row in B G R order
  const blocks: Uint8Array[] = [], rowBytes = w * 3 * bpc;
  for (let y0 = 0; y0 < h; y0 += lines) {
    const n = Math.min(lines, h - y0), raw = new Uint8Array(n * rowBytes), dv = new DataView(raw.buffer);
    for (let l = 0; l < n; l++)
      for (let c = 0; c < 3; c++)
        for (let x = 0; x < w; x++) {
          const v = rgb[((y0 + l) * w + x) * 3 + (2 - c)], at = l * rowBytes + (c * w + x) * bpc;
          if (half) dv.setUint16(at, DataUtils.toHalfFloat(Math.min(65504, Math.max(-65504, v || 0))), true);
          else dv.setFloat32(at, v, true);
        }
    let data: Uint8Array = raw;
    if (o.zip) {
      const t = new Uint8Array(raw.length);
      for (let i = 0, a = 0, b = (raw.length + 1) >> 1; i < raw.length; i++) t[i & 1 ? b++ : a++] = raw[i];
      for (let i = t.length - 1; i > 0; i--) t[i] = (t[i] - t[i - 1] + 128) & 255;
      const z = await zlib(t);
      if (z.length < raw.length) data = z; // readers treat a block that isn't smaller as uncompressed
    }
    blocks.push(data);
  }
  const head = H.length, table = blocks.length * 8;
  let size = head + table;
  for (const b of blocks) size += 8 + b.length;
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  out.set(H, 0);
  let at = head + table;
  blocks.forEach((b, k) => {
    dv.setBigUint64(head + k * 8, BigInt(at), true);
    dv.setInt32(at, k * lines, true), dv.setInt32(at + 4, b.length, true);
    out.set(b, at + 8);
    at += 8 + b.length;
  });
  return out;
}
