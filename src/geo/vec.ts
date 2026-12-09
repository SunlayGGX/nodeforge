// Small vector helpers on [x,y,z] tuples, plus polygon-soup utilities shared by the modeling SOPs.
import { Geometry } from '../core/geometry.ts';
import { PointIndex } from '../core/spatial.ts';

export type V3 = [number, number, number];
export const v3 = (P: ArrayLike<number>, i: number): V3 => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const madd = (a: V3, b: V3, s: number): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const lerp = (a: V3, b: V3, t: number): V3 => madd(a, sub(b, a), t);
/** Unit vector, or [0,0,0] for (near) zero input. */
export function norm(a: V3): V3 {
  const l = len(a);
  return l > 1e-12 ? mul(a, 1 / l) : [0, 0, 0];
}
/** Rotates v around the unit axis k by angle a (Rodrigues). */
export function rotate(v: V3, k: V3, a: number): V3 {
  const c = Math.cos(a), s = Math.sin(a);
  return add(add(mul(v, c), mul(cross(k, v), s)), mul(k, dot(k, v) * (1 - c)));
}
/** Unit vector perpendicular to unit t, as close to `up` as possible. */
export function perp(t: V3, up: V3 = [0, 1, 0]): V3 {
  for (const u of [up, [1, 0, 0], [0, 0, 1]] as V3[]) {
    const n = madd(u, t, -dot(u, t));
    if (len(n) > 1e-3 * len(u)) return norm(n);
  }
  return [0, 1, 0];
}
/** Newell normal of a polygon (length = 2 x area). */
export function newell(v: V3[]): V3 {
  const n: V3 = [0, 0, 0];
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return n;
}
export function bboxDiag(P: ArrayLike<number>): number {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i++) lo[i % 3] = Math.min(lo[i % 3], P[i]), hi[i % 3] = Math.max(hi[i % 3], P[i]);
  return P.length ? Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) : 0;
}

/** Ear-clipping triangulation of a simple (possibly concave) polygon in its dominant plane. Returns index triples. */
export function triangulate(v: V3[]): number[][] {
  const n = v.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];
  const nn = newell(v), ax = Math.abs(nn[0]) > Math.abs(nn[1]) ? (Math.abs(nn[0]) > Math.abs(nn[2]) ? 0 : 2) : Math.abs(nn[1]) > Math.abs(nn[2]) ? 1 : 2;
  const u = (ax + 1) % 3, w = (ax + 2) % 3, s = Math.sign(nn[ax]) || 1;
  const cr = (a: number, b: number, c: number) => ((v[b][u] - v[a][u]) * (v[c][w] - v[a][w]) - (v[b][w] - v[a][w]) * (v[c][u] - v[a][u])) * s;
  const idx = Array.from({ length: n }, (_, i) => i), tris: number[][] = [];
  while (idx.length > 3) {
    let found = false;
    for (let k = 0; k < idx.length && !found; k++) {
      const a = idx[(k + idx.length - 1) % idx.length], b = idx[k], c = idx[(k + 1) % idx.length];
      if (cr(a, b, c) <= 0) continue;
      if (idx.some((j) => j !== a && j !== b && j !== c && cr(a, b, j) > 0 && cr(b, c, j) > 0 && cr(c, a, j) > 0)) continue;
      tris.push([a, b, c]);
      idx.splice(k, 1);
      found = true;
    }
    if (!found) break; // degenerate leftovers: fan them
  }
  for (let k = 1; k < idx.length - 1; k++) tris.push([idx[0], idx[k], idx[k + 1]]);
  return tris;
}

export type SoupPoly = { v: V3[]; src: number; tag?: number };

/**
 * Builds geometry from a polygon soup, merging points closer than eps.
 * Repeated vertices are removed and polygons left with < 3 vertices or ~zero area are dropped.
 * `src`/`tag` give the soup fields per output prim.
 */
