// Vellum: XPBD constraint building and a small-steps solver (distance, bend, strut, pressure; ground + mesh collisions).
import type { Geometry } from '../core/geometry.ts';
import { TriMesh, triangulate } from './trimesh.ts';
import { GrainContacts } from '../sim2/grains.ts';

/**
 * Constraint set carried on the geometry as `detail.vellum` (JSON-friendly, point indices).
 * Stretch, bend and strut constraints are all distance constraints between two points; pressure is one constraint per closed surface.
 */
export type VellumData = {
  pts: number[];
  rest: number[];
  stiff: number[];
  kind: string[];
  pressure: { tris: number[]; scale: number; stiff: number }[];
};

/** Unique point pairs along prim edges (closed polygons wrap, polylines don't). */
export function primEdges(g: Geometry): number[] {
  const seen = new Set<number>(), out: number[] = [], n = g.numPoints;
  for (const p of g.prims) {
    const m = p.pts.length, last = p.closed && m > 2 ? m : m - 1;
    for (let k = 0; k < last; k++) {
      const a = p.pts[k], b = p.pts[(k + 1) % m], key = Math.min(a, b) * n + Math.max(a, b);
      if (a !== b && !seen.has(key)) seen.add(key), out.push(a, b);
    }
  }
  return out;
}

/** Bend pairs: for each point, every neighbor paired with its most opposite neighbor (grid rows, hair i-1/i+1 …). */
// shortcut: bending is a distance constraint across the joint, not a dihedral angle; upgrade if creases need rest angles.
function bendPairs(g: Geometry, edges: number[]): number[] {
  const n = g.numPoints, P = g.P, nb: number[][] = Array.from({ length: n }, () => []);
  for (let e = 0; e < edges.length; e += 2) nb[edges[e]].push(edges[e + 1]), nb[edges[e + 1]].push(edges[e]);
  const seen = new Set<number>(), out: number[] = [];
  for (let v = 0; v < n; v++) {
    const L = nb[v];
    for (const a of L) {
      let best = -1, bc = -0.5;
      for (const b of L) {
        if (b === a) continue;
        const ax = P[a * 3] - P[v * 3], ay = P[a * 3 + 1] - P[v * 3 + 1], az = P[a * 3 + 2] - P[v * 3 + 2];
        const bx = P[b * 3] - P[v * 3], by = P[b * 3 + 1] - P[v * 3 + 1], bz = P[b * 3 + 2] - P[v * 3 + 2];
        const c = (ax * bx + ay * by + az * bz) / (Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz) || 1);
        if (c < bc) (bc = c), (best = b);
      }
      const key = Math.min(a, best) * n + Math.max(a, best);
      if (best >= 0 && !seen.has(key)) seen.add(key), out.push(a, best);
    }
  }
  return out;
}

/** Struts: each point linked to the point best aligned with its inward normal. */
// shortcut: O(n^2) search, fine for a few thousand points; use a ray cast against a TriMesh for dense meshes.
function strutPairs(g: Geometry): number[] {
  const n = g.numPoints, P = g.P, N = g.computePointNormals(), seen = new Set<number>(), out: number[] = [];
  for (let i = 0; i < n; i++) {
    let best = -1, bd = 0.9;
    for (let j = 0; j < n; j++) {
      const dx = P[j * 3] - P[i * 3], dy = P[j * 3 + 1] - P[i * 3 + 1], dz = P[j * 3 + 2] - P[i * 3 + 2], l = Math.hypot(dx, dy, dz);
      const d = l > 1e-9 ? -(dx * N[i * 3] + dy * N[i * 3 + 1] + dz * N[i * 3 + 2]) / l : 0;
      if (d > bd) (bd = d), (best = j);
    }
    const key = Math.min(i, best) * n + Math.max(i, best);
    if (best >= 0 && !seen.has(key)) seen.add(key), out.push(i, best);
  }
  return out;
}

export type ConstraintOpts = { type: string; stretch: number; bend: number; pressure: number; pressurestiff: number };

