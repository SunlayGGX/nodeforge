// Two-level ray acceleration over a RenderScene: a BVH per geometry (BLAS: triangles, then spheres, then tubes) and a
// BVH over the instances (TLAS). Instance 0 is the world geometry (identity); packed prims are instances of shared
// payloads, so copies cost one transform each instead of a copy of their triangles. No DOM.
import { BVH } from './bvh.ts';
import type { RGeo, RenderScene } from './scene_export.ts';

export const TRI = 0, SPH = 1, TUB = 2;
const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** Primitive boxes (min xyz, max xyz): triangles, spheres, tubes; moving primitives cover both shutter ends. */
export function primBoxes(g: RGeo): Float32Array {
  const nt = g.mat.length, S = g.spheres, C = g.tubes, ns = S?.mat.length ?? 0, nc = C?.mat.length ?? 0;
  const b = new Float32Array((nt + ns + nc) * 6).fill(Infinity);
  for (let i = 0; i < b.length; i += 6) b[i + 3] = b[i + 4] = b[i + 5] = -Infinity;
  const grow = (i: number, x: number, y: number, z: number, r: number) => {
    const k = i * 6;
    b[k] = Math.min(b[k], x - r), b[k + 1] = Math.min(b[k + 1], y - r), b[k + 2] = Math.min(b[k + 2], z - r);
    b[k + 3] = Math.max(b[k + 3], x + r), b[k + 4] = Math.max(b[k + 4], y + r), b[k + 5] = Math.max(b[k + 5], z + r);
  };
  const P = g.pos, V = g.vel;
  for (let i = 0; i < nt; i++) for (let k = i * 9; k < i * 9 + 9; k += 3) {
    grow(i, P[k], P[k + 1], P[k + 2], 0);
    if (V) grow(i, P[k] + V[k], P[k + 1] + V[k + 1], P[k + 2] + V[k + 2], 0);
  }
  for (let i = 0; i < ns; i++) {
    const p = S!.p, k = i * 4, v = S!.vel;
    grow(nt + i, p[k], p[k + 1], p[k + 2], p[k + 3]);
    if (v) grow(nt + i, p[k] + v[i * 3], p[k + 1] + v[i * 3 + 1], p[k + 2] + v[i * 3 + 2], p[k + 3]);
  }
  for (let i = 0; i < nc; i++) {
    const p = C!.p, k = i * 8, v = C!.vel, r = (p[k + 3] + p[k + 7]) / 2;
    for (const [e, w] of [[0, 0], [4, 3]]) {
      grow(nt + ns + i, p[k + e], p[k + e + 1], p[k + e + 2], r);
      if (v) grow(nt + ns + i, p[k + e] + v[i * 6 + w], p[k + e + 1] + v[i * 6 + w + 1], p[k + e + 2] + v[i * 6 + w + 2], r);
    }
  }
  return b;
}

