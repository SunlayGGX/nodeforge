// NURBS and Bézier curves/surfaces on ordinary prims: evaluation (Cox–de Boor, de Casteljau), knot insertion,
// exact Bézier extraction, fitting (Piegl & Tiller) and conversion back to polygons.
import { Geometry } from '../core/geometry.ts';
import { type V3, dist } from '../geo/vec.ts';
import { type NewPrim, rebuild } from './topo.ts';

/**
 * Storage, without core changes: the control hull is an ordinary open polyline prim and the spline description is
 * compact JSON in the prim string attribute `__spline`. Rational weights are the point attribute `Pw` (size 1, missing = 1).
 *
 * Curve:   the prim's points are the CVs in order; a periodic curve is a closed prim.
 *          {"basis":"nurbs"|"bezier","order":k,"knots":[…],"periodic":false}
 *          nurbs knots: n + k values (periodic: n + 2k - 1, as the CVs wrap by k - 1). bezier knots: the nseg + 1 breakpoints,
 *          with n = nseg·(k-1) + 1 CVs (periodic: nseg·(k-1), the last segment ends on CV 0).
 * Surface: ONE open polyline through the ucount × vcount hull in snake order (even rows run along +u, odd rows back), so the
 *          normal wire shows every hull row and the boundary columns. Hull (i, j) = column i of row j.
 *          {"basis","uorder","vorder","ucount","vcount","uknots","vknots","uperiodic","vperiodic"}, knots per direction as for curves.
 */
export const SPLINE = '__spline';

export type Basis = 'nurbs' | 'bezier';
export type CurveSpec = { basis: Basis; order: number; knots: number[]; periodic?: boolean };
export type SurfSpec = { basis: Basis; uorder: number; vorder: number; ucount: number; vcount: number; uknots: number[]; vknots: number[]; uperiodic?: boolean; vperiodic?: boolean };
export type SplineSpec = CurveSpec | SurfSpec;
/** Homogeneous CV or sample: [x·w, y·w, z·w, w, then the carried float point attributes · w]. */
export type H = number[];
export type Carried = [string, number][];

