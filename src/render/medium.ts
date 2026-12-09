// Participating media for the CPU path tracer: fog volumes as one combined medium (extinction, albedo, emission),
// sampled with delta tracking (free flights) and ratio tracking (shadow transmittance). No DOM.
import type { RVolume } from './scene_export.ts';

/** Volume emission per world unit = fire(e) · e · emitScale · EMIT_K (same ramp as the Scene View, which uses 3 untonemapped; ACES needs less to stay orange). */
export const EMIT_K = 1.5;

const ss = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/** Blackbody-ish ramp: dark red → orange → yellow → white. */
export function fire(t: number): number[] {
  t = Math.min(1.5, Math.max(0, t));
  const a = ss(0, 0.35, t), b = ss(0.3, 0.9, t), c = ss(0.9, 1.5, t);
  return [a, 0.35 * a + 0.45 * b + 0.2 * c, 0.08 * a + 0.22 * b + 0.6 * c];
}

/** Ray-box test in grid uvw space for every volume; returns the union [t0, t1] clipped to [0, tmax]. */
export function volumeInterval(vols: RVolume[], o: number[], d: number[], tmax: number): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const v of vols) {
    const m = v.xf;
    let a = 0, b = tmax;
    for (let r = 0; r < 3; r++) {
      const oo = m[r * 4] * o[0] + m[r * 4 + 1] * o[1] + m[r * 4 + 2] * o[2] + m[r * 4 + 3], dd = m[r * 4] * d[0] + m[r * 4 + 1] * d[1] + m[r * 4 + 2] * d[2];
      const t0 = -oo / dd, t1 = (1 - oo) / dd;
      if (dd === 0) { if (oo < 0 || oo > 1) b = -1; continue; }
      a = Math.max(a, Math.min(t0, t1));
      b = Math.min(b, Math.max(t0, t1));
    }
    if (a < b) lo = Math.min(lo, a), hi = Math.max(hi, b);
  }
  return [lo, hi];
}

/** Tentative-collision rate: the summed max extinction, but at least about one lookup per voxel so emission-only fields get sampled. */
export function majorant(vols: RVolume[]): number {
  let m = 0, perVoxel = 0;
  for (const v of vols) {
    let hi = 0;
    for (let i = 0; i < v.density.length; i++) if (v.density[i] > hi) hi = v.density[i];
    m += hi * v.sigma;
    for (let r = 0; r < 3; r++) perVoxel = Math.max(perVoxel, v.res[r] * Math.hypot(v.xf[r * 4], v.xf[r * 4 + 1], v.xf[r * 4 + 2]));
  }
  return Math.max(m, perVoxel);
}

export class Medium {
  readonly vols: RVolume[];
  readonly maj: number;
  // results of at()
  sigma = 0;
  albedo = [0, 0, 0];
  emit = [0, 0, 0];

  constructor(vols: RVolume[]) {
    this.vols = vols;
    this.maj = majorant(vols);
  }

  /** Combined extinction, scattering albedo and emission at a world point (trilinear, clamp to edge like the GPU texture). */
  at(x: number, y: number, z: number): void {
    let s = 0, ar = 0, ag = 0, ab = 0, er = 0, eg = 0, eb = 0;
    for (const v of this.vols) {
      const m = v.xf, [nx, ny, nz] = v.res;
      const u = m[0] * x + m[1] * y + m[2] * z + m[3], w = m[4] * x + m[5] * y + m[6] * z + m[7], q = m[8] * x + m[9] * y + m[10] * z + m[11];
      if (u < 0 || u > 1 || w < 0 || w > 1 || q < 0 || q > 1) continue;
      const fx = Math.min(nx - 1, Math.max(0, u * nx - 0.5)), fy = Math.min(ny - 1, Math.max(0, w * ny - 0.5)), fz = Math.min(nz - 1, Math.max(0, q * nz - 0.5));
      const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), tx = fx - i, ty = fy - j, tz = fz - k;
      const di = i + 1 < nx ? 1 : 0, dj = j + 1 < ny ? nx : 0, dk = k + 1 < nz ? nx * ny : 0, b0 = (k * ny + j) * nx + i;
      const tri = (a: Float32Array) => {
        const l = (p: number) => a[p] + (a[p + di] - a[p]) * tx;
        const a0 = l(b0) + (l(b0 + dj) - l(b0)) * ty, a1 = l(b0 + dk) + (l(b0 + dk + dj) - l(b0 + dk)) * ty;
        return a0 + (a1 - a0) * tz;
      };
      const sv = Math.max(0, tri(v.density)) * v.sigma;
      s += sv, ar += sv * v.color[0], ag += sv * v.color[1], ab += sv * v.color[2];
      if (v.emit) {
        const e = tri(v.emit);
        if (e > 0) { const c = fire(e), k2 = e * v.emitScale * EMIT_K; er += c[0] * k2, eg += c[1] * k2, eb += c[2] * k2; }
      }
    }
    this.sigma = s;
    const inv = s > 0 ? 1 / s : 0;
    this.albedo[0] = ar * inv, this.albedo[1] = ag * inv, this.albedo[2] = ab * inv;
    this.emit[0] = er, this.emit[1] = eg, this.emit[2] = eb;
  }

  /** Ratio-tracking estimate of the transmittance along o + t·d, t in [0, tmax]. */
  transmittance(o: number[], d: number[], tmax: number, rnd: () => number): number {
    const [a, b] = volumeInterval(this.vols, o, d, tmax);
    let T = 1;
    for (let t = a; T > 1e-4; ) { // shortcut: stops at T < 1e-4 (tiny bias), add Russian roulette if dense media look too bright
      t -= Math.log(1 - rnd()) / this.maj;
      if (!(t < b)) break;
      this.at(o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t);
      T *= 1 - this.sigma / this.maj;
    }
    return T > 1e-4 ? T : 0;
  }
}
