// UV algorithms (DOM-free): vertex welding into islands, seams, LSCM flattening, island packing, uv fuse, point splitting.
import type { Geometry } from '../core/geometry.ts';
import { groupMask } from '../core/groups.ts';

const DEG = Math.PI / 180;

/** Flat vertex -> point. */
export function vertexPoints(g: Geometry): Int32Array {
  const o = new Int32Array(g.numVertices);
  let i = 0;
  for (const p of g.prims) for (const v of p.pts) o[i++] = v;
  return o;
}
/** Undirected edge key for points a, b (exact while numPoints^2 < 2^53). */
export const edgeKey = (np: number) => (a: number, b: number) => (a < b ? a * np + b : b * np + a);

/** uv as 2 floats per vertex: vertex uv, else point uv, else zeros. */
export function readUV(g: Geometry): Float64Array {
  const out = new Float64Array(g.numVertices * 2), va = g.vertexAttribs.uv, pa = g.points.uv;
  const a = va && va.type !== 'string' ? va : pa && pa.type !== 'string' ? pa : null;
  if (!a) return out;
  const vp = a === va ? null : vertexPoints(g);
  for (let v = 0; v < out.length / 2; v++) {
    const e = (vp ? vp[v] : v) * a.size;
    out[v * 2] = +a.data[e];
    out[v * 2 + 1] = a.size > 1 ? +a.data[e + 1] : 0;
  }
  return out;
}

/** Writes vertex uv (size 3, as Houdini) from 2 floats per vertex; vertices outside `vmask` keep their current uv. */
export function writeUV(g: Geometry, uv: ArrayLike<number>, vmask?: ArrayLike<boolean>): void {
  const keep = vmask ? readUV(g) : null, a = g.addAttrib('vertex', 'uv', 3);
  for (let v = 0; v < g.numVertices; v++) {
    const s = !vmask || vmask[v] ? uv : keep!;
    a.data[v * 3] = s[v * 2];
    a.data[v * 3 + 1] = s[v * 2 + 1];
  }
}

/** Vertices of the prims in `primMask`. */
export function primVertexMask(g: Geometry, primMask: ArrayLike<boolean>): boolean[] {
  const m: boolean[] = [];
  g.prims.forEach((p, i) => p.pts.forEach(() => m.push(!!primMask[i])));
  return m;
}

// ------------------------------------------------------------------ welding / islands

export type Islands = {
  /** Welded vertex id per flat vertex (a "uv vertex"): the smallest flat vertex it was welded to. */
  root: Int32Array;
  /** Island per prim (-1 = not part of any island: open, packed or masked out). */
  island: Int32Array;
  count: number;
  vp: Int32Array;
  off: Int32Array;
};

const find = (u: Int32Array, x: number) => {
  while (u[x] !== x) x = u[x] = u[u[x]];
  return x;
};
const unite = (u: Int32Array, a: number, b: number) => {
  a = find(u, a), b = find(u, b);
  if (a !== b) u[Math.max(a, b)] = Math.min(a, b);
};

/**
 * Welds the vertices of closed polygons across shared edges where `join` holds. For an edge a-b, (ha, hb) are this
 * prim's vertices at a and b, (wa, wb) the neighbour's; `e` is the edge key. Welded prims form islands.
 */
