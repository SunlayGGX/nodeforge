// STL (stereolithography triangle soup): ASCII and binary read and write. Corners with the same position are welded
// into shared points on read; polygons are fan-triangulated on write.
import { Geometry } from '../core/geometry.ts';
import { head, latin1, view, weld } from './util.ts';

/** Binary STL has no magic number: an 80-byte header, a triangle count, and exactly 50 bytes per triangle. */
export const isBinarySTL = (b: Uint8Array): boolean => b.length >= 84 && 84 + 50 * view(b).getUint32(80, true) === b.length;
export const isAsciiSTL = (b: Uint8Array): boolean => /^\s*solid\b/.test(head(b, 64)) && /\b(facet|endsolid)\b/.test(head(b, 4096));

export function readSTL(bytes: Uint8Array): Geometry {
  const g = new Geometry(), P: number[] = [], sizes: number[] = [];
  if (isBinarySTL(bytes)) {
    const dv = view(bytes), n = dv.getUint32(80, true);
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 9; k++) P.push(dv.getFloat32(84 + t * 50 + 12 + k * 4, true));
      sizes.push(3);
    }
  } else {
    for (const loop of latin1(bytes).matchAll(/outer\s+loop([\s\S]*?)endloop/g)) {
      const vs = [...loop[1].matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)];
      for (const v of vs) P.push(+v[1], +v[2], +v[3]);
      sizes.push(vs.length);
    }
    if (P.some((v) => !Number.isFinite(v))) throw new Error('STL: bad vertex coordinates');
  }
  const pts = weld(g, P);
  let o = 0;
  for (const n of sizes) {
    if (n >= 3) g.addPrim(pts.slice(o, o + n));
    o += n;
  }
  return g;
}

/** STL text (ASCII) or bytes (binary); open polylines and packed prims (after unpacking) contribute nothing. */
export function writeSTL(geo: Geometry, binary = true): string | Uint8Array {
  const g = geo.unpack(), P = g.P, tri: number[] = [];
  for (const { pts, closed } of g.prims) if (closed && pts.length >= 3) for (let k = 1; k + 1 < pts.length; k++) tri.push(pts[0], pts[k], pts[k + 1]);
  const n = tri.length / 3, normal = (t: number) => {
    const [a, b, c] = [tri[t * 3] * 3, tri[t * 3 + 1] * 3, tri[t * 3 + 2] * 3];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
    return [x / l, y / l, z / l];
  };
  if (!binary) {
    const out = ['solid nodeforge'];
    for (let t = 0; t < n; t++) {
      out.push(` facet normal ${normal(t).join(' ')}`, '  outer loop');
      for (let k = 0; k < 3; k++) out.push(`   vertex ${P[tri[t * 3 + k] * 3]} ${P[tri[t * 3 + k] * 3 + 1]} ${P[tri[t * 3 + k] * 3 + 2]}`);
      out.push('  endloop', ' endfacet');
    }
    return out.join('\n') + '\nendsolid nodeforge\n';
  }
  const out = new Uint8Array(84 + 50 * n), dv = view(out);
  out.set(new TextEncoder().encode('Nodeforge binary STL')); // must not start with "solid"
  dv.setUint32(80, n, true);
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50, v = [...normal(t), ...[0, 1, 2].flatMap((k) => P.slice(tri[t * 3 + k] * 3, tri[t * 3 + k] * 3 + 3))];
    v.forEach((x, k) => dv.setFloat32(o + k * 4, x, true));
  }
  return out;
}