/** Inverse of a row-major 3x4 affine matrix. */
export function invert34(m: ArrayLike<number>, out: Float32Array = new Float32Array(12)): Float32Array {
  const [a, b, c, tx, d, e, f, ty, g, h, i, tz] = Array.from(m);
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C || 1e-30;
  const r = [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((x) => x / det);
  for (let k = 0; k < 3; k++) out.set([r[k * 3], r[k * 3 + 1], r[k * 3 + 2], -(r[k * 3] * tx + r[k * 3 + 1] * ty + r[k * 3 + 2] * tz)], k * 4);
  return out;
}

export type Blas = { g: RGeo; bvh: BVH; nt: number; ns: number };
/** World-space shading data of a hit. T/B: unit uv tangents (zero without uvs). */
export type Surf = { p: number[]; ng: number[]; n: number[]; uv: number[]; cd: number[]; mat: number; obj: number; T: number[]; B: number[] };

const unit = (x: number, y: number, z: number) => { const l = Math.hypot(x, y, z); return l > 0 ? [x / l, y / l, z / l] : [0, 0, 0]; };

export class Accel {
  readonly blas: Blas[];
  /** per instance: BLAS index, object, material override, inverse 3x4 at shutter open (and close), forward 3x4, Cd tint */
  readonly ib: Int32Array; readonly iobj: Int32Array; readonly imat: Int32Array;
  readonly inv: Float32Array; readonly inv1: Float32Array | null; readonly fwd: Float32Array; readonly fwd1: Float32Array | null; readonly icd: Float32Array;
  readonly tlas: BVH;
  /** Max absolute world coordinate (for ray offsets). */
  readonly extent: number;
  // last hit (set by intersect)
  t = Infinity; u = 0; v = 0; prim = -1; kind = TRI; inst = -1;
  private tst = new Int32Array(64);
  private bst = new Int32Array(64);
  private m = new Float32Array(12);

  constructor(rs: RenderScene) {
    const geos: RGeo[] = [rs, ...(rs.protos ?? [])], I = rs.instances, n = 1 + (I?.proto.length ?? 0);
    this.blas = geos.map((g) => { const bvh = new BVH(g.pos, primBoxes(g)); return { g, bvh, nt: g.mat.length, ns: g.spheres?.mat.length ?? 0 }; });
    this.ib = new Int32Array(n), this.iobj = new Int32Array(n).fill(-1), this.imat = new Int32Array(n).fill(-1);
    this.fwd = new Float32Array(n * 12), this.inv = new Float32Array(n * 12), this.icd = new Float32Array(n * 3).fill(1);
    this.fwd.set(IDENT), this.inv.set(IDENT);
    this.fwd1 = I?.xf1 ? new Float32Array(n * 12) : null;
    this.inv1 = I?.xf1 ? new Float32Array(n * 12) : null;
    this.fwd1?.set(IDENT), this.inv1?.set(IDENT);
    for (let k = 1; k < n; k++) {
      const j = k - 1;
      this.ib[k] = I!.proto[j] + 1, this.iobj[k] = I!.obj[j], this.imat[k] = I!.mat[j];
      this.icd.set(I!.cd.subarray(j * 3, j * 3 + 3), k * 3);
      this.fwd.set(I!.xf.subarray(j * 12, j * 12 + 12), k * 12);
      invert34(I!.xf.subarray(j * 12, j * 12 + 12), this.inv.subarray(k * 12, k * 12 + 12));
      if (I!.xf1) {
        this.fwd1!.set(I!.xf1.subarray(j * 12, j * 12 + 12), k * 12);
        invert34(I!.xf1.subarray(j * 12, j * 12 + 12), this.inv1!.subarray(k * 12, k * 12 + 12));
      }
    }
    // TLAS over the payload root boxes, transformed at both shutter ends
    const tb = new Float32Array(n * 6);
    let ext = 1;
    for (let k = 0; k < n; k++) {
      const r = this.blas[this.ib[k]].bvh.bounds, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      if (r[0] <= r[3]) for (const M of [this.fwd, this.fwd1 ?? this.fwd]) for (let c = 0; c < 8; c++) {
        const x = r[c & 1 ? 3 : 0], y = r[c & 2 ? 4 : 1], z = r[c & 4 ? 5 : 2];
        for (let a = 0; a < 3; a++) {
          const w = M[k * 12 + a * 4] * x + M[k * 12 + a * 4 + 1] * y + M[k * 12 + a * 4 + 2] * z + M[k * 12 + a * 4 + 3];
          lo[a] = Math.min(lo[a], w), hi[a] = Math.max(hi[a], w);
        }
      }
      tb.set([...lo, ...hi], k * 6);
      for (let a = 0; a < 3; a++) if (lo[a] <= hi[a]) ext = Math.max(ext, Math.abs(lo[a]), Math.abs(hi[a]));
    }
    this.tlas = new BVH(new Float32Array(0), tb, 1); // one instance per leaf: the GPU enters it without an inner loop
    this.extent = ext;
  }

  /** World → object matrix of instance k at shutter time (inverse matrices are lerped: exact for translation). */
  private toObj(k: number, time: number): Float32Array {
    const m = this.m, a = this.inv, b = this.inv1;
    for (let i = 0; i < 12; i++) m[i] = b ? a[k * 12 + i] + (b[k * 12 + i] - a[k * 12 + i]) * time : a[k * 12 + i];
    return m;
  }

  /** Nearest hit with t in (0, tmax) at shutter time `time`; sets t/u/v/prim/kind/inst. `anyHit` stops at the first one. */
  intersect(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tmax = Infinity, anyHit = false, time = 0): boolean {
    const T = this.tlas, B = T.bounds, st = this.tst;
    const ix = 1 / (dx || 1e-20), iy = 1 / (dy || 1e-20), iz = 1 / (dz || 1e-20);
    let best = tmax, hit = false, sp = 0, prim = -1, kind = TRI, inst = -1, hu = 0, hv = 0;
    st[sp++] = 0;
    while (sp) {
      const node = st[--sp], k6 = node * 6;
      let t0 = (B[k6] - ox) * ix, t1 = (B[k6 + 3] - ox) * ix;
      let lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
      t0 = (B[k6 + 1] - oy) * iy; t1 = (B[k6 + 4] - oy) * iy;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      t0 = (B[k6 + 2] - oz) * iz; t1 = (B[k6 + 5] - oz) * iz;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      if (!(hi >= lo && hi > 0 && lo < best)) continue;
      const c = T.count[node];
      if (!c) { st[sp++] = T.child[node] + 1, st[sp++] = T.child[node]; continue; }
      for (let j = T.child[node], e = j + c; j < e; j++) {
        const k = T.order[j];
        let lox = ox, loy = oy, loz = oz, ldx = dx, ldy = dy, ldz = dz;
        if (k) {
          const m = this.toObj(k, time);
          lox = m[0] * ox + m[1] * oy + m[2] * oz + m[3], loy = m[4] * ox + m[5] * oy + m[6] * oz + m[7], loz = m[8] * ox + m[9] * oy + m[10] * oz + m[11];
          ldx = m[0] * dx + m[1] * dy + m[2] * dz, ldy = m[4] * dx + m[5] * dy + m[6] * dz, ldz = m[8] * dx + m[9] * dy + m[10] * dz;
        }
        if (this.blasHit(this.ib[k], lox, loy, loz, ldx, ldy, ldz, best, anyHit, time)) {
          best = this.t, hit = true, prim = this.prim, kind = this.kind, inst = k, hu = this.u, hv = this.v;
          if (anyHit) { this.inst = k; return true; }
        }
      }
    }
    this.t = best, this.prim = prim, this.kind = kind, this.inst = inst, this.u = hu, this.v = hv;
    return hit;
  }

  /** Nearest primitive hit inside one BLAS (object-space ray, unnormalized direction: t is the world t). */
  private blasHit(bi: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, best: number, anyHit: boolean, time: number): boolean {
    const { bvh, g, nt, ns } = this.blas[bi], B = bvh.bounds, st = this.bst;
    if (!bvh.order.length) return false;
    const ix = 1 / (dx || 1e-20), iy = 1 / (dy || 1e-20), iz = 1 / (dz || 1e-20);
    const P = g.pos, V = time ? g.vel : undefined, S = g.spheres, C = g.tubes, dd = dx * dx + dy * dy + dz * dz;
    let hit = false, sp = 0;
    st[sp++] = 0;
    while (sp) {
      const node = st[--sp], k6 = node * 6;
      let t0 = (B[k6] - ox) * ix, t1 = (B[k6 + 3] - ox) * ix;
      let lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
      t0 = (B[k6 + 1] - oy) * iy; t1 = (B[k6 + 4] - oy) * iy;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      t0 = (B[k6 + 2] - oz) * iz; t1 = (B[k6 + 5] - oz) * iz;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      if (!(hi >= lo && hi > 0 && lo < best)) continue;
      const c = bvh.count[node];
      if (!c) { st[sp++] = bvh.child[node] + 1, st[sp++] = bvh.child[node]; continue; }
      for (let j = bvh.child[node], e = j + c; j < e; j++) {
        const p = bvh.order[j];
        let t = -1, hu = 0, hv = 0;
        if (p < nt) {
          const q = p * 9;
          let v0x = P[q], v0y = P[q + 1], v0z = P[q + 2], e1x = P[q + 3] - v0x, e1y = P[q + 4] - v0y, e1z = P[q + 5] - v0z, e2x = P[q + 6] - v0x, e2y = P[q + 7] - v0y, e2z = P[q + 8] - v0z;
          if (V) {
            v0x += V[q] * time, v0y += V[q + 1] * time, v0z += V[q + 2] * time;
            e1x += (V[q + 3] - V[q]) * time, e1y += (V[q + 4] - V[q + 1]) * time, e1z += (V[q + 5] - V[q + 2]) * time;
            e2x += (V[q + 6] - V[q]) * time, e2y += (V[q + 7] - V[q + 1]) * time, e2z += (V[q + 8] - V[q + 2]) * time;
          }
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (det > -1e-14 && det < 1e-14) continue;
          const inv = 1 / det, tx = ox - v0x, ty = oy - v0y, tz = oz - v0z;
          hu = (tx * px + ty * py + tz * pz) * inv;
          if (hu < 0 || hu > 1) continue;
          const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
          hv = (dx * qx + dy * qy + dz * qz) * inv;
          if (hv < 0 || hu + hv > 1) continue;
          t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        } else if (p < nt + ns) {
          const i = p - nt, k = i * 4, sv = time && S!.vel ? time : 0;
          const ocx = ox - S!.p[k] - (sv && S!.vel![i * 3] * sv), ocy = oy - S!.p[k + 1] - (sv && S!.vel![i * 3 + 1] * sv), ocz = oz - S!.p[k + 2] - (sv && S!.vel![i * 3 + 2] * sv);
          t = sphere(ocx, ocy, ocz, dx, dy, dz, dd, S!.p[k + 3], best);
        } else {
          const i = p - nt - ns, k = i * 8, cp = C!.p, cv = time && C!.vel ? C!.vel : null;
          const ax = cp[k] + (cv ? cv[i * 6] * time : 0), ay = cp[k + 1] + (cv ? cv[i * 6 + 1] * time : 0), az = cp[k + 2] + (cv ? cv[i * 6 + 2] * time : 0);
          const bx = cp[k + 4] + (cv ? cv[i * 6 + 3] * time : 0), by = cp[k + 5] + (cv ? cv[i * 6 + 4] * time : 0), bz = cp[k + 6] + (cv ? cv[i * 6 + 5] * time : 0);
          t = capsule(ox, oy, oz, dx, dy, dz, dd, ax, ay, az, bx, by, bz, (cp[k + 3] + cp[k + 7]) / 2);
        }
        if (t > 0 && t < best) {
          best = t, hit = true, this.prim = p < nt ? p : p < nt + ns ? p - nt : p - nt - ns, this.kind = p < nt ? TRI : p < nt + ns ? SPH : TUB, this.u = hu, this.v = hv;
          if (anyHit) break;
        }
      }
      if (hit && anyHit) break;
    }
    this.t = best;
    return hit;
  }

  /** World-space shading data of the last hit for the ray o + t·d at shutter time `time`. */
  surface(o: number[], d: number[], time: number): Surf {
    const k = this.inst, { g } = this.blas[this.ib[k]], i = this.prim, t = this.t, m = this.toObj(k, time);
    const lo = [0, 1, 2].map((a) => m[a * 4] * o[0] + m[a * 4 + 1] * o[1] + m[a * 4 + 2] * o[2] + m[a * 4 + 3]);
    const ld = [0, 1, 2].map((a) => m[a * 4] * d[0] + m[a * 4 + 1] * d[1] + m[a * 4 + 2] * d[2]);
    const q = lo.map((x, a) => x + ld[a] * t); // object-space hit point
    let ng: number[], n: number[], uv = [0, 0], cd: number[], mat: number, obj: number, T = [0, 0, 0], Bt = [0, 0, 0];
    if (this.kind === TRI) {
      const P = g.pos, N = g.nrm, s = i * 9, u = this.u, v = this.v, w = 1 - u - v, V = time ? g.vel : undefined;
      const vx = (c: number) => P[s + c] + (V ? V[s + c] * time : 0);
      const e1 = [0, 1, 2].map((a) => vx(3 + a) - vx(a)), e2 = [0, 1, 2].map((a) => vx(6 + a) - vx(a));
      ng = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      n = [0, 1, 2].map((a) => N[s + a] * w + N[s + 3 + a] * u + N[s + 6 + a] * v);
      cd = [0, 1, 2].map((a) => g.col[s + a] * w + g.col[s + 3 + a] * u + g.col[s + 6 + a] * v);
      const U = g.uv, r = i * 6;
      uv = [U[r] * w + U[r + 2] * u + U[r + 4] * v, U[r + 1] * w + U[r + 3] * u + U[r + 5] * v];
      const du1 = U[r + 2] - U[r], dv1 = U[r + 3] - U[r + 1], du2 = U[r + 4] - U[r], dv2 = U[r + 5] - U[r + 1], det = du1 * dv2 - dv1 * du2;
      if (det) T = [0, 1, 2].map((a) => (e1[a] * dv2 - e2[a] * dv1) / det), Bt = [0, 1, 2].map((a) => (e2[a] * du1 - e1[a] * du2) / det);
      mat = g.mat[i], obj = g.obj?.[i] ?? -1;
    } else if (this.kind === SPH) {
      const S = g.spheres!, c = [0, 1, 2].map((a) => S.p[i * 4 + a] + (time && S.vel ? S.vel[i * 3 + a] * time : 0));
      n = ng = q.map((x, a) => x - c[a]);
      cd = Array.from(S.col.subarray(i * 3, i * 3 + 3)), mat = S.mat[i], obj = S.obj[i];
    } else {
      const C = g.tubes!, cp = C.p, cv = time && C.vel ? C.vel : null;
      const a0 = [0, 1, 2].map((a) => cp[i * 8 + a] + (cv ? cv[i * 6 + a] * time : 0)), b0 = [0, 1, 2].map((a) => cp[i * 8 + 4 + a] + (cv ? cv[i * 6 + 3 + a] * time : 0));
      const ba = b0.map((x, a) => x - a0[a]), bb = ba[0] * ba[0] + ba[1] * ba[1] + ba[2] * ba[2] || 1;
      const s = Math.min(1, Math.max(0, ((q[0] - a0[0]) * ba[0] + (q[1] - a0[1]) * ba[1] + (q[2] - a0[2]) * ba[2]) / bb));
      n = ng = q.map((x, a) => x - a0[a] - ba[a] * s);
      cd = [0, 1, 2].map((a) => C.col[i * 6 + a] * (1 - s) + C.col[i * 6 + 3 + a] * s), uv = [s, 0], mat = C.mat[i], obj = C.obj[i];
      T = ba;
    }
    // object → world: normals by the inverse transpose, tangents by the forward matrix (lerped like the inverse)
    const nW = (x: number[]) => unit(m[0] * x[0] + m[4] * x[1] + m[8] * x[2], m[1] * x[0] + m[5] * x[1] + m[9] * x[2], m[2] * x[0] + m[6] * x[1] + m[10] * x[2]);
    const F = this.fwd, F1 = this.fwd1, f = (j: number) => (F1 ? F[k * 12 + j] + (F1[k * 12 + j] - F[k * 12 + j]) * time : F[k * 12 + j]);
    const tW = (x: number[]) => unit(f(0) * x[0] + f(1) * x[1] + f(2) * x[2], f(4) * x[0] + f(5) * x[1] + f(6) * x[2], f(8) * x[0] + f(9) * x[1] + f(10) * x[2]);
    if (k) {
      if (this.imat[k] >= 0) mat = this.imat[k];
      obj = this.iobj[k];
      for (let a = 0; a < 3; a++) cd[a] *= this.icd[k * 3 + a];
    }
    return { p: [0, 1, 2].map((a) => o[a] + d[a] * t), ng: nW(ng), n: nW(n), uv, cd, mat, obj, T: tW(T), B: tW(Bt) };
  }
}

/** Ray (origin relative to the center, unnormalized d, dd = d·d) vs sphere: nearest t in (0, tmax), else -1. */
export function sphere(ocx: number, ocy: number, ocz: number, dx: number, dy: number, dz: number, dd: number, r: number, tmax: number): number {
  const b = ocx * dx + ocy * dy + ocz * dz, c = ocx * ocx + ocy * ocy + ocz * ocz - r * r, h = b * b - dd * c;
  if (h < 0) return -1;
  const sq = Math.sqrt(h);
  let t = (-b - sq) / dd;
  if (t <= 0) t = (-b + sq) / dd; // inside: the far side
  return t > 0 && t < tmax ? t : -1;
}

/** Ray vs capsule a–b of radius r (entry hit only: tubes are seen from outside). */
export function capsule(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, dd: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number): number {
  const bax = bx - ax, bay = by - ay, baz = bz - az, oax = ox - ax, oay = oy - ay, oaz = oz - az;
  const baba = bax * bax + bay * bay + baz * baz, bard = bax * dx + bay * dy + baz * dz, baoa = bax * oax + bay * oay + baz * oaz;
  const rdoa = dx * oax + dy * oay + dz * oaz, oaoa = oax * oax + oay * oay + oaz * oaz;
  const a = baba * dd - bard * bard, b = baba * rdoa - baoa * bard, c = baba * oaoa - baoa * baoa - r * r * baba, h = b * b - a * c;
  if (h < 0) return -1;
  if (a > 1e-12 * baba * dd) {
    const t = (-b - Math.sqrt(h)) / a, y = baoa + t * bard;
    if (y > 0 && y < baba) return t;
  }
  // end caps: the nearer entry into the spheres at a and b (rays along the axis only hit caps)
  const cap = (cx: number, cy: number, cz: number) => {
    const b2 = dx * cx + dy * cy + dz * cz, h2 = b2 * b2 - dd * (cx * cx + cy * cy + cz * cz - r * r);
    return h2 > 0 ? (-b2 - Math.sqrt(h2)) / dd : -1;
  };
  const ta = cap(oax, oay, oaz), tb = cap(ox - bx, oy - by, oz - bz);
  return ta > 0 && (tb <= 0 || ta < tb) ? ta : tb;
}
