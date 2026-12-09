// Isotropic remeshing (Botsch & Kobbelt 2004): split long edges, collapse short ones, flip toward valence 6,
// tangential relaxation projected back onto the input surface. Boundary and feature edges are kept.
import type { Geometry } from '../core/geometry.ts';
import { PointIndex } from '../core/spatial.ts';
import { type V3, add, cross, dist, dot, len, lerpPoint, madd, mul, norm, sub, triangulate, v3 } from '../geo/vec.ts';
import { type NewPrim, ekey, kedge, rebuild } from './topo.ts';

const seg = (p: V3, a: V3, b: V3): V3 => { const d = sub(b, a), l = dot(d, d); return madd(a, d, l ? Math.min(1, Math.max(0, dot(sub(p, a), d) / l)) : 0); };
function closestOnTri(p: V3, a: V3, b: V3, c: V3): V3 {
  const n = cross(sub(b, a), sub(c, a)), nn = dot(n, n);
  if (nn > 0) {
    const q = madd(p, n, -dot(sub(p, a), n) / nn);
    if (dot(cross(sub(b, a), sub(q, a)), n) >= 0 && dot(cross(sub(c, b), sub(q, b)), n) >= 0 && dot(cross(sub(a, c), sub(q, c)), n) >= 0) return q;
  }
  return [seg(p, a, b), seg(p, b, c), seg(p, c, a)].reduce((m, q) => (dist(p, q) < dist(p, m) ? q : m));
}

