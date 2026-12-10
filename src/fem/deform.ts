// Deformers: Point Deform (k nearest lattice points with local frames), lattice FFD (Bernstein / trilinear),
// Delta Mush, and rotation-minimizing curve frames for Path Deform and Wire Deform.
import type { Geometry } from '../core/geometry.ts';
import { PointIndex } from '../core/spatial.ts';
import { extractRotation } from './solid.ts';

// ------------------------------------------------------------------------------- point deform

export type Capture = { k: number; idx: Int32Array; w: Float64Array };

/** The k nearest indexed points (growing the search radius until found). */
function knn(index: PointIndex, x: number, y: number, z: number, k: number): number[] {
  let near: number[] = [];
  for (let r = index.cell; near.length < Math.min(k, index.P.length / 3); r *= 2) near = index.within(x, y, z, r, k);
  return near;
}

/** Captures each point to its k nearest lattice points (smooth weights falling to 0 just past the k-th; inside `radius` when > 0). */
export function captureNearest(P: ArrayLike<number>, L: ArrayLike<number>, k: number, radius: number): Capture {
  const n = P.length / 3, idx = new Int32Array(n * k).fill(-1), w = new Float64Array(n * k), index = new PointIndex(L);
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    let near = radius > 0 ? index.within(x, y, z, radius, k) : [];
    if (!near.length) near = knn(index, x, y, z, k);
    const d = near.map((j) => Math.hypot(L[j * 3] - x, L[j * 3 + 1] - y, L[j * 3 + 2] - z)), R = (d[d.length - 1] ?? 0) * 1.05 + 1e-9;
    let sum = 0;
    near.forEach((j, s) => ((idx[i * k + s] = j), (sum += w[i * k + s] = (1 - (d[s] / R) ** 2) ** 2)));
    for (let s = 0; s < near.length; s++) w[i * k + s] /= sum || 1;
  }
  return { k, idx, w };
}

/** Best-fit rotation (column-major 3x3) per lattice point from its k nearest rest neighbors to their deformed positions. */
export function latticeFrames(rest: ArrayLike<number>, def: ArrayLike<number>, k: number): Float64Array {
  const n = rest.length / 3, R = new Float64Array(n * 9), A = new Float64Array(9), M = new Float64Array(9), q = new Float64Array(4), index = new PointIndex(rest);
  for (let j = 0; j < n; j++) {
    A.fill(0);
    for (const m of knn(index, rest[j * 3], rest[j * 3 + 1], rest[j * 3 + 2], k + 1)) {
      // covariance Σ (deformed offset)(rest offset)ᵀ, column-major
      for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) A[c * 3 + r] += (def[m * 3 + r] - def[j * 3 + r]) * (rest[m * 3 + c] - rest[j * 3 + c]);
    }
    q.set([0, 0, 0, 1]);
    extractRotation(A, q, 0, M, 20);
    R.set(M, j * 9);
  }
  return R;
}

/** x' = Σ wᵢ (dᵢ + Rᵢ (x − rᵢ)) over the captured lattice points (rest r, deformed d, frames R or translation only). */
export function pointDeform(P: number[], cap: Capture, rest: ArrayLike<number>, def: ArrayLike<number>, R: Float64Array | null, mask?: boolean[]) {
  const k = cap.k;
  for (let i = 0; i < P.length / 3; i++) {
    if (mask && !mask[i]) continue;
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    let ox = 0, oy = 0, oz = 0, ws = 0;
    for (let s = 0; s < k; s++) {
      const j = cap.idx[i * k + s], wt = cap.w[i * k + s];
      if (j < 0 || !wt) continue;
      const ex = x - rest[j * 3], ey = y - rest[j * 3 + 1], ez = z - rest[j * 3 + 2], o = j * 9;
      ws += wt;
      if (!R) {
        (ox += wt * (def[j * 3] + ex)), (oy += wt * (def[j * 3 + 1] + ey)), (oz += wt * (def[j * 3 + 2] + ez));
        continue;
      }
      ox += wt * (def[j * 3] + R[o] * ex + R[o + 3] * ey + R[o + 6] * ez);
      oy += wt * (def[j * 3 + 1] + R[o + 1] * ex + R[o + 4] * ey + R[o + 7] * ez);
      oz += wt * (def[j * 3 + 2] + R[o + 2] * ex + R[o + 5] * ey + R[o + 8] * ez);
    }
    if (ws > 0) (P[i * 3] = ox / ws), (P[i * 3 + 1] = oy / ws), (P[i * 3 + 2] = oz / ws);
  }
}

// ------------------------------------------------------------------------------- lattice

/**
 * Control displacements of a divs[0] × divs[1] × divs[2] grid (x fastest) over [lo, hi] from a rest / deformed cage:
 * each cage point sets the displacement of the grid node it sits on; nodes without one (a Box cage's interior)
 * relax to the average of their neighbors (Laplace fill).
 */
