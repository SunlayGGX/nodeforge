// Polygon modeling operations: edge loops, edge divide, dissolve, bridge, hole fill, path joining, mesh repair and cusped normals.
import type { Geometry } from '../core/geometry.ts';
import { type V3, add, cross, dist, dot, len, lerp, lerpPoint, mul, newell, norm, sub, v3 } from '../geo/vec.ts';
import { EK, type NewPrim, edgePrims, ekey, halfEdges, kedge, rebuild } from './topo.ts';

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/** Point id lists per prim with `cuts` (edge key → new points ordered from the lower point index) inserted into the edges they lie on. */
function withCuts(g: Geometry, cuts: Map<number, number[]>): number[][] {
  return g.prims.map((pr) => {
    const out: number[] = [], n = pr.pts.length;
    for (let k = 0; k < n; k++) {
      const a = pr.pts[k], b = pr.pts[(k + 1) % n], c = cuts.get(ekey(a, b));
      out.push(a);
      if (c && (pr.closed || k < n - 1)) out.push(...(a < b ? c : [...c].reverse()));
    }
    return out;
  });
}

/** Splits a polygon (point list) along the chord u–v; both halves keep the winding. */
function splitAt(pts: number[], u: number, v: number): number[][] | null {
  const i = pts.indexOf(u), j = pts.indexOf(v);
  if (i < 0 || j < 0 || Math.abs(i - j) < 2 || Math.abs(i - j) > pts.length - 2) return null;
  const [a, b] = i < j ? [i, j] : [j, i];
  return [pts.slice(a, b + 1), [...pts.slice(b), ...pts.slice(0, a + 1)]];
}

/** Adds points along edge a→b at parameters ts (attributes interpolated); returns them ordered from the lower point index. */
function cutPoints(g: Geometry, a: number, b: number, ts: number[]): number[] {
  const ids = ts.map((t) => lerpPoint(g, a, b, t));
  return a < b ? ids : ids.reverse();
}

/**
 * Edge loops (PolySplit): from each start edge, walks across quads in both directions through opposite edges and cuts every
 * crossed edge at the parameters ts (measured from the start edge's first point side). The walk stops at non-quads and
 * boundaries; those faces just get the new points on their edges.
 */
export function edgeLoop(src: Geometry, starts: number[], ts: number[]): { geo: Geometry; faces: number } {
  const g = src.clone(), ep = edgePrims(g, true), cuts = new Map<number, number[]>(), chords = new Map<number, [number, number][]>();
  const rung = (a: number, b: number) => {
    const k = ekey(a, b);
    if (!cuts.has(k)) cuts.set(k, cutPoints(g, a, b, ts));
    const c = cuts.get(k)!;
    return a < b ? c : [...c].reverse();
  };
  for (const s of starts) {
    const [a0, b0] = kedge(s);
    rung(a0, b0);
    for (const q0 of ep.get(s) ?? []) {
      let a = a0, b = b0, q: number | undefined = q0;
      while (q !== undefined && !chords.has(q) && g.prims[q].pts.length === 4) {
        const P: number[] = g.prims[q].pts, k = P.findIndex((v, i) => (v === a && P[(i + 1) % 4] === b) || (v === b && P[(i + 1) % 4] === a));
        if (k < 0) break;
        const fw = P[k] === a, na = P[(k + (fw ? 3 : 2)) % 4], nb = P[(k + (fw ? 2 : 3)) % 4], A = rung(a, b), B = rung(na, nb);
        chords.set(q, A.map((x, i) => [x, B[i]]));
        const cur: number = q;
        q = ep.get(ekey(na, nb))?.find((o) => o !== cur);
        (a = na), (b = nb);
      }
    }
  }
  const np = withCuts(g, cuts), out: NewPrim[] = [];
  g.prims.forEach((pr, pi) => {
    const pieces = [np[pi]];
    for (const [u, v] of chords.get(pi) ?? []) {
      const i = pieces.findIndex((p) => p.includes(u) && p.includes(v)), s = i >= 0 ? splitAt(pieces[i], u, v) : null;
      if (s) pieces.splice(i, 1, ...s);
    }
    for (const p of pieces) out.push({ pts: p, closed: pr.closed, from: pi, packed: pr.packed });
  });
  return { geo: rebuild(g, out, src.numPoints), faces: chords.size };
}

/** Divides edges into `n` equal segments; every prim using such an edge gets the new points. */
export function edgeDivide(src: Geometry, keys: Iterable<number>, n: number): Geometry {
  const g = src.clone(), cuts = new Map<number, number[]>();
  for (const k of keys) { const [a, b] = kedge(k); cuts.set(k, cutPoints(g, a, b, range(n - 1).map((i) => (i + 1) / n))); }
  const np = withCuts(g, cuts);
  return rebuild(g, g.prims.map((pr, pi) => ({ ...pr, pts: np[pi], from: pi })), src.numPoints);
}

