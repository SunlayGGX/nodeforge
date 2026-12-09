// Tessendorf ocean: Phillips / JONSWAP spectrum, radix-2 FFT, displacement + slope + Jacobian fields.
import { rng } from '../core/expr.ts';

const G = 9.81;

/** In-place radix-2 complex FFT of length n (power of two) on re/im at offset o with stride s. sign=+1 inverse (unscaled). */
export function fft(re: Float64Array, im: Float64Array, n: number, o = 0, s = 1, sign = 1) {
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = o + i * s, b = o + j * s;
      let t = re[a]; re[a] = re[b]; re[b] = t;
      t = im[a]; im[a] = im[b]; im[b] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = o + (i + k) * s, b = o + (i + k + len / 2) * s;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr, im[b] = im[a] - xi, re[a] += xr, im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr, cr = t;
      }
    }
  }
}

/** 2D inverse FFT (rows, then columns) of an n*n grid. */
function ifft2(re: Float64Array, im: Float64Array, n: number) {
  for (let r = 0; r < n; r++) fft(re, im, n, r * n, 1, 1);
  for (let c = 0; c < n; c++) fft(re, im, n, c, n, 1);
}

export type SpectrumOpts = {
  res: number; size: number; type: string; windspeed: number; winddir: number; dirbias: number; dirmove: number;
  amplitude: number; depth: number; cutoff: number; fetch: number; seed: number;
};

/** Initial amplitudes h0(k), interleaved re/im, row-major n*n (row = kz, column = kx; index >= n/2 means negative k). */
export function spectrum(o: SpectrumOpts): number[] {
  const n = o.res, L = o.size, dk = (2 * Math.PI) / L, r = rng(o.seed), out = new Array<number>(n * n * 2).fill(0);
  const wx = Math.cos((o.winddir * Math.PI) / 180), wz = Math.sin((o.winddir * Math.PI) / 180), U = Math.max(0.01, o.windspeed), Lw = (U * U) / G;
  const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  // JONSWAP peak and scale from wind speed and fetch (Hasselmann et al.)
  const F = Math.max(1, o.fetch * 1000), wp = 22 * Math.cbrt((G * G) / (U * F)), alpha = 0.076 * Math.pow((U * U) / (F * G), 0.22);
  for (let iz = 0; iz < n; iz++)
    for (let ix = 0; ix < n; ix++) {
      const g1 = gauss(), g2 = gauss();
      // Nyquist row/column stay zero so every field keeps Hermitian symmetry (real output)
      if (ix === n / 2 || iz === n / 2 || (ix === 0 && iz === 0)) continue;
      const kx = (ix < n / 2 ? ix : ix - n) * dk, kz = (iz < n / 2 ? iz : iz - n) * dk, k = Math.hypot(kx, kz);
      const c = (kx * wx + kz * wz) / k;
      let P: number;
      if (o.type === 'jonswap') {
        const w = Math.sqrt(G * k * Math.tanh(Math.min(20, k * Math.max(0.01, o.depth)))), sg = w <= wp ? 0.07 : 0.09;
        const S = ((alpha * G * G) / w ** 5) * Math.exp(-1.25 * (wp / w) ** 4) * 3.3 ** Math.exp(-((w - wp) ** 2) / (2 * sg * sg * wp * wp));
        // S(w) to S(k) (deep-water dw/dk), spread by (2/pi) cos^2 over directions
        P = (S * (G / (2 * w)) / k) * (2 / Math.PI) * Math.pow(Math.abs(c), 2 * o.dirbias);
      } else {
        // Phillips, scaled so 4*rms height matches the fully developed sea (Hs ~ 0.21 U^2/g)
        P = (0.00175 * Math.exp(-1 / (k * Lw) ** 2) / k ** 4) * Math.pow(Math.abs(c), 2 * o.dirbias);
      }
      if (c < 0) P *= 1 - o.dirmove;
      P *= Math.exp(-((k * o.cutoff) ** 2));
      const a = Math.sqrt(P / 2) * dk * o.amplitude, j = (iz * n + ix) * 2;
      out[j] = g1 * a, out[j + 1] = g2 * a;
    }
  return out;
}

function pack(R: Float64Array, I: Float64Array, idx: number, ar: number, ai: number, br: number, bi: number) {
  R[idx] = ar - bi;
  I[idx] = ai + br;
}

/** Workspace for evaluating an ocean at a time: 8 real fields packed into 4 complex FFTs. */
export class OceanEval {
  readonly n: number;
  private re: Float64Array[];
  private im: Float64Array[];
  constructor(n: number) {
    this.n = n;
    this.re = [0, 1, 2, 3].map(() => new Float64Array(n * n));
    this.im = [0, 1, 2, 3].map(() => new Float64Array(n * n));
  }

  /**
   * Fields at time t: height, dispX, dispZ, slopeX, slopeZ, dDx/dx, dDz/dz, dDx/dz.
   * Field f lives in re[f>>1] (even f) or im[f>>1] (odd f).
   */
  compute(h0: ArrayLike<number>, L: number, depth: number, t: number) {
    const n = this.n, dk = (2 * Math.PI) / L, [r0, r1, r2, r3] = this.re, [i0, i1, i2, i3] = this.im;
    for (let iz = 0; iz < n; iz++)
      for (let ix = 0; ix < n; ix++) {
        const idx = iz * n + ix, mi = ((n - iz) % n) * n + ((n - ix) % n);
        const kx = (ix < n / 2 ? ix : ix - n) * dk, kz = (iz < n / 2 ? iz : iz - n) * dk, k = Math.hypot(kx, kz);
        const w = Math.sqrt(G * k * Math.tanh(Math.min(20, k * Math.max(0.01, depth)))), c = Math.cos(w * t), s = Math.sin(w * t);
        // h(k,t) = h0(k) e^{iwt} + conj(h0(-k)) e^{-iwt}
        const a = h0[idx * 2], b = h0[idx * 2 + 1], am = h0[mi * 2], bm = h0[mi * 2 + 1];
        const hr = a * c - b * s + am * c - bm * s, hi = a * s + b * c - am * s - bm * c;
        const ux = k > 0 ? kx / k : 0, uz = k > 0 ? kz / k : 0;
        // spectra: D = -i k^ h, slope = i k h, Jacobian terms = (k_a k_b / k) h; pack A + iB as (Ar - Bi, Ai + Br)
        pack(r0, i0, idx, hr, hi, ux * hi, -ux * hr);
        pack(r1, i1, idx, uz * hi, -uz * hr, -kx * hi, kx * hr);
        pack(r2, i2, idx, -kz * hi, kz * hr, ux * kx * hr, ux * kx * hi);
        pack(r3, i3, idx, uz * kz * hr, uz * kz * hi, ux * kz * hr, ux * kz * hi);
      }
    for (let f = 0; f < 4; f++) ifft2(this.re[f], this.im[f], n);
  }

  /** Bilinear, periodic sample of field f at world (x, z) for a patch of size L. */
  sample(f: number, x: number, z: number, L: number): number {
    const n = this.n, A = f & 1 ? this.im[f >> 1] : this.re[f >> 1];
    const u = (x / L) * n, v = (z / L) * n, i = Math.floor(u), j = Math.floor(v), tu = u - i, tv = v - j;
    const i0 = ((i % n) + n) % n, j0 = ((j % n) + n) % n, i1 = (i0 + 1) % n, j1 = (j0 + 1) % n;
    return (A[j0 * n + i0] * (1 - tu) + A[j0 * n + i1] * tu) * (1 - tv) + (A[j1 * n + i0] * (1 - tu) + A[j1 * n + i1] * tu) * tv;
  }
}