export function gridDisplacements(rest: ArrayLike<number>, def: ArrayLike<number>, lo: number[], hi: number[], divs: number[]): { disp: Float64Array; matched: number } {
  const [nx, ny, nz] = divs, N = nx * ny * nz, disp = new Float64Array(N * 3), known = new Uint8Array(N), cnt = new Float64Array(N);
  let matched = 0;
  for (let i = 0; i < rest.length / 3; i++) {
    const g = [0, 1, 2].map((a) => (divs[a] > 1 ? ((rest[i * 3 + a] - lo[a]) / (hi[a] - lo[a] || 1)) * (divs[a] - 1) : 0)), r = g.map(Math.round);
    if (g.some((v, a) => Math.abs(v - r[a]) > 0.25 || r[a] < 0 || r[a] >= divs[a])) continue;
    const c = (r[2] * ny + r[1]) * nx + r[0];
    for (let a = 0; a < 3; a++) disp[c * 3 + a] += def[i * 3 + a] - rest[i * 3 + a];
    (known[c] = 1), cnt[c]++, matched++;
  }
  for (let c = 0; c < N; c++) if (cnt[c] > 1) for (let a = 0; a < 3; a++) disp[c * 3 + a] /= cnt[c];
  for (let it = 0; it < 4 * Math.max(nx, ny, nz); it++)
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const c = (k * ny + j) * nx + i;
          if (known[c]) continue;
          let m = 0;
          const s = [0, 0, 0];
          for (const [di, dj, dk] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            const a = i + di, b = j + dj, e = k + dk;
            if (a < 0 || b < 0 || e < 0 || a >= nx || b >= ny || e >= nz) continue;
            const o = ((e * ny + b) * nx + a) * 3;
            (s[0] += disp[o]), (s[1] += disp[o + 1]), (s[2] += disp[o + 2]), m++;
          }
          if (m) for (let a = 0; a < 3; a++) disp[c * 3 + a] = s[a] / m;
        }
  return { disp, matched };
}

const binom = (n: number, k: number) => {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
};

/** Free-form deformation: adds the grid displacements blended with Bernstein (Bezier) or trilinear weights. */
export function latticeDeform(P: number[], lo: number[], hi: number[], divs: number[], disp: Float64Array, bezier: boolean, mask?: boolean[]) {
  const W = [0, 1, 2].map((a) => new Float64Array(divs[a])), [nx, ny] = divs;
  for (let i = 0; i < P.length / 3; i++) {
    if (mask && !mask[i]) continue;
    for (let a = 0; a < 3; a++) {
      const m = divs[a] - 1, s = (P[i * 3 + a] - lo[a]) / (hi[a] - lo[a] || 1), Wa = W[a];
      Wa.fill(0);
      if (m < 1) Wa[0] = 1;
      else if (bezier) for (let j = 0; j <= m; j++) Wa[j] = binom(m, j) * s ** j * (1 - s) ** (m - j);
      else {
        const c = Math.min(m - 1, Math.max(0, Math.floor(s * m))), f = s * m - c;
        (Wa[c] = 1 - f), (Wa[c + 1] = f);
      }
    }
    for (let k = 0; k < divs[2]; k++) {
      if (!W[2][k]) continue;
      for (let j = 0; j < ny; j++) {
        const wjk = W[1][j] * W[2][k];
        if (!wjk) continue;
        for (let l = 0; l < nx; l++) {
          const wt = W[0][l] * wjk, o = ((k * ny + j) * nx + l) * 3;
          if (wt) (P[i * 3] += wt * disp[o]), (P[i * 3 + 1] += wt * disp[o + 1]), (P[i * 3 + 2] += wt * disp[o + 2]);
        }
      }
    }
  }
}

// ------------------------------------------------------------------------------- delta mush

/** Point neighbors along prim edges (CSR). */
function neighbors(g: Geometry): { start: Int32Array; nb: Int32Array } {
  const n = g.numPoints, lists: Set<number>[] = Array.from({ length: n }, () => new Set());
  for (const p of g.prims) {
    const m = p.pts.length, last = p.closed && m > 2 ? m : m - 1;
    for (let k = 0; k < last; k++) {
      const a = p.pts[k], b = p.pts[(k + 1) % m];
      if (a !== b) lists[a].add(b), lists[b].add(a);
    }
  }
  const start = new Int32Array(n + 1);
  lists.forEach((l, i) => (start[i + 1] = start[i] + l.size));
  const nb = new Int32Array(start[n]);
  lists.forEach((l, i) => nb.set([...l], start[i]));
  return { start, nb };
}