/** Boundary of a set of faces with the dissolved shared edges removed, as one loop, or null (holes, pinches, bad winding). */
function mergeFaces(g: Geometry, faces: number[], keys: Set<number>): number[] | null {
  const he = new Set<number>(), next = new Map<number, number>();
  for (const f of faces) g.prims[f].pts.forEach((a, k, P) => he.add(a * EK + P[(k + 1) % P.length]));
  for (const d of he) {
    const a = Math.floor(d / EK), b = d % EK;
    if (keys.has(ekey(a, b)) && he.has(b * EK + a)) continue;
    if (next.has(a)) return null;
    next.set(a, b);
  }
  const start = next.keys().next().value, loop: number[] = [];
  if (start === undefined) return null;
  let v: number | undefined = start;
  do loop.push(v!), (v = next.get(v!));
  while (v !== undefined && v !== start && loop.length <= next.size);
  return v === start && loop.length === next.size && loop.length >= 3 ? loop : null;
}

/**
 * Dissolves edges: faces on both sides of each edge merge into one polygon. With `inline`, points left with two
 * collinear edges are removed too. Returns the merge count and the number of face sets that could not merge.
 */
export function dissolve(src: Geometry, keys: Set<number>, inline: boolean): { geo: Geometry; merged: number; failed: number } {
  const g = src, n = g.prims.length, parent = range(n), ep = edgePrims(g, true);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const k of keys) { const f = ep.get(k); if (f?.length === 2) parent[find(f[0])] = find(f[1]); }
  const comps = new Map<number, number[]>();
  for (let i = 0; i < n; i++) if (g.prims[i].closed) comps.get(find(i))?.push(i) ?? comps.set(find(i), [i]);
  const out: NewPrim[] = [], done = new Set<number>();
  let merged = 0, failed = 0;
  g.prims.forEach((pr, pi) => {
    const comp = pr.closed ? comps.get(find(pi))! : [pi];
    if (comp.length === 1) return void out.push({ ...pr, from: pi });
    if (done.has(comp[0])) return;
    done.add(comp[0]);
    const loop = mergeFaces(g, comp, keys);
    if (loop) out.push({ pts: loop, closed: true, from: comp[0] }), merged++;
    else failed++, comp.forEach((q) => out.push({ ...g.prims[q], from: q }));
  });
  if (inline) {
    const cand = new Set([...keys].flatMap(kedge)), nb = new Map<number, Set<number>>();
    for (const p of out)
      p.pts.forEach((a, k) => {
        if (!p.closed && k === p.pts.length - 1) return;
        const b = p.pts[(k + 1) % p.pts.length];
        for (const [x, y] of [[a, b], [b, a]]) if (cand.has(x)) (nb.get(x) ?? nb.set(x, new Set()).get(x)!).add(y);
      });
    const drop = new Set<number>();
    for (const [v, s] of nb) {
      if (s.size !== 2) continue;
      const [x, y] = [...s].map((i) => v3(g.P, i)), p = v3(g.P, v), d1 = sub(p, x), d2 = sub(y, p);
      if (len(cross(d1, d2)) <= 1e-6 * len(d1) * len(d2) && dot(d1, d2) > 0) drop.add(v);
    }
    for (const p of out) if (p.closed && p.pts.some((v) => drop.has(v))) p.pts = p.pts.filter((v) => !drop.has(v));
  }
  return { geo: rebuild(g, out.filter((p) => !p.closed || p.pts.length >= 3)), merged, failed };
}

/**
 * Bridges two closed loops with quads (`divs` rows, linear rows in between). Loops run like their faces' boundary edges
 * (see boundaryLoops); the second loop is paired in reverse so the new faces wind consistently with both sides.
 * `twist` shifts the pairing from the closest alignment. Loops of different sizes are zipped with triangles.
 */