export function weld(g: Geometry, join: (ha: number, hb: number, wa: number, wb: number, e: number) => boolean, use?: ArrayLike<boolean>): Islands {
  const off = g.vertexOffsets(), nv = off[g.prims.length], vp = vertexPoints(g), key = edgeKey(g.numPoints);
  const vr = Int32Array.from({ length: nv }, (_, i) => i), pr = Int32Array.from(g.prims, (_, i) => i), vprim = new Int32Array(nv);
  g.prims.forEach((_, i) => vprim.fill(i, off[i], off[i + 1]));
  const live = (i: number) => g.prims[i].closed && g.prims[i].pts.length >= 3 && !g.prims[i].packed && (!use || !!use[i]);
  const first = new Map<number, number>();
  for (let p = 0; p < g.prims.length; p++) {
    if (!live(p)) continue;
    const n = off[p + 1] - off[p];
    for (let k = 0; k < n; k++) {
      const h = off[p] + k, hb = off[p] + ((k + 1) % n), a = vp[h], b = vp[hb];
      if (a === b) continue;
      const e = key(a, b), o = first.get(e);
      if (o === undefined) { first.set(e, h); continue; }
      const q = vprim[o], on = off[q] + ((o - off[q] + 1) % (off[q + 1] - off[q]));
      const [wa, wb] = vp[o] === a ? [o, on] : [on, o];
      if (join(h, hb, wa, wb, e)) unite(vr, h, wa), unite(vr, hb, wb), unite(pr, p, q);
    }
  }
  for (let i = 0; i < nv; i++) vr[i] = find(vr, i);
  const island = new Int32Array(g.prims.length).fill(-1), ids = new Map<number, number>();
  for (let p = 0; p < g.prims.length; p++) {
    if (!live(p)) continue;
    const r = find(pr, p);
    let id = ids.get(r);
    if (id === undefined) ids.set(r, (id = ids.size));
    island[p] = id;
  }
  return { root: vr, island, count: ids.size, vp, off };
}

/** Islands of connected prims whose shared vertices agree in uv (within tol). */
export function uvIslands(g: Geometry, uv: ArrayLike<number>, tol = 1e-5, use?: ArrayLike<boolean>): Islands {
  const near = (a: number, b: number) => Math.abs(uv[a * 2] - uv[b * 2]) <= tol && Math.abs(uv[a * 2 + 1] - uv[b * 2 + 1]) <= tol;
  return weld(g, (ha, hb, wa, wb) => near(ha, wa) && near(hb, wb), use);
}

/** Prims of each island. */
export function islandPrims(w: Islands): number[][] {
  const out: number[][] = Array.from({ length: w.count }, () => []);
  w.island.forEach((id, p) => id >= 0 && out[id].push(p));
  return out;
}

// ------------------------------------------------------------------ seams

/** Seam edges from Houdini edge tokens ("p0-1-2" = edges 0-1 and 1-2) and vertex groups (vertex k of a prim marks its edge to vertex k+1). */
export function parseSeams(g: Geometry, pattern: string): Set<number> {
  const np = g.numPoints, key = edgeKey(np), out = new Set<number>(), off = g.vertexOffsets();
  for (const tok of String(pattern ?? '').trim().split(/\s+/).filter(Boolean)) {
    if (/^p\d+(-\d+)+$/.test(tok)) {
      const ids = tok.slice(1).split('-').map(Number);
      for (let i = 0; i + 1 < ids.length; i++) if (ids[i] < np && ids[i + 1] < np && ids[i] !== ids[i + 1]) out.add(key(ids[i], ids[i + 1]));
      continue;
    }
    const m = groupMask(g, 'vertex', tok);
    g.prims.forEach((p, pi) => p.pts.forEach((a, k) => m[off[pi] + k] && out.add(key(a, p.pts[(k + 1) % p.pts.length]))));
  }
  return out;
}

/** Vertex (half-edge) mask of the seam edges, for writing a seam group. */
export function seamVertexMask(g: Geometry, seams: Set<number>): boolean[] {
  const key = edgeKey(g.numPoints), m: boolean[] = [];
  for (const p of g.prims) p.pts.forEach((a, k) => m.push(p.closed && seams.has(key(a, p.pts[(k + 1) % p.pts.length]))));
  return m;
}

/**
 * Automatic seams: charts grow from seed prims over shared edges while prim normals stay within `angle` degrees of the
 * seed's normal (so every chart is a near-flat, disk-like patch); seams are the edges between charts.
 */
