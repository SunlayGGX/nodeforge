// FLIP whitewater after Ihmsen et al. 2012, "Unified spray, foam and bubbles for particle-based fluids":
// fluid particles emit secondary particles by trapped-air, wave-crest and kinetic-energy potentials; secondary
// particles are spray (few fluid neighbors: ballistic), bubbles (many: buoyant, dragged by the fluid) or foam (advected, dissolving).
import { rng } from '../core/expr.ts';

export const SPRAY = 0, FOAM = 1, BUBBLE = 2;

export type WhitewaterOpts = {
  emit: number; trapped: [number, number]; crest: [number, number]; energy: [number, number];
  life: number; lifevar: number; gravity: number[]; buoyancy: number; drag: number; maxcount: number;
};

const hash = (x: number, y: number, z: number, mask: number) => (Math.imul(x, 92837111) ^ Math.imul(y, 689287499) ^ Math.imul(z, 283923481)) & mask;

/** Fixed-radius neighbor lookup over a flat xyz array (CSR hash grid). */
class Grid {
  private start: Int32Array;
  private items: Int32Array;
  private mask: number;
  private seen = new Int32Array(27);
  readonly P: ArrayLike<number>;
  readonly cell: number;
  constructor(P: ArrayLike<number>, cell: number) {
    this.P = P;
    this.cell = cell;
    const n = P.length / 3, size = 1 << Math.ceil(Math.log2(Math.max(64, n * 2))), keys = new Int32Array(n);
    this.mask = size - 1;
    this.start = new Int32Array(size + 1);
    for (let i = 0; i < n; i++) this.start[(keys[i] = this.key(P[i * 3], P[i * 3 + 1], P[i * 3 + 2])) + 1]++;
    for (let h = 0; h < size; h++) this.start[h + 1] += this.start[h];
    const fill = this.start.slice(0, size);
    this.items = new Int32Array(n);
    for (let i = 0; i < n; i++) this.items[fill[keys[i]]++] = i;
  }
  private key(x: number, y: number, z: number) {
    return hash(Math.floor(x / this.cell), Math.floor(y / this.cell), Math.floor(z / this.cell), this.mask);
  }
  /** Calls fn(j, d2) for every point within `cell` of (x,y,z). */
  near(x: number, y: number, z: number, fn: (j: number, d2: number) => void) {
    const c = this.cell, cx = Math.floor(x / c), cy = Math.floor(y / c), cz = Math.floor(z / c), P = this.P, r2 = c * c;
    let ns = 0;
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++) {
          const h = hash(cx + i, cy + j, cz + k, this.mask);
          let dup = false;
          for (let q = 0; q < ns; q++) if (this.seen[q] === h) dup = true;
          if (dup) continue;
          this.seen[ns++] = h;
          for (let s = this.start[h], e = this.start[h + 1]; s < e; s++) {
            const m = this.items[s], dx = P[m * 3] - x, dy = P[m * 3 + 1] - y, dz = P[m * 3 + 2] - z, d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < r2) fn(m, d2);
          }
        }
  }
}

const clamp01 = (v: number, [lo, hi]: [number, number]) => Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1)));

export class WhitewaterSim {
  x: number[] = [];
  v: number[] = [];
  kind: number[] = [];
  age: number[] = [];
  life: number[] = [];
  id: number[] = [];
  private nextId = 0;
  private r: () => number;

  constructor(seed: number) {
    this.r = rng(seed + 7);
  }

