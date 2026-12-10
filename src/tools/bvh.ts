// Bounding volume hierarchy over triangles for ray casts (ambient occlusion, projection onto meshes).
import type { Geometry } from '../core/geometry.ts';
import { triangles } from '../vol/grid.ts';

/** Median-split BVH over triangles (9 floats each), two-sided hits. */
export class BVH {
  readonly T: Float64Array;
  private box: number[] = []; // 6 per node: min xyz, max xyz
  private a: number[] = []; // inner: left child; leaf: first triangle
  private b: number[] = []; // inner: right child; leaf: -(triangle count)

  /** BVH of the closed polygons of `g` (packed prims unpacked). */
  static of(g: Geometry): BVH {
    return new BVH(triangles(g.unpack()));
  }

  constructor(tri: Float64Array) {
    const n = tri.length / 9, idx = Array.from({ length: n }, (_, i) => i), cen = new Float64Array(n * 3), order: number[] = [];
    for (let i = 0; i < n * 3; i++) cen[i] = tri[(i / 3 | 0) * 9 + (i % 3)] + tri[(i / 3 | 0) * 9 + 3 + (i % 3)] + tri[(i / 3 | 0) * 9 + 6 + (i % 3)];
    const build = (s: number, e: number): number => {
      const node = this.a.length, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], clo = [...lo], chi = [...hi];
      for (let i = s; i < e; i++)
        for (let k = 0; k < 9; k++) {
          const v = tri[idx[i] * 9 + k], c = cen[idx[i] * 3 + (k % 3)];
          lo[k % 3] = Math.min(lo[k % 3], v), hi[k % 3] = Math.max(hi[k % 3], v), clo[k % 3] = Math.min(clo[k % 3], c), chi[k % 3] = Math.max(chi[k % 3], c);
        }
      this.box.push(...lo, ...hi), this.a.push(0), this.b.push(0);
      if (e - s <= 4) {
        this.a[node] = order.length, this.b[node] = -(e - s);
        for (let i = s; i < e; i++) order.push(idx[i]);
        return node;
      }
      const ax = [0, 1, 2].reduce((m, k) => (chi[k] - clo[k] > chi[m] - clo[m] ? k : m), 0);
      const part = idx.slice(s, e).sort((x, y) => cen[x * 3 + ax] - cen[y * 3 + ax] || x - y);
      for (let i = s; i < e; i++) idx[i] = part[i - s];
      const m = (s + e) >> 1, l = build(s, m), r = build(m, e);
      this.a[node] = l, this.b[node] = r;
      return node;
    };
    if (n) build(0, n);
    this.T = new Float64Array(n * 9);
    order.forEach((t, i) => this.T.set(tri.subarray(t * 9, t * 9 + 9), i * 9));
  }

  get count(): number {
    return this.T.length / 9;
  }

  /** Distance t in (0, tmax) to the nearest triangle hit by the ray o + t·d, or Infinity. `any` returns the first hit found. */
  cast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tmax = Infinity, any = false): number {
    if (!this.a.length) return Infinity;
    const T = this.T, B = this.box, ix = 1 / dx, iy = 1 / dy, iz = 1 / dz, st = [0];
    let best = tmax;
    while (st.length) {
      const n = st.pop()!, o = n * 6;
      let t0 = 0, t1 = best, u = (B[o] - ox) * ix, w = (B[o + 3] - ox) * ix;
      t0 = Math.max(t0, Math.min(u, w)), t1 = Math.min(t1, Math.max(u, w));
      (u = (B[o + 1] - oy) * iy), (w = (B[o + 4] - oy) * iy);
      t0 = Math.max(t0, Math.min(u, w)), t1 = Math.min(t1, Math.max(u, w));
      (u = (B[o + 2] - oz) * iz), (w = (B[o + 5] - oz) * iz);
      t0 = Math.max(t0, Math.min(u, w)), t1 = Math.min(t1, Math.max(u, w));
      if (t0 > t1) continue;
      if (this.b[n] >= 0) { st.push(this.a[n], this.b[n]); continue; }
      for (let t = this.a[n], e = t - this.b[n]; t < e; t++) {
        // Möller–Trumbore
        const k = t * 9, ax = T[k], ay = T[k + 1], az = T[k + 2];
        const e1x = T[k + 3] - ax, e1y = T[k + 4] - ay, e1z = T[k + 5] - az, e2x = T[k + 6] - ax, e2y = T[k + 7] - ay, e2z = T[k + 8] - az;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x, det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-20) continue;
        const inv = 1 / det, sx = ox - ax, sy = oy - ay, sz = oz - az, bu = (sx * px + sy * py + sz * pz) * inv;
        if (bu < 0 || bu > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x, bv = (dx * qx + dy * qy + dz * qz) * inv;
        if (bv < 0 || bu + bv > 1) continue;
        const h = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (h > 1e-9 && h < best) {
          best = h;
          if (any) return h;
        }
      }
    }
    return best < tmax ? best : Infinity;
  }
}