export function autoSeams(g: Geometry, angle: number, use?: ArrayLike<boolean>): Set<number> {
  const key = edgeKey(g.numPoints), c = Math.cos(Math.min(179, Math.max(1, angle)) * DEG), n = g.prims.length;
  const N = g.prims.map((_, i) => g.primNormal(i).normalize());
  const live = (i: number) => g.prims[i].closed && g.prims[i].pts.length >= 3 && !g.prims[i].packed && (!use || !!use[i]);
  const byEdge = new Map<number, number[]>();
  g.prims.forEach((p, i) => live(i) && p.pts.forEach((a, k) => { const e = key(a, p.pts[(k + 1) % p.pts.length]), l = byEdge.get(e); l ? l.push(i) : byEdge.set(e, [i]); }));
  const chart = new Int32Array(n).fill(-1);
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!live(s) || chart[s] >= 0) continue;
    const id = next++, stack = [s];
    chart[s] = id;
    while (stack.length) {
      const p = g.prims[stack.pop()!].pts;
      p.forEach((a, k) => {
        for (const q of byEdge.get(key(a, p[(k + 1) % p.length]))!)
          if (chart[q] < 0 && N[q].dot(N[s]) >= c) chart[q] = id, stack.push(q);
      });
    }
  }
  const out = new Set<number>();
  for (const [e, l] of byEdge) if (l.length > 2 || (l.length === 2 && chart[l[0]] !== chart[l[1]])) out.add(e);
  return out;
}

// ------------------------------------------------------------------ LSCM

/**
 * Least-squares conformal map (Lévy et al. 2002) of one island: `P` = 3 floats per vertex, `tris` = vertex triples
 * (each triangle's own winding defines its front). Pins the ends of a pseudo-diameter of the mesh (so a cut-open closed
 * shape is pinned at its far ends, not across the cut) and solves the rest with Jacobi-preconditioned conjugate gradient
 * on the normal equations. Returns 2 floats per vertex.
 */
