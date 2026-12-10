// Progressive CPU path tracer ("Karma CPU" style): Lambert + GGX specular, clear coat, sheen, dielectric glass,
// random-walk subsurface, emission, next-event estimation for scene lights and the importance-sampled HDRI
// environment (MIS), light linking, fog volumes (delta tracking), thin-lens depth of field, motion blur,
// MaterialX-style shading graphs, AOVs, Russian roulette, ACES tonemap. Triangles, spheres (points), tubes (curves)
// and instances come from the two-level accel.ts. No DOM: runs in the worker and in Node tests.
import { display } from './aov.ts';
import { Accel, type Surf } from './accel.ts';
import { displaceScene } from './displace.ts';
import { envDist, envPdf, lightMasks, sampleEnv, type EnvDist } from './env.ts';
import { Medium, volumeInterval } from './medium.ts';
import { MX_TARGETS, mxCompile, type MxCtx } from './mx.ts';
import type { MaterialDesc } from '../nodes/mat.ts';
import type { RLight, RenderScene } from './scene_export.ts';

/** Linear RGB image, 3 floats per texel, top row first. */
export type Tex = { w: number; h: number; data: Float32Array };
/** rowOffset/rowStep: this tracer only renders rows y ≡ rowOffset (mod rowStep), for splitting a frame across workers.
 * region: [x0, y0, x1, y1) pixels to render (default all). */
export type TraceOpts = { maxDepth?: number; seed?: number; textures?: Record<string, Tex>; rowOffset?: number; rowStep?: number; region?: number[] };

type V = number[];
type Shade = { albedo: V; rough: number; metallic: number; reflect: number; opac: number; transmission: number; emit: V; coat: number; coatRough: number; sheen: number; sheenColor: V; sss: number; sssColor: V; n: V };
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const neg = (a: V) => [-a[0], -a[1], -a[2]];
const lum = (a: V) => 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
const schlick = (f0: V, c: number) => { const k = (1 - Math.max(0, c)) ** 5; return f0.map((f) => f + (1 - f) * k); };
const schlick1 = (f0: number, c: number) => f0 + (1 - f0) * (1 - Math.max(0, c)) ** 5;
const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a || 1e-6))); return t * t * (3 - 2 * t); };
const clamp01 = (x: number) => Math.min(1, Math.max(0, x || 0));
const G1 = (x: number, a2: number) => (2 * x) / (x + Math.sqrt(a2 + (1 - a2) * x * x));
const ggxD = (nh: number, a2: number) => a2 / (Math.PI * (nh * nh * (a2 - 1) + 1) ** 2);
const mis = (a: number, b: number) => (a * a) / (a * a + b * b);
/** Single-scattering albedo giving multi-scatter albedo A in a random walk (van de Hulst, as fitted by Christensen-Burley). */
const ssAlbedo = (A: number) => { A = Math.min(0.999, Math.max(0, A)); return 1 - (4.09712 + 4.20863 * A - Math.sqrt(9.59217 + 41.6808 * A + 17.7126 * A * A)) ** 2; };
const MAX_SAMPLE = 64; // shortcut: clamps fireflies (slightly biased), lower if caustics look too dark

/** Local direction (x, y around n, z along n) to world space (Duff et al. orthonormal basis). */
function toWorld(n: V, x: number, y: number, z: number): V {
  const s = n[2] >= 0 ? 1 : -1, a = -1 / (s + n[2]), b = n[0] * n[1] * a;
  const t = [1 + s * n[0] * n[0] * a, s * b, -s * n[0]], bt = [b, s + n[1] * n[1] * a, -n[1]];
  return [t[0] * x + bt[0] * y + n[0] * z, t[1] * x + bt[1] * y + n[1] * z, t[2] * x + bt[2] * y + n[2] * z];
}

/** Nearest-texel lookup with repeat wrap; v = 0 is the bottom row. */
export function sampleTex(t: Tex, u: number, v: number): V {
  const x = ((Math.floor(u * t.w) % t.w) + t.w) % t.w, y = ((Math.floor((1 - v) * t.h) % t.h) + t.h) % t.h, i = (y * t.w + x) * 3;
  return [t.data[i], t.data[i + 1], t.data[i + 2]];
}

function hash(a: number, b: number, c: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35) ^ Math.imul(c + 1, 0x27d4eb2f);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
  return h ^ (h >>> 15);
}