/** Uniform Laplacian smoothing (step 0..1). */
function smooth(P: ArrayLike<number>, adj: { start: Int32Array; nb: Int32Array }, iterations: number, step: number): Float64Array {
  let a = Float64Array.from(P), b = a.slice();
  const n = a.length / 3;
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      const s = adj.start[i], e = adj.start[i + 1];
      for (let c = 0; c < 3; c++) {
        if (e === s) { b[i * 3 + c] = a[i * 3 + c]; continue; }
        let m = 0;
        for (let k = s; k < e; k++) m += a[adj.nb[k] * 3 + c];
        b[i * 3 + c] = a[i * 3 + c] + step * (m / (e - s) - a[i * 3 + c]);
      }
    }
    [a, b] = [b, a];
  }
  return a;
}

/** Orthonormal frame per point (rows: tangent, bitangent, normal) from area-weighted normals and the first neighbor. */
function frames(g: Geometry, S: Float64Array, adj: { start: Int32Array; nb: Int32Array }): Float64Array {
  const n = g.numPoints, N = new Float64Array(n * 3), F = new Float64Array(n * 9);
  for (const p of g.prims) {
    if (!p.closed || p.pts.length < 3) continue;
    let nx = 0, ny = 0, nz = 0;
    for (let k = 0; k < p.pts.length; k++) {
      const a = p.pts[k] * 3, b = p.pts[(k + 1) % p.pts.length] * 3;
      (nx += (S[a + 1] - S[b + 1]) * (S[a + 2] + S[b + 2])), (ny += (S[a + 2] - S[b + 2]) * (S[a] + S[b])), (nz += (S[a] - S[b]) * (S[a + 1] + S[b + 1]));
    }
    for (const i of p.pts) (N[i * 3] += nx), (N[i * 3 + 1] += ny), (N[i * 3 + 2] += nz);
  }
  for (let i = 0; i < n; i++) {
    let nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2], l = Math.hypot(nx, ny, nz);
    const o = i * 9;
    if (l < 1e-12 || adj.start[i] === adj.start[i + 1]) { (F[o] = 1), (F[o + 4] = 1), (F[o + 8] = 1); continue; }
    (nx /= l), (ny /= l), (nz /= l);
    const j = adj.nb[adj.start[i]] * 3;
    let tx = S[j] - S[i * 3], ty = S[j + 1] - S[i * 3 + 1], tz = S[j + 2] - S[i * 3 + 2];
    const d = tx * nx + ty * ny + tz * nz;
    (tx -= d * nx), (ty -= d * ny), (tz -= d * nz);
    const tl = Math.hypot(tx, ty, tz);
    if (tl < 1e-12) { (F[o] = 1), (F[o + 4] = 1), (F[o + 8] = 1); continue; }
    (tx /= tl), (ty /= tl), (tz /= tl);
    F.set([tx, ty, tz, ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx, nx, ny, nz], o);
  }
  return F;
}

/**
 * Delta Mush: smooths the rest and the deformed mesh the same way, stores each rest point's offset from its smoothed
 * position in a local frame, and re-applies it on the smoothed deformed mesh. Identity when deformed = rest.
 */
export function deltaMush(rest: Geometry, def: ArrayLike<number>, iterations: number, step: number): number[] {
  const adj = neighbors(rest), Sr = smooth(rest.P, adj, iterations, step), Sd = smooth(def, adj, iterations, step);
  const Fr = frames(rest, Sr, adj), Fd = frames(rest, Sd, adj), P = rest.P, out = new Array<number>(P.length);
  for (let i = 0; i < P.length / 3; i++) {
    const o = i * 9, ex = P[i * 3] - Sr[i * 3], ey = P[i * 3 + 1] - Sr[i * 3 + 1], ez = P[i * 3 + 2] - Sr[i * 3 + 2];
    const l0 = Fr[o] * ex + Fr[o + 1] * ey + Fr[o + 2] * ez, l1 = Fr[o + 3] * ex + Fr[o + 4] * ey + Fr[o + 5] * ez, l2 = Fr[o + 6] * ex + Fr[o + 7] * ey + Fr[o + 8] * ez;
    for (let c = 0; c < 3; c++) out[i * 3 + c] = Sd[i * 3 + c] + l0 * Fd[o + c] + l1 * Fd[o + 3 + c] + l2 * Fd[o + 6 + c];
  }
  return out;
}

// ------------------------------------------------------------------------------- curves

export type CurveFrames = { P: Float64Array; T: Float64Array; U: Float64Array; s: Float64Array; length: number };

