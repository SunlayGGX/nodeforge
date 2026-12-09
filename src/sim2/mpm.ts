// MLS-MPM (Hu et al. 2018, "A Moving Least Squares Material Point Method") in 3D with quadratic B-splines and APIC.
// Materials: snow (fixed corotated + Stomakhin plasticity/hardening), sand (Hencky strain + Drucker-Prager return map,
// Klar et al. 2016), jelly (fixed corotated elastic) and water (equation of state on J). Typed arrays throughout.
import { Volume, type Geometry } from '../core/geometry.ts';
import { meshToSdf } from '../vol/grid.ts';

export const MPM_MATERIALS = ['snow', 'sand', 'jelly', 'water'];
export const SNOW = 0, SAND = 1, JELLY = 2, WATER = 3;
/** Density (kg/m^3) and stiffness (Young's modulus; bulk modulus for water, Pa) used when the source asks for the preset. */
export const MPM_PRESETS = [
  { density: 400, stiffness: 1.4e5, color: [0.92, 0.95, 1] },
  { density: 1600, stiffness: 1e5, color: [0.85, 0.7, 0.45] },
  { density: 1000, stiffness: 2e4, color: [0.9, 0.2, 0.3] },
  { density: 1000, stiffness: 1e5, color: [0.25, 0.5, 0.95] },
];

export type MpmBoundary = 'sticky' | 'slip' | 'separate';
export type MpmCollider = { sdf: Float32Array; vol: Volume; vel: number[]; boundary: MpmBoundary; friction: number };
export type MpmStep = { gravity: number[]; cfl: number; maxsubsteps: number };

const num = (g: Geometry, name: string, i: number, def: number) => {
  const a = g.points[name];
  return a && a.type !== 'string' ? +a.data[i * a.size] : def;
};

export class MpmSim {
  readonly n: number;
  x: Float32Array; v: Float32Array; C: Float32Array; F: Float32Array;
  /** Snow: plastic volume ratio. Water: J (volume ratio) itself. */
  Jp: Float32Array;
  mat: Uint8Array;
  mass = new Float32Array(0); mu = new Float32Array(0); la = new Float32Array(0); hard = new Float32Array(0);
  thc = new Float32Array(0); ths = new Float32Array(0); alpha = new Float32Array(0);
  /** Deviatoric Kirchhoff stress magnitude of the last step (Pa). */
  stress: Float32Array;
  readonly dx: number; readonly vol0: number;
  readonly origin: number[]; readonly res: [number, number, number];
  readonly lo: number[]; readonly hi: number[];
  gm: Float32Array; gv: Float32Array;
  boundary: MpmBoundary = 'slip';
  friction = 0.3;
  colliders: MpmCollider[] = [];
  /** Elastic wave speed of the stiffest particle (m/s), for the CFL timestep. */
  private wave = 0;
  private hmax = 1;
  private vmax = 0;
  lastSubsteps = 0;

