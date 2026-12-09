// Progressive CPU path tracer ("Karma CPU" style): Lambert + GGX specular, dielectric glass, emission,
// next-event estimation for scene lights, fog volumes (delta tracking), thin-lens depth of field, AOVs,
// Russian roulette, ACES tonemap. No DOM: runs in the worker and in Node tests.
import { display } from './aov.ts';
import { BVH } from './bvh.ts';
import { Medium, volumeInterval } from './medium.ts';
import type { RLight, RenderScene } from './scene_export.ts';

/** Linear RGB image, 3 floats per texel, top row first. */
export type Tex = { w: number; h: number; data: Float32Array };
/** rowOffset/rowStep: this tracer only renders rows y ≡ rowOffset (mod rowStep), for splitting a frame across workers. */
export type TraceOpts = { maxDepth?: number; seed?: number; textures?: Record<string, Tex>; rowOffset?: number; rowStep?: number };

type V = number[];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const lum = (a: V) => 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
const schlick = (f0: V, c: number) => { const k = (1 - Math.max(0, c)) ** 5; return f0.map((f) => f + (1 - f) * k); };
const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a || 1e-6))); return t * t * (3 - 2 * t); };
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
  private rs: RenderScene;
  private bvh: BVH;
  private maxDepth: number;
  private seed: number;
  private tex: Record<string, Tex>;
  private eps: number;
  private s = 0;
  private rowOffset: number;
  private rowStep: number;
  private medium: Medium | null;
  // first-hit AOVs of the current path
  private aA = [0, 0, 0];
  private aN = [0, 0, 0];
  private aZ = 0;
  private aSet = false;

  constructor(rs: RenderScene, o: TraceOpts = {}) {
    this.rs = rs;
    this.w = rs.width;
    this.h = rs.height;
    this.accum = new Float32Array(this.w * this.h * 4);
    this.albedo = new Float32Array(this.w * this.h * 4);
    this.aux = new Float32Array(this.w * this.h * 4);
    this.medium = rs.volumes?.length ? new Medium(rs.volumes) : null;
    this.bvh = new BVH(rs.pos);
    this.maxDepth = o.maxDepth ?? 6;
    this.seed = o.seed ?? 0;
    this.tex = o.textures ?? {};
    this.rowOffset = o.rowOffset ?? 0;
    this.rowStep = Math.max(1, o.rowStep ?? 1);
    let m = 1;
    for (let i = 0; i < rs.pos.length; i++) m = Math.max(m, Math.abs(rs.pos[i]));
    this.eps = 1e-4 * m;
  }

  /** mulberry32 */
  private rnd(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Adds one sample to every pixel of rows [y0, y1). Deterministic per (seed, pixel, sample index). */
  pass(y0 = 0, y1 = this.h): void {
    const { w, h, accum } = this, cam = this.rs.camera, lens = cam.lens ?? 0;
    for (let y = y0; y < y1; y++)
      for (let x = 0; x < w; x++) {
        if ((y - this.rowOffset) % this.rowStep) break; // a row of another worker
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
        this.aSet = false;
        const L = this.radiance(o, d);
        if (L.every(Number.isFinite)) for (let c = 0; c < 3; c++) accum[pi * 4 + c] += Math.min(MAX_SAMPLE, L[c]);
        accum[pi * 4 + 3]++;
        if (this.aSet) {
          for (let c = 0; c < 3; c++) this.albedo[pi * 4 + c] += this.aA[c], this.aux[pi * 4 + c] += this.aN[c];
          this.aux[pi * 4 + 3] += this.aZ;
        }
      }
    if (y1 >= h) this.passes++;
  }

  private envAt(d: V): V {
    const e = this.rs.env, map = e.map ? this.tex[e.map] : undefined;
    if (!map) return e.color;
    const r = e.rot, x = r[0] * d[0] + r[1] * d[1] + r[2] * d[2], y = r[3] * d[0] + r[4] * d[1] + r[5] * d[2], z = r[6] * d[0] + r[7] * d[1] + r[8] * d[2];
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
    if (this.bvh.intersect(p[0], p[1], p[2], wi[0], wi[1], wi[2], dist - 2 * this.eps, true)) return 0;
    return this.medium ? this.medium.transmittance(p, wi, dist, () => this.rnd()) : 1;
  }

  private setAov(albedo: V, n: V, p: V): void {
    if (this.aSet) return;
    const c = this.rs.camera;
    this.aA = albedo, this.aN = n, this.aZ = -dot([p[0] - c.pos[0], p[1] - c.pos[1], p[2] - c.pos[2]], c.z), this.aSet = true;
  }

  private radiance(origin: V, dir: V): V {
    const rs = this.rs, bvh = this.bvh, eps = this.eps, med = this.medium;
    let o = origin, d = dir, tr = [1, 1, 1], diffuseSeen = false;
    const L = [0, 0, 0];
    const add = (c: V, k = 1) => { for (let i = 0; i < 3; i++) L[i] += tr[i] * c[i] * k; };
    for (let depth = 0, guard = 0; guard < 64; guard++) {
      const hit = bvh.intersect(o[0], o[1], o[2], d[0], d[1], d[2]);
      if (med) {
        // delta tracking through the fog up to the surface: emission at every tentative collision, scatter at real ones
        const [a, b] = volumeInterval(med.vols, o, d, hit ? bvh.t : Infinity);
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
          o = x, d = [r * Math.cos(ph), r * Math.sin(ph), z], scattered = diffuseSeen = true;
          break;
        }
        if (scattered) {
          if (++depth > this.maxDepth) break;
          if (depth > 3) { const q = Math.min(0.95, Math.max(...tr)); if (this.rnd() >= q) break; tr = tr.map((x) => x / q); }
          continue;
        }
      }
      if (!hit) { add(this.envAt(d)); break; }
      const t = bvh.t, u = bvh.u, v = bvh.v, w0 = 1 - u - v, tri = bvh.tri, k = tri * 9;
      const p = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
      const m = rs.materials[rs.mat[tri]];
      const P = rs.pos, Nn = rs.nrm;
      const e1 = [P[k + 3] - P[k], P[k + 4] - P[k + 1], P[k + 5] - P[k + 2]], e2 = [P[k + 6] - P[k], P[k + 7] - P[k + 1], P[k + 8] - P[k + 2]];
      let ng = norm([e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]);
      let n = norm([0, 1, 2].map((a) => Nn[k + a] * w0 + Nn[k + 3 + a] * u + Nn[k + 6 + a] * v));
      if (dot(n, ng) < 0) n = n.map((x) => -x);
      const front = dot(d, ng) < 0;
      if (!front) ng = ng.map((x) => -x), n = n.map((x) => -x); // two-sided: normals face the incoming ray
      if (dot(n, d) > 0) n = ng; // interpolated normal pointing away from the viewer: fall back to the face normal

      let albedo = m.basecolor.slice(0, 3), rough = m.rough;
      if (m.usePointColor) for (let a = 0; a < 3; a++) albedo[a] *= rs.col[k + a] * w0 + rs.col[k + 3 + a] * u + rs.col[k + 6 + a] * v;
      if (m.texture || m.roughTexture) {
        const q = tri * 6, tu = rs.uv[q] * w0 + rs.uv[q + 2] * u + rs.uv[q + 4] * v, tv = rs.uv[q + 1] * w0 + rs.uv[q + 3] * u + rs.uv[q + 5] * v;
        const bt = this.tex[m.texture], rt = this.tex[m.roughTexture];
        if (bt) albedo = sampleTex(bt, tu, tv).map((c, a) => c * albedo[a]);
        if (rt) rough *= sampleTex(rt, tu, tv)[0];
      }
      const off = (side: V) => { const s = dot(side, ng) >= 0 ? eps : -eps; return [p[0] + ng[0] * s, p[1] + ng[1] * s, p[2] + ng[2] * s]; };
      if (m.opac < 1 && this.rnd() >= m.opac) { o = off(d); continue; } // cutout: pass straight through
      this.setAov(albedo, n, p);
      add(m.emit);
      if (++depth > this.maxDepth) break;
      // after a diffuse bounce, blur glossy lobes (like "filter glossy"): sharp highlights seen indirectly are fireflies
      if (diffuseSeen) rough = Math.max(rough, 0.5);
      const wo = d.map((x) => -x), alpha = Math.max(0.002, rough * rough), a2 = alpha * alpha;

      const tw = m.transmission * (1 - m.metallic);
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
        o = off(d);
      } else {
        // opaque base: Lambert diffuse + GGX specular
        const f0d = ((m.ior - 1) / (m.ior + 1)) ** 2 * m.reflect;
        const F0 = albedo.map((c) => f0d * (1 - m.metallic) + c * m.metallic);
        const nv = Math.max(1e-4, dot(n, wo));
        const Fv = schlick(F0, nv), kd = Fv.map((f, a) => (1 - m.metallic) * (1 - f) * albedo[a]);
        const G1 = (x: number) => (2 * x) / (x + Math.sqrt(a2 + (1 - a2) * x * x));
        const po = off(ng);
        for (const l of rs.lights) {
          const s = this.lightSample(l, p);
          if (!s) continue;
          const { wi, Li } = s, nl = dot(n, wi);
          if (nl <= 0 || dot(wi, ng) <= 0) continue;
          const vis = l.shadow ? this.visible(po, wi, s.dist) : 1;
          if (!vis) continue;
          const hv = norm(wi.map((x, a) => x + wo[a])), nh = Math.max(0, dot(n, hv));
          const D = a2 / (Math.PI * (nh * nh * (a2 - 1) + 1) ** 2);
          const spec = (D * G1(nv) * G1(nl)) / (4 * nv * nl);
          const Fh = schlick(F0, dot(wo, hv));
          add([0, 1, 2].map((a) => (kd[a] / Math.PI + spec * Fh[a]) * Li[a]), nl * vis);
        }
        // next direction: pick the specular or diffuse lobe by their rough weights
        const ws = lum(Fv), wd = lum(kd);
        if (ws + wd <= 0) break;
        // keep the specular lobe probability away from 0: a rarely picked lobe gets huge weights (sparkles)
        const ps = wd > 0 ? Math.min(0.9, Math.max(0.25, ws / (ws + wd))) : 1;
        if (this.rnd() < ps) {
          const hm = this.ggx(n, a2), vh = dot(wo, hm);
          if (vh <= 0) break;
          d = norm(hm.map((x, a) => 2 * vh * x - wo[a]));
          const nl = dot(n, d), nh = dot(n, hm);
          if (nl <= 0 || nh <= 0) break;
          const F = schlick(F0, vh), g = (G1(nv) * G1(nl) * vh) / (nv * nh * ps);
          tr = tr.map((x, a) => x * F[a] * g);
        } else {
          const r1 = this.rnd() * 2 * Math.PI, r2 = this.rnd(), r = Math.sqrt(r2);
          d = norm(toWorld(n, r * Math.cos(r1), r * Math.sin(r1), Math.sqrt(1 - r2)));
          tr = tr.map((x, a) => (x * kd[a]) / (1 - ps));
          diffuseSeen = true;
        }
        o = off(d);
      }
      if (depth > 3) {
        const q = Math.min(0.95, Math.max(...tr));
        if (this.rnd() >= q) break;
        tr = tr.map((x) => x / q);
      }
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
