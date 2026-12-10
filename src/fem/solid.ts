// XPBD finite-element solids: per tet a co-rotational shape constraint ||F − R|| and a volume constraint det F − 1
// (stable when elements invert, stiffness independent of the step size), muscle activation as an anisotropic
// volume-preserving change of the rest shape, stiffness-proportional damping, pins and collisions.
import type { TriMesh } from '../sim/trimesh.ts';
import { collidePoints } from '../sim/vellum.ts';

export type SolidProps = { stiffness: number; poisson: number; density: number; damping: number };
export type SolidStep = { substeps: number; iterations: number; gravity: number[]; ground: boolean; groundY: number; friction: number };

/** Hamilton product a ⊗ b of xyzw quaternions stored in arrays. */
export function qmul(a: ArrayLike<number>, ai: number, b: ArrayLike<number>, bi: number, out: Float64Array | number[], oi: number) {
  const ax = a[ai], ay = a[ai + 1], az = a[ai + 2], aw = a[ai + 3], bx = b[bi], by = b[bi + 1], bz = b[bi + 2], bw = b[bi + 3];
  out[oi] = aw * bx + ax * bw + ay * bz - az * by;
  out[oi + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[oi + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[oi + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** Column-major rotation matrix of the unit quaternion q[o..o+3] (xyzw). */
export function quatToMat(q: ArrayLike<number>, o: number, R: Float64Array) {
  const x = q[o], y = q[o + 1], z = q[o + 2], w = q[o + 3];
  R[0] = 1 - 2 * (y * y + z * z), R[1] = 2 * (x * y + w * z), R[2] = 2 * (x * z - w * y);
  R[3] = 2 * (x * y - w * z), R[4] = 1 - 2 * (x * x + z * z), R[5] = 2 * (y * z + w * x);
  R[6] = 2 * (x * z + w * y), R[7] = 2 * (y * z - w * x), R[8] = 1 - 2 * (x * x + y * y);
}

/**
 * Rotational part of a 3x3 matrix A (column-major), warm-started from q[o..o+3] which is updated (Müller et al. 2016,
 * "A Robust Method to Extract the Rotational Part of Deformations"). Writes R (column-major).
 */
export function extractRotation(A: ArrayLike<number>, q: Float64Array, o: number, R: Float64Array, iters = 4) {
  for (let it = 0; it < iters; it++) {
    quatToMat(q, o, R);
    let wx = 0, wy = 0, wz = 0, d = 0;
    for (let c = 0; c < 9; c += 3) {
      const rx = R[c], ry = R[c + 1], rz = R[c + 2], ax = A[c], ay = A[c + 1], az = A[c + 2];
      (wx += ry * az - rz * ay), (wy += rz * ax - rx * az), (wz += rx * ay - ry * ax), (d += rx * ax + ry * ay + rz * az);
    }
    const s = 1 / (Math.abs(d) + 1e-9), w = Math.hypot(wx, wy, wz) * s;
    if (w < 1e-9) break;
    const k = Math.sin(w / 2) / w * s;
    rot[0] = wx * k, rot[1] = wy * k, rot[2] = wz * k, rot[3] = Math.cos(w / 2);
    qmul(rot, 0, q, o, q, o);
    const l = Math.hypot(q[o], q[o + 1], q[o + 2], q[o + 3]);
    for (let c = 0; c < 4; c++) q[o + c] /= l;
  }
  quatToMat(q, o, R);
}
const rot = new Float64Array(4);

// shortcut: no self-collision (folds of one solid pass through each other) and one thread of Gauss-Seidel (about 0.4 s a frame at 45k tets); add point-vs-surface self contacts or graph-colored batches in a worker when needed.
export class SolidSim {
  readonly n: number;
  readonly tets: Int32Array;
  x: Float64Array;
  prev: Float64Array;
  v: Float64Array;
  w: Float64Array;
  thick: Float64Array;
  /** Rest inverse shape matrices Dm⁻¹ (row-major 3x3 per tet) and the activated ones in use (Dm⁻¹ · A⁻¹). */
  private Dinv: Float64Array;
  private B: Float64Array;
  private aShape: Float64Array;
  private aVol: Float64Array;
  private beta: Float64Array;
  private lam: Float64Array;
  private q: Float64Array;
  pinned: Int32Array;
  pin0: Float64Array;
  pin1: Float64Array;
  collider: TriMesh | null = null;
  private F = new Float64Array(9);
  private R = new Float64Array(9);
  private G = new Float64Array(9);
  private g = new Float64Array(12);

  constructor(P: ArrayLike<number>, tets: Int32Array, props: (t: number) => SolidProps, pin: ArrayLike<boolean>, thick: ArrayLike<number>) {
    const n = (this.n = P.length / 3), nt = tets.length / 4;
    this.tets = tets;
    this.x = Float64Array.from(P);
    this.prev = this.x.slice();
    this.v = new Float64Array(n * 3);
    this.thick = Float64Array.from(thick);
    this.Dinv = new Float64Array(nt * 9);
    this.aShape = new Float64Array(nt);
    this.aVol = new Float64Array(nt);
    this.beta = new Float64Array(nt);
    this.lam = new Float64Array(nt * 2);
    this.q = new Float64Array(nt * 4);
    const mass = new Float64Array(n), x = this.x;
    for (let t = 0; t < nt; t++) {
      this.q[t * 4 + 3] = 1;
      const [i0, i1, i2, i3] = [0, 1, 2, 3].map((k) => tets[t * 4 + k] * 3);
      const e = [i1, i2, i3].map((i) => [x[i] - x[i0], x[i + 1] - x[i0 + 1], x[i + 2] - x[i0 + 2]]);
      const cr = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const rows = [cr(e[1], e[2]), cr(e[2], e[0]), cr(e[0], e[1])], det = e[0][0] * rows[0][0] + e[0][1] * rows[0][1] + e[0][2] * rows[0][2], vol = det / 6;
      if (!(vol > 1e-14)) { this.aShape[t] = this.aVol[t] = -1; continue; } // inverted or flat rest tet: skipped
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) this.Dinv[t * 9 + r * 3 + c] = rows[r][c] / det;
      const pr = props(t), E = Math.max(1e-9, pr.stiffness), nu = Math.min(0.499, Math.max(0, pr.poisson));
      const mu = E / (2 * (1 + nu)), la = (E * nu) / ((1 + nu) * (1 - 2 * nu));
      this.aShape[t] = 1 / (2 * mu * vol);
      this.aVol[t] = la > 0 ? 1 / (la * vol) : -1;
      this.beta[t] = Math.max(0, pr.damping);
      for (let k = 0; k < 4; k++) mass[tets[t * 4 + k]] += (Math.max(1e-6, pr.density) * vol) / 4;
    }
    this.B = this.Dinv.slice();
    this.w = new Float64Array(n);
    const pins: number[] = [];
    for (let i = 0; i < n; i++) {
      if (pin[i] && mass[i] > 0) pins.push(i);
      else this.w[i] = mass[i] > 0 ? 1 / mass[i] : 0;
    }
    this.pinned = Int32Array.from(pins);
    this.pin0 = new Float64Array(pins.length * 3);
    this.pin1 = new Float64Array(pins.length * 3);
    this.setPinTargets(P), this.setPinTargets(P);
  }

  /** Shifts end-of-frame pin targets to the start and reads new ones. */
  setPinTargets(P: ArrayLike<number>) {
    this.pin0.set(this.pin1);
    const pins = this.pinned;
    for (let k = 0; k < pins.length; k++) for (let c = 0; c < 3; c++) this.pin1[k * 3 + c] = P[pins[k] * 3 + c];
  }

  /**
   * Muscle activation: each tet's rest shape shortens along its unit fiber by s = 1 − activation × contraction and
   * widens across it by 1/√s, which keeps its volume (det A = 1). Uses B = Dm⁻¹ · A⁻¹.
   */
  activate(fiber: ArrayLike<number>, act: ArrayLike<number>, contraction: ArrayLike<number>) {
    const nt = this.tets.length / 4, Ai = new Float64Array(9);
    for (let t = 0; t < nt; t++) {
      const s = Math.min(1.5, Math.max(0.2, 1 - act[t] * contraction[t])), o = t * 9;
      const fx = fiber[t * 3], fy = fiber[t * 3 + 1], fz = fiber[t * 3 + 2], f = [fx, fy, fz], l = Math.hypot(fx, fy, fz);
      if (s === 1 || l < 1e-9) { this.B.set(this.Dinv.subarray(o, o + 9), o); continue; }
      const a = 1 / s, b = Math.sqrt(s);
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) Ai[r * 3 + c] = (a - b) * (f[r] / l) * (f[c] / l) + (r === c ? b : 0);
      for (let r = 0; r < 3; r++)
        for (let c = 0; c < 3; c++) this.B[o + r * 3 + c] = this.Dinv[o + r * 3] * Ai[c] + this.Dinv[o + r * 3 + 1] * Ai[3 + c] + this.Dinv[o + r * 3 + 2] * Ai[6 + c];
    }
  }

  /** Rest-space directions per tet (e.g. fibers) carried into the current shape: F · d, normalized. */
  deformedDirs(d: ArrayLike<number>): Float64Array {
    const nt = this.tets.length / 4, out = new Float64Array(nt * 3), F = this.F;
    for (let t = 0; t < nt; t++) {
      this.grad(t, this.Dinv);
      let l = 0;
      for (let r = 0; r < 3; r++) l += (out[t * 3 + r] = F[r] * d[t * 3] + F[3 + r] * d[t * 3 + 1] + F[6 + r] * d[t * 3 + 2]) ** 2;
      for (let r = 0; r < 3; r++) out[t * 3 + r] /= Math.sqrt(l) || 1;
    }
    return out;
  }

  /** Advances one frame of length dt. */
  step(dt: number, o: SolidStep) {
    const sub = Math.max(1, Math.round(o.substeps)), h = dt / sub, n = this.n, nt = this.tets.length / 4;
    const { x, prev, v, w } = this, [gx, gy, gz] = o.gravity;
    for (let s = 0; s < sub; s++) {
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        (prev[j] = x[j]), (prev[j + 1] = x[j + 1]), (prev[j + 2] = x[j + 2]);
        if (w[i] === 0) continue;
        (v[j] += gx * h), (v[j + 1] += gy * h), (v[j + 2] += gz * h);
        (x[j] += v[j] * h), (x[j + 1] += v[j + 1] * h), (x[j + 2] += v[j + 2] * h);
      }
      const f = (s + 1) / sub, pins = this.pinned;
      for (let k = 0; k < pins.length; k++)
        for (let c = 0; c < 3; c++) x[pins[k] * 3 + c] = this.pin0[k * 3 + c] + (this.pin1[k * 3 + c] - this.pin0[k * 3 + c]) * f;
      this.lam.fill(0);
      for (let it = 0; it < o.iterations; it++) for (let t = 0; t < nt; t++) this.solveTet(t, h);
      collidePoints(x, prev, w, this.thick, this.collider, o);
      for (let j = 0; j < n * 3; j++) v[j] = (x[j] - prev[j]) / h;
    }
  }

  /** Deformation gradient F = Ds · B of tet t (column-major). */
  private grad(t: number, B = this.B) {
    const T = this.tets, x = this.x, F = this.F, o = t * 9, i0 = T[t * 4] * 3, i1 = T[t * 4 + 1] * 3, i2 = T[t * 4 + 2] * 3, i3 = T[t * 4 + 3] * 3;
    for (let r = 0; r < 3; r++) {
      const e1 = x[i1 + r] - x[i0 + r], e2 = x[i2 + r] - x[i0 + r], e3 = x[i3 + r] - x[i0 + r];
      for (let c = 0; c < 3; c++) F[c * 3 + r] = e1 * B[o + c] + e2 * B[o + 3 + c] + e3 * B[o + 6 + c];
    }
  }

  private solveTet(t: number, h: number) {
    if (this.aShape[t] < 0) return;
    const F = this.F, R = this.R, G = this.G;
    this.grad(t);
    extractRotation(F, this.q, t * 4, R, 2);
    let C = 0;
    for (let k = 0; k < 9; k++) (G[k] = F[k] - R[k]), (C += G[k] * G[k]);
    C = Math.sqrt(C);
    if (C > 1e-9) {
      for (let k = 0; k < 9; k++) G[k] /= C;
      this.apply(t, C, this.aShape[t], t * 2, h);
    }
    if (this.aVol[t] < 0) return;
    this.grad(t);
    // ∂det/∂F columns: f1 × f2, f2 × f0, f0 × f1
    for (let c = 0; c < 3; c++) {
      const a = ((c + 1) % 3) * 3, b = ((c + 2) % 3) * 3;
      G[c * 3] = F[a + 1] * F[b + 2] - F[a + 2] * F[b + 1];
      G[c * 3 + 1] = F[a + 2] * F[b] - F[a] * F[b + 2];
      G[c * 3 + 2] = F[a] * F[b + 1] - F[a + 1] * F[b];
    }
    this.apply(t, F[0] * G[0] + F[1] * G[1] + F[2] * G[2] - 1, this.aVol[t], t * 2 + 1, h);
  }

  /** One XPBD update of a tet constraint with value C and gradient G = ∂C/∂F (with Rayleigh damping β). */
  private apply(t: number, C: number, alpha: number, li: number, h: number) {
    const T = this.tets, x = this.x, prev = this.prev, w = this.w, B = this.B, G = this.G, g = this.g, o = t * 9;
    for (let k = 0; k < 3; k++)
      for (let r = 0; r < 3; r++) g[3 + k * 3 + r] = G[r] * B[o + k * 3] + G[3 + r] * B[o + k * 3 + 1] + G[6 + r] * B[o + k * 3 + 2];
    for (let r = 0; r < 3; r++) g[r] = -(g[3 + r] + g[6 + r] + g[9 + r]);
    let den = 0, dv = 0;
    for (let k = 0; k < 4; k++) {
      const j = T[t * 4 + k] * 3, gx = g[k * 3], gy = g[k * 3 + 1], gz = g[k * 3 + 2];
      den += w[j / 3] * (gx * gx + gy * gy + gz * gz);
      dv += gx * (x[j] - prev[j]) + gy * (x[j + 1] - prev[j + 1]) + gz * (x[j + 2] - prev[j + 2]);
    }
    if (den < 1e-20) return;
    const at = alpha / (h * h), gamma = (alpha * this.beta[t]) / h;
    const dl = (-C - at * this.lam[li] - gamma * dv) / ((1 + gamma) * den + at);
    this.lam[li] += dl;
    for (let k = 0; k < 4; k++) {
      const j = T[t * 4 + k] * 3, s = w[j / 3] * dl;
      (x[j] += s * g[k * 3]), (x[j + 1] += s * g[k * 3 + 1]), (x[j + 2] += s * g[k * 3 + 2]);
    }
  }
}