  /** One frame: emit from the fluid particles (P, V at spacing `sep`), then move and classify the secondary particles. */
  step(P: ArrayLike<number>, V: ArrayLike<number>, sep: number, dt: number, o: WhitewaterOpts) {
    const n = P.length / 3, h = 2 * sep, grid = new Grid(P, h), W = (d2: number) => 1 - Math.sqrt(d2) / h;
    // --- emission potentials per fluid particle
    for (let i = 0; i < n && this.id.length < o.maxcount; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2], vx = V[i * 3], vy = V[i * 3 + 1], vz = V[i * 3 + 2];
      let ta = 0, nx = 0, ny = 0, nz = 0, cnt = 0;
      const vl = Math.hypot(vx, vy, vz) || 1;
      grid.near(x, y, z, (j, d2) => {
        if (j === i || d2 < 1e-12) return;
        const d = Math.sqrt(d2), ex = (x - P[j * 3]) / d, ey = (y - P[j * 3 + 1]) / d, ez = (z - P[j * 3 + 2]) / d, w = W(d2);
        const rx = vx - V[j * 3], ry = vy - V[j * 3 + 1], rz = vz - V[j * 3 + 2], rl = Math.hypot(rx, ry, rz);
        if (rl > 1e-9) ta += rl * (1 - (rx * ex + ry * ey + rz * ez) / rl) * w;
        (nx += ex * w), (ny += ey * w), (nz += ez * w), cnt++;
      });
      // wave crest: surface particles (unbalanced neighborhood) moving along their outward normal
      const nl = Math.hypot(nx, ny, nz), surface = cnt < 30 && nl > 0.5;
      const crest = surface && (vx * nx + vy * ny + vz * nz) / (vl * nl) > 0.6 ? nl : 0;
      const ke = 0.5 * vl * vl;
      const count = o.emit * dt * (clamp01(ta, o.trapped) + clamp01(crest, o.crest)) * clamp01(ke, o.energy);
      const k = Math.floor(count) + (this.r() < count % 1 ? 1 : 0);
      for (let e = 0; e < k; e++) {
        // spawn in a small sphere around the fluid particle, moving with it
        const a = this.r() * 2 * Math.PI, u = this.r() * 2 - 1, s = Math.sqrt(1 - u * u), rr = sep * Math.cbrt(this.r());
        this.x.push(x + s * Math.cos(a) * rr, y + u * rr, z + s * Math.sin(a) * rr);
        this.v.push(vx, vy, vz);
        this.kind.push(SPRAY), this.age.push(0), this.life.push(Math.max(0.05, o.life + (this.r() - 0.5) * 2 * o.lifevar)), this.id.push(this.nextId++);
      }
    }
    // --- advect by type (fluid velocity = kernel average of the neighbors)
    const keep: boolean[] = [], [gx, gy, gz] = o.gravity;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < P.length; i++) (lo[i % 3] = Math.min(lo[i % 3], P[i])), (hi[i % 3] = Math.max(hi[i % 3], P[i]));
    for (let i = 0; i < this.id.length; i++) {
      const j = i * 3, x = this.x;
      let cnt = 0, ws = 0, fx = 0, fy = 0, fz = 0;
      grid.near(x[j], x[j + 1], x[j + 2], (m, d2) => {
        const w = W(d2);
        cnt++, (ws += w), (fx += V[m * 3] * w), (fy += V[m * 3 + 1] * w), (fz += V[m * 3 + 2] * w);
      });
      if (ws > 0) (fx /= ws), (fy /= ws), (fz /= ws);
      const v = this.v, kind = (this.kind[i] = cnt < 6 ? SPRAY : cnt > 20 ? BUBBLE : FOAM);
      if (kind === SPRAY) (v[j] += gx * dt), (v[j + 1] += gy * dt), (v[j + 2] += gz * dt);
      else if (kind === BUBBLE) {
        const k = Math.min(1, o.drag * dt);
        v[j] += -o.buoyancy * gx * dt + (fx - v[j]) * k, v[j + 1] += -o.buoyancy * gy * dt + (fy - v[j + 1]) * k, v[j + 2] += -o.buoyancy * gz * dt + (fz - v[j + 2]) * k;
      } else (v[j] = fx), (v[j + 1] = fy), (v[j + 2] = fz);
      x[j] += v[j] * dt, x[j + 1] += v[j + 1] * dt, x[j + 2] += v[j + 2] * dt;
      // only foam dissolves; spray and bubbles live until they turn into foam
      if (kind === FOAM) this.age[i] += dt;
      // shortcut: particles leaving the fluid's extent (sides, below) are reaped instead of colliding with the container
      const inside = x[j] > lo[0] - h && x[j] < hi[0] + h && x[j + 2] > lo[2] - h && x[j + 2] < hi[2] + h && x[j + 1] > lo[1] - h;
      keep.push(this.age[i] < this.life[i] && inside);
    }
    const pick = <T>(a: T[], size: number) => a.filter((_, k) => keep[Math.floor(k / size)]);
    (this.x = pick(this.x, 3)), (this.v = pick(this.v, 3));
    for (const k of ['kind', 'age', 'life', 'id'] as const) this[k] = pick(this[k], 1);
  }
}