export const isSurf = (s: SplineSpec): s is SurfSpec => 'ucount' in s;
export const uSpec = (s: SurfSpec): CurveSpec => ({ basis: s.basis, order: s.uorder, knots: s.uknots, periodic: s.uperiodic });
export const vSpec = (s: SurfSpec): CurveSpec => ({ basis: s.basis, order: s.vorder, knots: s.vknots, periodic: s.vperiodic });
export const dehom = (h: H): V3 => [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export function readSpline(g: Geometry, pi: number): SplineSpec | null {
  const a = g.primAttribs[SPLINE];
  if (a?.type !== 'string' || !a.data[pi]) return null;
  try { return JSON.parse(a.data[pi]); } catch { return null; }
}
export function writeSpline(g: Geometry, pi: number, s: SplineSpec | null): void {
  g.addStringAttrib('prim', SPLINE).data[pi] = s ? JSON.stringify(s) : '';
}
export const hasSplines = (g: Geometry) => g.primAttribs[SPLINE]?.type === 'string' && g.primAttribs[SPLINE].data.some(Boolean);

// ------------------------------------------------------------------------------- knots

/** Clamped uniform knots on [0,1] for n CVs of order k. */
export const clampedKnots = (n: number, k: number) => range(n + k).map((i) => Math.min(1, Math.max(0, (i - k + 1) / (n - k + 1))));
/** Uniform periodic knots for n CVs wrapped by k - 1; domain [0,1]. */
export const periodicKnots = (n: number, k: number) => range(n + 2 * k - 1).map((i) => (i - (k - 1)) / n);
/** Bernstein knot vector of a piecewise Bézier: ends with multiplicity k, breakpoints k - 1. */
export const bernsteinKnots = (breaks: number[], k: number) => breaks.flatMap((b, i) => Array(i === 0 || i === breaks.length - 1 ? k : k - 1).fill(b));

/** NURBS form of a curve: order, full knot vector, and the CVs with the periodic wrap applied. */
export function nurbsForm(s: CurveSpec, P: H[]): { k: number; U: number[]; P: H[] } {
  const k = s.order;
  if (s.basis === 'bezier') return { k, U: bernsteinKnots(s.knots, k), P: s.periodic ? [...P, P[0]] : P };
  return { k, U: s.knots, P: s.periodic ? [...P, ...P.slice(0, k - 1)] : P };
}

/** Error message for a spec that doesn't fit n CVs, or null. */
export function checkCurve(s: CurveSpec, n: number): string | null {
  const k = s.order;
  if (!(k >= 2) || !Array.isArray(s.knots)) return 'bad order or knots';
  if (s.basis === 'bezier') {
    const segs = s.periodic ? n / (k - 1) : (n - 1) / (k - 1);
    return Number.isInteger(segs) && segs >= 1 && s.knots.length === segs + 1 ? null : `a Bézier of order ${k} needs ${s.periodic ? 'a multiple of' : '1 + a multiple of'} ${k - 1} CVs`;
  }
  const N = s.periodic ? n + k - 1 : n;
  return n >= (s.periodic ? 2 : k) && s.knots.length === N + k ? null : `order ${k} with ${n} CVs needs ${N + k} knots`;
}
export function checkSpline(s: SplineSpec, n: number): string | null {
  if (!isSurf(s)) return checkCurve(s, n);
  if (s.ucount * s.vcount !== n) return `hull has ${n} CVs, expected ${s.ucount}×${s.vcount}`;
  return checkCurve(uSpec(s), s.ucount) ?? checkCurve(vSpec(s), s.vcount);
}

// ------------------------------------------------------------------------------- evaluation

/** Span i (k-1 <= i < n) with U[i] <= u < U[i+1]; the last span at the domain end. */
function findSpan(n: number, k: number, U: number[], u: number): number {
  let lo = k - 1, hi = n - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (U[m] <= u) lo = m; else hi = m - 1; }
  return lo;
}

/** The k non-zero B-spline basis functions of span i at u (Cox–de Boor recursion, triangular form). */
export function basisFuns(i: number, u: number, k: number, U: number[]): number[] {
  const N = [1], L = [0], R = [0];
  for (let j = 1; j < k; j++) {
    L[j] = u - U[i + 1 - j], R[j] = U[i + j] - u;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const d = R[r + 1] + L[j - r], t = d ? N[r] / d : 0;
      N[r] = saved + R[r + 1] * t;
      saved = L[j - r] * t;
    }
    N[j] = saved;
  }
  return N;
}

/** NURBS point (homogeneous) at u: Σ N_i(u)·P_i by Cox–de Boor. */
export function deBoorH(k: number, U: number[], P: H[], u: number): H {
  const i = findSpan(P.length, k, U, u), N = basisFuns(i, u, k, U), out = new Array<number>(P[0].length).fill(0);
  for (let j = 0; j < k; j++) { const c = P[i - k + 1 + j]; for (let d = 0; d < out.length; d++) out[d] += N[j] * c[d]; }
  return out;
}

/** Piecewise Bézier point (homogeneous) at u by de Casteljau on the segment containing u. P is already wrapped. */
export function deCasteljauH(k: number, breaks: number[], P: H[], u: number): H {
  let s = 0;
  while (s < breaks.length - 2 && u >= breaks[s + 1]) s++;
  const t = (u - breaks[s]) / (breaks[s + 1] - breaks[s] || 1), b = P.slice(s * (k - 1), s * (k - 1) + k).map((h) => h.slice());
  for (let r = 1; r < k; r++) for (let j = 0; j < k - r; j++) for (let d = 0; d < b[j].length; d++) b[j][d] += (b[j + 1][d] - b[j][d]) * t;
  return b[0];
}