export class Tracer {
  readonly w: number;
  readonly h: number;
  /** Per pixel: rgb sum and sample count. */
  accum: Float32Array;
  /** Per pixel sums of the first hit's albedo (rgb, 0) and of its normal + camera depth (xyz, z): see aov.ts Frame. */
  albedo: Float32Array;
  aux: Float32Array;
  /** Completed full passes. */
  passes = 0;
  /** Scene counts and build time, for the Render View statistics. */
  readonly stats: Record<string, number>;
  private rs: RenderScene;
  private acc: Accel;
  private maxDepth: number;
  private seed: number;
  private tex: Record<string, Tex>;
  private eps: number;
  private s = 0;
  private rowOffset: number;
  private rowStep: number;
  private region: number[] | null;
  private medium: Medium | null;
  private masks: Int32Array | null;
  private envD: EnvDist | null;
  private graphs: ([string, number, (c: MxCtx) => V][] | null)[];
  private time = 0;
  private img = (f: string, u: number, v: number): V => { const t = this.tex[f]; return t ? sampleTex(t, u, v) : [0, 0, 0]; };
  // first-hit AOVs of the current path
  private aA = [0, 0, 0];
  private aN = [0, 0, 0];
  private aZ = 0;
  private aSet = false;

  constructor(scene: RenderScene, o: TraceOpts = {}) {
    const t0 = performance.now();
    this.tex = o.textures ?? {};
    const rs = (this.rs = displaceScene(scene, this.img));
    this.w = rs.width;
    this.h = rs.height;
    this.accum = new Float32Array(this.w * this.h * 4);
    this.albedo = new Float32Array(this.w * this.h * 4);
    this.aux = new Float32Array(this.w * this.h * 4);
    this.medium = rs.volumes?.length ? new Medium(rs.volumes) : null;
    this.acc = new Accel(rs);
    this.maxDepth = o.maxDepth ?? 6;
    this.seed = o.seed ?? 0;
    this.rowOffset = o.rowOffset ?? 0;
    this.rowStep = Math.max(1, o.rowStep ?? 1);
    this.region = o.region ?? null;
    this.eps = 1e-4 * this.acc.extent;
    this.masks = lightMasks(rs);
    const em = rs.env.map ? this.tex[rs.env.map] : undefined;
    this.envD = em ? envDist(em) : null;
    this.graphs = rs.materials.map((m) => {
      const g = Object.entries(m.graph ?? {}).filter(([k]) => MX_TARGETS[k]);
      return g.length ? g.map(([k, e]): [string, number, (c: MxCtx) => V] => [MX_TARGETS[k][0], MX_TARGETS[k][1], mxCompile(e)]) : null;
    });
    const all = [rs, ...(rs.protos ?? [])];
    this.stats = {
      triangles: all.reduce((s, g) => s + g.mat.length, 0), spheres: all.reduce((s, g) => s + (g.spheres?.mat.length ?? 0), 0),
      tubes: all.reduce((s, g) => s + (g.tubes?.mat.length ?? 0), 0), instances: rs.instances?.proto.length ?? 0, payloads: rs.protos?.length ?? 0,
      lights: rs.lights.length + (rs.env.map ? 1 : 0), buildMs: performance.now() - t0,
    };
  }

