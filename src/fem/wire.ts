// Wire solver: elastic rods as positions plus one orientation (quaternion) per segment, after Kugelstadt & Schömer
// 2016 ("Position and Orientation Based Cosserat Rods"): a stretch-shear constraint ties each segment to its
// orientation, an XPBD bend-twist constraint keeps the rest Darboux vector between neighbor segments.
import type { TriMesh } from '../sim/trimesh.ts';
import { collidePoints } from '../sim/vellum.ts';
import { noise3 } from '../core/expr.ts';
import { qmul } from './solid.ts';

export type WireStep = {
  substeps: number; iterations: number; gravity: number[]; drag: number; wind: number[];
  noiseAmp: number; noiseFreq: number; noiseSpeed: number; time: number;
  ground: boolean; groundY: number; friction: number; angDamp: number;
};
export type WireCurve = { pts: number[]; stretch: number; bend: number; twist: number };

/** Unit quaternion (xyzw) rotating unit vector a onto unit vector b. */
function fromTo(a: number[], b: number[]): number[] {
  const d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (d < -1 + 1e-9) {
    // opposite: half turn about any perpendicular axis
    const p = Math.abs(a[0]) < 0.9 ? [0, -a[2], a[1]] : [-a[1], a[0], 0], l = Math.hypot(p[0], p[1], p[2]);
    return [p[0] / l, p[1] / l, p[2] / l, 0];
  }
  const q = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0], 1 + d], l = Math.hypot(q[0], q[1], q[2], q[3]);
  return q.map((c) => c / l);
}

const norm4 = (q: Float64Array, o: number) => {
  const l = Math.hypot(q[o], q[o + 1], q[o + 2], q[o + 3]) || 1;
  for (let c = 0; c < 4; c++) q[o + c] /= l;
};

// shortcut: only points collide (segments can cut through thin colliders and each other); add segment contacts for tangling cables.
export class WireSim {
  readonly n: number;
  x: Float64Array;
  prev: Float64Array;
  v: Float64Array;
  w: Float64Array;
  thick: Float64Array;
  /** Segments: end points, rest length, PBD stretch stiffness (0..1). */
  readonly sa: Int32Array;
  readonly sb: Int32Array;
  private len: Float64Array;
  private ks: Float64Array;
  /** Segment orientations (xyzw; the local z axis runs along the segment), previous ones, angular velocities, inverse inertia. */
  q: Float64Array;
  private qPrev: Float64Array;
  private om: Float64Array;
  private wq: Float64Array;
  /** Bend-twist pairs: neighbor segments, rest Darboux vector, compliance (bend, twist), multipliers. */
  private p0: Int32Array;
  private p1: Int32Array;
  private dar: Float64Array;
  private alpha: Float64Array;
  private lam: Float64Array;
  pinned: Int32Array;
  pin0: Float64Array;
  pin1: Float64Array;
  /** Root segments whose orientation follows the input (clamped roots), with their rest orientation and direction. */
  private fixed: Int32Array;
  private qFix0: Float64Array;
  private qFix1: Float64Array;
  private restQ: Float64Array;
  private restDir: Float64Array;
  collider: TriMesh | null = null;
  private wind: Float64Array;
  private tq = new Float64Array(12);