export function curveH(s: CurveSpec, P: H[], u: number): H {
  if (s.basis === 'bezier') return deCasteljauH(s.order, s.knots, s.periodic ? [...P, P[0]] : P, u);
  const f = nurbsForm(s, P);
  return deBoorH(f.k, f.U, f.P, u);
}

export function domain(s: CurveSpec, n: number): [number, number] {
  if (s.basis === 'bezier') return [s.knots[0], s.knots[s.knots.length - 1]];
  return [s.knots[s.order - 1], s.knots[s.periodic ? n + s.order - 1 : n]];
}

/** Parameters with `lod` steps per non-empty knot span, both domain ends included. */
export function sampleParams(s: CurveSpec, n: number, lod: number): number[] {
  const [a, b] = domain(s, n), brk = [...new Set(s.knots.filter((x) => x >= a && x <= b))].sort((x, y) => x - y), out: number[] = [];
  for (let i = 0; i < brk.length - 1; i++) for (let j = 0; j < lod; j++) out.push(brk[i] + ((brk[i + 1] - brk[i]) * j) / lod);
  out.push(b);
  return out;
}

/** Hull index in the prim (snake order) of column i, row j. */
export const snake = (i: number, j: number, nu: number) => j * nu + (j % 2 ? nu - 1 - i : i);
/** Row-major hull grid from the prim's CV list. */
export const surfGrid = (s: SurfSpec, primCVs: H[]) => range(s.ucount * s.vcount).map((q) => primCVs[snake(q % s.ucount, Math.floor(q / s.ucount), s.ucount)]);

export function surfaceH(s: SurfSpec, grid: H[], u: number, v: number): H {
  const col = range(s.vcount).map((j) => curveH(uSpec(s), grid.slice(j * s.ucount, (j + 1) * s.ucount), u));
  return curveH(vSpec(s), col, v);
}

/** Samples a surface on its knot-aligned parameter grid (periodic directions drop the repeated end). */
export function sampleSurface(s: SurfSpec, grid: H[], lod: number): { pts: H[]; nu: number; nv: number } {
  const us = sampleParams(uSpec(s), s.ucount, lod), vs = sampleParams(vSpec(s), s.vcount, lod);
  if (s.uperiodic) us.pop();
  if (s.vperiodic) vs.pop();
  const cols = us.map((u) => range(s.vcount).map((j) => curveH(uSpec(s), grid.slice(j * s.ucount, (j + 1) * s.ucount), u)));
  const pts: H[] = [];
  for (const v of vs) for (let i = 0; i < us.length; i++) pts.push(curveH(vSpec(s), cols[i], v));
  return { pts, nu: us.length, nv: vs.length };
}

// ------------------------------------------------------------------------------- refinement and basis changes

/** Inserts knot u once (Boehm) into a NURBS form; periodic curves must be in their wrapped (open) form. */
export function insertKnot(k: number, U: number[], P: H[], u: number): { U: number[]; P: H[] } {
  const p = k - 1, i = findSpan(P.length, k, U, u), Q: H[] = [];
  for (let j = 0; j <= P.length; j++) {
    if (j <= i - p) Q.push(P[j]);
    else if (j > i) Q.push(P[j - 1]);
    else { const a = (u - U[j]) / (U[j + p] - U[j] || 1); Q.push(P[j].map((x, d) => a * x + (1 - a) * P[j - 1][d])); }
  }
  return { U: [...U.slice(0, i + 1), u, ...U.slice(i + 1)], P: Q };
}

/**
 * Refines a curve: inserts each u (normalized 0..1 over the domain) while its multiplicity stays below the order.
 * Periodic NURBS come out as open curves with their wrapped CVs; Béziers stay Béziers (segments are split).
 */