/** Builds constraints of one Vellum type from the geometry's current (rest) shape. */
export function buildConstraints(g: Geometry, o: ConstraintOpts): VellumData {
  const d: VellumData = { pts: [], rest: [], stiff: [], kind: [], pressure: [] };
  const P = g.P;
  const add = (pairs: number[], kind: string, stiff: number) => {
    if (!(stiff > 0)) return;
    for (let e = 0; e < pairs.length; e += 2) {
      const a = pairs[e], b = pairs[e + 1];
      d.pts.push(a, b), d.kind.push(kind), d.stiff.push(stiff);
      d.rest.push(Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]));
    }
  };
  const edges = primEdges(g);
  add(edges, 'stretch', o.stretch);
  add(bendPairs(g, edges), 'bend', o.bend);
  if (o.type === 'struts') add(strutPairs(g), 'strut', o.stretch);
  if ((o.type === 'softbody' || o.type === 'balloon') && o.pressurestiff > 0) d.pressure.push({ tris: triangulate(g), scale: o.pressure, stiff: o.pressurestiff });
  return d;
}

/** Appends constraint set b to a (same point numbering). */
export function mergeConstraints(a: VellumData | undefined, b: VellumData): VellumData {
  if (!a) return b;
  return { pts: [...a.pts, ...b.pts], rest: [...a.rest, ...b.rest], stiff: [...a.stiff, ...b.stiff], kind: [...a.kind, ...b.kind], pressure: [...a.pressure, ...b.pressure] };
}

export type VellumStep = {
  substeps: number; iterations: number; gravity: number[]; drag: number; wind: number[];
  ground: boolean; groundY: number; friction: number;
};

function signedVolume(x: Float64Array, T: Int32Array): number {
  let v = 0;
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
    v += x[a] * (x[b + 1] * x[c + 2] - x[b + 2] * x[c + 1]) + x[a + 1] * (x[b + 2] * x[c] - x[b] * x[c + 2]) + x[a + 2] * (x[b] * x[c + 1] - x[b + 1] * x[c]);
  }
  return v / 6;
}

export class VellumSim {
  readonly n: number;
  x: Float64Array;
  prev: Float64Array;
  v: Float64Array;
  w: Float64Array;
  thick: Float64Array;
  private ca: Int32Array;
  private cb: Int32Array;
  private rest: Float64Array;
  private alpha: Float64Array;
  private lambda: Float64Array;
  private press: { tris: Int32Array; rest: number; alpha: number; lambda: number }[];
  private grad: Float64Array;
  /** Pinned points follow targets interpolated from pin0 (frame start) to pin1 (frame end). */
  pinned: Int32Array;
  pin0: Float64Array;
  pin1: Float64Array;
  collider: TriMesh | null = null;
  /** Particle-particle contacts for points with i@isgrain (Vellum grains). */
  grains: GrainContacts | null = null;

  constructor(g: Geometry, d: VellumData, mass: ArrayLike<number>, thick: ArrayLike<number>, pin: ArrayLike<boolean>) {
    const n = (this.n = g.numPoints);
    this.x = Float64Array.from(g.P);
    this.prev = this.x.slice();
    this.v = new Float64Array(n * 3);
    const V = g.points.v;
    if (V?.size === 3) for (let i = 0; i < n * 3; i++) this.v[i] = V.data[i] || 0;
    this.w = new Float64Array(n);
    this.thick = Float64Array.from(thick);
    const pins: number[] = [];
    for (let i = 0; i < n; i++) {
      if (pin[i]) pins.push(i);
      else this.w[i] = mass[i] > 0 ? 1 / mass[i] : 0;
    }
    this.pinned = Int32Array.from(pins);
    this.pin0 = new Float64Array(pins.length * 3);
    this.pin1 = new Float64Array(pins.length * 3);
    this.setPinTargets(g.P), this.setPinTargets(g.P);
    // drop constraints that reference missing points (topology changed after vellumconstraints)
    const keep: number[] = [];
    for (let c = 0; c < d.rest.length; c++) if (d.pts[c * 2] < n && d.pts[c * 2 + 1] < n) keep.push(c);
    this.ca = Int32Array.from(keep, (c) => d.pts[c * 2]);
    this.cb = Int32Array.from(keep, (c) => d.pts[c * 2 + 1]);
    this.rest = Float64Array.from(keep, (c) => d.rest[c]);
    this.alpha = Float64Array.from(keep, (c) => 1 / d.stiff[c]);
    this.lambda = new Float64Array(keep.length);
    this.press = d.pressure
      .filter((p) => p.tris.every((i) => i < n))
      .map((p) => { const tris = Int32Array.from(p.tris); return { tris, rest: signedVolume(this.x, tris) * p.scale, alpha: 1 / p.stiff, lambda: 0 }; });
    this.grad = new Float64Array(n * 3);
    const ig = g.points.isgrain?.data;
    const gi = ig ? Array.from({ length: n }, (_, i) => i).filter((i) => ig[i]) : [];
    if (gi.length) this.grains = new GrainContacts(gi);
  }

