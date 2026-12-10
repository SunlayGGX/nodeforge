// Environment light helpers shared by both engines: importance sampling of an equirect map (a 2D CDF over
// luminance × sin θ; row 0 = straight up), HDR/EXR decoding, and light-link masks. No DOM.
import type { Tex } from './tracer.ts';
import type { RenderScene } from './scene_export.ts';

/** marg: CDF over rows (h + 1); cond: CDF per row (w + 1 each); lum: luminance × sin θ per texel; total: Σ lum. */
export type EnvDist = { w: number; h: number; marg: Float32Array; cond: Float32Array; lum: Float32Array; total: number };

export function envDist(t: Tex): EnvDist | null {
  const { w, h } = t, cond = new Float32Array(h * (w + 1)), marg = new Float32Array(h + 1), lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const s = Math.sin((Math.PI * (y + 0.5)) / h), o = y * (w + 1);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      lum[y * w + x] = (0.2126 * t.data[i] + 0.7152 * t.data[i + 1] + 0.0722 * t.data[i + 2]) * s;
      cond[o + x + 1] = cond[o + x] + lum[y * w + x];
    }
    const row = cond[o + w];
    marg[y + 1] = marg[y] + row;
    for (let x = 1; x <= w; x++) cond[o + x] = row > 0 ? cond[o + x] / row : x / w;
  }
  const total = marg[h];
  if (!(total > 0) || !Number.isFinite(total)) return null;
  for (let y = 1; y <= h; y++) marg[y] /= total;
  return { w, h, marg, cond, lum, total };
}

/** Index i in [lo, hi) with cdf[i] <= x < cdf[i + 1]. */
function find(cdf: Float32Array, lo: number, hi: number, x: number): number {
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cdf[m] <= x) lo = m; else hi = m; }
  return lo;
}

/** Env-space unit direction of continuous texel coordinates (column, row). */
export function texelDir(x: number, y: number, w: number, h: number): number[] {
  const th = (Math.PI * y) / h, ph = (x / w - 0.5) * 2 * Math.PI, s = Math.sin(th);
  return [s * Math.sin(ph), Math.cos(th), -s * Math.cos(ph)];
}

/** Solid-angle pdf of an env-space direction. */
export function envPdf(e: EnvDist, d: number[]): number {
  const y = Math.max(-1, Math.min(1, d[1])), th = Math.acos(y), s = Math.sin(th);
  if (s <= 0) return 0;
  const col = Math.min(e.w - 1, Math.floor((0.5 + Math.atan2(d[0], -d[2]) / (2 * Math.PI)) * e.w) % e.w), row = Math.min(e.h - 1, Math.floor((th / Math.PI) * e.h));
  return (e.lum[row * e.w + col] / e.total) * (e.w * e.h) / (2 * Math.PI * Math.PI * s);
}

/** Importance-sampled env-space direction for two uniform numbers, with its pdf. */
export function sampleEnv(e: EnvDist, r1: number, r2: number): { d: number[]; pdf: number } {
  const y = find(e.marg, 0, e.h, r1), o = y * (e.w + 1), x = find(e.cond, o, o + e.w, r2) - o;
  const fy = (r1 - e.marg[y]) / Math.max(1e-12, e.marg[y + 1] - e.marg[y]), fx = (r2 - e.cond[o + x]) / Math.max(1e-12, e.cond[o + x + 1] - e.cond[o + x]);
  const d = texelDir(x + Math.min(0.999, fx), y + Math.min(0.999, fy), e.w, e.h);
  return { d, pdf: envPdf(e, d) };
}

// ------------------------------------------------------------------ HDR images

/** Decodes Radiance .hdr or OpenEXR bytes to linear RGB (top row first) with three's loaders; null for other formats. */
export async function decodeHDR(bytes: Uint8Array): Promise<Tex | null> {
  const exr = bytes[0] === 0x76 && bytes[1] === 0x2f && bytes[2] === 0x31 && bytes[3] === 0x01;
  const hdr = !exr && String.fromCharCode(...bytes.subarray(0, 2)) === '#?';
  if (!exr && !hdr) return null;
  const three = await import('three');
  const L = exr ? (await import('three/examples/jsm/loaders/EXRLoader.js')).EXRLoader : (await import('three/examples/jsm/loaders/HDRLoader.js')).HDRLoader;
  const loader = new L().setDataType(three.FloatType);
  const r = loader.parse(bytes.slice().buffer) as { width: number; height: number; data: Float32Array; flipY?: boolean };
  const { width: w, height: h } = r, data = new Float32Array(w * h * 3), nc = r.data.length / (w * h);
  for (let y = 0; y < h; y++) {
    const sy = r.flipY === false ? h - 1 - y : y; // EXRLoader returns rows bottom first (flipY false)
    for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 3 + c] = r.data[(sy * w + x) * nc + Math.min(c, nc - 1)];
  }
  return { w, h, data };
}

// ------------------------------------------------------------------ light linking

/** Per object: bit i set when light i lights it (bit 23: the environment). Null when nothing is linked. */
export function lightMasks(rs: RenderScene): Int32Array | null {
  const ll = rs.lightlink, objs = rs.objects ?? [];
  if (!ll || !objs.length || !Object.keys(ll).length) return null;
  const masks = new Int32Array(objs.length).fill(0xffffff);
  const apply = (path: string | undefined, bit: number) => {
    const L = path ? ll[path] : undefined;
    if (!Array.isArray(L)) return; // a light without an entry lights everything
    objs.forEach((o, i) => { if (!L.some((p) => o === p || o.startsWith(p.replace(/\/$/, '') + '/'))) masks[i] &= ~(1 << bit); });
  };
  // shortcut: linking covers the first 23 lights and the environment (24 bits stay exact in GPU floats)
  rs.lights.forEach((l, i) => i < 23 && apply(l.path, i));
  apply(rs.env.path, 23);
  return masks;
}
