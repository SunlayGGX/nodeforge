// Minimal PNG writer (RGBA, 8 or 16 bits per channel), DOM-free so data textures can be baked in Node and the browser.

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const be32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/**
 * PNG file bytes of a w×h RGBA image. `px` holds 4 channels per pixel, rows from the top, values 0..255 (depth 8)
 * or 0..65535 (depth 16); values are rounded and clamped.
 */
// shortcut: stored (uncompressed) deflate blocks, so files are about raw size; compress with CompressionStream when size matters
export function encodePNG(w: number, h: number, px: ArrayLike<number>, depth: 8 | 16 = 8): Uint8Array {
  const bytes = depth / 8, max = depth === 16 ? 65535 : 255, row = w * 4 * bytes + 1, raw = new Uint8Array(row * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w * 4; x++) {
      const v = Math.max(0, Math.min(max, Math.round(px[y * w * 4 + x] || 0))), o = y * row + 1 + x * bytes;
      if (bytes === 2) (raw[o] = v >> 8), (raw[o + 1] = v & 255);
      else raw[o] = v;
    }
  const nb = Math.max(1, Math.ceil(raw.length / 65535)), z = new Uint8Array(2 + raw.length + nb * 5 + 4);
  (z[0] = 0x78), (z[1] = 0x01);
  let o = 2;
  for (let k = 0; k < nb; k++) {
    const s = k * 65535, n = Math.min(65535, raw.length - s);
    z.set([k === nb - 1 ? 1 : 0, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255], o);
    z.set(raw.subarray(s, s + n), o + 5);
    o += 5 + n;
  }
  let a = 1, b = 0;
  for (let i = 0; i < raw.length; i++) (a = (a + raw[i]) % 65521), (b = (b + a) % 65521);
  z.set(be32(((b << 16) | a) >>> 0), o);
  const chunk = (type: string, data: Uint8Array) => {
    const c = new Uint8Array(12 + data.length), body = c.subarray(4, 8 + data.length);
    c.set(be32(data.length));
    body.set([...type].map((ch) => ch.charCodeAt(0)));
    body.set(data, 4);
    c.set(be32(crc(body)), 8 + data.length);
    return c;
  };
  const ihdr = new Uint8Array([...be32(w), ...be32(h), depth, 6, 0, 0, 0]);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}
