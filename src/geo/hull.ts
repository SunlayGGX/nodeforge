// 3D convex hull (incremental, horizon based) and coplanar-face merging.
import { type V3, bboxDiag, cross, dist, dot, norm, sub } from './vec.ts';

/** Outward CCW hull triangles (point index triples), or null when the points are coplanar / fewer than 4. */
export function convexHull(pts: V3[]): number[][] | null {
  const n = pts.length;
  if (n < 4) return null;
  const eps = 1e-10 * Math.max(1e-12, bboxDiag(pts.flat()));
  // initial tetrahedron from extreme points
  let i0 = 0;
  for (let i = 1; i < n; i++) if (pts[i][0] < pts[i0][0]) i0 = i;
  const far = (f: (i: number) => number) => { let best = -1, bd = -1; for (let i = 0; i < n; i++) { const d = f(i); if (d > bd) bd = d, best = i; } return [best, bd]; };
  const [i1] = far((i) => dist(pts[i], pts[i0]));
  const e = norm(sub(pts[i1], pts[i0]));
  const [i2, d2] = far((i) => { const v = sub(pts[i], pts[i0]); return Math.hypot(...cross(v, e)); });
  if (d2 <= eps * 10) return null;
  const pn = norm(cross(sub(pts[i1], pts[i0]), sub(pts[i2], pts[i0])));
  const [i3, d3] = far((i) => Math.abs(dot(pn, sub(pts[i], pts[i0]))));
  if (d3 <= eps * 10) return null;

  type Face = { a: number; b: number; c: number; n: V3; d: number; dead?: boolean };
  let faces: Face[] = [];
  const mk = (a: number, b: number, c: number) => {
    const fn = norm(cross(sub(pts[b], pts[a]), sub(pts[c], pts[a])));
    faces.push({ a, b, c, n: fn, d: dot(fn, pts[a]) });
  };
  const [b0, b1, b2] = dot(pn, sub(pts[i3], pts[i0])) > 0 ? [i0, i2, i1] : [i0, i1, i2];
  mk(b0, b1, b2); mk(b1, b0, i3); mk(b2, b1, i3); mk(b0, b2, i3);
  const done = new Set([i0, i1, i2, i3]);
  for (let p = 0; p < n; p++) {
    if (done.has(p)) continue;
    const vis = faces.filter((f) => dot(f.n, pts[p]) - f.d > eps);
    if (!vis.length) continue;
    const edges = new Set<string>();
    for (const f of vis) { f.dead = true; edges.add(f.a + ',' + f.b).add(f.b + ',' + f.c).add(f.c + ',' + f.a); }
    faces = faces.filter((f) => !f.dead);
    for (const f of vis)
      for (const [a, b] of [[f.a, f.b], [f.b, f.c], [f.c, f.a]]) if (!edges.has(b + ',' + a)) mk(a, b, p);
  }
  return faces.map((f) => [f.a, f.b, f.c]);
}

/** Merges edge-adjacent triangles with (nearly) equal normals into polygons. Groups that don't form one loop stay triangles. */
export function mergeCoplanar(pts: V3[], tris: number[][], tol = 1e-6): number[][] {
  const nrm = tris.map(([a, b, c]) => norm(cross(sub(pts[b], pts[a]), sub(pts[c], pts[a]))));
  const owner = new Map<string, number>();
  tris.forEach((t, i) => t.forEach((a, k) => owner.set(a + ',' + t[(k + 1) % 3], i)));
  const parent = tris.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  tris.forEach((t, i) => t.forEach((a, k) => {
    const j = owner.get(t[(k + 1) % 3] + ',' + a);
    if (j !== undefined && dot(nrm[i], nrm[j]) > 1 - tol) parent[find(i)] = find(j);
  }));
  const groups = new Map<number, number[]>();
  tris.forEach((_, i) => (groups.get(find(i)) ?? groups.set(find(i), []).get(find(i))!).push(i));
  const out: number[][] = [];
  for (const g of groups.values()) {
    if (g.length === 1) { out.push(tris[g[0]]); continue; }
    const inGroup = new Set(g), next = new Map<number, number>();
    let ok = true;
    for (const i of g)
      tris[i].forEach((a, k) => {
        const b = tris[i][(k + 1) % 3], j = owner.get(b + ',' + a);
        if (j !== undefined && inGroup.has(j)) return;
        if (next.has(a)) ok = false;
        next.set(a, b);
      });
    const start = next.keys().next().value!, loop = [start];
    for (let c = next.get(start)!; ok && c !== start; c = next.get(c)!) {
      if (c === undefined || loop.length > next.size) ok = false;
      else loop.push(c);
    }
    if (ok && loop.length === next.size) out.push(loop);
    else for (const i of g) out.push(tris[i]);
  }
  return out;
}
