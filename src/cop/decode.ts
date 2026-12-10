// Embedded image files (data URLs). OpenEXR and Radiance HDR decode here with three's loaders (works under Node too);
// PNG / JPEG / WebP need the browser's decoder (imageHooks.decode in src/nodes/cop.ts, set by the UI).
import { FloatType } from 'three';
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import type { Image } from './image.ts';

export function dataURLBytes(url: string): Uint8Array {
  const i = url.indexOf(','), body = url.slice(i + 1);
  if (!url.slice(0, i).endsWith(';base64')) return new TextEncoder().encode(decodeURIComponent(body));
  const s = atob(body), b = new Uint8Array(s.length);
  for (let k = 0; k < s.length; k++) b[k] = s.charCodeAt(k);
  return b;
}

const isEXR = (b: Uint8Array) => b[0] === 0x76 && b[1] === 0x2f && b[2] === 0x31 && b[3] === 0x01;
const isHDR = (b: Uint8Array) => b[0] === 0x23 && b[1] === 0x3f; // '#?' starts a Radiance header

/** decodeFloatImage for a base64 data URL. The header is sniffed first, so PNG/JPEG data is not decoded here (null). */
export function decodeFloatURL(url: string): Image | null {
  const i = url.indexOf(',');
  if (!url.startsWith('data:') || !url.slice(0, i).endsWith(';base64')) return null;
  const head = dataURLBytes(url.slice(0, i + 9)); // 8 base64 chars = the first 6 bytes
  return isEXR(head) || isHDR(head) ? decodeFloatImage(dataURLBytes(url)) : null;
}

/** Decodes EXR or HDR bytes to a linear, premultiplied image with row 0 on top; null for other formats. */
export function decodeFloatImage(bytes: Uint8Array): Image | null {
  const exr = isEXR(bytes);
  if (!exr && !isHDR(bytes)) return null;
  const buf = bytes.slice().buffer, t = exr ? new EXRLoader().setDataType(FloatType).parse(buf) : new HDRLoader().setDataType(FloatType).parse(buf);
  const w = t.width ?? 0, h = t.height ?? 0, src = t.data as Float32Array;
  if (!w || !h || !(src instanceof Float32Array) || src.length < w * h * 4) throw new Error('unsupported EXR/HDR layout');
  if (!exr) return { width: w, height: h, data: src.slice(0, w * h * 4) };
  const data = new Float32Array(w * h * 4); // the EXR loader writes rows bottom-up
  for (let y = 0; y < h; y++) data.set(src.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  return { width: w, height: h, data };
}
