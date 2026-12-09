// Smoke/fire solver on a collocated dense grid (Stam "stable fluids" style), driven by the Pyro Solver SOP.
// All fields are Float32Array with index i + nx*(j + ny*k); world voxel center = min + (i+0.5)*h.
import { noise3 } from '../core/expr.ts';

export type PyroStep = {
  dt: number;
  /** Emission per voxel (0..1 coverage); null = not emitting this step. */
  mask: Float32Array | null;
  /** Optional per-voxel emission fields (override mask * amount). */
  srcT?: Float32Array; srcF?: Float32Array; srcV?: Float32Array[];
  srcd: number; srct: number; srcf: number; srcv: number[]; expansion: number;
  buoyancy: number; weight: number; vort: number; turb: number; turbsize: number; time: number;
  dissipation: number; cooling: number; burnrate: number; heat: number; soot: number;
  iterations: number; closed: boolean;
};

export class PyroGrid {
  nx: number; ny: number; nz: number; h: number; min: number[]; n: number;
  d: Float32Array; T: Float32Array; F: Float32Array; u: Float32Array; v: Float32Array; w: Float32Array;
  /** Pressure on a grid padded by one ghost voxel per side; ghosts and solids stay 0. */
  p: Float64Array; div: Float32Array; tmp: Float32Array[];
  /** 1 = collision voxel (below the ground plane). */
  solid: Uint8Array;
  /** 1 / (neighbors that take part in the pressure solve), 0 for solids. */
  invC: Float32Array;
  closed: boolean;