// shortcut: Jacobi-PCG with two pins needs thousands of iterations on big islands (one 16k-triangle island takes seconds), add a sparse Cholesky or multigrid when single huge islands matter
export function lscm(P: ArrayLike<number>, tris: ArrayLike<number>): Float64Array {
  const n = P.length / 3, x = new Float64Array(n * 2);
  if (n < 3) return x;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) lo[k] = Math.min(lo[k], P[i * 3 + k]), hi[k] = Math.max(hi[k], P[i * 3 + k]);
  // pins: two breadth-first sweeps over triangle edges (path length along the BFS tree) find a pseudo-diameter
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let t = 0; t < tris.length; t += 3) for (let j = 0; j < 3; j++) { const a = tris[t + j], b = tris[t + ((j + 1) % 3)]; adj[a].push(b), adj[b].push(a); }
  const sweep = (s: number): [number, number] => {
    const d = new Float64Array(n).fill(-1), q = [s];
    let far = s;
    d[s] = 0;
    for (let h = 0; h < q.length; h++) {
      const a = q[h];
      if (d[a] > d[far]) far = a;
      for (const b of adj[a]) if (d[b] < 0) (d[b] = d[a] + Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2])), q.push(b);
    }
    return [far, d[far]];
  };
  const [pa] = sweep(tris.length ? tris[0] : 0), [pb, dist] = sweep(pa);
  if (pa === pb || !(dist > 0)) return x;

  // two rows per triangle (real and imaginary part of sum W_j U_j / sqrt(2A)), 6 nonzeros each
  const cols: number[] = [], vals: number[] = [], nrm = [0, 0, 0];
  for (let t = 0; t < tris.length; t += 3) {
    const [i0, i1, i2] = [tris[t], tris[t + 1], tris[t + 2]];
    const e1 = [0, 1, 2].map((k) => P[i1 * 3 + k] - P[i0 * 3 + k]), e2 = [0, 1, 2].map((k) => P[i2 * 3 + k] - P[i0 * 3 + k]);
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l1 = Math.hypot(e1[0], e1[1], e1[2]), d = Math.hypot(cr[0], cr[1], cr[2]); // d = twice the area
    if (l1 < 1e-12 || d < 1e-18) continue;
    for (let k = 0; k < 3; k++) nrm[k] += cr[k];
    const x1 = l1, x2 = (e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / l1, y2 = d / l1, s = 1 / Math.sqrt(d);
    const Wr = [x2 - x1, -x2, x1], Wi = [y2, -y2, 0], ids = [i0, i1, i2];
    for (let j = 0; j < 3; j++) cols.push(ids[j] * 2, ids[j] * 2 + 1), vals.push(Wr[j] * s, -Wi[j] * s);
    for (let j = 0; j < 3; j++) cols.push(ids[j] * 2, ids[j] * 2 + 1), vals.push(Wi[j] * s, Wr[j] * s);
  }
  const nr = cols.length / 6;

  // initial guess: projection on the island's mean plane, moved by the similarity that matches the pins
  let nl = Math.hypot(nrm[0], nrm[1], nrm[2]);
  if (nl < 1e-12) {
    // closed island: project along the thinnest bbox axis
    const k = [0, 1, 2].reduce((m, j) => (hi[j] - lo[j] < hi[m] - lo[m] ? j : m), 0);
    nrm.fill(0), (nrm[k] = 1), (nl = 1);
  }
  const nz = nrm.map((v) => v / nl), t1 = Math.abs(nz[0]) < 0.9 ? [0, nz[2], -nz[1]] : [-nz[2], 0, nz[0]], tl = Math.hypot(t1[0], t1[1], t1[2]);
  for (let k = 0; k < 3; k++) t1[k] /= tl;
  const t2 = [nz[1] * t1[2] - nz[2] * t1[1], nz[2] * t1[0] - nz[0] * t1[2], nz[0] * t1[1] - nz[1] * t1[0]];
  for (let i = 0; i < n; i++) {
    x[i * 2] = P[i * 3] * t1[0] + P[i * 3 + 1] * t1[1] + P[i * 3 + 2] * t1[2];
    x[i * 2 + 1] = P[i * 3] * t2[0] + P[i * 3 + 1] * t2[1] + P[i * 3 + 2] * t2[2];
  }
  const qr = x[pb * 2] - x[pa * 2], qi = x[pb * 2 + 1] - x[pa * 2 + 1], q2 = qr * qr + qi * qi;
  if (q2 > 1e-24) {
    // alpha = dist / (qb - qa) as complex numbers, then z' = alpha (z - qa)
    const ar = (dist * qr) / q2, ai = (-dist * qi) / q2, ox = x[pa * 2], oy = x[pa * 2 + 1];
    for (let i = 0; i < n; i++) {
      const zr = x[i * 2] - ox, zi = x[i * 2 + 1] - oy;
      x[i * 2] = ar * zr - ai * zi, x[i * 2 + 1] = ar * zi + ai * zr;
    }
  }
  x[pa * 2] = 0, x[pa * 2 + 1] = 0, x[pb * 2] = dist, x[pb * 2 + 1] = 0;

  // pinned columns move to the right-hand side and are zeroed, so the products below never touch them
  const C = Int32Array.from(cols), V = Float64Array.from(vals), fixed = new Uint8Array(n * 2);
  fixed[pa * 2] = fixed[pa * 2 + 1] = fixed[pb * 2] = fixed[pb * 2 + 1] = 1;
  const b = new Float64Array(nr), diag = new Float64Array(n * 2);
  for (let c = 0; c < C.length; c++) {
    if (fixed[C[c]]) b[(c / 6) | 0] -= V[c] * x[C[c]], (V[c] = 0);
    else diag[C[c]] += V[c] * V[c];
  }
  const tmp = new Float64Array(nr);
  const mulA = (v: Float64Array) => {
    for (let r = 0, c = 0; r < nr; r++, c += 6) tmp[r] = V[c] * v[C[c]] + V[c + 1] * v[C[c + 1]] + V[c + 2] * v[C[c + 2]] + V[c + 3] * v[C[c + 3]] + V[c + 4] * v[C[c + 4]] + V[c + 5] * v[C[c + 5]];
  };
  const mulAt = (y: Float64Array, out: Float64Array) => {
    out.fill(0);
    for (let c = 0; c < C.length; c++) out[C[c]] += V[c] * y[(c / 6) | 0];
  };
  const dot = (a: Float64Array, c: Float64Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * c[i]; return s; };
  const r = new Float64Array(n * 2), z = new Float64Array(n * 2), q = new Float64Array(n * 2);
  mulA(x);
  for (let i = 0; i < nr; i++) tmp[i] = b[i] - tmp[i];
  mulAt(tmp, r);
  const precond = () => { for (let i = 0; i < z.length; i++) z[i] = diag[i] > 0 ? r[i] / diag[i] : 0; };
  precond();
  const p = z.slice();
  let rz = dot(r, z);
  const r0 = Math.sqrt(dot(r, r)), bn = Math.sqrt(dot(b, b)) || 1;
  const tol2 = Math.max(1e-8 * r0, 1e-14 * bn) ** 2;
  for (let it = 0, max = Math.min(20000, Math.max(500, 20 * n)); it < max && dot(r, r) > tol2; it++) {
    mulA(p);
    mulAt(tmp, q);
    const pq = dot(p, q);
    if (!(pq > 0)) break;
    const alpha = rz / pq;
    for (let i = 0; i < x.length; i++) x[i] += alpha * p[i], r[i] -= alpha * q[i]; // p, q are 0 on pinned entries
    precond();
    const rzn = dot(r, z);
    for (let i = 0; i < p.length; i++) p[i] = z[i] + (rzn / rz) * p[i];
    rz = rzn;
  }
  return x;
}