/** Remeshes the closed polygons of `src` into triangles with edges near `target`; `keep` holds extra feature edge keys. */
export function remesh(src: Geometry, target: number, iterations: number, keep: Set<number>): Geometry {
  const g = src.clone(), T: number[] = [], from: number[] = [], rest: NewPrim[] = [];
  g.prims.forEach((pr, pi) => {
    if (!pr.closed || pr.pts.length < 3) return void rest.push({ ...pr, from: pi });
    for (const t of triangulate(pr.pts.map((i) => v3(g.P, i)))) T.push(pr.pts[t[0]], pr.pts[t[1]], pr.pts[t[2]]), from.push(pi);
  });
  // reference surface for projection: the input triangles, found through their centroids
  const ref = T.slice(), refP = g.P.slice(), refC: number[] = [];
  let refR = 0;
  for (let t = 0; t < ref.length; t += 3) {
    const c = mul(add(add(v3(refP, ref[t]), v3(refP, ref[t + 1])), v3(refP, ref[t + 2])), 1 / 3);
    refC.push(...c);
    for (let k = 0; k < 3; k++) refR = Math.max(refR, dist(c, v3(refP, ref[t + k])));
  }
  const refIdx = new PointIndex(refC, refR || undefined); // cells as big as the search slack keep queries to a few cells
  const project = (p: V3): V3 => {
    let best = p, bd = Infinity;
    const near = refIdx.nearest(p[0], p[1], p[2]);
    if (near < 0) return p;
    for (const t of refIdx.within(p[0], p[1], p[2], dist(p, v3(refC, near)) + refR)) {
      const q = closestOnTri(p, v3(refP, ref[t * 3]), v3(refP, ref[t * 3 + 1]), v3(refP, ref[t * 3 + 2])), d = dist(p, q);
      if (d < bd) (bd = d), (best = q);
    }
    return best;
  };

  const P = (i: number) => v3(g.P, i), feat = new Set(keep), hi = (4 / 3) * target, lo = (4 / 5) * target;
  const alive = (t: number) => T[t * 3] >= 0;
  const edges = () => {
    const m = new Map<number, number[]>();
    for (let t = 0; t < T.length / 3; t++) if (alive(t)) for (let k = 0; k < 3; k++) { const key = ekey(T[t * 3 + k], T[t * 3 + ((k + 1) % 3)]); m.get(key)?.push(t) ?? m.set(key, [t]); }
    return m;
  };
  const vertTris = () => {
    const vt: number[][] = Array.from({ length: g.numPoints }, () => []);
    for (let t = 0; t < T.length / 3; t++) if (alive(t)) for (let k = 0; k < 3; k++) vt[T[t * 3 + k]].push(t);
    return vt;
  };
  const locks = (E: Map<number, number[]>) => {
    const l = new Uint8Array(g.numPoints);
    for (const [k, ts] of E) if (ts.length !== 2 || feat.has(k)) for (const v of kedge(k)) l[v] = 1;
    return l;
  };
  /** Rotates triangle t so it reads (a, b, c) with a → b the given edge in its winding; returns [a, b, c]. */
  const oriented = (t: number, x: number, y: number): number[] => {
    const tr = [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]], k = tr.findIndex((v, i) => (v === x || v === y) && (tr[(i + 1) % 3] === x || tr[(i + 1) % 3] === y));
    return [tr[k], tr[(k + 1) % 3], tr[(k + 2) % 3]];
  };
  const triN = (a: V3, b: V3, c: V3) => cross(sub(b, a), sub(c, a));

  const split = () => {
    let changed = false;
    const E = edges(), touched = new Set<number>();
    for (const [k, ts] of E) {
      const [a, b] = kedge(k);
      if (ts.length > 2 || dist(P(a), P(b)) <= hi || ts.some((t) => touched.has(t))) continue;
      const m = lerpPoint(g, a, b, 0.5);
      for (const t of ts) {
        const [x, y, c] = oriented(t, a, b);
        T[t * 3] = x, T[t * 3 + 1] = m, T[t * 3 + 2] = c;
        T.push(m, y, c), from.push(from[t]);
        touched.add(t);
      }
      if (feat.delete(k)) feat.add(ekey(a, m)), feat.add(ekey(m, b));
      changed = true;
    }
    return changed;
  };

  // collapses run sequentially with per-point triangle lists kept current, so one sweep handles every short edge
  const collapse = () => {
    let changed = false;
    const E = edges(), VT = vertTris(), L = locks(E), has = (t: number, v: number) => T[t * 3] === v || T[t * 3 + 1] === v || T[t * 3 + 2] === v;
    const ring = (v: number) => new Set(VT[v].flatMap((t) => [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]]).filter((x) => x !== v));
    for (const k of E.keys()) {
      const [a, b] = kedge(k);
      if ((L[a] && L[b]) || !VT[a].length || !VT[b].length || dist(P(a), P(b)) >= lo) continue;
      const ts = VT[a].filter((t) => has(t, b));
      if (ts.length !== 2) continue;
      const [keepV, gone] = L[b] ? [b, a] : [a, b], to = L[a] || L[b] ? P(keepV) : mul(add(P(a), P(b)), 0.5);
      const ra = ring(a), rb = ring(b);
      if ([...ra].filter((x) => rb.has(x)).length !== 2) continue; // link condition keeps the mesh manifold
      let ok = true;
      for (const t of new Set([...VT[a], ...VT[b]])) {
        if (ts.includes(t)) continue;
        const tr = [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]], pos = tr.map((v) => (v === a || v === b ? to : P(v)));
        const n0 = triN(P(tr[0]), P(tr[1]), P(tr[2])), n1 = triN(pos[0], pos[1], pos[2]);
        if (dot(n0, n1) <= 0.1 * len(n0) * len(n1) || tr.some((v) => v !== a && v !== b && dist(to, P(v)) > hi)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const t of ts) T[t * 3] = T[t * 3 + 1] = T[t * 3 + 2] = -1;
      for (const t of VT[gone]) if (alive(t)) for (let c = 0; c < 3; c++) if (T[t * 3 + c] === gone) T[t * 3 + c] = keepV;
      for (const v of [...ra, ...rb, keepV]) VT[v] = VT[v].filter(alive);
      VT[keepV] = [...VT[keepV], ...VT[gone].filter(alive)];
      VT[gone] = [];
      g.P[keepV * 3] = to[0], g.P[keepV * 3 + 1] = to[1], g.P[keepV * 3 + 2] = to[2];
      changed = true;
    }
    return changed;
  };

  const flip = () => {
    const E = edges(), val = new Int32Array(g.numPoints), bnd = new Uint8Array(g.numPoints), touched = new Set<number>();
    for (const [key, ts] of E) for (const v of kedge(key)) val[v]++, (bnd[v] ||= +(ts.length === 1));
    const dev = (v: number, d: number) => Math.abs(val[v] + d - (bnd[v] ? 4 : 6));
    for (const [k, ts] of E) {
      if (ts.length !== 2 || feat.has(k) || ts.some((t) => touched.has(t))) continue;
      const [a, b] = kedge(k), [x, y, c] = oriented(ts[0], a, b), [y2, x2, d] = oriented(ts[1], a, b);
      if (y2 !== y || x2 !== x || c === d || E.has(ekey(c, d))) continue;
      if (dev(x, -1) + dev(y, -1) + dev(c, 1) + dev(d, 1) >= dev(x, 0) + dev(y, 0) + dev(c, 0) + dev(d, 0)) continue;
      const n0 = add(triN(P(x), P(y), P(c)), triN(P(y), P(x), P(d)));
      if (dot(triN(P(c), P(x), P(d)), n0) <= 0 || dot(triN(P(d), P(y), P(c)), n0) <= 0) continue;
      T.splice(ts[0] * 3, 3, c, x, d);
      T.splice(ts[1] * 3, 3, d, y, c);
      val[x]--, val[y]--, val[c]++, val[d]++;
      touched.add(ts[0]), touched.add(ts[1]);
      E.set(ekey(c, d), ts);
    }
  };

  const relax = () => {
    const E = edges(), L = locks(E), np = g.numPoints, sum = new Array<V3>(np).fill([0, 0, 0]), cnt = new Int32Array(np), N = new Array<V3>(np).fill([0, 0, 0]);
    for (const key of E.keys()) { const [a, b] = kedge(key); sum[a] = add(sum[a], P(b)), sum[b] = add(sum[b], P(a)), cnt[a]++, cnt[b]++; }
    for (let t = 0; t < T.length / 3; t++) if (alive(t)) { const n = triN(P(T[t * 3]), P(T[t * 3 + 1]), P(T[t * 3 + 2])); for (let k = 0; k < 3; k++) N[T[t * 3 + k]] = add(N[T[t * 3 + k]], n); }
    const moved: [number, V3][] = [];
    for (let v = 0; v < np; v++) {
      if (L[v] || !cnt[v]) continue;
      const p = P(v), n = norm(N[v]), d = sub(mul(sum[v], 1 / cnt[v]), p);
      moved.push([v, project(madd(p, madd(d, n, -dot(d, n)), 1))]);
    }
    for (const [v, q] of moved) g.P[v * 3] = q[0], g.P[v * 3 + 1] = q[1], g.P[v * 3 + 2] = q[2];
  };

  // shortcut: edge maps are rebuilt every pass (~0.2 s for 1k triangles); move to a half-edge mesh for interactive remeshing of large inputs
  for (let it = 0; it < iterations; it++) {
    for (let s = 0; s < 8 && split(); s++);
    for (let s = 0; s < 3 && collapse(); s++);
    flip();
    relax();
  }
  const out: NewPrim[] = [];
  for (let t = 0; t < T.length / 3; t++) if (alive(t)) out.push({ pts: [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]], from: from[t] });
  return rebuild(g, [...out, ...rest], src.numPoints);
}
