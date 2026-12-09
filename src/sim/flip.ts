// FLIP/PIC fluid on a MAC grid inside a box container (after M. Müller's "Ten Minute Physics" FLIP, extended to 3D).
import type { Geometry } from '../core/geometry.ts';
import { rng } from '../core/expr.ts';
import { triangulate } from './trimesh.ts';

const AIR = 0, FLUID = 1, SOLID = 2;

export type FlipOpts = {
  gravity: number[]; flipratio: number; viscosity: number; iterations: number;
  minsubsteps: number; maxsubsteps: number; separate: boolean; compensate: boolean;
};

/** Jittered sample points (spacing `sep`) inside a source: closed polygons, a volume (>0, or <=0 for a 'surface' SDF), or its points. */
export function sourcePoints(g: Geometry, sep: number, lo: number[], hi: number[], seed: number): number[] {
  const r = rng(seed + 1), out: number[] = [];
  const tris = triangulate(g), vol = g.volumes[0];
  const inBox = (x: number, y: number, z: number) => x >= lo[0] && y >= lo[1] && z >= lo[2] && x <= hi[0] && y <= hi[1] && z <= hi[2];
  if (!vol && !tris.length) {
    for (let i = 0; i < g.P.length; i += 3) if (inBox(g.P[i], g.P[i + 1], g.P[i + 2])) out.push(g.P[i], g.P[i + 1], g.P[i + 2]);
    return out;
  }
  let a = [0, 1, 2].map((c) => Math.max(lo[c], vol ? vol.min[c] : Infinity)), b = [0, 1, 2].map((c) => Math.min(hi[c], vol ? vol.max[c] : -Infinity));
  if (!vol) {
    const bb = g.bbox();
    a = [Math.max(lo[0], bb.min.x), Math.max(lo[1], bb.min.y), Math.max(lo[2], bb.min.z)];
    b = [Math.min(hi[0], bb.max.x), Math.min(hi[1], bb.max.y), Math.min(hi[2], bb.max.z)];
  }
  const P = g.P;
  const inside = (x: number, y: number, z: number) => {
    if (vol) { const s = vol.sample(x, y, z); return vol.name === 'surface' ? s <= 0 : s > 0.1; }
    // ray parity along +x
    let hits = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const i = tris[t] * 3, j = tris[t + 1] * 3, k = tris[t + 2] * 3;
      const y0 = P[i + 1], z0 = P[i + 2], y1 = P[j + 1], z1 = P[j + 2], y2 = P[k + 1], z2 = P[k + 2];
      if ((y < y0 && y < y1 && y < y2) || (y > y0 && y > y1 && y > y2) || (z < z0 && z < z1 && z < z2) || (z > z0 && z > z1 && z > z2)) continue;
      const d = (y1 - y0) * (z2 - z0) - (y2 - y0) * (z1 - z0);
      if (Math.abs(d) < 1e-14) continue;
      const u = ((y - y0) * (z2 - z0) - (y2 - y0) * (z - z0)) / d, v = ((y1 - y0) * (z - z0) - (y - y0) * (z1 - z0)) / d;
      if (u < 0 || v < 0 || u + v > 1) continue;
      if (P[i] + u * (P[j] - P[i]) + v * (P[k] - P[i]) > x) hits++;
    }
    return (hits & 1) === 1;
  };
  for (let z = a[2] + sep / 2; z < b[2]; z += sep)
    for (let y = a[1] + sep / 2; y < b[1]; y += sep)
      for (let x = a[0] + sep / 2; x < b[0]; x += sep) {
        const px = x + (r() - 0.5) * sep * 0.5, py = y + (r() - 0.5) * sep * 0.5, pz = z + (r() - 0.5) * sep * 0.5;
        if (inBox(px, py, pz) && inside(px, py, pz)) out.push(px, py, pz);
      }
  return out;
}

export class FlipSim {
  n = 0;
  x = new Float64Array(0);
  v = new Float64Array(0);
  id = new Int32Array(0);
  nextId = 0;
  readonly sep: number;
  readonly h: number;
  readonly res: [number, number, number];
  readonly origin: number[];
  /** Particle position limits (container shrunk by the particle radius). */
  readonly lo: number[];
  readonly hi: number[];
  private nc: number;
  private u: Float64Array[];
  private prev: Float64Array[];
  private wsum: Float64Array;
  private type: Uint8Array;
  private dens: Float64Array;
  private count: Int32Array;
  private rest = 0;
  // particle cells for the separation pass (cell size = sep)
  private pres: number[];
  private pstart: Int32Array;
  private pfill: Int32Array;
  private pidx = new Int32Array(0);