// ------------------------------------------------------------------ flatten and pack

/** Signed uv area of a prim (shoelace over its vertices). */
function uvArea(uv: ArrayLike<number>, o: number, n: number): number {
  let a = 0;
  for (let k = 0; k < n; k++) {
    const i = o + k, j = o + ((k + 1) % n);
    a += uv[i * 2] * uv[j * 2 + 1] - uv[j * 2] * uv[i * 2 + 1];
  }
  return a / 2;
}

/**
 * Cuts `g` along `seams`, flattens every island with LSCM and packs the islands into 0–1.
 * Returns the uv (2 per vertex; vertices outside `use` keep their old uv), island count and islands without a boundary.
 */
export function flattenUV(g: Geometry, seams: Set<number>, use?: ArrayLike<boolean>, padding = 0.01): { uv: Float64Array; islands: number; closed: number } {
  const w = weld(g, (_a, _b, _c, _d, e) => !seams.has(e), use), uv = readUV(g), P = g.P, groups = islandPrims(w);
  let closed = 0;
  for (const prims of groups) {
    const local = new Map<number, number>(), pos: number[] = [], tris: number[] = [], edges = new Map<string, number>();
    const id = (v: number) => {
      const r = w.root[v];
      let i = local.get(r);
      if (i === undefined) local.set(r, (i = local.size)), pos.push(P[w.vp[r] * 3], P[w.vp[r] * 3 + 1], P[w.vp[r] * 3 + 2]);
      return i;
    };
    for (const p of prims) {
      const o = w.off[p], n = w.off[p + 1] - o, ids = Array.from({ length: n }, (_, k) => id(o + k));
      // shortcut: fan triangulation, fine for convex polygons; ear-clip if concave n-gons flatten badly
      for (let k = 1; k + 1 < n; k++) tris.push(ids[0], ids[k], ids[k + 1]);
      ids.forEach((a, k) => { const b = ids[(k + 1) % n], e = a < b ? a + ',' + b : b + ',' + a; edges.set(e, (edges.get(e) ?? 0) + 1); });
    }
    if (![...edges.values()].some((c) => c === 1)) closed++;
    const sol = lscm(pos, tris);
    for (const p of prims) for (let v = w.off[p]; v < w.off[p + 1]; v++) { const i = local.get(w.root[v])!; uv[v * 2] = sol[i * 2]; uv[v * 2 + 1] = sol[i * 2 + 1]; }
  }
  packIslands(g, uv, groups, { padding, rotate: true, scale3d: true });
  return { uv, islands: w.count, closed };
}

