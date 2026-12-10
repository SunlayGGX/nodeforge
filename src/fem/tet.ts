// Tetrahedral meshes: Bowyer–Watson Delaunay, inside test, Tetrahedralize, barycentric embedding.
//
// Tet convention (shared by every FEM / muscle / deform node): a tetrahedron is an OPEN 4-point prim [a, b, c, d]
// with the int prim attribute `tet` = 1, ordered for positive volume: (b − a) · ((c − a) × (d − a)) > 0.
// Open prims are not drawn as (non-planar) faces and stay out of point normals and collision meshes. The boundary is
// ordinary polygons in the prim group `surface` that share the tets' points, so moving the points moves the surface.
import { Geometry } from '../core/geometry.ts';
import { rng } from '../core/expr.ts';
import { TriMesh, triangulate } from '../sim/trimesh.ts';

/** 6 × signed volume of points (a, b, c, d) of a flat xyz array. */
export function orient(P: ArrayLike<number>, a: number, b: number, c: number, d: number): number {
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const bx = P[b * 3] - ax, by = P[b * 3 + 1] - ay, bz = P[b * 3 + 2] - az;
  const cx = P[c * 3] - ax, cy = P[c * 3 + 1] - ay, cz = P[c * 3 + 2] - az;
  const dx = P[d * 3] - ax, dy = P[d * 3 + 1] - ay, dz = P[d * 3 + 2] - az;
  return bx * (cy * dz - cz * dy) + by * (cz * dx - cx * dz) + bz * (cx * dy - cy * dx);
}

/** Same as orient() with the first point given by coordinates. */
function orientQ(P: ArrayLike<number>, x: number, y: number, z: number, b: number, c: number, d: number): number {
  const bx = P[b * 3] - x, by = P[b * 3 + 1] - y, bz = P[b * 3 + 2] - z;
  const cx = P[c * 3] - x, cy = P[c * 3 + 1] - y, cz = P[c * 3 + 2] - z;
  const dx = P[d * 3] - x, dy = P[d * 3 + 1] - y, dz = P[d * 3 + 2] - z;
  return bx * (cy * dz - cz * dy) + by * (cz * dx - cx * dz) + bz * (cx * dy - cy * dx);
}

/** Circumcenter (out[0..2]) and squared circumradius (out[3], Infinity when flat) of tet (a, b, c, d). */
function circumsphere(X: ArrayLike<number>, a: number, b: number, c: number, d: number, out: Float64Array, o = 0) {
  const ax = X[a * 3], ay = X[a * 3 + 1], az = X[a * 3 + 2];
  const bx = X[b * 3] - ax, by = X[b * 3 + 1] - ay, bz = X[b * 3 + 2] - az;
  const cx = X[c * 3] - ax, cy = X[c * 3 + 1] - ay, cz = X[c * 3 + 2] - az;
  const dx = X[d * 3] - ax, dy = X[d * 3 + 1] - ay, dz = X[d * 3 + 2] - az;
  const b2 = bx * bx + by * by + bz * bz, c2 = cx * cx + cy * cy + cz * cz, d2 = dx * dx + dy * dy + dz * dz;
  const cdx = cy * dz - cz * dy, cdy = cz * dx - cx * dz, cdz = cx * dy - cy * dx;
  const dbx = dy * bz - dz * by, dby = dz * bx - dx * bz, dbz = dx * by - dy * bx;
  const bcx = by * cz - bz * cy, bcy = bz * cx - bx * cz, bcz = bx * cy - by * cx;
  const den = 2 * (bx * cdx + by * cdy + bz * cdz);
  if (Math.abs(den) < 1e-300) return void (out[o + 3] = Infinity);
  const ox = (b2 * cdx + c2 * dbx + d2 * bcx) / den, oy = (b2 * cdy + c2 * dby + d2 * bcy) / den, oz = (b2 * cdz + c2 * dbz + d2 * bcz) / den;
  out[o] = ax + ox, out[o + 1] = ay + oy, out[o + 2] = az + oz, out[o + 3] = ox * ox + oy * oy + oz * oz;
}