  constructor(src: Geometry, sep: number, gridscale: number, lo: number[], hi: number[]) {
    const n = (this.n = src.numPoints);
    this.dx = sep * Math.max(1, gridscale);
    this.vol0 = sep ** 3;
    this.lo = lo.map((v) => v);
    this.hi = hi.map((v, c) => Math.max(v, lo[c] + this.dx));
    this.origin = lo.map((v) => v - 2 * this.dx);
    this.res = [0, 1, 2].map((c) => Math.ceil((this.hi[c] - lo[c]) / this.dx) + 5) as [number, number, number];
    const N = this.res[0] * this.res[1] * this.res[2];
    if (N > 8e6) throw new Error(`MPM grid too large (${(N / 1e6).toFixed(1)}M nodes): shrink the container or raise the particle separation`);
    this.gm = new Float32Array(N);
    this.gv = new Float32Array(N * 3);
    this.x = Float32Array.from(src.P, (v, i) => Math.min(this.hi[i % 3], Math.max(lo[i % 3], v)));
    this.v = new Float32Array(n * 3);
    const V = src.points.v;
    if (V?.size === 3) for (let i = 0; i < n * 3; i++) this.v[i] = V.data[i] || 0;
    this.C = new Float32Array(n * 9);
    this.F = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) this.F[i * 9] = this.F[i * 9 + 4] = this.F[i * 9 + 8] = 1;
    this.Jp = new Float32Array(n).fill(1);
    this.stress = new Float32Array(n);
    this.mat = new Uint8Array(n);
    for (const k of ['mass', 'mu', 'la', 'hard', 'thc', 'ths', 'alpha'] as const) this[k] = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const m = Math.max(0, Math.min(3, Math.round(num(src, 'mpm_material', i, SNOW)))), pre = MPM_PRESETS[m];
      const rho = num(src, 'mpm_density', i, 0) || pre.density, E = num(src, 'mpm_stiffness', i, 0) || pre.stiffness;
      const nu = Math.max(0, Math.min(0.49, num(src, 'mpm_poisson', i, 0.3)));
      this.mat[i] = m;
      this.mass[i] = rho * this.vol0;
      if (m === WATER) (this.mu[i] = 0), (this.la[i] = E);
      else (this.mu[i] = E / (2 * (1 + nu))), (this.la[i] = (E * nu) / ((1 + nu) * (1 - 2 * nu)));
      this.hard[i] = num(src, 'mpm_hardening', i, 10);
      this.thc[i] = num(src, 'mpm_compression', i, 0.025);
      this.ths[i] = num(src, 'mpm_stretch', i, 0.0075);
      const s = Math.sin((num(src, 'mpm_friction', i, 35) * Math.PI) / 180);
      this.alpha[i] = (Math.sqrt(2 / 3) * 2 * s) / (3 - s);
      this.wave = Math.max(this.wave, Math.sqrt((this.la[i] + 2 * this.mu[i]) / rho));
    }
  }

  /** Grid-node layout volume (voxel centers = grid nodes), for collider SDFs. */
  nodeVolume(name: string): Volume {
    const { dx, origin: o, res } = this, min = o.map((v) => v - dx / 2) as [number, number, number];
    return new Volume(name, [...res], min, min.map((v, c) => v + res[c] * dx) as [number, number, number]);
  }

  /** Signed distance of a closed collider mesh sampled at the grid nodes. */
  colliderFrom(g: Geometry, vel: number[], boundary: MpmBoundary, friction: number): MpmCollider {
    const vol = meshToSdf(g, this.nodeVolume('surface'), 3);
    return { sdf: vol.data, vol, vel, boundary, friction };
  }

  /** Total mass on the grid after the last particle-to-grid transfer. */
  gridMass(): number {
    let s = 0;
    for (let i = 0; i < this.gm.length; i++) s += this.gm[i];
    return s;
  }

  /** Advances one frame of length `frameDt` with CFL-limited substeps. Returns the substep count. */
  step(frameDt: number, o: MpmStep): number {
    let t = 0, k = 0;
    const max = Math.max(1, Math.round(o.maxsubsteps));
    while (t < frameDt - 1e-9 && k < max) {
      const cfl = (Math.max(0.05, o.cfl) * this.dx) / (this.wave * Math.sqrt(this.hmax) + this.vmax + 1e-6);
      const dt = Math.min(frameDt - t, Math.max(cfl, (frameDt - t) / (max - k)));
      this.substep(dt, o.gravity);
      t += dt, k++;
    }
    return (this.lastSubsteps = k);
  }

  private substep(dt: number, g: number[]) {
    this.p2g(dt);
    this.gridUpdate(dt, g);
    this.g2p(dt);
  }

  private p2g(dt: number) {
    const { x, v, C, F, gm, gv, dx } = this, [nx, ny] = this.res, inv = 1 / dx, o = this.origin;
    const W = new Float64Array(9), A = new Float64Array(9), T = new Float64Array(9);
    gm.fill(0), gv.fill(0);
    let hmax = 1;
    for (let p = 0; p < this.n; p++) {
      const p3 = p * 3, p9 = p * 9;
      // F <- (I + dt C) F
      const f0 = F[p9], f1 = F[p9 + 1], f2 = F[p9 + 2], f3 = F[p9 + 3], f4 = F[p9 + 4], f5 = F[p9 + 5], f6 = F[p9 + 6], f7 = F[p9 + 7], f8 = F[p9 + 8];
      for (let r = 0; r < 9; r += 3) {
        const a = dt * C[p9 + r], b = dt * C[p9 + r + 1], c = dt * C[p9 + r + 2];
        T[r] = F[p9 + r] + a * f0 + b * f3 + c * f6;
        T[r + 1] = F[p9 + r + 1] + a * f1 + b * f4 + c * f7;
        T[r + 2] = F[p9 + r + 2] + a * f2 + b * f5 + c * f8;
      }
      const h = this.stressOf(p, T, A);
      if (h > hmax) hmax = h;
      // affine momentum: -dt vol 4/dx^2 tau + m C (scaled by dx because offsets below are in grid units)
      const m = this.mass[p], s = -dt * this.vol0 * 4 * inv * inv;
      for (let k = 0; k < 9; k++) A[k] = (s * A[k] + m * C[p9 + k]) * dx;
      const mvx = m * v[p3], mvy = m * v[p3 + 1], mvz = m * v[p3 + 2];
      const gx = (x[p3] - o[0]) * inv, gy = (x[p3 + 1] - o[1]) * inv, gz = (x[p3 + 2] - o[2]) * inv;
      const bx = Math.floor(gx - 0.5), by = Math.floor(gy - 0.5), bz = Math.floor(gz - 0.5);
      const fx = gx - bx, fy = gy - by, fz = gz - bz;
      weights(fx, W, 0), weights(fy, W, 3), weights(fz, W, 6);
      for (let k = 0; k < 3; k++) {
        const dz = k - fz, wz = W[6 + k];
        for (let j = 0; j < 3; j++) {
          const dy = j - fy, wyz = W[3 + j] * wz, row = ((bz + k) * ny + by + j) * nx + bx;
          for (let i = 0; i < 3; i++) {
            const ddx = i - fx, w = W[i] * wyz, id = row + i, id3 = id * 3;
            gm[id] += w * m;
            gv[id3] += w * (mvx + A[0] * ddx + A[1] * dy + A[2] * dz);
            gv[id3 + 1] += w * (mvy + A[3] * ddx + A[4] * dy + A[5] * dz);
            gv[id3 + 2] += w * (mvz + A[6] * ddx + A[7] * dy + A[8] * dz);
          }
        }
      }
    }
    this.hmax = hmax;
  }

  /**
   * Applies plasticity to the trial deformation gradient T (written back into F) and leaves the Kirchhoff stress in `out`.
   * Returns the stiffness multiplier (snow hardening) for the CFL estimate.
   */
  private stressOf(p: number, T: Float64Array, out: Float64Array): number {
    const p9 = p * 9, F = this.F, m = this.mat[p];
    if (m === WATER) {
      // F stays isotropic: track J only (mu = 0)
      // T = c (I + dt C) with c = cbrt(J): its trace gives dt tr(C)
      // shortcut: J clamped to [0.6, 1] (no tension, bounded compression) instead of a stiffer equation of state; splashes stay stable
      const J = (this.Jp[p] = Math.min(1, Math.max(0.6, this.Jp[p] * (1 + (T[0] + T[4] + T[8]) / F[p9] - 3))));
      const c = Math.cbrt(Math.max(J, 1e-6)), pr = this.la[p] * J * (J - 1);
      F.fill(0, p9, p9 + 9);
      F[p9] = F[p9 + 4] = F[p9 + 8] = c;
      out.fill(0), (out[0] = out[4] = out[8] = pr);
      this.stress[p] = 0;
      return 1;
    }
    svd3(T);
    let s0 = SV[0], s1 = SV[1], s2 = SV[2], mu = this.mu[p], la = this.la[p], h = 1;
    let t0: number, t1: number, t2: number;
    if (m === SAND) {
      let e0 = Math.log(Math.max(s0, 1e-4)), e1 = Math.log(Math.max(s1, 1e-4)), e2 = Math.log(Math.max(s2, 1e-4));
      const tr = e0 + e1 + e2;
      if (tr >= 0) e0 = e1 = e2 = 0; // cohesionless: tension projects to the cone tip
      else {
        const d0 = e0 - tr / 3, d1 = e1 - tr / 3, d2 = e2 - tr / 3, dn = Math.hypot(d0, d1, d2);
        const dg = dn + ((3 * la + 2 * mu) / (2 * mu)) * tr * this.alpha[p];
        if (dg > 0 && dn > 1e-12) (e0 -= (dg * d0) / dn), (e1 -= (dg * d1) / dn), (e2 -= (dg * d2) / dn);
      }
      (s0 = Math.exp(e0)), (s1 = Math.exp(e1)), (s2 = Math.exp(e2));
      const tr2 = e0 + e1 + e2;
      (t0 = 2 * mu * e0 + la * tr2), (t1 = 2 * mu * e1 + la * tr2), (t2 = 2 * mu * e2 + la * tr2);
    } else {
      if (m === SNOW) {
        const a = 1 - this.thc[p], b = 1 + this.ths[p], c0 = Math.min(Math.max(s0, a), b), c1 = Math.min(Math.max(s1, a), b), c2 = Math.min(Math.max(s2, a), b);
        this.Jp[p] = Math.min(20, Math.max(0.05, (this.Jp[p] * (s0 * s1 * s2)) / (c0 * c1 * c2)));
        (s0 = c0), (s1 = c1), (s2 = c2);
        // shortcut: hardening capped at 5x so the CFL substep count stays bounded; raise if snow needs to pack harder
        h = Math.min(5, Math.exp(this.hard[p] * (1 - this.Jp[p])));
        (mu *= h), (la *= h);
      }
      const J = s0 * s1 * s2, lj = la * J * (J - 1);
      (t0 = 2 * mu * (s0 - 1) * s0 + lj), (t1 = 2 * mu * (s1 - 1) * s1 + lj), (t2 = 2 * mu * (s2 - 1) * s2 + lj);
    }
    // F = U diag(s) V^T, tau = U diag(t) U^T
    for (let r = 0; r < 3; r++)
      for (let c = 0; c < 3; c++) {
        const u0 = SU[r * 3], u1 = SU[r * 3 + 1], u2 = SU[r * 3 + 2];
        F[p9 + r * 3 + c] = u0 * s0 * SVV[c * 3] + u1 * s1 * SVV[c * 3 + 1] + u2 * s2 * SVV[c * 3 + 2];
        out[r * 3 + c] = u0 * t0 * SU[c * 3] + u1 * t1 * SU[c * 3 + 1] + u2 * t2 * SU[c * 3 + 2];
      }
    const tm = (t0 + t1 + t2) / 3;
    this.stress[p] = Math.hypot(t0 - tm, t1 - tm, t2 - tm);
    return h;
  }

  private gridUpdate(dt: number, g: number[]) {
    const { gm, gv, dx, lo, hi, origin: o } = this, [nx, ny, nz] = this.res, fr = this.friction, sticky = this.boundary === 'sticky';
    const cols = this.colliders, V = [0, 0, 0], N = [0, 0, 0];
    for (let k = 0, id = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++, id++) {
          const m = gm[id];
          if (m <= 0) continue;
          const id3 = id * 3;
          V[0] = gv[id3] / m + g[0] * dt, V[1] = gv[id3 + 1] / m + g[1] * dt, V[2] = gv[id3 + 2] / m + g[2] * dt;
          for (const c of cols) {
            const d = c.sdf[id];
            if (d > 0) continue;
            // inward-facing collider: normal from the SDF gradient (one-sided at the grid edge)
            const gx = c.sdf[i < nx - 1 ? id + 1 : id] - c.sdf[i > 0 ? id - 1 : id], gy = c.sdf[j < ny - 1 ? id + nx : id] - c.sdf[j > 0 ? id - nx : id];
            const gz = c.sdf[k < nz - 1 ? id + nx * ny : id] - c.sdf[k > 0 ? id - nx * ny : id], gl = Math.hypot(gx, gy, gz);
            boundaryVel(V, c.vel, gl > 1e-12 ? [gx / gl, gy / gl, gz / gl] : [0, 1, 0], c.boundary, c.friction);
          }
          for (let a = 0; a < 3; a++) {
            const q = o[a] + (a === 0 ? i : a === 1 ? j : k) * dx, lower = q <= lo[a], upper = q >= hi[a];
            if (!lower && !upper) continue;
            if (sticky) { V[0] = V[1] = V[2] = 0; break; }
            (N[0] = N[1] = N[2] = 0), (N[a] = lower ? 1 : -1);
            boundaryVel(V, ZERO, N, 'separate', fr);
          }
          gv[id3] = V[0], gv[id3 + 1] = V[1], gv[id3 + 2] = V[2];
        }
  }

  private g2p(dt: number) {
    const { x, v, C, gv, dx, lo, hi } = this, [nx, ny] = this.res, inv = 1 / dx, o = this.origin, W = new Float64Array(9), c4 = 4 * inv;
    let vmax = 0;
    for (let p = 0; p < this.n; p++) {
      const p3 = p * 3, p9 = p * 9;
      const gx = (x[p3] - o[0]) * inv, gy = (x[p3 + 1] - o[1]) * inv, gz = (x[p3 + 2] - o[2]) * inv;
      const bx = Math.floor(gx - 0.5), by = Math.floor(gy - 0.5), bz = Math.floor(gz - 0.5);
      const fx = gx - bx, fy = gy - by, fz = gz - bz;
      weights(fx, W, 0), weights(fy, W, 3), weights(fz, W, 6);
      let vx = 0, vy = 0, vz = 0, c0 = 0, c1 = 0, c2 = 0, c3 = 0, c4_ = 0, c5 = 0, c6 = 0, c7 = 0, c8 = 0;
      for (let k = 0; k < 3; k++) {
        const dz = k - fz, wz = W[6 + k];
        for (let j = 0; j < 3; j++) {
          const dy = j - fy, wyz = W[3 + j] * wz, row = ((bz + k) * ny + by + j) * nx + bx;
          for (let i = 0; i < 3; i++) {
            const ddx = i - fx, w = W[i] * wyz, id3 = (row + i) * 3, ux = gv[id3] * w, uy = gv[id3 + 1] * w, uz = gv[id3 + 2] * w;
            vx += ux, vy += uy, vz += uz;
            c0 += ux * ddx, c1 += ux * dy, c2 += ux * dz;
            c3 += uy * ddx, c4_ += uy * dy, c5 += uy * dz;
            c6 += uz * ddx, c7 += uz * dy, c8 += uz * dz;
          }
        }
      }
      v[p3] = vx, v[p3 + 1] = vy, v[p3 + 2] = vz;
      C[p9] = c0 * c4, C[p9 + 1] = c1 * c4, C[p9 + 2] = c2 * c4, C[p9 + 3] = c3 * c4, C[p9 + 4] = c4_ * c4;
      C[p9 + 5] = c5 * c4, C[p9 + 6] = c6 * c4, C[p9 + 7] = c7 * c4, C[p9 + 8] = c8 * c4;
      for (let a = 0; a < 3; a++) x[p3 + a] = Math.min(hi[a], Math.max(lo[a], x[p3 + a] + dt * v[p3 + a]));
      for (const c of this.colliders) {
        // push particles that ended up inside a collider back to its surface
        const d = c.vol.sample(x[p3], x[p3 + 1], x[p3 + 2]);
        if (d >= 0) continue;
        const e = dx * 0.5, sx = c.vol.sample(x[p3] + e, x[p3 + 1], x[p3 + 2]) - c.vol.sample(x[p3] - e, x[p3 + 1], x[p3 + 2]);
        const sy = c.vol.sample(x[p3], x[p3 + 1] + e, x[p3 + 2]) - c.vol.sample(x[p3], x[p3 + 1] - e, x[p3 + 2]);
        const sz = c.vol.sample(x[p3], x[p3 + 1], x[p3 + 2] + e) - c.vol.sample(x[p3], x[p3 + 1], x[p3 + 2] - e), l = Math.hypot(sx, sy, sz);
        if (l > 1e-12) (x[p3] -= (d * sx) / l), (x[p3 + 1] -= (d * sy) / l), (x[p3 + 2] -= (d * sz) / l);
      }
      const s = vx * vx + vy * vy + vz * vz;
      if (s > vmax) vmax = s;
    }
    this.vmax = Math.sqrt(vmax);
  }
}