export function refineCurve(s: CurveSpec, P: H[], us: number[]): { spec: CurveSpec; P: H[] } {
  let { k, U, P: Q } = nurbsForm(s, P);
  const [a, b] = domain(s, P.length);
  for (const t of us) {
    const u = a + (b - a) * t;
    if (u <= a || u >= b || U.filter((x) => x === u).length >= k - 1) continue;
    ({ U, P: Q } = insertKnot(k, U, Q, u));
  }
  const spec: CurveSpec = { basis: 'nurbs', order: k, knots: U };
  return s.basis === 'bezier' ? toBezier(spec, Q) : { spec, P: Q };
}

/** Polar form (blossom) of span i at the k-1 parameters ts: de Boor with one parameter per level. */
function blossom(k: number, U: number[], P: H[], i: number, ts: number[]): H {
  const p = k - 1, d = P.slice(i - p, i + 1).map((h) => h.slice());
  for (let r = 1; r <= p; r++)
    for (let j = p; j >= r; j--) {
      const a = i - p + j, den = U[a + p - r + 1] - U[a], al = den ? (ts[r - 1] - U[a]) / den : 0;
      for (let c = 0; c < d[j].length; c++) d[j][c] = (1 - al) * d[j - 1][c] + al * d[j][c];
    }
  return d[p];
}

/** Exact piecewise Bézier form of a curve: one segment per non-empty knot span. */
export function toBezier(s: CurveSpec, P: H[]): { spec: CurveSpec; P: H[] } {
  if (s.basis === 'bezier') return { spec: s, P };
  const { k, U, P: Q } = nurbsForm(s, P), p = k - 1, out: H[] = [], breaks: number[] = [];
  for (let i = p; i < Q.length; i++) {
    const a = U[i], b = U[i + 1];
    if (b <= a) continue;
    for (let j = out.length ? 1 : 0; j <= p; j++) out.push(blossom(k, U, Q, i, [...Array(p - j).fill(a), ...Array(j).fill(b)]));
    if (!breaks.length) breaks.push(a);
    breaks.push(b);
  }
  if (s.periodic) out.pop(); // the closing CV is CV 0
  return { spec: { basis: 'bezier', order: k, knots: breaks, periodic: s.periodic }, P: out };
}

/** Exact NURBS form of a Bézier (Bernstein knots). A periodic Bézier becomes an open curve that repeats CV 0 at the end. */
export function toNurbs(s: CurveSpec, P: H[]): { spec: CurveSpec; P: H[] } {
  if (s.basis === 'nurbs') return { spec: s, P };
  return { spec: { basis: 'nurbs', order: s.order, knots: bernsteinKnots(s.knots, s.order) }, P: s.periodic ? [...P, P[0]] : P };
}

/** Applies a curve operation to every hull row (dir 'u') or column ('v'); results must be compatible. `basis` is left to the caller. */
export function mapSurface(s: SurfSpec, grid: H[], dir: 'u' | 'v', fn: (c: CurveSpec, P: H[]) => { spec: CurveSpec; P: H[] }): { spec: SurfSpec; grid: H[] } {
  const nu = s.ucount, nv = s.vcount;
  const lines = dir === 'u' ? range(nv).map((j) => grid.slice(j * nu, (j + 1) * nu)) : range(nu).map((i) => range(nv).map((j) => grid[j * nu + i]));
  const res = lines.map((l) => fn(dir === 'u' ? uSpec(s) : vSpec(s), l)), c = res[0].spec, m = res[0].P.length;
  if (dir === 'u') return { spec: { ...s, uorder: c.order, uknots: c.knots, uperiodic: c.periodic, ucount: m }, grid: res.flatMap((r) => r.P) };
  return { spec: { ...s, vorder: c.order, vknots: c.knots, vperiodic: c.periodic, vcount: m }, grid: range(m).flatMap((j) => res.map((r) => r.P[j])) };
}

// ------------------------------------------------------------------------------- fitting