// 10-bit spread for Morton codes
const spread = (v: number) => {
  v = (v | (v << 16)) & 0x030000ff;
  v = (v | (v << 8)) & 0x0300f00f;
  v = (v | (v << 4)) & 0x030c30c3;
  return (v | (v << 2)) & 0x09249249;
};

/**
 * Delaunay tetrahedralization (Bowyer–Watson): points are inserted in Morton order, located by a visibility walk, and
 * each insertion re-triangulates the cavity of tets whose circumsphere holds the point (grown until star-shaped, so
 * near-degenerate input stays valid). Returns positively oriented tets, 4 point indices each.
 */
export function delaunay(P: ArrayLike<number>, seed = 1): Int32Array {
  const n = P.length / 3, X = new Float64Array((n + 4) * 3);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n * 3; i++) (lo[i % 3] = Math.min(lo[i % 3], P[i])), (hi[i % 3] = Math.max(hi[i % 3], P[i]));
  const ext = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1, r = rng(seed);
  // unit-scale copy with a tiny jitter: exactly cospherical input (box corners, grids) would make cavities ambiguous
  for (let i = 0; i < n * 3; i++) X[i] = (P[i] - (lo[i % 3] + hi[i % 3]) / 2) / ext + (r() - 0.5) * 1e-6;
  const M = 1e3; // super tetrahedron: x, y, z >= -M and x + y + z <= M
  X.set([-M, -M, -M, 3 * M, -M, -M, -M, 3 * M, -M, -M, -M, 3 * M], n * 3);

  let cap = 8 * n + 64, V = new Int32Array(cap * 4), NB = new Int32Array(cap * 4), S = new Float64Array(cap * 4), mark = new Int32Array(cap);
  let nt = 0, stamp = 0, last = 0;
  const free: number[] = [];
  const make = (a: number, b: number, c: number, d: number) => {
    const t = free.length ? free.pop()! : nt++;
    if (t >= cap) {
      cap *= 2;
      const grow = <A extends Int32Array | Float64Array>(src: A, k: number): A => { const g = new (src.constructor as any)(cap * k); g.set(src); return g; };
      (V = grow(V, 4)), (NB = grow(NB, 4)), (S = grow(S, 4)), (mark = grow(mark, 1));
    }
    V[t * 4] = a, V[t * 4 + 1] = b, V[t * 4 + 2] = c, V[t * 4 + 3] = d;
    NB.fill(-1, t * 4, t * 4 + 4);
    circumsphere(X, a, b, c, d, S, t * 4);
    return t;
  };
  const inSphere = (t: number, p: number) => {
    const o = t * 4, dx = X[p * 3] - S[o], dy = X[p * 3 + 1] - S[o + 1], dz = X[p * 3 + 2] - S[o + 2];
    return dx * dx + dy * dy + dz * dz < S[o + 3];
  };
  // orientation of tet t with its vertex k replaced by point p (> 0: p on the same side of face k as vertex k)
  const orientK = (t: number, k: number, p: number) => {
    const v = t * 4;
    return orient(X, k === 0 ? p : V[v], k === 1 ? p : V[v + 1], k === 2 ? p : V[v + 2], k === 3 ? p : V[v + 3]);
  };

  make(n, n + 1, n + 2, n + 3);
  const code = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const q = (a: number) => Math.min(1023, Math.max(0, Math.floor((X[i * 3 + a] + 0.5) * 1023)));
    code[i] = spread(q(0)) | (spread(q(1)) << 1) | (spread(q(2)) << 2);
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => code[a] - code[b]);
  const cavity: number[] = [], faces: number[] = [], buf: number[] = [], link = new Map<number, number>();
  for (const p of order) {
    let t = last;
    for (let step = 0; step < 100000; step++) {
      let next = -1;
      for (let j = 0; j < 4; j++) {
        const k = (j + step) & 3;
        if (orientK(t, k, p) < 0) { next = NB[t * 4 + k]; break; }
      }
      if (next < 0) break;
      t = next;
    }
    if (!inSphere(t, p)) {
      // the walk failed (degenerate cycle): scan for any tet whose sphere holds p
      t = -1;
      for (let s = 0; s < nt && t < 0; s++) if (V[s * 4] >= 0 && inSphere(s, p)) t = s;
      if (t < 0) continue;
    }
    let dup = false;
    for (let k = 0; k < 4; k++) {
      const v = V[t * 4 + k];
      if ((X[v * 3] - X[p * 3]) ** 2 + (X[v * 3 + 1] - X[p * 3 + 1]) ** 2 + (X[v * 3 + 2] - X[p * 3 + 2]) ** 2 < 1e-24) dup = true;
    }
    if (dup) continue;
    stamp++;
    cavity.length = 0;
    cavity.push(t), (mark[t] = stamp);
    for (let i = 0; i < cavity.length; i++)
      for (let k = 0; k < 4; k++) {
        const nb = NB[cavity[i] * 4 + k];
        if (nb < 0 || mark[nb] === stamp || mark[nb] === -stamp) continue;
        if (inSphere(nb, p)) cavity.push(nb), (mark[nb] = stamp);
        else mark[nb] = -stamp;
      }
    // star-shaped repair: a boundary face that p doesn't see pulls its outside tet into the cavity
    for (let grown = true; grown; ) {
      grown = false;
      faces.length = 0;
      for (let i = 0; i < cavity.length; i++)
        for (let k = 0; k < 4; k++) {
          const c = cavity[i], nb = NB[c * 4 + k];
          if (nb >= 0 && mark[nb] === stamp) continue;
          if (orientK(c, k, p) > 0 || nb < 0) faces.push(c, k);
          else cavity.push(nb), (mark[nb] = stamp), (grown = true);
        }
    }
    // new tet per boundary face = the cavity tet with the face's opposite vertex replaced by p (keeps orientation)
    buf.length = 0;
    for (let f = 0; f < faces.length; f += 2) {
      const c = faces[f], k = faces[f + 1];
      for (let j = 0; j < 4; j++) buf.push(j === k ? p : V[c * 4 + j]);
      buf.push(NB[c * 4 + k], k);
    }
    for (const c of cavity) (V[c * 4] = -1), free.push(c);
    link.clear();
    for (let o = 0; o < buf.length; o += 6) {
      const k = buf[o + 5], nb = buf[o + 4], t2 = make(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
      NB[t2 * 4 + k] = nb;
      if (nb >= 0)
        for (let s = 0; s < 4; s++) {
          const v = V[nb * 4 + s];
          if (v !== buf[o] && v !== buf[o + 1] && v !== buf[o + 2] && v !== buf[o + 3]) { NB[nb * 4 + s] = t2; break; }
        }
      // the 3 faces through p pair up between new tets: key them by their edge opposite p
      for (let j = 0; j < 4; j++) {
        if (j === k) continue;
        let u = -1, w = -1;
        for (let m = 0; m < 4; m++) if (m !== j && m !== k) u < 0 ? (u = V[t2 * 4 + m]) : (w = V[t2 * 4 + m]);
        const key = Math.min(u, w) * (n + 4) + Math.max(u, w), other = link.get(key);
        if (other === undefined) link.set(key, t2 * 4 + j);
        else (NB[t2 * 4 + j] = other >> 2), (NB[other] = t2), link.delete(key);
      }
      last = t2;
    }
  }
  const out: number[] = [];
  for (let t = 0; t < nt; t++) {
    const v = t * 4;
    if (V[v] >= 0 && V[v] < n && V[v + 1] < n && V[v + 2] < n && V[v + 3] < n) out.push(V[v], V[v + 1], V[v + 2], V[v + 3]);
  }
  return Int32Array.from(out);
}

