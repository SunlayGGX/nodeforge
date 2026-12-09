// Particle surfacing: kernel splat into a node grid, then marching tetrahedra (6 tets per cube, no case tables needed).
import { Geometry } from '../core/geometry.ts';

export type Field = { f: Float32Array; res: [number, number, number]; origin: number[]; dx: number };

/** Splats particles with kernel (1 - d^2/R^2)^3, normalized so a filled region at spacing `sep` reads ~1. */
export function splat(P: ArrayLike<number>, R: number, dx: number, sep: number, maxNodes = 4e6): Field {
  const n = P.length / 3, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) (lo[c] = Math.min(lo[c], P[i * 3 + c])), (hi[c] = Math.max(hi[c], P[i * 3 + c]));
  const pad = R + dx * 2;
  let res = [0, 1, 2].map((c) => Math.ceil((hi[c] - lo[c] + 2 * pad) / dx) + 1);
  // keep memory bounded: coarsen the grid when the particle cloud is large
  const k = Math.cbrt((res[0] * res[1] * res[2]) / maxNodes);
  if (k > 1) (dx *= k), (res = [0, 1, 2].map((c) => Math.ceil((hi[c] - lo[c] + 2 * pad) / dx) + 1));
  const [nx, ny, nz] = res, origin = lo.map((v) => v - pad), f = new Float32Array(nx * ny * nz);
  const norm = (315 * sep ** 3) / (64 * Math.PI * R ** 3), r2 = R * R, rc = Math.ceil(R / dx);
  for (let p = 0; p < n; p++) {
    const x = P[p * 3], y = P[p * 3 + 1], z = P[p * 3 + 2];
    const ci = Math.round((x - origin[0]) / dx), cj = Math.round((y - origin[1]) / dx), ck = Math.round((z - origin[2]) / dx);
    for (let k = Math.max(0, ck - rc); k <= Math.min(nz - 1, ck + rc); k++) {
      const dz = origin[2] + k * dx - z;
      for (let j = Math.max(0, cj - rc); j <= Math.min(ny - 1, cj + rc); j++) {
        const dy = origin[1] + j * dx - y, dyz = dy * dy + dz * dz;
        if (dyz >= r2) continue;
        for (let i = Math.max(0, ci - rc); i <= Math.min(nx - 1, ci + rc); i++) {
          const ddx = origin[0] + i * dx - x, d2 = ddx * ddx + dyz;
          if (d2 < r2) { const t = 1 - d2 / r2; f[(k * ny + j) * nx + i] += t * t * t * norm; }
        }
      }
    }
  }
  return { f, res: res as [number, number, number], origin, dx };
}

const TETS = [[0, 1, 3, 7], [0, 3, 2, 7], [0, 2, 6, 7], [0, 6, 4, 7], [0, 4, 5, 7], [0, 5, 1, 7]];

/** Isosurface of a node field at `iso`, triangles facing toward lower values (outward for density fields). */
export function polygonize({ f, res, origin, dx }: Field, iso: number): Geometry {
  const [nx, ny, nz] = res, NN = nx * ny * nz, g = new Geometry(), P = g.P, cache = new Map<number, number>();
  const pos = (id: number, c: number) => origin[c] + dx * (c === 0 ? id % nx : c === 1 ? Math.floor(id / nx) % ny : Math.floor(id / (nx * ny)));
  const vert = (a: number, b: number) => {
    const key = a < b ? a * NN + b : b * NN + a;
    let v = cache.get(key);
    if (v !== undefined) return v;
    const t = Math.min(1, Math.max(0, (iso - f[a]) / (f[b] - f[a])));
    v = P.length / 3;
    for (let c = 0; c < 3; c++) P.push(pos(a, c) + (pos(b, c) - pos(a, c)) * t);
    cache.set(key, v);
    return v;
  };
  const tri = (a: number, b: number, c: number, inside: number) => {
    // orient away from the inside node
    const a3 = a * 3, b3 = b * 3, c3 = c * 3;
    const ex = P[b3] - P[a3], ey = P[b3 + 1] - P[a3 + 1], ez = P[b3 + 2] - P[a3 + 2], hx = P[c3] - P[a3], hy = P[c3 + 1] - P[a3 + 1], hz = P[c3 + 2] - P[a3 + 2];
    const d = (ey * hz - ez * hy) * (P[a3] - pos(inside, 0)) + (ez * hx - ex * hz) * (P[a3 + 1] - pos(inside, 1)) + (ex * hy - ey * hx) * (P[a3 + 2] - pos(inside, 2));
    g.prims.push({ pts: d >= 0 ? [a, b, c] : [a, c, b], closed: true });
  };
  const corner = new Int32Array(8), inn = new Int32Array(4), out = new Int32Array(4);
  for (let k = 0; k < nz - 1; k++)
    for (let j = 0; j < ny - 1; j++)
      for (let i = 0; i < nx - 1; i++) {
        let ins = 0;
        for (let m = 0; m < 8; m++) {
          corner[m] = ((k + (m >> 2)) * ny + j + ((m >> 1) & 1)) * nx + i + (m & 1);
          if (f[corner[m]] > iso) ins++;
        }
        if (ins === 0 || ins === 8) continue;
        for (const T of TETS) {
          let ni = 0, no = 0;
          for (let q = 0; q < 4; q++) {
            const id = corner[T[q]];
            if (f[id] > iso) inn[ni++] = id;
            else out[no++] = id;
          }
          if (ni === 0 || ni === 4) continue;
          if (ni === 1) tri(vert(inn[0], out[0]), vert(inn[0], out[1]), vert(inn[0], out[2]), inn[0]);
          else if (ni === 3) tri(vert(out[0], inn[0]), vert(out[0], inn[1]), vert(out[0], inn[2]), inn[0]);
          else {
            const a = vert(inn[0], out[0]), b = vert(inn[0], out[1]), c = vert(inn[1], out[1]), d = vert(inn[1], out[0]);
            tri(a, b, c, inn[0]), tri(a, c, d, inn[1]);
          }
        }
      }
  return g;
}