  constructor(min: number[], max: number[], sep: number, gridscale: number) {
    this.sep = sep;
    const h = (this.h = sep * gridscale);
    this.res = [0, 1, 2].map((c) => Math.max(1, Math.ceil((max[c] - min[c]) / h)) + 2) as [number, number, number];
    this.origin = min.map((m) => m - h);
    this.lo = min.map((m) => m + sep / 2);
    this.hi = max.map((m) => m - sep / 2);
    const nc = (this.nc = this.res[0] * this.res[1] * this.res[2]);
    this.u = [0, 1, 2].map(() => new Float64Array(nc));
    this.prev = [0, 1, 2].map(() => new Float64Array(nc));
    this.wsum = new Float64Array(nc);
    this.type = new Uint8Array(nc);
    this.dens = new Float64Array(nc);
    this.count = new Int32Array(nc);
    this.pres = [0, 1, 2].map((c) => Math.max(1, Math.ceil((max[c] - min[c]) / sep)));
    this.pstart = new Int32Array(this.pres[0] * this.pres[1] * this.pres[2] + 1);
    this.pfill = new Int32Array(this.pstart.length);
  }

  private reserve(n: number) {
    if (n <= this.x.length / 3) return;
    const cap = Math.max(n, (this.x.length / 3) * 2, 256);
    const x = new Float64Array(cap * 3), v = new Float64Array(cap * 3), id = new Int32Array(cap);
    x.set(this.x), v.set(this.v), id.set(this.id);
    this.x = x, this.v = v, this.id = id, this.pidx = new Int32Array(cap);
  }

  private cellOf(x: number, y: number, z: number) {
    const [nx, ny] = this.res, h = this.h, o = this.origin;
    return (Math.floor((z - o[2]) / h) * ny + Math.floor((y - o[1]) / h)) * nx + Math.floor((x - o[0]) / h);
  }

  /** Adds source points; with `fillOnly`, only into cells that hold fewer particles than a fluid cell should. */
  emit(pts: number[], vel: number[], fillOnly: boolean) {
    const full = Math.max(1, Math.round((this.h / this.sep) ** 3 * 0.75));
    if (fillOnly) {
      this.count.fill(0);
      for (let p = 0; p < this.n; p++) this.count[this.cellOf(this.x[p * 3], this.x[p * 3 + 1], this.x[p * 3 + 2])]++;
    }
    this.reserve(this.n + pts.length / 3);
    for (let i = 0; i < pts.length; i += 3) {
      const x = Math.min(this.hi[0], Math.max(this.lo[0], pts[i])), y = Math.min(this.hi[1], Math.max(this.lo[1], pts[i + 1])), z = Math.min(this.hi[2], Math.max(this.lo[2], pts[i + 2]));
      if (fillOnly) {
        const c = this.cellOf(x, y, z);
        if (this.count[c] >= full) continue;
        this.count[c]++;
      }
      const p = this.n++;
      this.x[p * 3] = x, this.x[p * 3 + 1] = y, this.x[p * 3 + 2] = z;
      this.v[p * 3] = vel[0], this.v[p * 3 + 1] = vel[1], this.v[p * 3 + 2] = vel[2];
      this.id[p] = this.nextId++;
    }
  }

  /** Advances one frame of length dt with CFL-limited substeps. */
  step(dt: number, o: FlipOpts) {
    let vmax = 0;
    for (let i = 0; i < this.n * 3; i++) vmax = Math.max(vmax, Math.abs(this.v[i]));
    vmax += Math.hypot(o.gravity[0], o.gravity[1], o.gravity[2]) * dt;
    const sub = Math.min(Math.max(1, o.maxsubsteps), Math.max(1, o.minsubsteps, Math.ceil((vmax * dt) / this.h)));
    for (let s = 0; s < sub; s++) this.substep(dt / sub, o);
  }

  private substep(dt: number, o: FlipOpts) {
    const { x, v, n } = this;
    for (let p = 0; p < n; p++)
      for (let c = 0; c < 3; c++) (v[p * 3 + c] += o.gravity[c] * dt), (x[p * 3 + c] += v[p * 3 + c] * dt);
    if (o.separate) this.separate(2);
    for (let p = 0; p < n; p++)
      for (let c = 0; c < 3; c++) {
        const j = p * 3 + c;
        if (x[j] < this.lo[c]) (x[j] = this.lo[c]), (v[j] = Math.max(0, v[j]));
        else if (x[j] > this.hi[c]) (x[j] = this.hi[c]), (v[j] = Math.min(0, v[j]));
      }
    this.toGrid();
    if (o.compensate) this.density();
    if (o.viscosity > 0) this.diffuse((o.viscosity * dt) / (this.h * this.h));
    this.project(o.iterations, o.compensate);
    this.toParticles(o.flipratio);
  }