/** Point-in-closed-mesh test: ray crossings along +X, +Y and +Z (majority vote) over 2D bins of the triangles. */
export function insideTester(P: ArrayLike<number>, tris: ArrayLike<number>): (x: number, y: number, z: number) => boolean {
  const nT = tris.length / 3, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < tris.length; t++) for (let a = 0; a < 3; a++) (lo[a] = Math.min(lo[a], P[tris[t] * 3 + a])), (hi[a] = Math.max(hi[a], P[tris[t] * 3 + a]));
  const res = Math.max(1, Math.ceil(Math.sqrt(nT / 2)));
  const rays = [0, 1, 2].map((a) => {
    const u = (a + 1) % 3, v = (a + 2) % 3, su = (hi[u] - lo[u]) / res || 1, sv = (hi[v] - lo[v]) / res || 1;
    const cu = (x: number) => Math.min(res - 1, Math.max(0, Math.floor((x - lo[u]) / su)));
    const cv = (x: number) => Math.min(res - 1, Math.max(0, Math.floor((x - lo[v]) / sv)));
    const span = (t: number, fn: (cell: number) => void) => {
      const A = tris[t * 3] * 3, B = tris[t * 3 + 1] * 3, C = tris[t * 3 + 2] * 3;
      const u1 = cu(Math.max(P[A + u], P[B + u], P[C + u])), v1 = cv(Math.max(P[A + v], P[B + v], P[C + v]));
      for (let i = cu(Math.min(P[A + u], P[B + u], P[C + u])); i <= u1; i++) for (let j = cv(Math.min(P[A + v], P[B + v], P[C + v])); j <= v1; j++) fn(j * res + i);
    };
    const start = new Int32Array(res * res + 1);
    for (let t = 0; t < nT; t++) span(t, (c) => start[c + 1]++);
    for (let c = 0; c < res * res; c++) start[c + 1] += start[c];
    const items = new Int32Array(start[res * res]), fill = start.slice(0, res * res);
    for (let t = 0; t < nT; t++) span(t, (c) => (items[fill[c]++] = t));
    // rays exactly along shared edges would count twice (grids, symmetric centroids): nudge them off by an odd amount
    const du = 1.2345678e-7 * (su * res + sv * res) * (a + 1), dv = 2.7182818e-7 * (su * res + sv * res) * (a + 1);
    return (q: number[]) => {
      const qu = q[u] + du, qv = q[v] + dv;
      if (qu < lo[u] || qu > hi[u] || qv < lo[v] || qv > hi[v]) return 0;
      const c = cv(qv) * res + cu(qu);
      let hits = 0;
      for (let s = start[c]; s < start[c + 1]; s++) {
        const t = items[s], A = tris[t * 3] * 3, B = tris[t * 3 + 1] * 3, C = tris[t * 3 + 2] * 3;
        const e0 = (P[B + u] - P[A + u]) * (qv - P[A + v]) - (P[B + v] - P[A + v]) * (qu - P[A + u]);
        const e1 = (P[C + u] - P[B + u]) * (qv - P[B + v]) - (P[C + v] - P[B + v]) * (qu - P[B + u]);
        const e2 = (P[A + u] - P[C + u]) * (qv - P[C + v]) - (P[A + v] - P[C + v]) * (qu - P[C + u]);
        const sum = e0 + e1 + e2;
        if (sum === 0 || !((e0 >= 0 && e1 >= 0 && e2 >= 0) || (e0 <= 0 && e1 <= 0 && e2 <= 0))) continue;
        if ((e1 * P[A + a] + e2 * P[B + a] + e0 * P[C + a]) / sum > q[a]) hits++;
      }
      return hits & 1;
    };
  });
  return (x, y, z) => {
    const q = [x, y, z];
    return rays[0](q) + rays[1](q) + rays[2](q) >= 2;
  };
}