  constructor(res: number[], min: number[], h: number, groundY: number | null, closed: boolean) {
    const [nx, ny, nz] = ([this.nx, this.ny, this.nz] = res);
    this.h = h, this.min = min, this.closed = closed;
    const n = (this.n = nx * ny * nz);
    const f = () => new Float32Array(n);
    this.d = f(), this.T = f(), this.F = f(), this.u = f(), this.v = f(), this.w = f(), this.div = f(), this.invC = f();
    this.p = new Float64Array((nx + 2) * (ny + 2) * (nz + 2));
    this.tmp = [f(), f(), f(), f(), f(), f()];
    const solid = (this.solid = new Uint8Array(n));
    if (groundY !== null)
      for (let j = 0; j < ny; j++) if (min[1] + (j + 0.5) * h < groundY) for (let k = 0; k < nz; k++) solid.fill(1, (k * ny + j) * nx, (k * ny + j + 1) * nx);
    // fluid neighbors count; open boundaries add a p = 0 ghost, closed walls and solids are Neumann (left out)
    const side = (inside: boolean, o: number, id: number) => (inside ? 1 - solid[id + o] : closed ? 0 : 1);
    let id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
      const c = side(i < nx - 1, 1, id) + side(i > 0, -1, id) + side(j < ny - 1, nx, id) + side(j > 0, -nx, id) + side(k < nz - 1, nx * ny, id) + side(k > 0, -nx * ny, id);
      this.invC[id] = solid[id] || !c ? 0 : 1 / c;
    }
  }

  step(q: PyroStep): void {
    this.emit(q);
    this.forces(q);
    this.project(q);
    this.advect(q.dt);
    const { d, T, F, n, solid } = this, dt = q.dt;
    const burn = Math.min(1, q.burnrate * dt), dis = 1 - Math.min(1, q.dissipation * dt), cool = 1 - Math.min(1, q.cooling * dt);
    for (let i = 0; i < n; i++) {
      if (solid[i]) { d[i] = T[i] = F[i] = 0; continue; }
      const b = F[i] * burn; // combustion: burnt flame turns into heat and soot
      F[i] -= b;
      T[i] = (T[i] + b * q.heat) * cool;
      d[i] = (d[i] + b * q.soot) * dis;
    }
    this.boundary(q.closed);
  }

  private emit(q: PyroStep): void {
    const m = q.mask;
    if (!m) return;
    const { d, T, F, u, v, w, solid } = this, sv = q.srcV, pull = !!sv || q.srcv.some((x) => x !== 0);
    for (let i = 0; i < this.n; i++) {
      const c = m[i];
      if (solid[i] || (c <= 0 && !q.srcT && !q.srcF)) continue;
      // max-blend so continuous emission saturates instead of piling up
      d[i] = Math.max(d[i], c * q.srcd);
      T[i] = Math.max(T[i], (q.srcT ? q.srcT[i] : c) * q.srct);
      F[i] = Math.max(F[i], (q.srcF ? q.srcF[i] : c) * q.srcf);
      if (pull && c > 0) {
        u[i] += c * ((sv ? sv[0][i] : q.srcv[0]) - u[i]);
        v[i] += c * ((sv ? sv[1][i] : q.srcv[1]) - v[i]);
        w[i] += c * ((sv ? sv[2][i] : q.srcv[2]) - w[i]);
      }
    }
  }

  private forces(q: PyroStep): void {
    const { nx, ny, nz, h, d, T, F, u, v, w } = this, dt = q.dt;
    for (let i = 0; i < this.n; i++) v[i] += dt * (q.buoyancy * T[i] - q.weight * d[i]);
    if (q.turb > 0) {
      const s = 1 / Math.max(q.turbsize, 1e-3), [mx, my, mz] = this.min;
      let id = 0;
      for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
        if (d[id] + T[id] + F[id] < 1e-3) continue;
        const x = (mx + (i + 0.5) * h) * s, y = (my + (j + 0.5) * h) * s, z = (mz + (k + 0.5) * h) * s + q.time * 0.5;
        u[id] += dt * q.turb * noise3(x, y + 17.3, z);
        v[id] += dt * q.turb * noise3(x + 31.7, y, z - 5.1);
        w[id] += dt * q.turb * noise3(x - 11.9, y + 3.3, z + 23.1);
      }
    }
    if (q.vort <= 0 || nx < 3 || ny < 3 || nz < 3) return;
    // vorticity confinement: f = eps * h * (N x omega), N = normalized gradient of |omega|
    const [cx, cy, cz, mag] = this.tmp, sx = 1, sy = nx, sz = nx * ny, k2 = 0.5 / h;
    mag.fill(0);
    for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1, id = (k * ny + j) * nx + 1; i < nx - 1; i++, id++) {
      const ox = (w[id + sy] - w[id - sy] - v[id + sz] + v[id - sz]) * k2;
      const oy = (u[id + sz] - u[id - sz] - w[id + sx] + w[id - sx]) * k2;
      const oz = (v[id + sx] - v[id - sx] - u[id + sy] + u[id - sy]) * k2;
      cx[id] = ox, cy[id] = oy, cz[id] = oz, mag[id] = Math.sqrt(ox * ox + oy * oy + oz * oz);
    }
    const e = q.vort * h * dt;
    for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1, id = (k * ny + j) * nx + 1; i < nx - 1; i++, id++) {
      let Nx = mag[id + sx] - mag[id - sx], Ny = mag[id + sy] - mag[id - sy], Nz = mag[id + sz] - mag[id - sz];
      const l = Math.sqrt(Nx * Nx + Ny * Ny + Nz * Nz);
      if (l < 1e-9) continue;
      Nx /= l, Ny /= l, Nz /= l;
      u[id] += e * (Ny * cz[id] - Nz * cy[id]);
      v[id] += e * (Nz * cx[id] - Nx * cz[id]);
      w[id] += e * (Nx * cy[id] - Ny * cx[id]);
    }
  }

  /** Pressure projection: Gauss-Seidel/SOR on the 7-point Laplacian (warm started); solids are Neumann walls. */
  private project(q: PyroStep): void {
    const { nx, ny, nz, h, u, v, w, p, div, solid } = this, open = !this.closed, sy = nx, sz = nx * ny;
    const ex = q.expansion, m = q.mask, F = this.F;
    // velocity of a neighbor: walls/solids are 0, open boundaries copy the center (zero gradient)
    const nb = (f: Float32Array, id: number, o: number, inside: boolean) => (inside ? (solid[id + o] ? 0 : f[id + o]) : open ? f[id] : 0);
    let id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
      if (solid[id]) { div[id] = 0; continue; }
      div[id] = (nb(u, id, 1, i < nx - 1) - nb(u, id, -1, i > 0) + nb(v, id, sy, j < ny - 1) - nb(v, id, -sy, j > 0) + nb(w, id, sz, k < nz - 1) - nb(w, id, -sz, k > 0)) * (0.5 / h);
      if (ex) div[id] -= ex * (F[id] + (m ? m[id] : 0)); // target divergence: burning gas and the source expand
    }
    // SOR sweeps on the padded pressure grid: ghosts and solids hold 0 and invC drops Neumann sides, so no branches
    const PX = nx + 2, PXY = PX * (ny + 2);
    sor(p, div, this.invC, nx, ny, nz, h * h, q.iterations);
    // neighbor pressure for the gradient: fluid or open ghost (0) as stored, solids and closed walls mirror the center
    const pn = (id: number, c: number, o: number, po: number, inside: boolean) => ((inside ? !solid[id + o] : open) ? p[c + po] : p[c]);
    const g = 0.5 / h;
    id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
      let c = ((k + 1) * (ny + 2) + j + 1) * PX + 1;
      for (let i = 0; i < nx; i++, id++, c++) {
        if (solid[id]) { u[id] = v[id] = w[id] = 0; continue; }
        u[id] -= (pn(id, c, 1, 1, i < nx - 1) - pn(id, c, -1, -1, i > 0)) * g;
        v[id] -= (pn(id, c, sy, PX, j < ny - 1) - pn(id, c, -sy, -PX, j > 0)) * g;
        w[id] -= (pn(id, c, sz, PXY, k < nz - 1) - pn(id, c, -sz, -PXY, k > 0)) * g;
      }
    }
  }

  /** Semi-Lagrangian advection of all six fields along the current velocity (one backtrace per voxel). */
  private advect(dt: number): void {
    const { nx, ny, nz, h, u, v, w, solid } = this, src = [this.d, this.T, this.F, u, v, w], dst = this.tmp, sy = nx, sz = nx * ny;
    const s = dt / h;
    let id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
      if (solid[id]) { for (let f = 0; f < 6; f++) dst[f][id] = 0; continue; }
      const x = Math.min(nx - 1, Math.max(0, i - s * u[id])), y = Math.min(ny - 1, Math.max(0, j - s * v[id])), z = Math.min(nz - 1, Math.max(0, k - s * w[id]));
      const i0 = Math.min(Math.floor(x), nx - 2), j0 = Math.min(Math.floor(y), ny - 2), k0 = Math.min(Math.floor(z), nz - 2);
      const fx = x - i0, fy = y - j0, fz = z - k0, b = i0 + sy * j0 + sz * k0;
      const w000 = (1 - fx) * (1 - fy) * (1 - fz), w100 = fx * (1 - fy) * (1 - fz), w010 = (1 - fx) * fy * (1 - fz), w110 = fx * fy * (1 - fz);
      const w001 = (1 - fx) * (1 - fy) * fz, w101 = fx * (1 - fy) * fz, w011 = (1 - fx) * fy * fz, w111 = fx * fy * fz;
      for (let f = 0; f < 6; f++) {
        const a = src[f];
        dst[f][id] = a[b] * w000 + a[b + 1] * w100 + a[b + sy] * w010 + a[b + sy + 1] * w110 + a[b + sz] * w001 + a[b + sz + 1] * w101 + a[b + sz + sy] * w011 + a[b + sz + sy + 1] * w111;
      }
    }
    // swap: the old fields become scratch
    [this.d, this.T, this.F, this.u, this.v, this.w, this.tmp] = [dst[0], dst[1], dst[2], dst[3], dst[4], dst[5], src];
  }

  /** Open: the outer voxel layer drains (smoke leaves). Closed: no flow through the walls. */
  private boundary(closed: boolean): void {
    const { nx, ny, nz, d, T, F, u, v, w } = this;
    let id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
      const bx = i === 0 || i === nx - 1, by = j === 0 || j === ny - 1, bz = k === 0 || k === nz - 1;
      if (!(bx || by || bz)) continue;
      if (!closed) { d[id] = T[id] = F[id] = 0; continue; }
      if (bx) u[id] = 0;
      if (by) v[id] = 0;
      if (bz) w[id] = 0;
    }
  }
}

/** SOR sweeps on the padded pressure grid (top-level so V8 optimizes the hot loop on its own). */
function sor(p: Float64Array, div: Float32Array, invC: Float32Array, nx: number, ny: number, nz: number, h2: number, iterations: number): void {
  const PX = nx + 2, PXY = PX * (ny + 2), omega = 1.6;
  for (let it = 0; it < iterations; it++) {
    let id = 0;
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++) {
        let c = ((k + 1) * (ny + 2) + j + 1) * PX + 1;
        for (let i = 0; i < nx; i++, id++, c++) {
          const ic = invC[id];
          if (ic === 0) continue;
          p[c] += omega * ((p[c - 1] + p[c + 1] + p[c - PX] + p[c + PX] + p[c - PXY] + p[c + PXY] - h2 * div[id]) * ic - p[c]);
        }
      }
  }
}