  /** Pushes overlapping particles apart (Gauss-Seidel over a counting-sorted cell grid). */
  private separate(iters: number) {
    const { x, n, sep, pres, pstart, pidx } = this, [px, py, pz] = pres, lo = this.lo;
    const cell = (p: number, c: number) => Math.min(pres[c] - 1, Math.max(0, Math.floor((x[p * 3 + c] - lo[c] + sep / 2) / sep)));
    pstart.fill(0);
    for (let p = 0; p < n; p++) pstart[(cell(p, 2) * py + cell(p, 1)) * px + cell(p, 0) + 1]++;
    for (let i = 0; i < pstart.length - 1; i++) pstart[i + 1] += pstart[i];
    const fill = this.pfill;
    fill.set(pstart);
    for (let p = 0; p < n; p++) pidx[fill[(cell(p, 2) * py + cell(p, 1)) * px + cell(p, 0)]++] = p;
    const d2 = sep * sep;
    // walk cells in memory order; each particle checks the 27 surrounding cells
    for (let it = 0; it < iters; it++)
      for (let ck = 0; ck < pz; ck++)
        for (let cj = 0; cj < py; cj++)
          for (let ci = 0; ci < px; ci++) {
            const c0 = (ck * py + cj) * px + ci;
            for (let s0 = pstart[c0]; s0 < pstart[c0 + 1]; s0++) {
              const p = pidx[s0], p3 = p * 3;
              for (let k = Math.max(0, ck - 1); k <= Math.min(pz - 1, ck + 1); k++)
                for (let j = Math.max(0, cj - 1); j <= Math.min(py - 1, cj + 1); j++) {
                  const row = (k * py + j) * px;
                  for (let s = pstart[row + Math.max(0, ci - 1)], e = pstart[row + Math.min(px - 1, ci + 1) + 1]; s < e; s++) {
                    const q3 = pidx[s] * 3;
                    if (q3 === p3) continue;
                    const dx = x[q3] - x[p3], dy = x[q3 + 1] - x[p3 + 1], dz = x[q3 + 2] - x[p3 + 2], dd = dx * dx + dy * dy + dz * dz;
                    if (dd > d2 || dd === 0) continue;
                    const d = Math.sqrt(dd), f = (0.5 * (sep - d)) / d;
                    x[p3] -= dx * f, x[p3 + 1] -= dy * f, x[p3 + 2] -= dz * f;
                    x[q3] += dx * f, x[q3 + 1] += dy * f, x[q3 + 2] += dz * f;
                  }
                }
            }
          }
  }

  /** Trilinear stencil of a particle for grid component c (3 = cell centers) into ST_I / ST_W. */
  private stencil(p: number, c: number) {
    const [nx, ny, nz] = this.res, h = this.h, o = this.origin, x = this.x;
    const fx = (x[p * 3] - o[0]) / h - (c === 0 ? 0 : 0.5), fy = (x[p * 3 + 1] - o[1]) / h - (c === 1 ? 0 : 0.5), fz = (x[p * 3 + 2] - o[2]) / h - (c === 2 ? 0 : 0.5);
    const i = Math.min(nx - 2, Math.max(0, Math.floor(fx))), j = Math.min(ny - 2, Math.max(0, Math.floor(fy))), k = Math.min(nz - 2, Math.max(0, Math.floor(fz)));
    const tx = Math.min(1, Math.max(0, fx - i)), ty = Math.min(1, Math.max(0, fy - j)), tz = Math.min(1, Math.max(0, fz - k));
    const b = (k * ny + j) * nx + i, sy = nx, sz = nx * ny;
    for (let m = 0; m < 8; m++) {
      ST_I[m] = b + (m & 1 ? 1 : 0) + (m & 2 ? sy : 0) + (m & 4 ? sz : 0);
      ST_W[m] = (m & 1 ? tx : 1 - tx) * (m & 2 ? ty : 1 - ty) * (m & 4 ? tz : 1 - tz);
    }
  }