/** Faces used by one tet only, wound outward (CCW seen from outside), 3 indices each. */
export function boundaryFaces(T: ArrayLike<number>): number[] {
  const count = new Map<string, number[]>();
  for (let t = 0; t < T.length; t += 4) {
    const [a, b, c, d] = [T[t], T[t + 1], T[t + 2], T[t + 3]];
    for (const f of [[b, c, d], [a, d, c], [a, b, d], [a, c, b]]) {
      const k = f.slice().sort((x, y) => x - y).join(',');
      const e = count.get(k);
      e ? (e[3] = 2) : count.set(k, [f[0], f[1], f[2], 1]);
    }
  }
  const out: number[] = [];
  for (const f of count.values()) if (f[3] === 1) out.push(f[0], f[1], f[2]);
  return out;
}

/** Prim indices of the tets of a geometry (prim attrib `tet` set, 4 points). */
export function tetPrims(g: Geometry): number[] {
  const a = g.primAttribs.tet, out: number[] = [];
  if (a) g.prims.forEach((p, i) => a.data[i] && p.pts.length === 4 && out.push(i));
  return out;
}

/** Tets as a flat point-index array (4 per tet), in tetPrims() order. */
export function tetsOf(g: Geometry, prims = tetPrims(g)): Int32Array {
  const T = new Int32Array(prims.length * 4);
  prims.forEach((pi, t) => T.set(g.prims[pi].pts, t * 4));
  return T;
}