/** Rotation-minimizing frames at the vertices of a polyline: unit tangent T and up U (projected along from `up`), arc lengths s. */
export function curveFrames(pts: ArrayLike<number>, up: number[]): CurveFrames {
  const n = pts.length / 3, P = Float64Array.from(pts), T = new Float64Array(n * 3), U = new Float64Array(n * 3), s = new Float64Array(n);
  for (let i = 1; i < n; i++) s[i] = s[i - 1] + Math.hypot(P[i * 3] - P[i * 3 - 3], P[i * 3 + 1] - P[i * 3 - 2], P[i * 3 + 2] - P[i * 3 - 1]);
  let u = up.slice();
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    let t = [0, 1, 2].map((c) => P[b * 3 + c] - P[a * 3 + c]), l = Math.hypot(t[0], t[1], t[2]);
    t = l > 1e-12 ? t.map((c) => c / l) : i ? Array.from(T.subarray(i * 3 - 3, i * 3)) : [0, 0, 1];
    T.set(t, i * 3);
    // project the previous up onto the new normal plane (parallel transport for gently turning curves)
    let d = u[0] * t[0] + u[1] * t[1] + u[2] * t[2], v = u.map((c, k) => c - d * t[k]);
    l = Math.hypot(v[0], v[1], v[2]);
    if (l < 1e-6) {
      v = Math.abs(t[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      d = v[0] * t[0] + v[1] * t[1] + v[2] * t[2];
      v = v.map((c, k) => c - d * t[k]);
      l = Math.hypot(v[0], v[1], v[2]);
    }
    u = v.map((c) => c / l);
    U.set(u, i * 3);
  }
  return { P, T, U, s, length: s[n - 1] };
}

/**
 * Position C and orthonormal frame (T, U, S = U × T) at vertex parameter u (segment index + fraction); beyond the
 * ends the curve continues straight along its end tangents.
 */
export function frameAtParam(cf: CurveFrames, u: number, out: Float64Array) {
  const n = cf.s.length, i = Math.min(n - 2, Math.max(0, Math.floor(u))), f = u - i, { P, T, U } = cf;
  if (n < 2) return void out.set([P[0] ?? 0, P[1] ?? 0, P[2] ?? 0, 0, 0, 1, 0, 1, 0, 1, 0, 0]);
  const inside = f >= 0 && f <= 1, e = f < 0 ? 0 : 1, fe = f < 0 ? f : f - 1;
  for (let c = 0; c < 3; c++) {
    out[c] = inside ? P[i * 3 + c] + (P[i * 3 + 3 + c] - P[i * 3 + c]) * f : P[(i + e) * 3 + c] + fe * (P[i * 3 + 3 + c] - P[i * 3 + c]);
    out[3 + c] = inside ? T[i * 3 + c] + (T[i * 3 + 3 + c] - T[i * 3 + c]) * f : T[(i + e) * 3 + c];
    out[6 + c] = inside ? U[i * 3 + c] + (U[i * 3 + 3 + c] - U[i * 3 + c]) * f : U[(i + e) * 3 + c];
  }
  let l = Math.hypot(out[3], out[4], out[5]) || 1;
  for (let c = 3; c < 6; c++) out[c] /= l;
  const d = out[6] * out[3] + out[7] * out[4] + out[8] * out[5];
  for (let c = 0; c < 3; c++) out[6 + c] -= d * out[3 + c];
  l = Math.hypot(out[6], out[7], out[8]) || 1;
  for (let c = 6; c < 9; c++) out[c] /= l;
  // S = U × T
  out[9] = out[7] * out[5] - out[8] * out[4], out[10] = out[8] * out[3] - out[6] * out[5], out[11] = out[6] * out[4] - out[7] * out[3];
}

/** Vertex parameter at arc length s (linear beyond the ends). */
export function paramAtLength(cf: CurveFrames, s: number): number {
  const S = cf.s, n = S.length;
  if (n < 2) return 0;
  if (s <= 0) return s / (S[1] || 1);
  if (s >= S[n - 1]) return n - 1 + (s - S[n - 1]) / (S[n - 1] - S[n - 2] || 1);
  let a = 0, b = n - 1;
  while (b - a > 1) {
    const m = (a + b) >> 1;
    S[m] <= s ? (a = m) : (b = m);
  }
  return a + (s - S[a]) / (S[b] - S[a] || 1);
}

/** Closest point on a polyline: vertex parameter and distance. */
export function closestParam(cf: CurveFrames, x: number, y: number, z: number): [number, number] {
  const P = cf.P;
  let best = 0, bd = Infinity;
  for (let i = 0; i + 1 < cf.s.length; i++) {
    const ax = P[i * 3], ay = P[i * 3 + 1], az = P[i * 3 + 2], dx = P[i * 3 + 3] - ax, dy = P[i * 3 + 4] - ay, dz = P[i * 3 + 5] - az;
    const l2 = dx * dx + dy * dy + dz * dz, t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / l2)) : 0;
    const d = Math.hypot(x - ax - dx * t, y - ay - dy * t, z - az - dz * t);
    if (d < bd) (bd = d), (best = i + t);
  }
  return [best, bd];
}