export function bridge(src: Geometry, A: number[], B: number[], divs: number, twist: number): Geometry {
  const g = src.clone(), n = A.length, m = B.length, P = (i: number) => v3(g.P, i), faces: number[][] = [];
  const pair = (s: number, i: number) => B[(((s - i) % m) + m) % m];
  let best = 0, bestCost = Infinity;
  for (let s = 0; s < m; s++) {
    let c = 0;
    for (let i = 0; i < n; i++) { const d = dist(P(A[i]), P(pair(s, Math.round((i * m) / n)))); c += d * d; }
    if (c < bestCost) (bestCost = c), (best = s);
  }
  const s = best + Math.round(twist);
  if (n === m) {
    const rings: number[][] = [A];
    for (let t = 1; t < divs; t++) rings.push(A.map((a, i) => { const q = lerp(P(a), P(pair(s, i)), t / divs); return addAvg(g, [a, pair(s, i)], q, t / divs); }));
    rings.push(A.map((_, i) => pair(s, i)));
    for (let t = 0; t < divs; t++) for (let i = 0; i < n; i++) { const r = rings[t], q = rings[t + 1], i1 = (i + 1) % n; faces.push([r[i1], r[i], q[i], q[i1]]); }
  } else {
    // shortcut: unequal loops get one band of triangles (divisions ignored); resample the loops to bridge with quads
    const Bs = range(m + 1).map((j) => pair(s, j)), cum = (L: number[]) => { const c = [0]; for (let i = 1; i < L.length; i++) c.push(c[i - 1] + dist(P(L[i - 1]), P(L[i]))); return c.map((x) => x / (c[c.length - 1] || 1)); };
    const As = [...A, A[0]], ua = cum(As), ub = cum(Bs);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (j >= m || (i < n && ua[i + 1] <= ub[j + 1])) faces.push([As[i + 1], As[i], Bs[j]]), i++;
      else faces.push([As[i], Bs[j], Bs[j + 1]]), j++;
    }
  }
  return rebuild(g, [...g.prims.map((pr, pi) => ({ ...pr, from: pi })), ...faces.map((pts) => ({ pts, from: -1 }))], src.numPoints);
}

/** New point at q whose numeric attributes interpolate points a → b by t. */
function addAvg(g: Geometry, [a, b]: number[], q: V3, t: number): number {
  const i = lerpPoint(g, a, b, t);
  g.P[i * 3] = q[0], g.P[i * 3 + 1] = q[1], g.P[i * 3 + 2] = q[2];
  return i;
}

/** Fills boundary loops: one polygon, a triangle fan around a new center point, or ladder quads (a triangle closes odd loops). */
export function fillHoles(src: Geometry, loops: number[][], mode: string): Geometry {
  const g = src.clone(), faces: number[][] = [];
  for (const loop of loops) {
    const R = [...loop].reverse(), n = R.length;
    if (mode === 'single' || n === 3) { faces.push(R); continue; }
    if (mode === 'fan') {
      const c = R.reduce((acc, i) => add(acc, v3(g.P, i)), [0, 0, 0] as V3), id = lerpPoint(g, R[0], R[0], 0);
      [g.P[id * 3], g.P[id * 3 + 1], g.P[id * 3 + 2]] = mul(c, 1 / n);
      R.forEach((v, i) => faces.push([v, R[(i + 1) % n], id]));
      continue;
    }
    let i = 0, j = n - 1;
    for (; j - i >= 3; i++, j--) faces.push([R[i], R[i + 1], R[j - 1], R[j]]);
    if (j - i === 2) faces.push([R[i], R[i + 1], R[j]]);
  }
  return rebuild(g, [...g.prims.map((pr, pi) => ({ ...pr, from: pi })), ...faces.map((pts) => ({ pts, from: -1 }))], src.numPoints);
}

/** Joins open polylines that meet end to end into the longest paths (breaking at points where 3+ segments meet). */
export function polyPath(src: Geometry, closeLoops: boolean): Geometry {
  const g = src, segs: [number, number, number][] = [], adj = new Map<number, number[]>(), out: NewPrim[] = [];
  g.prims.forEach((pr, pi) => {
    if (pr.closed || pr.packed) return void out.push({ ...pr, from: pi });
    for (let k = 0; k < pr.pts.length - 1; k++) {
      const s = segs.push([pr.pts[k], pr.pts[k + 1], pi]) - 1;
      for (const v of [pr.pts[k], pr.pts[k + 1]]) adj.get(v)?.push(s) ?? adj.set(v, [s]);
    }
  });
  const used = new Uint8Array(segs.length);
  const walk = (v: number, s: number) => {
    const path = [v], from = segs[s][2];
    while (s >= 0 && !used[s]) {
      used[s] = 1;
      v = segs[s][0] === v ? segs[s][1] : segs[s][0];
      path.push(v);
      const nx = adj.get(v)!;
      s = nx.length === 2 ? nx.find((x) => !used[x]) ?? -1 : -1;
    }
    return { path, from };
  };
  for (const [v, l] of adj) if (l.length !== 2) for (const s of l) if (!used[s]) { const { path, from } = walk(v, s); out.push({ pts: path, closed: false, from }); }
  segs.forEach((sg, s) => {
    if (used[s]) return;
    const { path, from } = walk(sg[0], s);
    if (closeLoops && path.length > 3) path.pop();
    out.push({ pts: path, closed: closeLoops && path.length >= 3, from });
  });
  return rebuild(g, out);
}

/**
 * Repairs and reports problems: repeated vertices are removed, degenerate prims (too few points, ~zero area) deleted or
 * grouped, non-manifold edges / points and edges with inconsistent winding reported as groups.
 */