  private toGrid() {
    const [nx, ny, nz] = this.res, type = this.type, off = [1, nx, nx * ny];
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) type[(k * ny + j) * nx + i] = i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1 ? SOLID : AIR;
    for (let p = 0; p < this.n; p++) {
      const c = this.cellOf(this.x[p * 3], this.x[p * 3 + 1], this.x[p * 3 + 2]);
      if (type[c] === AIR) type[c] = FLUID;
    }
    for (let c = 0; c < 3; c++) {
      const u = this.u[c], ws = this.wsum;
      u.fill(0), ws.fill(0);
      for (let p = 0; p < this.n; p++) {
        this.stencil(p, c);
        const vel = this.v[p * 3 + c];
        for (let m = 0; m < 8; m++) (u[ST_I[m]] += ST_W[m] * vel), (ws[ST_I[m]] += ST_W[m]);
      }
      for (let i = 0; i < this.nc; i++) {
        if (ws[i] > 0) u[i] /= ws[i];
        // faces touching a solid cell carry no flow
        if (type[i] === SOLID || (i >= off[c] && type[i - off[c]] === SOLID)) u[i] = 0;
      }
      this.prev[c].set(u);
    }
  }

  /** Particle density per cell (trilinear splat to cell centers); the first call sets the rest density. */
  private density() {
    const d = this.dens;
    d.fill(0);
    for (let p = 0; p < this.n; p++) {
      this.stencil(p, 3);
      for (let m = 0; m < 8; m++) d[ST_I[m]] += ST_W[m];
    }
    if (this.rest > 0) return;
    let sum = 0, cnt = 0;
    for (let i = 0; i < this.nc; i++) if (this.type[i] === FLUID) (sum += d[i]), cnt++;
    this.rest = cnt ? sum / cnt : 0;
  }

  /** Implicit viscosity: Gauss-Seidel diffusion of face velocities next to fluid. */
  private diffuse(a: number) {
    const [nx, ny] = this.res, off = [1, nx, nx * ny], type = this.type;
    for (let c = 0; c < 3; c++) {
      const u = this.u[c], u0 = this.prev[c], oc = off[c];
      for (let it = 0; it < 10; it++)
        for (let i = nx * ny; i < this.nc - nx * ny; i++) {
          if (type[i] === SOLID || type[i - oc] === SOLID || (type[i] !== FLUID && type[i - oc] !== FLUID)) continue;
          const s = u[i - 1] + u[i + 1] + u[i - nx] + u[i + nx] + u[i - nx * ny] + u[i + nx * ny];
          u[i] = (u0[i] + a * s) / (1 + 6 * a);
        }
    }
  }

  /** Makes fluid cells divergence-free (pressure-free Gauss-Seidel with over-relaxation); with drift compensation. */
  private project(iters: number, compensate: boolean) {
    const [nx, ny, nz] = this.res, sy = nx, sz = nx * ny, type = this.type, [u, v, w] = this.u, d = this.dens, rest = this.rest;
    const open = (i: number) => (type[i] === SOLID ? 0 : 1);
    for (let it = 0; it < iters; it++)
      for (let k = 1; k < nz - 1; k++)
        for (let j = 1; j < ny - 1; j++)
          for (let i = 1; i < nx - 1; i++) {
            const c = (k * ny + j) * nx + i;
            if (type[c] !== FLUID) continue;
            const x0 = open(c - 1), x1 = open(c + 1), y0 = open(c - sy), y1 = open(c + sy), z0 = open(c - sz), z1 = open(c + sz), s = x0 + x1 + y0 + y1 + z0 + z1;
            if (!s) continue;
            let div = u[c + 1] - u[c] + v[c + sy] - v[c] + w[c + sz] - w[c];
            if (compensate && rest > 0 && d[c] > rest) div -= d[c] - rest;
            const p = (-div / s) * 1.9;
            u[c] -= x0 * p, u[c + 1] += x1 * p, v[c] -= y0 * p, v[c + sy] += y1 * p, w[c] -= z0 * p, w[c + sz] += z1 * p;
          }
  }

  private toParticles(flip: number) {
    const [nx, ny] = this.res, off = [1, nx, nx * ny], type = this.type;
    for (let c = 0; c < 3; c++) {
      const u = this.u[c], u0 = this.prev[c], oc = off[c];
      for (let p = 0; p < this.n; p++) {
        this.stencil(p, c);
        let ws = 0, pic = 0, corr = 0;
        for (let m = 0; m < 8; m++) {
          const i = ST_I[m];
          if (type[i] === AIR && (i < oc || type[i - oc] === AIR)) continue;
          ws += ST_W[m], pic += ST_W[m] * u[i], corr += ST_W[m] * (u[i] - u0[i]);
        }
        if (ws <= 0) continue;
        const j = p * 3 + c;
        this.v[j] = (1 - flip) * (pic / ws) + flip * (this.v[j] + corr / ws);
      }
    }
  }
}

const ST_I = new Int32Array(8), ST_W = new Float64Array(8);
