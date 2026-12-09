// POP solver core for DOP networks. Particles live in a points-only Geometry with Houdini attribute names
// (P v age life id force targetv airresist dead …), so POP Wrangle snippets see the same data. Microsolvers
// ("ops") run in wiring order; the solver integrates force (/mass) and the targetv/airresist drag, collides, ages and reaps.
import { Geometry } from '../core/geometry.ts';
import { noise3, rng, runSnippet } from '../core/expr.ts';
import { evalRamp } from '../core/parms.ts';
import { PointIndex } from '../core/spatial.ts';
import { triangulate } from '../sim/trimesh.ts';
import { triangles } from '../vol/grid.ts';
import { BVH } from '../render/bvh.ts';

/** One microsolver: a POP node's evaluated parms and its fetched geometry (per frame). `id` keys its solver state. */
export type PopOp = { type: string; id: string; name?: string; p: Record<string, any>; geo?: Geometry | null };
/** Collision object: ground plane (`p.t`) or static SOP geometry. Both use `p.bounce` and `p.friction`. */
export type PopCollider = { kind: 'ground' | 'static'; id: string; p: Record<string, any>; geo?: Geometry | null };
export type PopStepInfo = { dt: number; time: number; frame: number };

const TEMP = ['force', 'targetv', 'airresist'];

/** Hash of a string (node ids/names) for decorrelated per-op seeds. */
const strHash = (s: string) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0;

export class PopSim {
  geo = new Geometry();
  nextId = 0;
  /** Per-op state (birth accumulators, rngs, geometry caches), keyed by op id. */
  state = new Map<string, any>();
  private hitCache = new Map<string, { uid: number; bvh: BVH; T: Float64Array }>();

  constructor() {
    const g = this.geo;
    g.addAttrib('point', 'v', 3);
    g.addAttrib('point', 'age', 1);
    g.addAttrib('point', 'life', 1);
    g.addAttrib('point', 'id', 1, [], 'int');
    for (const t of TEMP) g.addAttrib('point', t, t === 'airresist' ? 1 : 3);
  }

  get n(): number {
    return this.geo.numPoints;
  }
  a(name: string): number[] {
    return this.geo.points[name].data;
  }
  /** Attribute data, created (zero-filled, or `def`) when missing. */
  attr(name: string, size: number, def: number[] = [], type?: 'int'): number[] {
    return this.geo.addAttrib('point', name, size, def, type).data;
  }

  /** Appends `count` zero-initialized particles (fresh ids); returns the first new index. */
  birth(count: number): number {
    const first = this.n;
    for (const [name, a] of Object.entries(this.geo.points)) {
      const z = a.type === 'string' ? '' : 0;
      for (let k = 0; k < count * a.size; k++) a.data.push(z);
      if (name === 'id') for (let k = 0; k < count; k++) a.data[first + k] = this.nextId++;
    }
    return first;
  }

  /** Blends a drag toward target velocity t with strength k into targetv/airresist (Houdini's wind model). */
  addDrag(i: number, k: number, tx: number, ty: number, tz: number) {
    if (!(k > 0)) return;
    const K = this.a('airresist'), T = this.a('targetv'), s = K[i] + k, j = i * 3;
    T[j] = (T[j] * K[i] + tx * k) / s, T[j + 1] = (T[j + 1] * K[i] + ty * k) / s, T[j + 2] = (T[j + 2] * K[i] + tz * k) / s;
    K[i] = s;
  }