/** Curve parameters of points: uniform, chord length or centripetal, normalized to [0,1]. */
export function fitParams(Q: H[], how: string): number[] {
  const t = [0];
  for (let i = 1; i < Q.length; i++) {
    const d = dist(dehom(Q[i]), dehom(Q[i - 1]));
    t.push(t[i - 1] + (how === 'uniform' ? 1 : how === 'centripetal' ? Math.sqrt(d) : d));
  }
  const L = t[t.length - 1];
  return L > 0 ? t.map((x) => x / L) : t.map((_, i) => i / Math.max(1, t.length - 1));
}

/** Solves A·X = B for a banded A (half band w) without pivoting: B-spline collocation and normal matrices are totally positive / SPD. */
function solveBand(A: number[][], B: number[][], w: number): number[][] {
  const n = A.length;
  for (let c = 0; c < n; c++)
    for (let r = c + 1; r < Math.min(n, c + w + 1); r++) {
      const f = A[r][c] / (A[c][c] || 1e-12);
      if (!f) continue;
      for (let q = c; q < Math.min(n, c + 2 * w + 1); q++) A[r][q] -= f * A[c][q];
      for (let d = 0; d < B[r].length; d++) B[r][d] -= f * B[c][d];
    }
  for (let r = n - 1; r >= 0; r--) {
    for (let q = r + 1; q < Math.min(n, r + 2 * w + 1); q++) for (let d = 0; d < B[r].length; d++) B[r][d] -= A[r][q] * B[q][d];
    for (let d = 0; d < B[r].length; d++) B[r][d] /= A[r][r] || 1e-12;
  }
  return B;
}

// shortcut: dense n×n storage for the banded fit systems, fine for curves up to a few thousand points; store bands for larger inputs
/** Global interpolation through Q (Piegl & Tiller A9.1): knots by averaging the parameters (given, or computed by `how`). */
export function interpolate(Q: H[], order: number, how: string | number[]): { spec: CurveSpec; P: H[] } {
  const n = Q.length, k = Math.max(2, Math.min(order, n)), p = k - 1, t = Array.isArray(how) ? how : fitParams(Q, how), U = Array(k).fill(0);
  for (let j = 1; j < n - p; j++) U.push(t.slice(j, j + p).reduce((a, b) => a + b, 0) / p);
  U.push(...Array(k).fill(1));
  const A = t.map((u) => { const row = new Array<number>(n).fill(0), i = findSpan(n, k, U, u); basisFuns(i, u, k, U).forEach((v, j) => (row[i - p + j] = v)); return row; });
  return { spec: { basis: 'nurbs', order: k, knots: U }, P: solveBand(A, Q.map((q) => q.slice()), k) };
}

/** Least-squares approximation of Q with ncv CVs, end points interpolated (Piegl & Tiller A9.7). */
export function approximate(Q: H[], order: number, ncv: number, how: string): { spec: CurveSpec; P: H[] } {
  const m = Q.length - 1, n = Math.max(2, Math.min(ncv, m + 1)) - 1;
  if (n === m) return interpolate(Q, order, how);
  const k = Math.max(2, Math.min(order, n + 1)), p = k - 1, t = fitParams(Q, how), U = Array(k).fill(0), d = (m + 1) / (n - p + 1);
  for (let j = 1; j <= n - p; j++) { const i = Math.floor(j * d), a = j * d - i; U.push((1 - a) * t[i - 1] + a * t[i]); }
  U.push(...Array(k).fill(1));
  const dim = Q[0].length, M = n - 1, NtN = range(M).map(() => new Array<number>(M).fill(0)), rhs = range(M).map(() => new Array<number>(dim).fill(0));
  for (let r = 1; r < m; r++) {
    const span = findSpan(n + 1, k, U, t[r]), row = new Array<number>(n + 1).fill(0);
    basisFuns(span, t[r], k, U).forEach((v, j) => (row[span - p + j] = v));
    const R = Q[r].map((x, c) => x - row[0] * Q[0][c] - row[n] * Q[m][c]);
    for (let i = 1; i < n; i++) {
      if (!row[i]) continue;
      for (let c = 0; c < dim; c++) rhs[i - 1][c] += row[i] * R[c];
      for (let j = 1; j < n; j++) NtN[i - 1][j - 1] += row[i] * row[j];
    }
  }
  return { spec: { basis: 'nurbs', order: k, knots: U }, P: [Q[0].slice(), ...(M ? solveBand(NtN, rhs, k) : []), Q[m].slice()] };
}