  constructor(P: ArrayLike<number>, curves: WireCurve[], mass: ArrayLike<number>, thick: ArrayLike<number>, pin: ArrayLike<boolean>, clampRoots: boolean) {
    const n = (this.n = P.length / 3);
    this.x = Float64Array.from(P);
    this.prev = this.x.slice();
    this.v = new Float64Array(n * 3);
    this.wind = new Float64Array(n * 3);
    this.thick = Float64Array.from(thick);
    this.w = Float64Array.from({ length: n }, (_, i) => (pin[i] || !(mass[i] > 0) ? 0 : 1 / mass[i]));
    const sa: number[] = [], sb: number[] = [], len: number[] = [], ks: number[] = [], q: number[] = [], wq: number[] = [];
    const p0: number[] = [], p1: number[] = [], alpha: number[] = [], fixed: number[] = [];
    const x = this.x;
    for (const c of curves) {
      let qPrev: number[] | null = null, dPrev = [0, 0, 1];
      for (let k = 0; k + 1 < c.pts.length; k++) {
        const a = c.pts[k], b = c.pts[k + 1], d = [x[b * 3] - x[a * 3], x[b * 3 + 1] - x[a * 3 + 1], x[b * 3 + 2] - x[a * 3 + 2]], l = Math.hypot(d[0], d[1], d[2]);
        if (l < 1e-9) continue;
        const dir = d.map((v) => v / l), s = sa.length;
        // parallel transport keeps the frames untwisted along the rest curve
        let qs = fromTo([0, 0, 1], dir);
        if (qPrev) qmul(fromTo(dPrev, dir), 0, qPrev, 0, qs, 0);
        qPrev = qs;
        // joint compliance l / (4 EI): the same bending stiffness whatever the segment count
        const lj = (len[s - 1] + l) / 2;
        if (k > 0 && sb[s - 1] === a) p0.push(s - 1), p1.push(s), alpha.push(c.bend > 0 ? lj / (4 * c.bend) : 1e9, c.twist > 0 ? lj / (4 * c.twist) : 1e9);
        sa.push(a), sb.push(b), len.push(l), ks.push(Math.min(1, Math.max(0, c.stretch))), q.push(...qs);
        // rotational inertia ~ m l² / 4 of the segment
        const m = Math.max(1e-9, ((mass[a] || 0) + (mass[b] || 0)) / 2);
        const root = this.w[a] === 0 && k === 0 && clampRoots;
        wq.push(root ? 0 : 4 / (m * l * l));
        if (root) fixed.push(s);
        dPrev = dir;
      }
    }
    this.sa = Int32Array.from(sa), this.sb = Int32Array.from(sb), this.len = Float64Array.from(len), this.ks = Float64Array.from(ks);
    this.q = Float64Array.from(q), this.qPrev = this.q.slice(), this.om = new Float64Array(sa.length * 3), this.wq = Float64Array.from(wq);
    this.p0 = Int32Array.from(p0), this.p1 = Int32Array.from(p1), this.alpha = Float64Array.from(alpha), this.lam = new Float64Array(p0.length * 3);
    this.dar = new Float64Array(p0.length * 4);
    for (let k = 0; k < p0.length; k++) {
      // rest Darboux vector conj(q0) ⊗ q1
      const t = this.tq;
      t[0] = -this.q[p0[k] * 4], t[1] = -this.q[p0[k] * 4 + 1], t[2] = -this.q[p0[k] * 4 + 2], t[3] = this.q[p0[k] * 4 + 3];
      qmul(t, 0, this.q, p1[k] * 4, this.dar, k * 4);
    }
    this.fixed = Int32Array.from(fixed);
    this.restQ = Float64Array.from(fixed.flatMap((s) => Array.from(this.q.subarray(s * 4, s * 4 + 4))));
    this.restDir = Float64Array.from(fixed.flatMap((s) => [0, 1, 2].map((c) => (x[sb[s] * 3 + c] - x[sa[s] * 3 + c]) / len[s])));
    this.qFix0 = this.restQ.slice(), this.qFix1 = this.restQ.slice();
    const pins = Array.from({ length: n }, (_, i) => i).filter((i) => pin[i]);
    this.pinned = Int32Array.from(pins);
    this.pin0 = new Float64Array(pins.length * 3);
    this.pin1 = new Float64Array(pins.length * 3);
    this.setPinTargets(P), this.setPinTargets(P);
  }

  /** Shifts end-of-frame targets to the start and reads new ones from the (animated) input points: pins and clamped root orientations. */
  setPinTargets(P: ArrayLike<number>) {
    this.pin0.set(this.pin1), this.qFix0.set(this.qFix1);
    const pins = this.pinned;
    for (let k = 0; k < pins.length; k++) for (let c = 0; c < 3; c++) this.pin1[k * 3 + c] = P[pins[k] * 3 + c];
    this.fixed.forEach((s, k) => {
      const a = this.sa[s] * 3, b = this.sb[s] * 3, d = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
      const r = fromTo(Array.from(this.restDir.subarray(k * 3, k * 3 + 3)), d.map((v) => v / l));
      qmul(r, 0, this.restQ, k * 4, this.qFix1, k * 4);
    });
  }

