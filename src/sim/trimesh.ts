// Triangle soup in a spatial hash, for closest-point collision queries (Vellum colliders).
import type { Geometry } from '../core/geometry.ts';

/** Fan-triangulates every closed polygon (3+ points) of a geometry into a flat index list. */
export function triangulate(g: Geometry): number[] {
  const t: number[] = [];
  for (const p of g.prims) if (p.closed && p.pts.length >= 3) for (let k = 1; k < p.pts.length - 1; k++) t.push(p.pts[0], p.pts[k], p.pts[k + 1]);
  return t;
}

const hash = (x: number, y: number, z: number, mask: number) => (Math.imul(x, 92837111) ^ Math.imul(y, 689287499) ^ Math.imul(z, 283923481)) & mask;

export class TriMesh {
  readonly P: Float64Array;
  readonly tris: Int32Array;
  readonly N: Float64Array;
  readonly cell: number;
  private mask: number;
  private start: Int32Array;
  private items: Int32Array;
  private stamp: Int32Array;
  private query = 0;
  /** Closest point (0..2) and unit face normal (3..5) of the last hit. */
  readonly hit = new Float64Array(6);

  constructor(P: ArrayLike<number>, tris: ArrayLike<number>) {
    this.P = Float64Array.from(P);
    this.tris = Int32Array.from(tris);
    const nT = this.tris.length / 3, Q = this.P, T = this.tris;
    this.N = new Float64Array(nT * 3);
    this.stamp = new Int32Array(nT);
    let edge = 0;
    for (let t = 0; t < nT; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      const ux = Q[b] - Q[a], uy = Q[b + 1] - Q[a + 1], uz = Q[b + 2] - Q[a + 2];
      const vx = Q[c] - Q[a], vy = Q[c + 1] - Q[a + 1], vz = Q[c + 2] - Q[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      this.N[t * 3] = nx / l, this.N[t * 3 + 1] = ny / l, this.N[t * 3 + 2] = nz / l;
      edge += Math.hypot(ux, uy, uz) + Math.hypot(vx, vy, vz);
    }
    this.cell = Math.max(1e-4, nT ? edge / (2 * nT) : 1);
    // two passes over each triangle's cell range: count, then fill (CSR layout)
    let refs = 0;
    this.eachCell(nT, () => refs++);
    const size = 1 << Math.ceil(Math.log2(Math.max(1024, refs * 2)));
    this.mask = size - 1;
    this.start = new Int32Array(size + 1);
    this.eachCell(nT, (_, h) => this.start[h + 1]++);
    for (let i = 0; i < size; i++) this.start[i + 1] += this.start[i];
    const fill = this.start.slice(0, size);
    this.items = new Int32Array(refs);
    this.eachCell(nT, (t, h) => (this.items[fill[h]++] = t));
  }

  private eachCell(nT: number, fn: (t: number, h: number) => void) {
    const Q = this.P, T = this.tris, c = this.cell;
    for (let t = 0; t < nT; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, d = T[t * 3 + 2] * 3;
      const lo = [0, 1, 2].map((k) => Math.floor(Math.min(Q[a + k], Q[b + k], Q[d + k]) / c));
      const hi = [0, 1, 2].map((k) => Math.floor(Math.max(Q[a + k], Q[b + k], Q[d + k]) / c));
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) fn(t, hash(x, y, z, this.mask));
    }
  }

  /** Nearest triangle within `r` of (x,y,z); writes `hit` and returns the triangle index or -1. */
  closest(x: number, y: number, z: number, r: number): number {
    const c = this.cell, q = ++this.query;
    let best = -1, bd = r * r;
    const x0 = Math.floor((x - r) / c), x1 = Math.floor((x + r) / c), y0 = Math.floor((y - r) / c), y1 = Math.floor((y + r) / c);
    const z0 = Math.floor((z - r) / c), z1 = Math.floor((z + r) / c);
    for (let i = x0; i <= x1; i++)
      for (let j = y0; j <= y1; j++)
        for (let k = z0; k <= z1; k++) {
          const h = hash(i, j, k, this.mask);
          for (let s = this.start[h], e = this.start[h + 1]; s < e; s++) {
            const t = this.items[s];
            if (this.stamp[t] === q) continue;
            this.stamp[t] = q;
            closestOnTri(this.P, this.tris, t, x, y, z, cp);
            const d = (cp[0] - x) ** 2 + (cp[1] - y) ** 2 + (cp[2] - z) ** 2;
            if (d > bd) continue;
            const H = this.hit, N = this.N;
            bd = d, best = t;
            H[0] = cp[0], H[1] = cp[1], H[2] = cp[2], H[3] = N[t * 3], H[4] = N[t * 3 + 1], H[5] = N[t * 3 + 2];
          }
        }
    return best;
  }
}

const cp = new Float64Array(3);

/** Closest point on triangle t to p (Ericson, Real-Time Collision Detection 5.1.5). */
function closestOnTri(P: Float64Array, T: Int32Array, t: number, px: number, py: number, pz: number, out: Float64Array) {
  const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
  const ax = P[a], ay = P[a + 1], az = P[a + 2];
  const abx = P[b] - ax, aby = P[b + 1] - ay, abz = P[b + 2] - az, acx = P[c] - ax, acy = P[c + 1] - ay, acz = P[c + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  const set = (u: number, v: number) => { out[0] = ax + abx * u + acx * v; out[1] = ay + aby * u + acy * v; out[2] = az + abz * u + acz * v; };
  if (d1 <= 0 && d2 <= 0) return set(0, 0);
  const bpx = px - P[b], bpy = py - P[b + 1], bpz = pz - P[b + 2];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return set(1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return set(d1 / (d1 - d3), 0);
  const cpx = px - P[c], cpy = py - P[c + 1], cpz = pz - P[c + 2];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return set(0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return set(0, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return set(1 - w, w);
  }
  const den = 1 / (va + vb + vc);
  return set(vb * den, vc * den);
}
