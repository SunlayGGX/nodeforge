// Helpers shared by the geometry interchange formats (src/io/*).
import { Geometry } from '../core/geometry.ts';

/** Bytes as a Latin-1 string (magic numbers, ASCII headers); chunked so large inputs don't overflow the call stack. */
export function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
export const head = (b: Uint8Array, n: number): string => latin1(b.subarray(0, n));
export const utf8 = (b: Uint8Array): string => new TextDecoder().decode(b);
export const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** First non-blank character (after a UTF-8 BOM), so text sniffers don't decode the whole file. */
export function firstChar(b: Uint8Array): string {
  for (let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0; i < b.length; i++) if (b[i] > 32) return String.fromCharCode(b[i]);
  return '';
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
}

/** Adds one point per distinct position (triangle soups: STL, FBX) and returns the point of every input vertex. */
export function weld(g: Geometry, P: ArrayLike<number>): number[] {
  const seen = new Map<string, number>(), out: number[] = [];
  for (let i = 0; i + 2 < P.length; i += 3) {
    const k = `${P[i]},${P[i + 1]},${P[i + 2]}`;
    let p = seen.get(k);
    if (p === undefined) seen.set(k, (p = g.addPoint(P[i], P[i + 1], P[i + 2])));
    out.push(p);
  }
  return out;
}

/**
 * Per-point values of a point attribute, or of a vertex attribute when the point one is missing (formats without
 * vertex data: PLY). shortcut: a point shared by vertices with different values keeps the last one; split points first.
 */
export function perPoint(g: Geometry, name: string): { size: number; at: (pt: number, k: number) => number } | null {
  const pa = g.points[name], va = g.vertexAttribs[name];
  if (pa && pa.type !== 'string') return { size: pa.size, at: (pt, k) => pa.data[pt * pa.size + k] };
  if (!va || va.type === 'string') return null;
  const vals = new Array<number>(g.numPoints * va.size).fill(0);
  let v = 0;
  for (const p of g.prims)
    for (const pt of p.pts) {
      for (let k = 0; k < va.size; k++) vals[pt * va.size + k] = va.data[v * va.size + k];
      v++;
    }
  return { size: va.size, at: (pt, k) => vals[pt * va.size + k] };
}