const ZERO = [0, 0, 0];

/** Quadratic B-spline weights for fractional offset f in [0.5, 1.5) into W[o..o+2]. */
function weights(f: number, W: Float64Array, o: number) {
  W[o] = 0.5 * (1.5 - f) ** 2;
  W[o + 1] = 0.75 - (f - 1) ** 2;
  W[o + 2] = 0.5 * (f - 0.5) ** 2;
}

/** Collision response of a grid velocity V against a boundary with outward normal n moving at vc. */
function boundaryVel(V: number[], vc: number[], n: number[], kind: MpmBoundary, mu: number) {
  const rx = V[0] - vc[0], ry = V[1] - vc[1], rz = V[2] - vc[2];
  if (kind === 'sticky') return void ((V[0] = vc[0]), (V[1] = vc[1]), (V[2] = vc[2]));
  const vn = rx * n[0] + ry * n[1] + rz * n[2];
  if (kind === 'separate' && vn >= 0) return;
  const tx = rx - vn * n[0], ty = ry - vn * n[1], tz = rz - vn * n[2], tl = Math.hypot(tx, ty, tz);
  const k = vn < 0 && tl > 1e-12 ? Math.max(0, 1 + (mu * vn) / tl) : 1;
  V[0] = vc[0] + tx * k, V[1] = vc[1] + ty * k, V[2] = vc[2] + tz * k;
}