/** The render surface of a solid: its non-tet prims, or the tet boundary as triangles when it has none. */
export function surfaceOf(g: Geometry): Geometry {
  const tp = tetPrims(g), out = g.clone();
  if (!tp.length) return out;
  const isTet = new Array<boolean>(g.prims.length).fill(false);
  for (const i of tp) isTet[i] = true;
  if (tp.length === g.prims.length) {
    const F = boundaryFaces(tetsOf(g, tp));
    out.keepPrimsOnly(isTet.map(() => false));
    for (let f = 0; f < F.length; f += 3) out.addPrim([F[f], F[f + 1], F[f + 2]]);
  }
  out.keepPrims(out.prims.map((_, i) => tp.length === g.prims.length || !isTet[i]));
  delete out.primAttribs.tet;
  return out;
}

/** Radius-edge ratio (circumradius / shortest edge): 0.61 for a regular tet, large for needles and caps. */
function radiusEdge(X: ArrayLike<number>, a: number, b: number, c: number, d: number, tmp: Float64Array): number {
  circumsphere(X, a, b, c, d, tmp);
  const v = [a, b, c, d];
  let m = Infinity;
  for (let i = 0; i < 4; i++)
    for (let j = i + 1; j < 4; j++) m = Math.min(m, (X[v[i] * 3] - X[v[j] * 3]) ** 2 + (X[v[i] * 3 + 1] - X[v[j] * 3 + 1]) ** 2 + (X[v[i] * 3 + 2] - X[v[j] * 3 + 2]) ** 2);
  return Math.sqrt(tmp[3] / m);
}

export type TetOpts = { spacing: number; interior: boolean; jitter: number; maxratio: number; seed: number };

/**
 * Tetrahedralizes a closed polygon surface: Delaunay of its points plus jittered interior samples, keeping tets whose
 * centroid is inside. Bad tets (radius-edge ratio above `maxratio`) are peeled from the outside only, so the filter
 * never opens holes inside the solid. Returns the input (prims in group `surface`, points in group `surface`) plus
 * the interior points (group `interior`) and the tets (see the convention at the top of this file).
 */