/**
 * Surface from rows of compatible CVs (same count and NURBS u knots), stacked along v. With `interp` the surface passes
 * through every row (columns interpolated with shared chord-length parameters, so all columns get the same v knots);
 * otherwise the rows are the v hull with clamped uniform knots.
 */
export function skinRows(rows: H[][], u: CurveSpec, vorder: number, interp: boolean): { spec: SurfSpec; grid: H[] } {
  const nu = rows[0].length, nv = rows.length, cols = range(nu).map((i) => rows.map((r) => r[i]));
  let vk: CurveSpec, grid: H[];
  if (interp && nv > 2) {
    const t = new Array<number>(nv).fill(0);
    for (const c of cols) fitParams(c, 'chord').forEach((x, j) => (t[j] += x / nu));
    const fits = cols.map((c) => interpolate(c, vorder, t));
    (vk = fits[0].spec), (grid = range(nv).flatMap((j) => fits.map((f) => f.P[j])));
  } else {
    const k = Math.max(2, Math.min(vorder, nv));
    (vk = { basis: 'nurbs', order: k, knots: clampedKnots(nv, k) }), (grid = rows.flat());
  }
  return { spec: { basis: 'nurbs', uorder: u.order, vorder: vk.order, ucount: nu, vcount: nv, uknots: u.knots, vknots: vk.knots, uperiodic: u.periodic, vperiodic: false }, grid };
}

/** m samples evenly spaced by arc length along a CV/point list (linear in homogeneous space); closed lists wrap. */
export function resampleH(P: H[], closed: boolean, m: number): H[] {
  const pts = closed ? [...P, P[0]] : P, cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(dehom(pts[i - 1]), dehom(pts[i])));
  const L = cum[cum.length - 1];
  return range(m).map((j) => {
    const s = (L * j) / (closed ? m : Math.max(1, m - 1));
    let i = 0;
    while (i < pts.length - 2 && cum[i + 1] < s) i++;
    const t = cum[i + 1] > cum[i] ? (s - cum[i]) / (cum[i + 1] - cum[i]) : 0;
    return pts[i].map((x, d) => x + (pts[i + 1][d] - x) * t);
  });
}

// ------------------------------------------------------------------------------- geometry I/O

/** Float point attributes carried through evaluation (everything numeric except P, Pw and groups). */
export const carried = (g: Geometry): Carried =>
  Object.entries(g.points).filter(([k, a]) => k !== 'P' && k !== 'Pw' && a.type !== 'string' && a.type !== 'int' && !k.startsWith('group:')).map(([k, a]) => [k, a.size]);

/** Homogeneous CVs of points (weights from Pw). */
export function cvs(g: Geometry, pts: number[], attrs: Carried = carried(g)): H[] {
  const W = g.points.Pw?.size === 1 ? g.points.Pw.data : null;
  return pts.map((i) => {
    const w = W && W[i] ? W[i] : 1, h = [g.P[i * 3] * w, g.P[i * 3 + 1] * w, g.P[i * 3 + 2] * w, w];
    for (const [k, s] of attrs) for (let c = 0; c < s; c++) h.push(g.points[k].data[i * s + c] * w);
    return h;
  });
}