  runOps(ops: PopOp[], info: PopStepInfo) {
    for (const op of ops) {
      const fn = POP_OPS[op.type];
      if (!fn) continue;
      let st = this.state.get(op.id);
      if (!st) this.state.set(op.id, (st = { r: rng((op.p.seed ?? 0) + strHash(op.id)) }));
      try {
        fn(this, op, info, st);
      } catch (e) {
        throw new Error(`${op.name ?? op.type}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** One timestep: pre-solve ops, integrate, collide, age, post-solve ops, reap. */
  step(info: PopStepInfo, pre: PopOp[], post: PopOp[], colliders: PopCollider[], reap = true) {
    this.runOps(pre, info);
    const dt = info.dt, n = this.n, P = this.a('P'), V = this.a('v'), F = this.a('force'), T = this.a('targetv'), K = this.a('airresist');
    const M = this.geo.points.mass?.data, smin = this.geo.points.speedmin?.data, smax = this.geo.points.speedmax?.data;
    const P0 = P.slice();
    for (let i = 0; i < n; i++) {
      const j = i * 3, im = M && M[i] > 0 ? 1 / M[i] : 1;
      for (let c = 0; c < 3; c++) V[j + c] += F[j + c] * im * dt;
      if (K[i] > 0) {
        const e = Math.exp(-K[i] * dt);
        for (let c = 0; c < 3; c++) V[j + c] = T[j + c] + (V[j + c] - T[j + c]) * e;
      }
      if (smax || smin) {
        const s = Math.hypot(V[j], V[j + 1], V[j + 2]), hi = smax?.[i] || Infinity, lo = smin?.[i] || 0;
        const k = s > hi ? hi / s : s < lo && s > 1e-9 ? lo / s : 1;
        if (k !== 1) for (let c = 0; c < 3; c++) V[j + c] *= k;
      }
      for (let c = 0; c < 3; c++) P[j + c] += V[j + c] * dt;
    }
    F.fill(0), T.fill(0), K.fill(0);
    this.collide(P0, colliders);
    const age = this.a('age');
    for (let i = 0; i < n; i++) age[i] += dt;
    this.runOps(post, info);
    const life = this.a('life'), dead = this.geo.points.dead?.data;
    let any = false;
    const keep = Array.from({ length: this.n }, (_, i) => {
      const k = !(dead?.[i]) && !(reap && life[i] > 0 && age[i] >= life[i]);
      any ||= !k;
      return k;
    });
    if (any) this.geo.keepPoints(keep);
  }

  /** Swept collision (segment from the previous position) against ground planes and static meshes; bounce + friction. */
  private collide(P0: number[], colliders: PopCollider[]) {
    if (!colliders.length) return;
    const P = this.a('P'), V = this.a('v'), ign = this.geo.points.collisionignore?.data, n = this.n, eps = 1e-4;
    const respond = (j: number, nx: number, ny: number, nz: number, bounce: number, friction: number) => {
      const vn = V[j] * nx + V[j + 1] * ny + V[j + 2] * nz;
      if (vn >= 0) return;
      const tx = V[j] - vn * nx, ty = V[j + 1] - vn * ny, tz = V[j + 2] - vn * nz, f = Math.max(0, 1 - friction);
      V[j] = tx * f - bounce * vn * nx, V[j + 1] = ty * f - bounce * vn * ny, V[j + 2] = tz * f - bounce * vn * nz;
    };
    for (const c of colliders) {
      const bounce = c.p.bounce ?? 0.5, fr = c.p.friction ?? 0.1;
      if (c.kind === 'ground') {
        const h = c.p.t?.[1] ?? 0;
        for (let i = 0; i < n; i++) {
          const j = i * 3;
          if (ign?.[i] || P[j + 1] >= h) continue;
          P[j + 1] = h + eps;
          respond(j, 0, 1, 0, bounce, fr);
        }
        continue;
      }
      const hit = this.mesh(c);
      if (!hit) continue;
      const { bvh, T } = hit;
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        if (ign?.[i]) continue;
        const ox = P0[j], oy = P0[j + 1], oz = P0[j + 2], dx = P[j] - ox, dy = P[j + 1] - oy, dz = P[j + 2] - oz;
        if (dx === 0 && dy === 0 && dz === 0) continue;
        if (!bvh.intersect(ox, oy, oz, dx, dy, dz, 1)) continue;
        const o = bvh.tri * 9, t = bvh.t;
        const ux = T[o + 3] - T[o], uy = T[o + 4] - T[o + 1], uz = T[o + 5] - T[o + 2], wx = T[o + 6] - T[o], wy = T[o + 7] - T[o + 1], wz = T[o + 8] - T[o + 2];
        let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        const l = Math.hypot(nx, ny, nz) || 1, s = nx * dx + ny * dy + nz * dz > 0 ? -1 / l : 1 / l;
        (nx *= s), (ny *= s), (nz *= s); // face the side the particle came from
        P[j] = ox + dx * t + nx * eps, P[j + 1] = oy + dy * t + ny * eps, P[j + 2] = oz + dz * t + nz * eps;
        respond(j, nx, ny, nz, bounce, fr);
      }
    }
  }

  private mesh(c: PopCollider) {
    const g = c.geo;
    if (!g) return null;
    let h = this.hitCache.get(c.id);
    if (!h || h.uid !== g.uid) {
      const T = triangles(g);
      if (!T.length) return null;
      this.hitCache.set(c.id, (h = { uid: g.uid, bvh: new BVH(Float32Array.from(T)), T }));
    }
    return h;
  }

  /** Output copy without the per-step force accumulators. */
  output(): Geometry {
    const g = this.geo.clone();
    for (const t of TEMP) delete g.points[t];
    return g;
  }
}

// ------------------------------------------------------------------------------------ geometry helpers

type SurfaceCache = { uid: number; tris: number[]; cdf: Float64Array };

/** Area-weighted triangle table of a source geometry (cached on the op state). */
function surface(st: any, g: Geometry): SurfaceCache {
  if (st.surf?.uid === g.uid) return st.surf;
  const tris = triangulate(g), P = g.P, cdf = new Float64Array(tris.length / 3);
  let sum = 0;
  for (let t = 0; t < cdf.length; t++) {
    const a = tris[t * 3] * 3, b = tris[t * 3 + 1] * 3, c = tris[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    cdf[t] = sum += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return (st.surf = { uid: g.uid, tris, cdf });
}

/** Polyline segments (6 floats each) of a curve geometry (cached on the op state). */
function segments(st: any, g: Geometry): Float64Array {
  if (st.seg?.uid === g.uid) return st.seg.S;
  const S: number[] = [], P = g.P;
  for (const pr of g.prims) {
    const m = pr.pts.length, last = pr.closed ? m : m - 1;
    for (let k = 0; k < last; k++) {
      const a = pr.pts[k] * 3, b = pr.pts[(k + 1) % m] * 3;
      S.push(P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2]);
    }
  }
  st.seg = { uid: g.uid, S: Float64Array.from(S) };
  return st.seg.S;
}

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

// ------------------------------------------------------------------------------------ microsolvers

type OpFn = (sim: PopSim, op: PopOp, info: PopStepInfo, st: any) => void;

export const POP_OPS: Record<string, OpFn> = {
  popsource(sim, { p, geo }, { dt }, st) {
    const g = geo;
    if (!g || !g.numPoints) return;
    const r: () => number = st.r, np = g.numPoints;
    let count = 0;
    if (p.emittype === 'allpoints') count = p.impulsecount > 0 ? np : 0;
    else {
      st.acc = (st.acc ?? 0) + Math.max(0, p.constantrate) * dt;
      count = Math.floor(st.acc) + Math.max(0, Math.round(p.impulsecount));
      st.acc -= Math.floor(st.acc);
    }
    if (count <= 0) return;
    const surf = p.emittype === 'surface' ? surface(st, g) : null;
    if (surf && !surf.tris.length) return;
    const first = sim.birth(count), P = sim.a('P'), V = sim.a('v'), life = sim.a('life'), GP = g.P;
    const GV = g.points.v?.size === 3 ? g.points.v.data : null, GC = g.points.Cd?.size === 3 ? g.points.Cd.data : null;
    const Cd = GC || sim.geo.points.Cd ? sim.attr('Cd', 3, [1, 1, 1]) : null;
    const tmp = [0, 0, 0], col = [1, 1, 1];
    // value of a point attribute at the emission spot: one point, or a barycentric triangle mix
    let pa = 0, pb = 0, pc = 0, u = 0, v = 0;
    const at = (D: number[], out: number[]) => {
      for (let c = 0; c < 3; c++) out[c] = surf ? D[pa * 3 + c] * (1 - u - v) + D[pb * 3 + c] * u + D[pc * 3 + c] * v : D[pa * 3 + c];
      return out;
    };
    for (let k = 0; k < count; k++) {
      const i = first + k, j = i * 3;
      if (surf) {
        const x = r() * surf.cdf[surf.cdf.length - 1];
        let lo = 0, hi = surf.cdf.length - 1;
        while (lo < hi) { const m = (lo + hi) >> 1; if (surf.cdf[m] < x) lo = m + 1; else hi = m; }
        (pa = surf.tris[lo * 3]), (pb = surf.tris[lo * 3 + 1]), (pc = surf.tris[lo * 3 + 2]);
        (u = r()), (v = r());
        if (u + v > 1) (u = 1 - u), (v = 1 - v);
      } else pa = p.emittype === 'allpoints' ? k : Math.floor(r() * np);
      at(GP, tmp);
      P[j] = tmp[0], P[j + 1] = tmp[1], P[j + 2] = tmp[2];
      const inh = p.initvel !== 'set' && GV ? at(GV, tmp).map((c) => c * p.inheritvel) : [0, 0, 0];
      const set = p.initvel !== 'inherit' ? p.v : [0, 0, 0];
      for (let c = 0; c < 3; c++) V[j + c] = set[c] + inh[c] + (r() - 0.5) * 2 * p.variance[c];
      life[i] = Math.max(1e-3, p.life + (r() - 0.5) * 2 * p.lifevar);
      if (Cd) {
        const cc = GC ? at(GC, col) : [1, 1, 1];
        Cd[j] = cc[0], Cd[j + 1] = cc[1], Cd[j + 2] = cc[2];
      }
    }
  },

  gravity(sim, { p }) {
    const F = sim.a('force'), M = sim.geo.points.mass?.data, n = sim.n, g = p.force;
    for (let i = 0; i < n; i++) {
      const m = M && M[i] > 0 ? M[i] : 1;
      F[i * 3] += g[0] * m, F[i * 3 + 1] += g[1] * m, F[i * 3 + 2] += g[2] * m;
    }
  },

  popforce(sim, { p }, { time }) {
    const F = sim.a('force'), P = sim.a('P'), n = sim.n, s = 1 / Math.max(1e-6, p.swirlsize), t = time / Math.max(1e-6, p.pulselength);
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      for (let c = 0; c < 3; c++) F[j + c] += p.force[c] + (p.amp ? p.amp * noise3(P[j] * s + c * 31.7, P[j + 1] * s + t, P[j + 2] * s - c * 17.3) : 0);
    }
  },

  popwind(sim, { p }, { time }) {
    const P = sim.a('P'), n = sim.n, s = 1 / Math.max(1e-6, p.swirlsize), t = time / Math.max(1e-6, p.pulselength), w = p.wind;
    for (let i = 0; i < n; i++) {
      const j = i * 3, nz = (c: number) => (p.amp ? p.amp * noise3(P[j] * s + c * 31.7, P[j + 1] * s + t, P[j + 2] * s - c * 17.3) : 0);
      sim.addDrag(i, p.airresist, w[0] + nz(0), w[1] + nz(1), w[2] + nz(2));
    }
  },

  popdrag(sim, { p }) {
    for (let i = 0; i < sim.n; i++) sim.addDrag(i, p.airresist, 0, 0, 0);
  },

  popattract(sim, { p, geo }, _info, st) {
    const F = sim.a('force'), P = sim.a('P'), id = sim.a('id'), n = sim.n, R = Math.max(1e-4, p.radius);
    const G = p.goaltype === 'points' ? geo : null;
    if (p.goaltype === 'points' && !G?.numPoints) return;
    if (G && p.matchby === 'nearest' && st.idx?.P !== G.P) st.idx = new PointIndex(G.P);
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      let gx = p.goal[0], gy = p.goal[1], gz = p.goal[2];
      if (G) {
        const k = (p.matchby === 'id' ? id[i] % G.numPoints : st.idx.nearest(P[j], P[j + 1], P[j + 2])) * 3;
        (gx = G.P[k]), (gy = G.P[k + 1]), (gz = G.P[k + 2]);
      }
      const dx = gx - P[j], dy = gy - P[j + 1], dz = gz - P[j + 2], s = p.strength / Math.max(Math.hypot(dx, dy, dz), R);
      F[j] += dx * s, F[j + 1] += dy * s, F[j + 2] += dz * s;
    }
  },

  popaxisforce(sim, { p }) {
    const P = sim.a('P'), n = sim.n, al = Math.hypot(...(p.axis as [number, number, number])) || 1;
    const ax = p.axis[0] / al, ay = p.axis[1] / al, az = p.axis[2] / al, R = Math.max(1e-4, p.radius), H = p.height / 2, fall = Math.max(1e-4, p.falloff * R);
    for (let i = 0; i < n; i++) {
      const j = i * 3, rx = P[j] - p.center[0], ry = P[j + 1] - p.center[1], rz = P[j + 2] - p.center[2], h = rx * ax + ry * ay + rz * az;
      const qx = rx - h * ax, qy = ry - h * ay, qz = rz - h * az, d = Math.hypot(qx, qy, qz);
      const w = (1 - smooth((d - R) / fall)) * (1 - smooth((Math.abs(h) - H) / fall));
      if (w <= 0 || d < 1e-6) continue;
      const ux = qx / d, uy = qy / d, uz = qz / d, ox = ay * uz - az * uy, oy = az * ux - ax * uz, oz = ax * uy - ay * ux;
      sim.addDrag(i, p.airresist * w, p.orbitspeed * ox + p.liftspeed * ax - p.suctionspeed * ux, p.orbitspeed * oy + p.liftspeed * ay - p.suctionspeed * uy, p.orbitspeed * oz + p.liftspeed * az - p.suctionspeed * uz);
    }
  },

  popcurveforce(sim, { p, geo }, _info, st) {
    if (!geo?.prims.length) return;
    const S = segments(st, geo), P = sim.a('P'), n = sim.n, R = Math.max(1e-4, p.maxradius);
    for (let i = 0; i < n; i++) {
      const j = i * 3, x = P[j], y = P[j + 1], z = P[j + 2];
      let bd = Infinity, cx = 0, cy = 0, cz = 0, tx = 0, ty = 0, tz = 0;
      for (let s = 0; s < S.length; s += 6) {
        const ex = S[s + 3] - S[s], ey = S[s + 4] - S[s + 1], ez = S[s + 5] - S[s + 2], l2 = ex * ex + ey * ey + ez * ez || 1e-12;
        const u = Math.max(0, Math.min(1, ((x - S[s]) * ex + (y - S[s + 1]) * ey + (z - S[s + 2]) * ez) / l2));
        const qx = S[s] + ex * u, qy = S[s + 1] + ey * u, qz = S[s + 2] + ez * u, d = (qx - x) ** 2 + (qy - y) ** 2 + (qz - z) ** 2;
        if (d < bd) (bd = d), (cx = qx), (cy = qy), (cz = qz), (tx = ex), (ty = ey), (tz = ez);
      }
      const d = Math.sqrt(bd), w = 1 - smooth(d / R);
      if (w <= 0) continue;
      const tl = Math.hypot(tx, ty, tz) || 1, dl = d || 1;
      (tx /= tl), (ty /= tl), (tz /= tl);
      const sx = (cx - x) / dl, sy = (cy - y) / dl, sz = (cz - z) / dl, ox = ty * sz - tz * sy, oy = tz * sx - tx * sz, oz = tx * sy - ty * sx;
      sim.addDrag(i, p.airresist * w, p.follow * tx + p.suction * sx + p.orbit * ox, p.follow * ty + p.suction * sy + p.orbit * oy, p.follow * tz + p.suction * sz + p.orbit * oz);
    }
  },

  popkill(sim, { p }, { dt, frame, time }, st) {
    const n = sim.n, dead = sim.attr('dead', 1, [], 'int'), P = sim.a('P'), age = sim.a('age');
    if (p.rule === 'expression') {
      if (!p.expr.trim()) return;
      runSnippet(sim.geo, 'point', p.expr, 'expr', frame, time, { dt }).forEach((hit, i) => hit && (dead[i] = 1));
      return;
    }
    const chance = 1 - Math.exp(-Math.max(0, p.chance) * dt);
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      let kill = false;
      if (p.rule === 'age') kill = age[i] > p.maxage;
      else if (p.rule === 'random') kill = st.r() < chance;
      else {
        const inside = [0, 1, 2].every((c) => Math.abs(P[j + c] - p.center[c]) <= p.size[c] / 2);
        kill = inside !== !!p.outside;
      }
      if (kill) dead[i] = 1;
    }
  },

  popcolor(sim, { p }) {
    const n = sim.n, Cd = sim.attr('Cd', 3, [1, 1, 1]), V = sim.a('v'), age = sim.a('age'), life = sim.a('life'), id = sim.a('id');
    for (let i = 0; i < n; i++) {
      let c: number[];
      if (p.colortype === 'constant') c = p.color;
      else if (p.colortype === 'random') c = [0, 1, 2].map((k) => fract(Math.sin((id[i] + 1) * (12.9898 + k * 7.13) + p.seed) * 43758.5453));
      else {
        const t = p.rampby === 'speed' ? (Math.hypot(V[i * 3], V[i * 3 + 1], V[i * 3 + 2]) - p.speedmin) / (p.speedmax - p.speedmin || 1) : life[i] > 0 ? age[i] / life[i] : 0;
        c = evalRamp(p.ramp, Math.max(0, Math.min(1, t))) as number[];
      }
      Cd[i * 3] = c[0], Cd[i * 3 + 1] = c[1], Cd[i * 3 + 2] = c[2];
    }
  },

  popspeedlimit(sim, { p }) {
    sim.attr('speedmin', 1).fill(Math.max(0, p.speedmin));
    sim.attr('speedmax', 1).fill(p.speedmax > 0 ? p.speedmax : 0);
  },

  popcollisionignore(sim, { p }, { dt, frame, time }) {
    const ign = sim.attr('collisionignore', 1, [], 'int');
    if (!p.filter.trim()) return void ign.fill(p.ignore ? 1 : 0);
    runSnippet(sim.geo, 'point', p.filter, 'expr', frame, time, { dt }).forEach((hit, i) => hit && (ign[i] = p.ignore ? 1 : 0));
  },

  popwrangle(sim, { p, geo }, { dt, frame, time }) {
    if (!p.snippet.trim()) return;
    runSnippet(sim.geo, 'point', p.snippet, 'stmt', frame, time, { dt, inputs: [sim.geo, geo ?? new Geometry()] });
  },
};

const fract = (x: number) => x - Math.floor(x);