// shortcut: no Steiner points on the surface, so tets in concave regions may cross it slightly (TetEmbed-like); add constrained recovery if conforming boundaries matter.
export function tetrahedralize(src: Geometry, o: TetOpts): Geometry {
  const tris = triangulate(src);
  if (!tris.length) throw new Error('Input needs a closed polygon surface');
  const P = src.P, n0 = src.numPoints;
  let el = 0;
  for (let t = 0; t < tris.length; t += 3)
    for (let k = 0; k < 3; k++) {
      const a = tris[t + k] * 3, b = tris[t + ((k + 1) % 3)] * 3;
      el += Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
    }
  let h = o.spacing > 0 ? o.spacing : el / tris.length;
  const inside = insideTester(P, tris), mesh = new TriMesh(P, tris), bb = src.bbox();
  const lo = [bb.min.x, bb.min.y, bb.min.z], size = [bb.max.x - lo[0], bb.max.y - lo[1], bb.max.z - lo[2]];
  const samples: number[] = [];
  if (o.interior && h > 0) {
    while (size.reduce((m, s) => m * Math.max(1, Math.round(s / h)), 1) > 2e5) h *= 1.25;
    const r = rng(o.seed + 7), cnt = size.map((s) => Math.max(1, Math.round(s / h))), q = [0, 0, 0];
    for (let k = 0; k < cnt[2]; k++)
      for (let j = 0; j < cnt[1]; j++)
        for (let i = 0; i < cnt[0]; i++) {
          [i, j, k].forEach((c, a) => (q[a] = lo[a] + ((c + 0.5 + (r() - 0.5) * o.jitter) * size[a]) / cnt[a]));
          if (inside(q[0], q[1], q[2]) && mesh.closest(q[0], q[1], q[2], h * 0.5) < 0) samples.push(q[0], q[1], q[2]);
        }
  }
  // Delaunay sites: surface points (exact duplicates merged) then samples
  const site: number[] = [], siteOf = new Map<string, number>();
  for (const i of tris) {
    const k = `${P[i * 3]},${P[i * 3 + 1]},${P[i * 3 + 2]}`;
    if (!siteOf.has(k)) siteOf.set(k, site.push(i) - 1);
  }
  const ns = site.length, X = new Float64Array(ns * 3 + samples.length), pt = (s: number) => (s < ns ? site[s] : n0 + s - ns);
  site.forEach((i, s) => X.set([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]], s * 3));
  X.set(samples, ns * 3);
  const D = delaunay(X, o.seed + 1), tmp = new Float64Array(4), vtol = 1e-9 * h * h * h;
  const kept: number[] = [], ratio: number[] = [];
  for (let t = 0; t < D.length; t += 4) {
    let [a, b, c, d] = [D[t], D[t + 1], D[t + 2], D[t + 3]];
    const cx = (X[a * 3] + X[b * 3] + X[c * 3] + X[d * 3]) / 4, cy = (X[a * 3 + 1] + X[b * 3 + 1] + X[c * 3 + 1] + X[d * 3 + 1]) / 4, cz = (X[a * 3 + 2] + X[b * 3 + 2] + X[c * 3 + 2] + X[d * 3 + 2]) / 4;
    const v = orient(X, a, b, c, d);
    if (Math.abs(v) < vtol || !inside(cx, cy, cz)) continue;
    if (v < 0) [c, d] = [d, c];
    kept.push(a, b, c, d), ratio.push(radiusEdge(X, a, b, c, d, tmp));
  }
  // peel bad tets that touch the boundary, layer by layer
  const alive = new Uint8Array(ratio.length).fill(1), faceUse = new Map<string, number>();
  const facesOf = (t: number) => { const [a, b, c, d] = kept.slice(t * 4, t * 4 + 4); return [[b, c, d], [a, c, d], [a, b, d], [a, b, c]].map((f) => f.sort((x, y) => x - y).join(',')); };
  for (let t = 0; t < ratio.length; t++) for (const f of facesOf(t)) faceUse.set(f, (faceUse.get(f) ?? 0) + 1);
  for (let pass = 0, removed = 1; removed && pass < 50; pass++) {
    removed = 0;
    for (let t = 0; t < ratio.length; t++) {
      if (!alive[t] || ratio[t] <= o.maxratio) continue;
      const fs = facesOf(t);
      if (!fs.some((f) => faceUse.get(f) === 1)) continue;
      alive[t] = 0, removed++;
      for (const f of fs) faceUse.set(f, faceUse.get(f)! - 1);
    }
  }
  const g = src.clone();
  g.setGroup('prim', 'surface', new Array(g.prims.length).fill(true));
  for (let i = 0; i < samples.length; i += 3) g.addPoint(samples[i], samples[i + 1], samples[i + 2]);
  g.setGroup('point', 'surface', Array.from({ length: g.numPoints }, (_, i) => i < n0));
  g.setGroup('point', 'interior', Array.from({ length: g.numPoints }, (_, i) => i >= n0));
  const tet = g.addAttrib('prim', 'tet', 1, [0], 'int');
  for (let t = 0; t < ratio.length; t++) if (alive[t]) tet.data[g.addPrim([0, 1, 2, 3].map((k) => pt(kept[t * 4 + k])), false)] = 1;
  return g;
}

/**
 * Barycentric embedding of points Q in a tet mesh: for each point, the tet containing it, else the least-outside tet
 * nearby (weights then extrapolate linearly). Returns the tet index per point (-1 without tets) and 4 weights each.
 */