  /** mulberry32 */
  private rnd(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Adds one sample to every pixel of rows [y0, y1) (inside the region). Deterministic per (seed, pixel, sample index). */
  pass(y0 = 0, y1 = this.h): void {
    const { w, accum } = this, cam = this.rs.camera, lens = cam.lens ?? 0, R = this.region, motion = !!this.rs.motion, h = this.h;
    for (let y = y0; y < y1; y++) {
      if ((y - this.rowOffset) % this.rowStep) continue; // a row of another worker
      if (R && (y < R[1] || y >= R[3])) continue;
      for (let x = R ? Math.max(0, R[0]) : 0, xe = R ? Math.min(w, R[2]) : w; x < xe; x++) {
        const pi = y * w + x;
        this.s = hash(pi, accum[pi * 4 + 3], this.seed);
        const cx = (((x + this.rnd()) / w) * 2 - 1) * cam.tanX, cy = (1 - ((y + this.rnd()) / h) * 2) * cam.tanY;
        let d = norm([0, 1, 2].map((a) => cam.x[a] * cx + cam.y[a] * cy - cam.z[a])), o = cam.pos;
        if (lens > 0) {
          // thin lens: start on the aperture disk, aim at this ray's point on the focus plane
          const f = (cam.focus ?? 1) * Math.hypot(cx, cy, 1), r = lens * Math.sqrt(this.rnd()), a = 2 * Math.PI * this.rnd();
          o = cam.pos.map((p, k) => p + cam.x[k] * r * Math.cos(a) + cam.y[k] * r * Math.sin(a));
          d = norm(d.map((x, k) => cam.pos[k] + x * f - o[k]));
        }
        this.time = motion ? this.rnd() : 0;
        this.aSet = false;
        const L = this.radiance(o, d);
        if (L.every(Number.isFinite)) for (let c = 0; c < 3; c++) accum[pi * 4 + c] += Math.min(MAX_SAMPLE, L[c]);
        accum[pi * 4 + 3]++;
        if (this.aSet) {
          for (let c = 0; c < 3; c++) this.albedo[pi * 4 + c] += this.aA[c], this.aux[pi * 4 + c] += this.aN[c];
          this.aux[pi * 4 + 3] += this.aZ;
        }
      }
    }
    if (y1 >= h) this.passes++;
  }

  /** World direction → env-space direction. */
  private toEnv(d: V): V {
    const r = this.rs.env.rot;
    return [r[0] * d[0] + r[1] * d[1] + r[2] * d[2], r[3] * d[0] + r[4] * d[1] + r[5] * d[2], r[6] * d[0] + r[7] * d[1] + r[8] * d[2]];
  }

  private envAt(d: V): V {
    const e = this.rs.env, map = e.map ? this.tex[e.map] : undefined;
    if (!map) return e.color;
    const [x, y, z] = this.toEnv(d);
    const c = sampleTex(map, 0.5 + Math.atan2(x, -z) / (2 * Math.PI), 1 - Math.acos(Math.max(-1, Math.min(1, y))) / Math.PI);
    return c.map((v, i) => v * e.color[i]);
  }

  /** Light sample seen from p: direction, distance and incoming radiance × π (see the intensity note), or null. */
  private lightSample(l: RLight, p: V): { wi: V; dist: number; Li: V } | null {
    if (l.type === 'distant' || l.type === 'sun') return { wi: l.dir.map((x) => -x), dist: Infinity, Li: l.color.map((c) => c * Math.PI) };
    let lp = l.pos;
    if (l.type === 'area') { const r1 = this.rnd() * 2 - 1, r2 = this.rnd() * 2 - 1; lp = lp.map((x, a) => x + l.u[a] * r1 + l.v[a] * r2); }
    const dl = lp.map((x, a) => x - p[a]), d2 = dot(dl, dl), dist = Math.sqrt(d2);
    const wi = dl.map((x) => x / dist);
    // intensity I gives irradiance π·I/d² (a white diffuse surface 1 unit away renders at I)
    let k2 = Math.PI / d2;
    const cosL = -dot(wi, l.dir);
    if (l.type === 'spot') k2 *= smooth(l.cosOuter, l.cosInner, cosL);
    if (l.type === 'area') k2 *= Math.max(0, cosL);
    const Li = l.color.map((c) => c * k2);
    return Li[0] + Li[1] + Li[2] > 0 ? { wi, dist, Li } : null;
  }

  /** Shadow-ray visibility from p towards wi: 0 when blocked, else the volume transmittance. */
  private visible(p: V, wi: V, dist: number): number {
    if (this.acc.intersect(p[0], p[1], p[2], wi[0], wi[1], wi[2], dist - 2 * this.eps, true, this.time)) return 0;
    return this.medium ? this.medium.transmittance(p, wi, dist, () => this.rnd()) : 1;
  }

  /**
   * Next-event estimation at po: every light linked to `mask`, plus one importance-sampled environment direction
   * (MIS-weighted against the BSDF pdf). f(wi) returns BSDF × cos (null when below the surface).
   */
  private nee(po: V, ng: V, mask: number, envOk: boolean, f: (wi: V) => V | null, pdf: (wi: V) => number, add: (c: V, k: number) => void): void {
    const ls = this.rs.lights;
    for (let i = 0; i < ls.length; i++) {
      if (i < 23 && !((mask >> i) & 1)) continue;
      const s = this.lightSample(ls[i], po);
      if (!s || dot(s.wi, ng) <= 0) continue;
      const fv = f(s.wi);
      if (!fv) continue;
      const vis = ls[i].shadow ? this.visible(po, s.wi, s.dist) : 1;
      if (vis) add(fv.map((x, a) => x * s.Li[a]), vis);
    }
    if (!this.envD || !envOk) return;
    const e = sampleEnv(this.envD, this.rnd(), this.rnd()), r = this.rs.env.rot, q = e.d;
    const wi = [0, 1, 2].map((j) => r[j] * q[0] + r[3 + j] * q[1] + r[6 + j] * q[2]); // rot is orthonormal: inverse = transpose
    if (!(e.pdf > 0) || dot(wi, ng) <= 0) return;
    const fv = f(wi);
    if (!fv) return;
    const vis = this.visible(po, wi, Infinity);
    if (vis) { const Le = this.envAt(wi); add(fv.map((x, a) => x * Le[a]), (vis * mis(e.pdf, pdf(wi))) / e.pdf); }
  }

  private setAov(albedo: V, n: V, p: V): void {
    if (this.aSet) return;
    const c = this.rs.camera;
    this.aA = albedo, this.aN = n, this.aZ = -dot([p[0] - c.pos[0], p[1] - c.pos[1], p[2] - c.pos[2]], c.z), this.aSet = true;
  }

  /** Material inputs at a hit: constants, point color, textures, then the shading graph. */
  private shade(m: MaterialDesc, mi: number, s: Surf, n: V): Shade {
    let albedo = m.basecolor.slice(0, 3), rough = m.rough;
    if (m.usePointColor) albedo = albedo.map((c, a) => c * s.cd[a]);
    const bt = m.texture ? this.tex[m.texture] : undefined, rt = m.roughTexture ? this.tex[m.roughTexture] : undefined;
    if (bt) albedo = sampleTex(bt, s.uv[0], s.uv[1]).map((c, a) => c * albedo[a]);
    if (rt) rough *= sampleTex(rt, s.uv[0], s.uv[1])[0];
    const sh: Shade = {
      albedo, rough, metallic: m.metallic, reflect: m.reflect, opac: m.opac, transmission: m.transmission, emit: m.emit,
      coat: m.coat ?? 0, coatRough: m.coatRough ?? 0.1, sheen: m.sheen ?? 0, sheenColor: m.sheenColor ?? [1, 1, 1], sss: m.sss ?? 0, sssColor: m.sssColor ?? [0.8, 0.8, 0.8], n,
    };
    const g = this.graphs[mi];
    if (g) {
      const ctx: MxCtx = { P: s.p, N: n, uv: s.uv, Cd: s.cd, T: s.T, B: s.B, dattr: 0, img: this.img }, o = sh as Record<string, unknown>;
      for (const [k, w, f] of g) { const v = f(ctx); o[k] = w === 3 ? v.slice(0, 3) : v[0]; }
      for (const k of ['rough', 'metallic', 'opac', 'transmission', 'coat', 'coatRough', 'sheen', 'sss'] as const) sh[k] = clamp01(sh[k]);
    }
    return sh;
  }

  /** Random walk inside the surface entered at p (outward normal n): exit point, outward normal and throughput, or null. */
  private walk(p: V, n: V, color: V, radius: number): { p: V; n: V; tr: V; obj: number } | null {
    const acc = this.acc, alb = color.map(ssAlbedo);
    let x = p.map((c, a) => c - n[a] * this.eps), tr = [1, 1, 1];
    const r1 = this.rnd() * 2 * Math.PI, r2 = this.rnd(), r = Math.sqrt(r2);
    let d = norm(toWorld(neg(n), r * Math.cos(r1), r * Math.sin(r1), Math.sqrt(1 - r2)));
    for (let i = 0; i < 256; i++) {
      const t = -Math.log(1 - this.rnd()) * radius;
      if (acc.intersect(x[0], x[1], x[2], d[0], d[1], d[2], t, false, this.time)) {
        const s = acc.surface(x, d, this.time);
        return { p: s.p, n: dot(s.ng, d) < 0 ? neg(s.ng) : s.ng, tr, obj: s.obj };
      }
      x = x.map((c, a) => c + d[a] * t);
      tr = tr.map((c, a) => c * alb[a]);
      const q = Math.max(...tr);
      if (q < 0.1) { if (this.rnd() >= q * 10) return null; tr = tr.map((c) => c / (q * 10)); }
      const z = 1 - 2 * this.rnd(), sr = Math.sqrt(Math.max(0, 1 - z * z)), ph = 2 * Math.PI * this.rnd();
      d = [sr * Math.cos(ph), sr * Math.sin(ph), z];
    }
    return null; // shortcut: walks that never leave (open meshes) lose their energy; subsurface needs closed meshes
  }

  private radiance(origin: V, dir: V): V {
    const rs = this.rs, acc = this.acc, eps = this.eps, med = this.medium, time = this.time;
    let o = origin, d = dir, tr = [1, 1, 1], diffuseSeen = false, lastPdf = 0, envOk = true;
    const L = [0, 0, 0];
    const add = (c: V, k = 1) => { for (let i = 0; i < 3; i++) L[i] += tr[i] * c[i] * k; };
    const rr = () => { const q = Math.min(0.95, Math.max(...tr)); if (this.rnd() >= q) return false; tr = tr.map((x) => x / q); return true; };
    for (let depth = 0, guard = 0; guard < 64; guard++) {
      const hit = acc.intersect(o[0], o[1], o[2], d[0], d[1], d[2], Infinity, false, time);
      if (med) {
        // delta tracking through the fog up to the surface: emission at every tentative collision, scatter at real ones
        const [a, b] = volumeInterval(med.vols, o, d, hit ? acc.t : Infinity);
        let scattered = false;
        for (let t = a; ; ) {
          t -= Math.log(1 - this.rnd()) / med.maj;
          if (!(t < b)) break;
          const x = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
          med.at(x[0], x[1], x[2]);
          add(med.emit, 1 / med.maj);
          if (this.rnd() * med.maj >= med.sigma) continue;
          const alb = med.albedo.slice();
          this.setAov(alb, [0, 0, 0], x);
          tr = tr.map((c, i) => c * alb[i]);
          for (const l of rs.lights) {
            const s = this.lightSample(l, x), vis = s ? (l.shadow ? this.visible(x, s.wi, s.dist) : 1) : 0;
            if (vis) add(s!.Li, vis / (4 * Math.PI));
          }
          // shortcut: isotropic phase function, add Henyey-Greenstein anisotropy when forward-scattering smoke is needed
          const z = 1 - 2 * this.rnd(), r = Math.sqrt(Math.max(0, 1 - z * z)), ph = 2 * Math.PI * this.rnd();
          o = x, d = [r * Math.cos(ph), r * Math.sin(ph), z], scattered = diffuseSeen = true, lastPdf = 0, envOk = true;
          break;
        }
        if (scattered) {
          if (++depth > this.maxDepth || (depth > 3 && !rr())) break;
          continue;
        }
      }
      if (!hit) {
        if (envOk) add(this.envAt(d), lastPdf > 0 && this.envD ? mis(lastPdf, envPdf(this.envD, this.toEnv(d))) : 1);
        break;
      }
      const s = acc.surface(o, d, time), p = s.p;
      const mi = rs.materials[s.mat] ? s.mat : 0, m = rs.materials[mi];
      let ng = s.ng, n = dot(s.n, s.n) > 0 ? s.n : s.ng;
      if (dot(n, ng) < 0) n = neg(n);
      const front = dot(d, ng) < 0;
      if (!front) ng = neg(ng), n = neg(n); // two-sided: normals face the incoming ray
      if (dot(n, d) > 0) n = ng; // interpolated normal pointing away from the viewer: fall back to the face normal
      const sh = this.shade(m, mi, s, n);
      const off = (side: V) => { const k = dot(side, ng) >= 0 ? eps : -eps; return [p[0] + ng[0] * k, p[1] + ng[1] * k, p[2] + ng[2] * k]; };
      if (sh.opac < 1 && this.rnd() >= sh.opac) { o = off(d); continue; } // cutout: pass straight through
      if (dot(sh.n, d) < 0) n = norm(sh.n); // graph normal (normal map), when it still faces the viewer
      const albedo = sh.albedo;
      this.setAov(albedo, n, p);
      add(sh.emit);
      if (++depth > this.maxDepth) break;
      const mask = this.masks && s.obj >= 0 ? this.masks[s.obj] : 0xffffff;
      envOk = !!(mask & (1 << 23));
      // after a diffuse bounce, blur glossy lobes (like "filter glossy"): sharp highlights seen indirectly are fireflies
      let rough = sh.rough, coatRough = sh.coatRough;
      if (diffuseSeen) rough = Math.max(rough, 0.5), coatRough = Math.max(coatRough, 0.5);
      const wo = neg(d), alpha = Math.max(0.002, rough * rough), a2 = alpha * alpha, ca = Math.max(0.002, coatRough * coatRough), ca2 = ca * ca;

      const tw = sh.transmission * (1 - sh.metallic);
      if (tw > 0 && this.rnd() < tw) {
        // dielectric: a GGX microfacet normal, Fresnel picks reflection or refraction
        const hm = rough > 0.01 ? this.ggx(n, a2) : n;
        const eta = front ? 1 / m.ior : m.ior;
        const ci = Math.abs(dot(wo, hm)), s2 = eta * eta * (1 - ci * ci);
        const ct = s2 < 1 ? Math.sqrt(1 - s2) : 0;
        const rs_ = (eta * ci - ct) / (eta * ci + ct), rp = (ci - eta * ct) / (ci + eta * ct);
        const F = s2 >= 1 ? 1 : (rs_ * rs_ + rp * rp) / 2;
        if (this.rnd() < F) d = norm(hm.map((x, a) => 2 * ci * x - wo[a]));
        else {
          d = norm(hm.map((x, a) => -wo[a] * eta + x * (eta * ci - ct)));
          tr = tr.map((x, a) => x * albedo[a]);
        }
        o = off(d), lastPdf = 0;
      } else {
        // opaque base: clear coat over GGX specular over Lambert diffuse (+ sheen, or a subsurface walk)
        const f0d = ((m.ior - 1) / (m.ior + 1)) ** 2 * sh.reflect;
        const F0 = albedo.map((c) => f0d * (1 - sh.metallic) + c * sh.metallic);
        const nv = Math.max(1e-4, dot(n, wo));
        const Fv = schlick(F0, nv), base = 1 - sh.coat * schlick1(0.04, nv), dm = (1 - sh.metallic) * base;
        const sss = sh.sss > 0 && (m.sssRadius ?? 0) > 0 ? sh.sss : 0;
        const kd = Fv.map((f, a) => dm * (1 - f) * albedo[a]), ksh = sh.sheenColor.map((c) => c * sh.sheen * dm);
        const wc = sh.coat * schlick1(0.04, nv), ws = lum(Fv) * base, wd = lum(kd) * (1 - sss) + lum(Fv.map((f, a) => dm * (1 - f) * sh.sssColor[a])) * sss + lum(ksh);
        if (wc + ws + wd <= 0) break;
        // lobe probabilities; keep rarely picked lobes away from 0: tiny probabilities give huge weights (sparkles)
        const pc = wc > 0 ? Math.min(0.5, Math.max(0.05, wc / (wc + ws + wd))) : 0;
        const ps = (1 - pc) * (wd > 0 ? Math.min(0.9, Math.max(0.25, ws / (ws + wd))) : 1), pd = 1 - pc - ps;
        const f = (wi: V): V | null => {
          const nl = dot(n, wi);
          if (nl <= 0) return null;
          const hv = norm(wi.map((x, a) => x + wo[a])), nh = Math.max(0, dot(n, hv)), lh = Math.max(0, dot(wi, hv));
          const spec = (ggxD(nh, a2) * G1(nv, a2) * G1(nl, a2)) / (4 * nv * nl), Fh = schlick(F0, dot(wo, hv));
          const coat = sh.coat ? ((ggxD(nh, ca2) * G1(nv, ca2) * G1(nl, ca2)) / (4 * nv * nl)) * sh.coat * schlick1(0.04, dot(wo, hv)) : 0;
          const shk = (1 - lh) ** 5;
          return [0, 1, 2].map((a) => ((kd[a] * (1 - sss)) / Math.PI + ksh[a] * shk + spec * Fh[a] * base + coat) * nl);
        };
        const pdf = (wi: V) => {
          const nl = dot(n, wi);
          if (nl <= 0) return 0;
          const hv = norm(wi.map((x, a) => x + wo[a])), nh = Math.max(0, dot(n, hv)), vh = Math.max(1e-6, Math.abs(dot(wo, hv)));
          return ((pc * ggxD(nh, ca2) + ps * ggxD(nh, a2)) * nh) / (4 * vh) + (pd * nl) / Math.PI;
        };
        this.nee(off(ng), ng, mask, envOk, f, pdf, add);
        const r = this.rnd();
        if (r < pc + ps) {
          const coat = r < pc, aa = coat ? ca2 : a2;
          const hm = this.ggx(n, aa), vh = dot(wo, hm);
          if (vh <= 0) break;
          d = norm(hm.map((x, a) => 2 * vh * x - wo[a]));
          const nl = dot(n, d), nh = dot(n, hm);
          if (nl <= 0 || nh <= 0) break;
          const g = (G1(nv, aa) * G1(nl, aa) * vh) / (nv * nh * (coat ? pc : ps));
          const F = coat ? [1, 1, 1].map(() => sh.coat * schlick1(0.04, vh)) : schlick(F0, vh).map((x) => x * base);
          tr = tr.map((x, a) => x * F[a] * g);
          lastPdf = pdf(d), o = off(d);
        } else if (sss && this.rnd() < sss) {
          // subsurface: walk inside, then leave diffusely from the exit point (lit there like a white Lambert surface)
          const ex = this.walk(p, ng, sh.sssColor, m.sssRadius!);
          if (!ex) break;
          tr = tr.map((x, a) => (x * dm * (1 - Fv[a]) * ex.tr[a]) / pd);
          const em = this.masks && ex.obj >= 0 ? this.masks[ex.obj] : 0xffffff, xo = ex.p.map((c, a) => c + ex.n[a] * eps);
          envOk = !!(em & (1 << 23));
          const lam = (wi: V) => { const c = dot(ex.n, wi) / Math.PI; return c > 0 ? [c, c, c] : null; };
          this.nee(xo, ex.n, em, envOk, lam, (wi) => Math.max(0, dot(ex.n, wi)) / Math.PI, add);
          const r1 = this.rnd() * 2 * Math.PI, r2 = this.rnd(), rq = Math.sqrt(r2);
          d = norm(toWorld(ex.n, rq * Math.cos(r1), rq * Math.sin(r1), Math.sqrt(1 - r2)));
          o = xo, lastPdf = dot(ex.n, d) / Math.PI, diffuseSeen = true;
        } else {
          const r1 = this.rnd() * 2 * Math.PI, r2 = this.rnd(), rq = Math.sqrt(r2);
          d = norm(toWorld(n, rq * Math.cos(r1), rq * Math.sin(r1), Math.sqrt(1 - r2)));
          const shk = Math.PI * (1 - Math.max(0, dot(d, norm(d.map((x, a) => x + wo[a]))))) ** 5;
          tr = tr.map((x, a) => (x * (kd[a] * (1 - sss) + ksh[a] * shk)) / (pd * (1 - sss)));
          lastPdf = pdf(d), o = off(d), diffuseSeen = true;
        }
      }
      if (depth > 3 && !rr()) break;
    }
    return L;
  }

  /** GGX-distributed microfacet normal around n. */
  private ggx(n: V, a2: number): V {
    const r1 = this.rnd() * 2 * Math.PI, r2 = this.rnd();
    const c = Math.sqrt((1 - r2) / (1 + (a2 - 1) * r2)), s = Math.sqrt(Math.max(0, 1 - c * c));
    return norm(toWorld(n, s * Math.cos(r1), s * Math.sin(r1), c));
  }

  /** Tonemapped (ACES fit) sRGB RGBA8 image. */
  image(exposure = 0, out = new Uint8ClampedArray(this.w * this.h * 4)): Uint8ClampedArray {
    const k = 2 ** exposure, A = this.accum;
    for (let i = 0; i < this.w * this.h; i++) {
      if ((Math.floor(i / this.w) - this.rowOffset) % this.rowStep) { i += this.w - 1; continue; } // a row of another worker
      const n = A[i * 4 + 3];
      for (let c = 0; c < 3; c++) out[i * 4 + c] = display(n ? (A[i * 4 + c] / n) * k : 0);
      out[i * 4 + 3] = 255;
    }
    return out;
  }
}