/** 2D convex hull (monotone chain) of points given as [x, y] pairs. */
function hull(pts: number[][]): number[][] {
  const s = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (s.length < 3) return s;
  const cr = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: number[][] = [], upper: number[][] = [];
  for (const p of s) { while (lower.length >= 2 && cr(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  for (let i = s.length - 1; i >= 0; i--) { const p = s[i]; while (upper.length >= 2 && cr(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

export type PackOptions = { padding: number; rotate: boolean; scale3d: boolean };

/**
 * Packs islands (lists of prims) into the 0–1 square in place: optional uniform scale by 3D area, rotation to the
 * minimal-area bounding box, then shelf packing of the boxes, scaled as a whole to fit inside the padding.
 */
// shortcut: shelf packing of bounding boxes (no nesting in concave islands), use a skyline/raster packer for tighter layouts
export function packIslands(g: Geometry, uv: Float64Array, islands: number[][], o: PackOptions): void {
  if (!islands.length) return;
  const off = g.vertexOffsets(), pad = Math.min(0.45, Math.max(0, o.padding));
  const items = islands.map((prims) => {
    const verts: number[] = [];
    for (const p of prims) for (let v = off[p]; v < off[p + 1]; v++) verts.push(v);
    if (o.scale3d) {
      let a2 = 0, a3 = 0;
      for (const p of prims) a2 += Math.abs(uvArea(uv, off[p], off[p + 1] - off[p])), a3 += g.primNormal(p).length() / 2;
      const s = a2 > 1e-20 ? Math.sqrt(a3 / a2) : 1;
      for (const v of verts) uv[v * 2] *= s, uv[v * 2 + 1] *= s;
    }
    const rot = (ang: number) => {
      const c = Math.cos(ang), s = Math.sin(ang);
      for (const v of verts) { const x = uv[v * 2], y = uv[v * 2 + 1]; uv[v * 2] = c * x - s * y, uv[v * 2 + 1] = s * x + c * y; }
    };
    if (o.rotate) {
      const hp = hull(verts.map((v) => [uv[v * 2], uv[v * 2 + 1]]));
      let best = 0, bestA = Infinity;
      hp.forEach((a, i) => {
        const b = hp[(i + 1) % hp.length], ang = -Math.atan2(b[1] - a[1], b[0] - a[0]), c = Math.cos(ang), s = Math.sin(ang);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const [x, y] of hp) { const rx = c * x - s * y, ry = s * x + c * y; x0 = Math.min(x0, rx), x1 = Math.max(x1, rx), y0 = Math.min(y0, ry), y1 = Math.max(y1, ry); }
        const area = (x1 - x0) * (y1 - y0) * (1 + 1e-9 * Math.abs(ang)); // prefer the smallest turn on ties
        if (area < bestA) bestA = area, best = (x1 - x0 < y1 - y0 ? ang + Math.PI / 2 : ang); // lay islands wide for shelves
      });
      rot(best);
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const v of verts) x0 = Math.min(x0, uv[v * 2]), x1 = Math.max(x1, uv[v * 2]), y0 = Math.min(y0, uv[v * 2 + 1]), y1 = Math.max(y1, uv[v * 2 + 1]);
    return { verts, x0, y0, w: x1 - x0, h: y1 - y0, x: 0, y: 0 };
  });
  const order = items.slice().sort((a, b) => b.h - a.h || b.w - a.w);
  const shelf = (W: number, gap: number, place: boolean) => {
    let x = 0, y = 0, rowH = 0, maxW = 0;
    for (const it of order) {
      if (x > 0 && x + it.w > W) y += rowH + gap, x = 0, rowH = 0;
      if (place) it.x = x, it.y = y;
      x += it.w + gap, rowH = Math.max(rowH, it.h), maxW = Math.max(maxW, x - gap);
    }
    return Math.max(maxW, y + rowH);
  };
  const best = (gap: number) => {
    const area = items.reduce((s, it) => s + (it.w + gap) * (it.h + gap), 0), maxw = items.reduce((m, it) => Math.max(m, it.w), 0);
    let bw = maxw, bs = Infinity;
    for (let f = 1; f <= 2.5; f += 0.05) {
      const W = Math.max(maxw, Math.sqrt(area) * f), side = shelf(W, gap, false);
      if (side < bs - 1e-12) bs = side, bw = W;
    }
    return { W: bw, side: bs };
  };
  // the gap is padding in final units; the final scale depends on the packed size, so pack twice
  const gap = (best(0).side * pad) / (1 - 2 * pad), fin = best(gap);
  const side = shelf(fin.W, gap, true) || 1, s = (1 - 2 * pad) / side;
  for (const it of items) for (const v of it.verts) uv[v * 2] = (uv[v * 2] - it.x0 + it.x) * s + pad, uv[v * 2 + 1] = (uv[v * 2 + 1] - it.y0 + it.y) * s + pad;
}

// ------------------------------------------------------------------ fuse / split

/** Per point, merges the uvs of its vertices (in `vmask`) that lie within `dist` of each other to their average. Returns the merged uv. */
export function fuseUV(g: Geometry, uv: Float64Array, dist: number, vmask?: ArrayLike<boolean>): Float64Array {
  const vp = vertexPoints(g), byPt: number[][] = Array.from({ length: g.numPoints }, () => []);
  vp.forEach((pt, v) => (!vmask || vmask[v]) && byPt[pt].push(v));
  const out = uv.slice(), d2 = dist * dist;
  for (const vs of byPt) {
    if (vs.length < 2) continue;
    const u = Int32Array.from(vs, (_, i) => i);
    for (let i = 0; i < vs.length; i++)
      for (let j = i + 1; j < vs.length; j++) {
        const dx = uv[vs[i] * 2] - uv[vs[j] * 2], dy = uv[vs[i] * 2 + 1] - uv[vs[j] * 2 + 1];
        if (dx * dx + dy * dy <= d2) unite(u, i, j);
      }
    const sum = new Map<number, number[]>();
    vs.forEach((v, i) => { const r = find(u, i), s = sum.get(r) ?? [0, 0, 0]; s[0] += uv[v * 2], s[1] += uv[v * 2 + 1], s[2]++; sum.set(r, s); });
    vs.forEach((v, i) => { const s = sum.get(find(u, i))!; out[v * 2] = s[0] / s[2], out[v * 2 + 1] = s[1] / s[2]; });
  }
  return out;
}

/**
 * Splits points whose vertices disagree on vertex attribute `name` (beyond `tol`), so each resulting point carries one
 * value; with `promote` the attribute becomes a point attribute. Returns a new geometry.
 */
export function splitPoints(src: Geometry, name: string, tol: number, promote: boolean): Geometry {
  const g = src.clone(), a = g.vertexAttribs[name];
  if (!a) return g;
  const vp = vertexPoints(g), n0 = g.numPoints, sz = a.size, str = a.type === 'string';
  const same = (v: number, w: number) => {
    for (let k = 0; k < sz; k++) {
      const x = a.data[v * sz + k], y = a.data[w * sz + k];
      if (str ? x !== y : Math.abs(x - y) > tol) return false;
    }
    return true;
  };
  const reps: number[][] = Array.from({ length: n0 }, () => []), pointOf: number[][] = Array.from({ length: n0 }, () => []);
  const newPt = new Int32Array(vp.length);
  vp.forEach((pt, v) => {
    let c = reps[pt].findIndex((w) => same(v, w));
    if (c < 0) {
      c = reps[pt].push(v) - 1;
      let np = pt;
      if (c > 0) {
        np = g.addPoint(g.P[pt * 3], g.P[pt * 3 + 1], g.P[pt * 3 + 2]);
        for (const [k, at] of Object.entries(g.points)) if (k !== 'P') for (let t = 0; t < at.size; t++) at.data[np * at.size + t] = at.data[pt * at.size + t];
      }
      pointOf[pt].push(np);
    }
    newPt[v] = pointOf[pt][c];
  });
  let v = 0;
  for (const p of g.prims) for (let k = 0; k < p.pts.length; k++) p.pts[k] = newPt[v++];
  if (promote) {
    const out = str ? g.addStringAttrib('point', name) : g.addAttrib('point', name, sz, [], a.type === 'int' ? 'int' : undefined);
    if (out.size !== sz || (out.type === 'string') !== str) throw new Error(`Point attribute "${name}" has a different type`);
    newPt.forEach((pt, w) => { for (let k = 0; k < sz; k++) out.data[pt * sz + k] = a.data[w * sz + k]; });
    delete g.vertexAttribs[name];
  }
  return g;
}