export function soupToGeometry(polys: SoupPoly[], eps: number): { geo: Geometry; src: number[]; tag: number[] } {
  const geo = new Geometry(), src: number[] = [], tag: number[] = [];
  const cells = new Map<string, number[]>(), inv = 1 / Math.max(eps, 1e-12), P = geo.P;
  const near = (key: string, p: V3) => cells.get(key)?.find((i) => Math.abs(P[i * 3] - p[0]) <= eps && Math.abs(P[i * 3 + 1] - p[1]) <= eps && Math.abs(P[i * 3 + 2] - p[2]) <= eps);
  const id = (p: V3) => {
    const c = [Math.floor(p[0] * inv), Math.floor(p[1] * inv), Math.floor(p[2] * inv)], own = c.join();
    let i = near(own, p);
    for (let d = 0; d < 27 && i === undefined; d++) if (d !== 13) i = near(`${c[0] + (d % 3) - 1},${c[1] + (((d / 3) | 0) % 3) - 1},${c[2] + ((d / 9) | 0) - 1}`, p);
    if (i !== undefined) return i;
    i = geo.addPoint(p[0], p[1], p[2]);
    (cells.get(own) ?? cells.set(own, []).get(own)!).push(i);
    return i;
  };
  for (const poly of polys) {
    const pts: number[] = [];
    for (const p of poly.v) {
      const i = id(p);
      if (pts[pts.length - 1] !== i) pts.push(i);
    }
    while (pts.length > 1 && pts[0] === pts[pts.length - 1]) pts.pop();
    if (pts.length < 3 || new Set(pts).size < 3) continue;
    if (len(newell(pts.map((i) => v3(P, i)))) <= eps * eps) continue;
    geo.addPrim(pts);
    src.push(poly.src), tag.push(poly.tag ?? 0);
  }
  return { geo, src, tag };
}

/** Inserts points that lie on polygon edges into those edges, so neighbouring faces share edges exactly (removes T-junctions). */
export function fixTJunctions(g: Geometry, eps: number): void {
  const P = g.P, index = new PointIndex(P);
  for (const prim of g.prims) {
    const out: number[] = [], n = prim.pts.length;
    for (let k = 0; k < n; k++) {
      const a = prim.pts[k], b = prim.pts[(k + 1) % n], A = v3(P, a), d = sub(v3(P, b), A), L2 = dot(d, d);
      out.push(a);
      if (!L2 || (!prim.closed && k === n - 1)) continue;
      const m = madd(A, d, 0.5), hits: [number, number][] = [];
      for (const c of index.within(m[0], m[1], m[2], Math.sqrt(L2) / 2 + eps)) {
        if (c === a || c === b) continue;
        const C = v3(P, c), t = dot(sub(C, A), d) / L2;
        if (t > 0 && t < 1 && dist(C, madd(A, d, t)) <= eps) hits.push([t, c]);
      }
      hits.sort((x, y) => x[0] - y[0]);
      for (const h of hits) out.push(h[1]);
    }
    prim.pts = out;
  }
}

/** Clone of `src` with new prims; prim attributes (and prim groups) are copied from prim `from` (defaults when < 0). Unused points are dropped. */
export function withPrims(src: Geometry, prims: { pts: number[]; closed?: boolean; from: number }[]): Geometry {
  const g = src.clone();
  g.prims = prims.map((p) => ({ pts: p.pts, closed: p.closed ?? true }));
  for (const [k, a] of Object.entries(src.primAttribs)) {
    const data: any[] = [];
    for (const p of prims) for (let t = 0; t < a.size; t++) data.push(p.from >= 0 ? a.data[p.from * a.size + t] : a.type === 'string' ? '' : 0);
    g.primAttribs[k] = { ...a, data };
  }
  // a vertex keeps its value when its point is still in the source prim; new vertices get zero
  const vo = src.vertexOffsets();
  for (const [k, a] of Object.entries(src.vertexAttribs)) {
    const data: any[] = [];
    for (const p of prims) {
      const sp = p.from >= 0 ? src.prims[p.from].pts : [];
      for (const pt of p.pts) {
        const j = sp.indexOf(pt);
        for (let t = 0; t < a.size; t++) data.push(j >= 0 ? a.data[(vo[p.from] + j) * a.size + t] : a.type === 'string' ? '' : 0);
      }
    }
    g.vertexAttribs[k] = { ...a, data };
  }
  return g.keepPrims(g.prims.map(() => true));
}

/** Adds a point interpolating every point attribute between points a and b (ints, strings and groups snap to the nearer end). */
export function lerpPoint(g: Geometry, a: number, b: number, t: number): number {
  const i = g.numPoints;
  for (const [k, at] of Object.entries(g.points))
    for (let c = 0; c < at.size; c++) {
      const va = at.data[a * at.size + c], vb = at.data[b * at.size + c];
      at.data.push(at.type === 'string' || at.type === 'int' || k.startsWith('group:') ? (t < 0.5 ? va : vb) : va + (vb - va) * t);
    }
  return i;
}

/** Signed volume enclosed by the closed polygons (divergence theorem); positive for outward-facing shells. */
export function signedVolume(g: Geometry): number {
  let vol = 0;
  for (const p of g.prims) {
    if (!p.closed || p.pts.length < 3) continue;
    const a = v3(g.P, p.pts[0]);
    for (let k = 1; k < p.pts.length - 1; k++) vol += dot(a, cross(v3(g.P, p.pts[k]), v3(g.P, p.pts[k + 1]))) / 6;
  }
  return vol;
}