/** Adds a point from a homogeneous value; with `weights` the weight goes to Pw (rational CVs). */
export function addH(g: Geometry, h: H, attrs: Carried, weights = false): number {
  const w = h[3] || 1, i = g.addPoint(h[0] / w, h[1] / w, h[2] / w);
  let o = 4;
  for (const [k, s] of attrs) { const a = g.addAttrib('point', k, s); for (let c = 0; c < s; c++) a.data[i * s + c] = h[o++] / w; }
  if (weights || g.points.Pw) g.addAttrib('point', 'Pw', 1, [1]).data[i] = w;
  return i;
}

/** Adds the CVs as points (weights to Pw when rational) and returns the hull prim's point list (surfaces in snake order). */
export function hullPoints(g: Geometry, spec: SplineSpec, P: H[], attrs: Carried = []): { pts: number[]; closed: boolean } {
  const w = P.some((h) => Math.abs(h[3] - 1) > 1e-12), ids = P.map((h) => addH(g, h, attrs, w));
  if (!isSurf(spec)) return { pts: ids, closed: !!spec.periodic };
  const pts = new Array<number>(ids.length);
  ids.forEach((id, q) => (pts[snake(q % spec.ucount, Math.floor(q / spec.ucount), spec.ucount)] = id));
  return { pts, closed: false };
}

/** Adds a spline prim: curves from their CV list, surfaces from a row-major hull grid. */
export function addSpline(g: Geometry, spec: SplineSpec, P: H[], attrs: Carried = []): number {
  const h = hullPoints(g, spec, P, attrs), pi = g.addPrim(h.pts, h.closed);
  writeSpline(g, pi, spec);
  return pi;
}

/** Quads over an nu × nv sample grid (row-major ids), wrapping periodic directions; faces +Y for u = +X, v = +Z. */
export function gridQuads(ids: number[], nu: number, nv: number, wrapU = false, wrapV = false): number[][] {
  const out: number[][] = [], at = (i: number, j: number) => ids[(j % nv) * nu + (i % nu)];
  for (let j = 0; j < (wrapV ? nv : nv - 1); j++)
    for (let i = 0; i < (wrapU ? nu : nu - 1); i++) out.push([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
  return out;
}

/** Evaluated polygons of one spline prim, added to g: polylines (or a closed polygon) for curves, quads for surfaces. */
export function evalPrim(g: Geometry, s: SplineSpec, P: H[], lod: number, attrs: Carried): { pts: number[]; closed: boolean }[] {
  if (isSurf(s)) {
    const { pts, nu, nv } = sampleSurface(s, surfGrid(s, P), lod), ids = pts.map((h) => addH(g, h, attrs));
    return gridQuads(ids, nu, nv, s.uperiodic, s.vperiodic).map((q) => ({ pts: q, closed: true }));
  }
  const ts = sampleParams(s, P.length, lod);
  if (s.periodic) ts.pop();
  return [{ pts: ts.map((u) => addH(g, curveH(s, P, u), attrs)), closed: !!s.periodic }];
}

/**
 * Replaces every spline prim by its evaluated polygons (`lod` divisions per knot span); other prims pass through.
 * Returns the input itself when it has no splines, so polygon nodes can call it unconditionally.
 */
export function splineToPoly(geo: Geometry, lod = 8): Geometry {
  if (!hasSplines(geo)) return geo;
  const g = geo.clone(), attrs = carried(g), out: NewPrim[] = [];
  delete g.points.Pw;
  g.prims.forEach((pr, pi) => {
    const s = readSpline(g, pi);
    if (!s || checkSpline(s, pr.pts.length)) return void out.push({ ...pr, from: pi });
    for (const q of evalPrim(g, s, cvs(geo, pr.pts, attrs), lod, attrs)) out.push({ ...q, from: pi });
  });
  const r = rebuild(g, out, geo.numPoints);
  delete r.primAttribs[SPLINE];
  return r;
}