  /** Shifts end-of-frame pin targets to the start and reads new ones (animated input points). */
  setPinTargets(P: ArrayLike<number>) {
    this.pin0.set(this.pin1);
    const pins = this.pinned;
    for (let k = 0; k < pins.length; k++) for (let c = 0; c < 3; c++) this.pin1[k * 3 + c] = P[pins[k] * 3 + c];
  }

  /** Advances one frame of length dt. */
  step(dt: number, o: VellumStep) {
    const sub = Math.max(1, Math.round(o.substeps)), h = dt / sub, ih2 = 1 / (h * h), n = this.n;
    const { x, prev, v, w } = this, [gx, gy, gz] = o.gravity, [wx, wy, wz] = o.wind;
    for (let s = 0; s < sub; s++) {
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        prev[j] = x[j], prev[j + 1] = x[j + 1], prev[j + 2] = x[j + 2];
        if (w[i] === 0) continue;
        v[j] += (gx + o.drag * (wx - v[j])) * h;
        v[j + 1] += (gy + o.drag * (wy - v[j + 1])) * h;
        v[j + 2] += (gz + o.drag * (wz - v[j + 2])) * h;
        x[j] += v[j] * h, x[j + 1] += v[j + 1] * h, x[j + 2] += v[j + 2] * h;
      }
      const f = (s + 1) / sub, pins = this.pinned;
      for (let k = 0; k < pins.length; k++)
        for (let c = 0; c < 3; c++) x[pins[k] * 3 + c] = this.pin0[k * 3 + c] + (this.pin1[k * 3 + c] - this.pin0[k * 3 + c]) * f;
      this.lambda.fill(0);
      for (const p of this.press) p.lambda = 0;
      const G = this.grains;
      if (G) G.findPairs(x, this.thick, this.thick[G.idx[0]]);
      for (let it = 0; it < o.iterations; it++) {
        this.solveDistance(ih2), this.solvePressure(ih2);
        if (G) G.solve(x, prev, w, this.thick, o.friction), o.ground && G.ground(x, prev, w, this.thick, o.groundY, o.friction);
      }
      this.collide(o);
      for (let j = 0; j < n * 3; j++) v[j] = (x[j] - prev[j]) / h;
    }
  }

  private solveDistance(ih2: number) {
    const { x, w, ca, cb, rest, alpha, lambda } = this;
    for (let c = 0; c < ca.length; c++) {
      const a = ca[c], b = cb[c], wa = w[a], wb = w[b];
      if (wa + wb === 0) continue;
      const ja = a * 3, jb = b * 3;
      const dx = x[ja] - x[jb], dy = x[ja + 1] - x[jb + 1], dz = x[ja + 2] - x[jb + 2], len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-12) continue;
      const at = alpha[c] * ih2, dl = (rest[c] - len - at * lambda[c]) / (wa + wb + at);
      lambda[c] += dl;
      const s = dl / len;
      x[ja] += wa * s * dx, x[ja + 1] += wa * s * dy, x[ja + 2] += wa * s * dz;
      x[jb] -= wb * s * dx, x[jb + 1] -= wb * s * dy, x[jb + 2] -= wb * s * dz;
    }
  }

  private solvePressure(ih2: number) {
    const { x, w, grad } = this;
    for (const p of this.press) {
      const T = p.tris;
      for (let t = 0; t < T.length; t++) grad[T[t] * 3] = grad[T[t] * 3 + 1] = grad[T[t] * 3 + 2] = 0;
      for (let t = 0; t < T.length; t += 3)
        for (let k = 0; k < 3; k++) {
          const a = T[t + k] * 3, b = T[t + ((k + 1) % 3)] * 3, c = T[t + ((k + 2) % 3)] * 3;
          grad[a] += (x[b + 1] * x[c + 2] - x[b + 2] * x[c + 1]) / 6;
          grad[a + 1] += (x[b + 2] * x[c] - x[b] * x[c + 2]) / 6;
          grad[a + 2] += (x[b] * x[c + 1] - x[b + 1] * x[c]) / 6;
        }
      // points appear in several triangles: stamps visit each once
      const seen = (this.seen ??= new Int32Array(this.n));
      let stamp = ++this.stampId, den = 0;
      for (let t = 0; t < T.length; t++) {
        const i = T[t];
        if (seen[i] === stamp) continue;
        seen[i] = stamp;
        den += w[i] * (grad[i * 3] ** 2 + grad[i * 3 + 1] ** 2 + grad[i * 3 + 2] ** 2);
      }
      const at = p.alpha * ih2, C = signedVolume(x, T) - p.rest;
      if (den + at < 1e-20) continue;
      const dl = (-C - at * p.lambda) / (den + at);
      p.lambda += dl;
      stamp = ++this.stampId;
      for (let t = 0; t < T.length; t++) {
        const i = T[t];
        if (seen[i] === stamp) continue;
        seen[i] = stamp;
        const j = i * 3, s = w[i] * dl;
        x[j] += s * grad[j], x[j + 1] += s * grad[j + 1], x[j + 2] += s * grad[j + 2];
      }
    }
  }

  private seen?: Int32Array;
  private stampId = 0;

  private collide(o: VellumStep) {
    collidePoints(this.x, this.prev, this.w, this.thick, this.collider, o);
  }
}