// ------------------------------------------------------------------------------------ 3x3 SVD

/** Results of svd3: U (row-major), singular values, V (row-major). U and V are rotations; s2 may be negative (inversion). */
const SU = new Float64Array(9), SV = new Float64Array(3), SVV = new Float64Array(9);
const SA = new Float64Array(9);

/** SVD of a row-major 3x3 matrix via Jacobi eigen-decomposition of F^T F; writes SU, SV, SVV (allocation free: hot path). */
export function svd3(F: ArrayLike<number>) {
  const A = SA, V = SVV;
  for (let r = 0; r < 3; r++)
    for (let c = r; c < 3; c++) A[r * 3 + c] = A[c * 3 + r] = F[r] * F[c] + F[3 + r] * F[3 + c] + F[6 + r] * F[6 + c];
  V.fill(0), (V[0] = V[4] = V[8] = 1);
  for (let sweep = 0; sweep < 8; sweep++) {
    if (A[1] * A[1] + A[2] * A[2] + A[5] * A[5] < 1e-14 * (A[0] * A[0] + A[4] * A[4] + A[8] * A[8]) + 1e-30) break;
    rotate(0, 1), rotate(0, 2), rotate(1, 2);
  }
  // eigenvalues descending, V columns along
  if (A[0] < A[4]) swapCols(0, 1);
  if (A[0] < A[8]) swapCols(0, 2);
  if (A[4] < A[8]) swapCols(1, 2);
  if (V[0] * (V[4] * V[8] - V[5] * V[7]) - V[1] * (V[3] * V[8] - V[5] * V[6]) + V[2] * (V[3] * V[7] - V[4] * V[6]) < 0) (V[2] = -V[2]), (V[5] = -V[5]), (V[8] = -V[8]);
  // a,b,c = F v0, F v1, F v2; U = [a/|a|, Gram-Schmidt(b), u0 x u1]; singular values as projections (s2 signed)
  const ax = F[0] * V[0] + F[1] * V[3] + F[2] * V[6], ay = F[3] * V[0] + F[4] * V[3] + F[5] * V[6], az = F[6] * V[0] + F[7] * V[3] + F[8] * V[6];
  const bx = F[0] * V[1] + F[1] * V[4] + F[2] * V[7], by = F[3] * V[1] + F[4] * V[4] + F[5] * V[7], bz = F[6] * V[1] + F[7] * V[4] + F[8] * V[7];
  const cx = F[0] * V[2] + F[1] * V[5] + F[2] * V[8], cy = F[3] * V[2] + F[4] * V[5] + F[5] * V[8], cz = F[6] * V[2] + F[7] * V[5] + F[8] * V[8];
  let l = Math.sqrt(ax * ax + ay * ay + az * az), u0x = 1, u0y = 0, u0z = 0;
  if (l > 1e-12) (u0x = ax / l), (u0y = ay / l), (u0z = az / l);
  const d = bx * u0x + by * u0y + bz * u0z;
  let u1x = bx - d * u0x, u1y = by - d * u0y, u1z = bz - d * u0z, l1 = Math.sqrt(u1x * u1x + u1y * u1y + u1z * u1z);
  if (l1 < 1e-12) {
    // any unit vector perpendicular to u0
    if (Math.abs(u0x) < 0.9) (u1x = 0), (u1y = -u0z), (u1z = u0y);
    else (u1x = -u0z), (u1y = 0), (u1z = u0x);
    l1 = Math.sqrt(u1x * u1x + u1y * u1y + u1z * u1z);
  }
  (u1x /= l1), (u1y /= l1), (u1z /= l1);
  const u2x = u0y * u1z - u0z * u1y, u2y = u0z * u1x - u0x * u1z, u2z = u0x * u1y - u0y * u1x;
  SV[0] = l, SV[1] = bx * u1x + by * u1y + bz * u1z, SV[2] = cx * u2x + cy * u2y + cz * u2z;
  SU[0] = u0x, SU[1] = u1x, SU[2] = u2x, SU[3] = u0y, SU[4] = u1y, SU[5] = u2y, SU[6] = u0z, SU[7] = u1z, SU[8] = u2z;
}