export function doctor(src: Geometry, o: { repair: boolean; eps: number }): { geo: Geometry; report: Record<string, number> } {
  const out: NewPrim[] = [], degen: boolean[] = [];
  src.prims.forEach((pr, pi) => {
    const q = pr.pts.filter((v, k, a) => k === 0 || v !== a[k - 1]);
    while (pr.closed && q.length > 1 && q[q.length - 1] === q[0]) q.pop();
    const bad = pr.closed ? new Set(q).size < 3 || len(newell(q.map((i) => v3(src.P, i)))) <= o.eps : q.length < 2 && !pr.packed;
    if (bad && o.repair) return;
    out.push({ ...pr, pts: q, from: pi }), degen.push(bad);
  });
  const g = rebuild(src, out), ep = edgePrims(g, true), he = new Map<number, number>();
  for (const p of g.prims) if (p.closed) p.pts.forEach((a, k) => { const d = a * EK + p.pts[(k + 1) % p.pts.length]; he.set(d, (he.get(d) ?? 0) + 1); });
  const nmEdges = [...ep].filter(([, f]) => f.length > 2).map(([k]) => k);
  const wind = [...he].filter(([d, c]) => c > 1 && ep.get(ekey(Math.floor(d / EK), d % EK))!.length === 2).map(([d]) => ekey(Math.floor(d / EK), d % EK));
  // a point is non-manifold when its faces don't form one edge-connected fan
  const fans = new Map<number, number[]>(), parent = new Map<string, string>();
  const find = (x: string): string => { const p = parent.get(x) ?? x; return p === x ? x : (parent.set(x, find(p)), parent.get(x)!); };
  g.prims.forEach((p, pi) => p.closed && p.pts.forEach((v) => fans.get(v)?.push(pi) ?? fans.set(v, [pi])));
  for (const [k, f] of ep) if (f.length === 2) for (const v of kedge(k)) parent.set(find(v + ':' + f[0]), find(v + ':' + f[1]));
  const nmPts = new Array<boolean>(g.numPoints).fill(false);
  for (const [v, f] of fans) nmPts[v] = new Set(f.map((pi) => find(v + ':' + pi))).size > 1;
  const nmPrims = new Array<boolean>(g.prims.length).fill(false);
  for (const k of nmEdges) for (const f of ep.get(k)!) nmPrims[f] = true;
  g.setGroup('point', 'nonmanifold', nmPts);
  g.setGroup('prim', 'nonmanifold', nmPrims);
  g.detail['edgegroup:nonmanifold'] = nmEdges.sort((a, b) => a - b).map(kedge);
  g.detail['edgegroup:badwinding'] = wind.sort((a, b) => a - b).map(kedge);
  if (!o.repair) g.setGroup('prim', 'degenerate', degen);
  return { geo: g, report: { degenerate: degen.filter(Boolean).length + (src.prims.length - out.length), nonmanifoldedges: nmEdges.length, nonmanifoldpoints: nmPts.filter(Boolean).length, badwinding: wind.length } };
}

/**
 * Vertex normals that are smooth across edges whose faces meet within `angle` degrees and split (cusped) elsewhere,
 * and across every edge in `hard`.
 */
export function cuspNormals(g: Geometry, angle: number, hard: Set<number>): number[] {
  const off = g.vertexOffsets(), nv = off[g.prims.length], parent = range(nv), c = Math.cos((angle * Math.PI) / 180);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const FN = g.prims.map((_, i) => g.primNormal(i).toArray() as V3), he = halfEdges(g);
  for (const [d, [f, k]] of he) {
    const a = Math.floor(d / EK), b = d % EK, tw = he.get(b * EK + a);
    if (!tw || a > b || hard.has(ekey(a, b))) continue;
    const [f2, k2] = tw, n2 = g.prims[f2].pts.length, n1 = g.prims[f].pts.length;
    if (dot(norm(FN[f]), norm(FN[f2])) < c) continue;
    parent[find(off[f] + k)] = find(off[f2] + ((k2 + 1) % n2));
    parent[find(off[f] + ((k + 1) % n1))] = find(off[f2] + k2);
  }
  const acc = new Map<number, V3>(), vf = new Int32Array(nv);
  g.prims.forEach((p, pi) => p.pts.forEach((_, k) => { const r = find(off[pi] + k); vf[off[pi] + k] = r; acc.set(r, add(acc.get(r) ?? [0, 0, 0], p.closed ? FN[pi] : [0, 0, 0])); }));
  const N: number[] = [];
  for (let v = 0; v < nv; v++) { const n = norm(acc.get(vf[v])!); N.push(...(len(n) ? n : [0, 1, 0])); }
  return N;
}