/** Ground plane and collision mesh: pushes points (inverse mass > 0) out to their thickness, with Coulomb-style friction. Shared by the Vellum, FEM and wire solvers. */
export function collidePoints(x: Float64Array, prev: Float64Array, w: ArrayLike<number>, thick: ArrayLike<number>, M: TriMesh | null, o: { ground: boolean; groundY: number; friction: number }) {
  const mu = o.friction;
  const friction = (j: number, nx: number, ny: number, nz: number, pen: number) => {
    const dx = x[j] - prev[j], dy = x[j + 1] - prev[j + 1], dz = x[j + 2] - prev[j + 2], dn = dx * nx + dy * ny + dz * nz;
    const tx = dx - dn * nx, ty = dy - dn * ny, tz = dz - dn * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tl < 1e-12) return;
    const k = Math.min(1, (mu * pen) / tl);
    x[j] -= tx * k, x[j + 1] -= ty * k, x[j + 2] -= tz * k;
  };
  for (let i = 0; i < w.length; i++) {
    if (w[i] === 0) continue;
    const j = i * 3, th = thick[i];
    if (o.ground && x[j + 1] < o.groundY + th) {
      const pen = o.groundY + th - x[j + 1];
      x[j + 1] = o.groundY + th;
      friction(j, 0, 1, 0, pen);
    }
    if (!M) continue;
    const mv = Math.hypot(x[j] - prev[j], x[j + 1] - prev[j + 1], x[j + 2] - prev[j + 2]);
    if (M.closest(x[j], x[j + 1], x[j + 2], th + mv) < 0) continue;
    const H = M.hit;
    let nx = H[3], ny = H[4], nz = H[5];
    // the side the point came from decides which way to push (two-sided, no tunneling through thin sheets)
    if ((prev[j] - H[0]) * nx + (prev[j + 1] - H[1]) * ny + (prev[j + 2] - H[2]) * nz < 0) (nx = -nx), (ny = -ny), (nz = -nz);
    const ex = x[j] - H[0], ey = x[j + 1] - H[1], ez = x[j + 2] - H[2], s = ex * nx + ey * ny + ez * nz;
    if (s >= th) continue;
    const d = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (s > 0 && d > 1e-9) (nx = ex / d), (ny = ey / d), (nz = ez / d);
    const pen = th - (s > 0 ? d : s);
    x[j] = H[0] + nx * th, x[j + 1] = H[1] + ny * th, x[j + 2] = H[2] + nz * th;
    friction(j, nx, ny, nz, pen);
  }
}