function swapCols(a: number, b: number) {
  const A = SA, V = SVV, t = A[a * 4];
  (A[a * 4] = A[b * 4]), (A[b * 4] = t);
  for (let r = 0; r < 9; r += 3) { const v = V[r + a]; (V[r + a] = V[r + b]), (V[r + b] = v); }
}

/** One Jacobi rotation zeroing A[p][q] (A symmetric, accumulated into V). */
function rotate(p: number, q: number) {
  const A = SA, V = SVV, apq = A[p * 3 + q];
  if (Math.abs(apq) < 1e-30) return;
  const th = (A[q * 3 + q] - A[p * 3 + p]) / (2 * apq), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
  const c = 1 / Math.sqrt(t * t + 1), s = t * c;
  for (let k = 0; k < 3; k++) {
    const akp = A[k * 3 + p], akq = A[k * 3 + q];
    A[k * 3 + p] = c * akp - s * akq, A[k * 3 + q] = s * akp + c * akq;
  }
  for (let k = 0; k < 3; k++) {
    const apk = A[p * 3 + k], aqk = A[q * 3 + k];
    A[p * 3 + k] = c * apk - s * aqk, A[q * 3 + k] = s * apk + c * aqk;
  }
  for (let k = 0; k < 3; k++) {
    const vkp = V[k * 3 + p], vkq = V[k * 3 + q];
    V[k * 3 + p] = c * vkp - s * vkq, V[k * 3 + q] = s * vkp + c * vkq;
  }
}

/** Particle-only export of SV/SU/SVV for tests. */
export const svdOut = { U: SU, S: SV, V: SVV };