export function embed(P: ArrayLike<number>, T: ArrayLike<number>, Q: ArrayLike<number>): { tet: Int32Array; w: Float64Array } {
  const nT = T.length / 4, nq = Q.length / 3, tet = new Int32Array(nq).fill(-1), w = new Float64Array(nq * 4);
  if (!nT) return { tet, w };
  // uniform grid of tet bounding boxes over the mesh bounds (about one tet per cell)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < T.length; k++) for (let a = 0; a < 3; a++) (lo[a] = Math.min(lo[a], P[T[k] * 3 + a])), (hi[a] = Math.max(hi[a], P[T[k] * 3 + a]));
  const ext = [0, 1, 2].map((a) => Math.max(hi[a] - lo[a], 1e-9)), res = ext.map((e) => Math.max(1, Math.min(64, Math.round((e * Math.cbrt(nT)) / Math.max(...ext)))));
  const cell = (a: number, x: number) => Math.min(res[a] - 1, Math.max(0, Math.floor(((x - lo[a]) / ext[a]) * res[a])));
  const bins: number[][] = Array.from({ length: res[0] * res[1] * res[2] }, () => []);
  for (let t = 0; t < nT; t++) {
    const r0 = [0, 1, 2].map((a) => cell(a, Math.min(...[0, 1, 2, 3].map((k) => P[T[t * 4 + k] * 3 + a]))));
    const r1 = [0, 1, 2].map((a) => cell(a, Math.max(...[0, 1, 2, 3].map((k) => P[T[t * 4 + k] * 3 + a]))));
    for (let k = r0[2]; k <= r1[2]; k++) for (let j = r0[1]; j <= r1[1]; j++) for (let i = r0[0]; i <= r1[0]; i++) bins[(k * res[1] + j) * res[0] + i].push(t);
  }
  const bw = new Float64Array(4), stamp = new Int32Array(nT);
  const bary = (t: number, x: number, y: number, z: number) => {
    const a = T[t * 4], b = T[t * 4 + 1], c = T[t * 4 + 2], d = T[t * 4 + 3], v = orient(P, a, b, c, d) || 1e-300;
    bw[0] = orientQ(P, x, y, z, b, c, d) / v, bw[1] = orientQ(P, x, y, z, a, d, c) / v, bw[2] = orientQ(P, x, y, z, a, b, d) / v;
    bw[3] = 1 - bw[0] - bw[1] - bw[2];
    return Math.min(bw[0], bw[1], bw[2], bw[3]);
  };
  for (let q = 0; q < nq; q++) {
    const x = Q[q * 3], y = Q[q * 3 + 1], z = Q[q * 3 + 2], c = [cell(0, x), cell(1, y), cell(2, z)];
    let best = -1, bm = -Infinity;
    const test = (t: number) => {
      if (stamp[t] === q + 1) return;
      stamp[t] = q + 1;
      const m = bary(t, x, y, z);
      if (m > bm) (bm = m), (best = t), w.set(bw, q * 4);
    };
    // grow the search shell until a containing tet is found, or one ring past the first candidates
    const maxR = Math.max(...res);
    for (let r = 0, extra = -1; r <= maxR && bm < -1e-9; r++) {
      for (let k = c[2] - r; k <= c[2] + r; k++)
        for (let j = c[1] - r; j <= c[1] + r; j++)
          for (let i = c[0] - r; i <= c[0] + r; i++) {
            if (Math.max(Math.abs(i - c[0]), Math.abs(j - c[1]), Math.abs(k - c[2])) !== r) continue;
            if (i < 0 || j < 0 || k < 0 || i >= res[0] || j >= res[1] || k >= res[2]) continue;
            for (const t of bins[(k * res[1] + j) * res[0] + i]) test(t);
          }
      if (best >= 0 && extra < 0) extra = r + 1;
      if (extra >= 0 && r >= extra) break;
    }
    tet[q] = best;
  }
  return { tet, w };
}

/** Positions of embedded points from the (deformed) tet mesh points X. */
export function embedded(X: ArrayLike<number>, T: ArrayLike<number>, e: { tet: Int32Array; w: Float64Array }, out: number[], at = (q: number) => q) {
  for (let q = 0; q < e.tet.length; q++) {
    const t = e.tet[q], o = at(q) * 3;
    if (t < 0) continue;
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += e.w[q * 4 + k] * X[T[t * 4 + k] * 3 + c];
      out[o + c] = s;
    }
  }
}