  /** Advances one frame of length dt. */
  step(dt: number, o: WireStep) {
    const sub = Math.max(1, Math.round(o.substeps)), h = dt / sub, n = this.n, ns = this.sa.length;
    const { x, prev, v, w, q, qPrev, om, wq, wind } = this, [gx, gy, gz] = o.gravity, f = o.noiseFreq, ts = o.time * o.noiseSpeed;
    for (let i = 0; i < n; i++) {
      const j = i * 3, px = x[j] * f, py = x[j + 1] * f, pz = x[j + 2] * f;
      wind[j] = o.wind[0] + o.noiseAmp * noise3(px + ts, py, pz);
      wind[j + 1] = o.wind[1] + o.noiseAmp * noise3(px + 31.4, py + ts, pz);
      wind[j + 2] = o.wind[2] + o.noiseAmp * noise3(px, py - 17.3, pz + ts);
    }
    const t = this.tq;
    for (let s = 0; s < sub; s++) {
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        (prev[j] = x[j]), (prev[j + 1] = x[j + 1]), (prev[j + 2] = x[j + 2]);
        if (w[i] === 0) continue;
        v[j] += (gx + o.drag * (wind[j] - v[j])) * h;
        v[j + 1] += (gy + o.drag * (wind[j + 1] - v[j + 1])) * h;
        v[j + 2] += (gz + o.drag * (wind[j + 2] - v[j + 2])) * h;
        (x[j] += v[j] * h), (x[j + 1] += v[j + 1] * h), (x[j + 2] += v[j + 2] * h);
      }
      qPrev.set(q);
      for (let k = 0; k < ns; k++) {
        if (wq[k] === 0) continue;
        // q += h/2 (ω, 0) ⊗ q
        (t[0] = om[k * 3]), (t[1] = om[k * 3 + 1]), (t[2] = om[k * 3 + 2]), (t[3] = 0);
        qmul(t, 0, q, k * 4, t, 4);
        for (let c = 0; c < 4; c++) q[k * 4 + c] += 0.5 * h * t[4 + c];
        norm4(q, k * 4);
      }
      const fr = (s + 1) / sub, pins = this.pinned;
      for (let k = 0; k < pins.length; k++)
        for (let c = 0; c < 3; c++) x[pins[k] * 3 + c] = this.pin0[k * 3 + c] + (this.pin1[k * 3 + c] - this.pin0[k * 3 + c]) * fr;
      this.fixed.forEach((sg, k) => {
        const sign = this.qFix0[k * 4] * this.qFix1[k * 4] + this.qFix0[k * 4 + 1] * this.qFix1[k * 4 + 1] + this.qFix0[k * 4 + 2] * this.qFix1[k * 4 + 2] + this.qFix0[k * 4 + 3] * this.qFix1[k * 4 + 3] < 0 ? -1 : 1;
        for (let c = 0; c < 4; c++) q[sg * 4 + c] = this.qFix0[k * 4 + c] * (1 - fr) + sign * this.qFix1[k * 4 + c] * fr;
        norm4(q, sg * 4);
      });
      this.lam.fill(0);
      for (let it = 0; it < o.iterations; it++) {
        for (let k = 0; k < ns; k++) this.stretchShear(k);
        for (let k = 0; k < this.p0.length; k++) this.bendTwist(k, h);
      }
      collidePoints(x, prev, w, this.thick, this.collider, o);
      for (let j = 0; j < n * 3; j++) v[j] = (x[j] - prev[j]) / h;
      for (let k = 0; k < ns; k++) {
        if (wq[k] === 0) continue;
        // ω = 2 Im(q ⊗ conj(qPrev)) / h, shortest arc
        (t[0] = -qPrev[k * 4]), (t[1] = -qPrev[k * 4 + 1]), (t[2] = -qPrev[k * 4 + 2]), (t[3] = qPrev[k * 4 + 3]);
        qmul(q, k * 4, t, 0, t, 4);
        const sg = t[7] < 0 ? -1 : 1, damp = Math.max(0, 1 - o.angDamp * h);
        for (let c = 0; c < 3; c++) om[k * 3 + c] = ((2 * sg * t[4 + c]) / h) * damp;
      }
    }
  }

  /**
   * (x_b − x_a)/l = d3(q): moves both ends and turns the segment frame toward each other. The error along d3 is a
   * length error that turning cannot fix, so it goes to the positions alone (keeps wires inextensible).
   */
  private stretchShear(k: number) {
    const { x, w, q, wq } = this, a = this.sa[k] * 3, b = this.sb[k] * 3, l = this.len[k], wa = w[a / 3], wb = w[b / 3], wk = wq[k], o = k * 4;
    const qx = q[o], qy = q[o + 1], qz = q[o + 2], qw = q[o + 3];
    const d3x = 2 * (qx * qz + qw * qy), d3y = 2 * (qy * qz - qw * qx), d3z = qw * qw - qx * qx - qy * qy + qz * qz;
    const ex = (x[b] - x[a]) / l - d3x, ey = (x[b + 1] - x[a + 1]) / l - d3y, ez = (x[b + 2] - x[a + 2]) / l - d3z, par = ex * d3x + ey * d3y + ez * d3z;
    const ks = this.ks[k], sPar = (ks * par) / ((wa + wb) / l + 1e-12), sPerp = ks / ((wa + wb) / l + 4 * wk * l + 1e-12);
    const gx = (ex - par * d3x) * sPerp, gy = (ey - par * d3y) * sPerp, gz = (ez - par * d3z) * sPerp;
    const cx = gx + sPar * d3x, cy = gy + sPar * d3y, cz = gz + sPar * d3z;
    (x[a] += wa * cx), (x[a + 1] += wa * cy), (x[a + 2] += wa * cz);
    (x[b] -= wb * cx), (x[b + 1] -= wb * cy), (x[b + 2] -= wb * cz);
    if (wk === 0) return;
    // Δq = 2 wq l (γ, 0) ⊗ q ⊗ conj(e3)
    const t = this.tq;
    (t[0] = -qy), (t[1] = qx), (t[2] = -qw), (t[3] = qz), (t[4] = gx), (t[5] = gy), (t[6] = gz), (t[7] = 0);
    qmul(t, 4, t, 0, t, 0);
    for (let c = 0; c < 4; c++) q[o + c] += 2 * wk * l * t[c];
    norm4(q, o);
  }

  /** XPBD on Im(conj(q0) ⊗ q1) − rest Darboux vector (x, y = bending, z = twist). */
  private bendTwist(k: number, h: number) {
    const { q, wq } = this, s0 = this.p0[k], s1 = this.p1[k], w0 = wq[s0], w1 = wq[s1], t = this.tq;
    if (w0 + w1 === 0) return;
    (t[0] = -q[s0 * 4]), (t[1] = -q[s0 * 4 + 1]), (t[2] = -q[s0 * 4 + 2]), (t[3] = q[s0 * 4 + 3]);
    qmul(t, 0, q, s1 * 4, t, 4);
    const D = this.dar, d = k * 4;
    let minus = 0, plus = 0;
    for (let c = 0; c < 4; c++) (minus += (t[4 + c] - D[d + c]) ** 2), (plus += (t[4 + c] + D[d + c]) ** 2);
    const sg = minus > plus ? 1 : -1, h2 = h * h;
    for (let c = 0; c < 3; c++) {
      const C = t[4 + c] + sg * D[d + c], at = this.alpha[k * 2 + (c < 2 ? 0 : 1)] / h2, li = k * 3 + c;
      const dl = (-C - at * this.lam[li]) / (w0 + w1 + at);
      this.lam[li] += dl;
      t[c] = -dl;
    }
    t[3] = 0;
    // Δq0 = w0 q1 ⊗ (u, 0), Δq1 = −w1 q0 ⊗ (u, 0)
    qmul(q, s1 * 4, t, 0, t, 4);
    qmul(q, s0 * 4, t, 0, t, 8);
    for (let c = 0; c < 4; c++) (q[s0 * 4 + c] += w0 * t[4 + c]), (q[s1 * 4 + c] -= w1 * t[8 + c]);
    norm4(q, s0 * 4), norm4(q, s1 * 4);
  }
}
