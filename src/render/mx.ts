// MaterialX-style shading expressions. The Material Builder compiles its VOP network to these trees; they run per
// shading point as JS closures in the CPU tracer and as GLSL in the GPU tracer and the Scene View, with the same
// integer-hashed noise in both languages so the viewport matches the render. Every value is a vec3 (floats are
// broadcast and read from .x). No DOM.

/**
 * op (inputs in `in`, constants in `v`, image files in `f`):
 * c (v) | uv | P (world position) | N (shading normal) | Cd | dattr (displacement attribute) | img (f[0]; uv; v = tile u v, offset u v)
 * | noise2d (amp, pivot, uv) | noise3d (amp, pivot, pos) | fractal3d (amp, pos; v = octaves, lacunarity, diminish) | cell3d (pos)
 * | ramplr / ramptb (a, b, uv) | mix (fg, bg, t) | mul / add / sub (a, b) | lum (a)
 * | nmap (tangent-space normal color, scale) → world normal | tri (f = x y z images; pos, nrm; v = blend)
 */
export type Mx = { op: string; in?: Mx[]; v?: number[]; f?: string[] };
type V = number[];
/** Shading point for the CPU evaluation; img returns linear RGB (repeat wrap). T/B: unit uv tangents. */
export type MxCtx = { P: V; N: V; uv: number[]; Cd: V; T: V; B: V; dattr: number; img: (file: string, u: number, v: number) => V };

// ------------------------------------------------------------------ noise (bit-identical hash in JS and GLSL)

function hash(x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 8) / 16777216;
}
const grad = (x: number, y: number, z: number, fx: number, fy: number, fz: number) => {
  const h = (hash(x, y, z) * 16) | 0, u = h < 8 ? fx : fy, v = h < 4 ? fy : h === 12 || h === 14 ? fx : fz;
  return (h & 1 ? -u : u) + (h & 2 ? -v : v);
};
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Improved-Perlin gradient noise, about -1..1. */
export function mxNoise(x: number, y: number, z: number): number {
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), fx = x - X, fy = y - Y, fz = z - Z, u = fade(fx), v = fade(fy), w = fade(fz);
  const g = (a: number, b: number, c: number) => grad((X + a) | 0, (Y + b) | 0, (Z + c) | 0, fx - a, fy - b, fz - c);
  return lerp(lerp(lerp(g(0, 0, 0), g(1, 0, 0), u), lerp(g(0, 1, 0), g(1, 1, 0), u), v), lerp(lerp(g(0, 0, 1), g(1, 0, 1), u), lerp(g(0, 1, 1), g(1, 1, 1), u), v), w);
}
export const mxCell = (x: number, y: number, z: number) => hash(Math.floor(x) | 0, Math.floor(y) | 0, Math.floor(z) | 0);
export function mxFractal(x: number, y: number, z: number, oct: number, lac: number, dim: number): number {
  let s = 0, a = 1, f = 1;
  for (let o = 0; o < Math.min(16, oct); o++, a *= dim, f *= lac) s += a * mxNoise(x * f, y * f, z * f);
  return s;
}

export const MX_GLSL = `
float mxHash(ivec3 c) {
  uvec3 u = uvec3(c);
  uint h = (u.x * 0x8da6b343u) ^ (u.y * 0xd8163841u) ^ (u.z * 0xcb1ab31fu);
  h = (h ^ (h >> 16)) * 0x7feb352du;
  h = (h ^ (h >> 15)) * 0x846ca68bu;
  return float((h ^ (h >> 16)) >> 8) / 16777216.0;
}
float mxGrad(ivec3 c, vec3 f) {
  int h = int(mxHash(c) * 16.0);
  float u = h < 8 ? f.x : f.y, v = h < 4 ? f.y : (h == 12 || h == 14 ? f.x : f.z);
  return ((h & 1) == 0 ? u : -u) + ((h & 2) == 0 ? v : -v);
}
float mxNoise(vec3 p) {
  vec3 fl = floor(p), f = p - fl, w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  ivec3 i = ivec3(fl);
  #define G(a, b, c) mxGrad(i + ivec3(a, b, c), f - vec3(a, b, c))
  float r = mix(mix(mix(G(0, 0, 0), G(1, 0, 0), w.x), mix(G(0, 1, 0), G(1, 1, 0), w.x), w.y), mix(mix(G(0, 0, 1), G(1, 0, 1), w.x), mix(G(0, 1, 1), G(1, 1, 1), w.x), w.y), w.z);
  #undef G
  return r;
}
float mxCell(vec3 p) { return mxHash(ivec3(floor(p))); }
float mxFractal(vec3 p, float oct, float lac, float dim) {
  float s = 0.0, a = 1.0, f = 1.0;
  for (int o = 0; o < 16; o++) { if (float(o) >= oct) break; s += a * mxNoise(p * f); a *= dim; f *= lac; }
  return s;
}
vec3 mxNmap(vec3 c, float s, vec3 n, vec3 t, vec3 b) {
  vec3 m = pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)) * 2.0 - 1.0; // images arrive decoded (^2.2); normal maps are raw data
  vec3 r = t * (m.x * s) + b * (m.y * s) + n * m.z;
  return dot(r, r) > 0.0 ? normalize(r) : n;
}
vec3 mxTriW(vec3 n, float k) { vec3 w = pow(abs(n), vec3(max(k, 1.0))); return w / max(1e-6, w.x + w.y + w.z); }
`;

// ------------------------------------------------------------------ CPU closures

const norm = (a: V) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : a; };
const cw = (a: V, b: V, f: (x: number, y: number) => number) => [f(a[0], b[0]), f(a[1], b[1]), f(a[2], b[2])];

/** Compiles an expression to a closure over the shading point. */
export function mxCompile(e: Mx): (c: MxCtx) => V {
  const a = (e.in ?? []).map(mxCompile), v = e.v ?? [], f = e.f ?? [];
  const [A, B, C] = a;
  const at = (c: MxCtx, uv: V) => [uv[0] * (v[0] ?? 1) + (v[2] ?? 0), uv[1] * (v[1] ?? 1) + (v[3] ?? 0)];
  switch (e.op) {
    case 'c': { const k = [v[0] ?? 0, v[1] ?? v[0] ?? 0, v[2] ?? v[0] ?? 0]; return () => k; }
    case 'uv': return (c) => [c.uv[0], c.uv[1], 0];
    case 'P': return (c) => c.P;
    case 'N': return (c) => c.N;
    case 'Cd': return (c) => c.Cd;
    case 'dattr': return (c) => [c.dattr, c.dattr, c.dattr];
    case 'img': return (c) => { const q = at(c, A(c)); return c.img(f[0], q[0], q[1]); };
    case 'noise2d': return (c) => { const t = C(c), n = mxNoise(t[0], t[1], 0); return cw(A(c), B(c), (x, y) => x * n + y); };
    case 'noise3d': return (c) => { const t = C(c), n = mxNoise(t[0], t[1], t[2]); return cw(A(c), B(c), (x, y) => x * n + y); };
    case 'fractal3d': return (c) => { const t = B(c), n = mxFractal(t[0], t[1], t[2], v[0] ?? 3, v[1] ?? 2, v[2] ?? 0.5); return A(c).map((x) => x * n); };
    case 'cell3d': return (c) => { const t = A(c), n = mxCell(t[0], t[1], t[2]); return [n, n, n]; };
    case 'ramplr': case 'ramptb': {
      const k = e.op === 'ramplr' ? 0 : 1;
      return (c) => { const t = Math.min(1, Math.max(0, C(c)[k])); return cw(A(c), B(c), (x, y) => lerp(x, y, t)); };
    }
    case 'mix': return (c) => { const t = C(c)[0]; return cw(B(c), A(c), (x, y) => lerp(x, y, t)); };
    case 'mul': return (c) => cw(A(c), B(c), (x, y) => x * y);
    case 'add': return (c) => cw(A(c), B(c), (x, y) => x + y);
    case 'sub': return (c) => cw(A(c), B(c), (x, y) => x - y);
    case 'lum': return (c) => { const x = A(c), l = 0.2126 * x[0] + 0.7152 * x[1] + 0.0722 * x[2]; return [l, l, l]; };
    case 'nmap': return (c) => {
      const m = A(c).map((x) => 2 * Math.max(0, x) ** (1 / 2.2) - 1), s = B(c)[0];
      return norm([0, 1, 2].map((k) => c.T[k] * m[0] * s + c.B[k] * m[1] * s + c.N[k] * m[2]));
    };
    case 'tri': return (c) => {
      const p = A(c), n = B(c), k = Math.max(1, v[0] ?? 1), w = n.map((x) => Math.abs(x) ** k), sw = Math.max(1e-6, w[0] + w[1] + w[2]);
      const x = c.img(f[0], p[2], p[1]), y = c.img(f[1], p[0], p[2]), z = c.img(f[2], p[0], p[1]);
      return [0, 1, 2].map((i) => (x[i] * w[0] + y[i] * w[1] + z[i] * w[2]) / sw);
    };
  }
  throw new Error(`Unknown material expression op ${e.op}`);
}

// ------------------------------------------------------------------ GLSL

const num = (x: number) => { const s = String(Number.isFinite(x) ? x : 0); return /[.e]/.test(s) ? s : s + '.0'; };

/**
 * GLSL vec3 expression of `e`. Expects sP, sN, sUV (vec2), sCd, sT, sB in scope and MX_GLSL declared; `img(file, uv)`
 * returns the code of a linear-RGB vec3 image lookup.
 */
export function mxGlsl(e: Mx, img: (file: string, uv: string) => string): string {
  const a = (e.in ?? []).map((x) => mxGlsl(x, img)), v = e.v ?? [], f = e.f ?? [];
  const [A, B, C] = a;
  switch (e.op) {
    case 'c': return `vec3(${num(v[0] ?? 0)}, ${num(v[1] ?? v[0] ?? 0)}, ${num(v[2] ?? v[0] ?? 0)})`;
    case 'uv': return 'vec3(sUV, 0.0)';
    case 'P': return 'sP';
    case 'N': return 'sN';
    case 'Cd': return 'sCd';
    case 'dattr': return 'vec3(0.0)'; // shortcut: the displacement attribute only exists at tessellation time (CPU)
    case 'img': return img(f[0], `(${A}).xy * vec2(${num(v[0] ?? 1)}, ${num(v[1] ?? 1)}) + vec2(${num(v[2] ?? 0)}, ${num(v[3] ?? 0)})`);
    case 'noise2d': return `((${A}) * mxNoise(vec3((${C}).xy, 0.0)) + (${B}))`;
    case 'noise3d': return `((${A}) * mxNoise(${C}) + (${B}))`;
    case 'fractal3d': return `((${A}) * mxFractal(${B}, ${num(v[0] ?? 3)}, ${num(v[1] ?? 2)}, ${num(v[2] ?? 0.5)}))`;
    case 'cell3d': return `vec3(mxCell(${A}))`;
    case 'ramplr': return `mix(${A}, ${B}, clamp((${C}).x, 0.0, 1.0))`;
    case 'ramptb': return `mix(${A}, ${B}, clamp((${C}).y, 0.0, 1.0))`;
    case 'mix': return `mix(${B}, ${A}, (${C}).x)`;
    case 'mul': return `((${A}) * (${B}))`;
    case 'add': return `((${A}) + (${B}))`;
    case 'sub': return `((${A}) - (${B}))`;
    case 'lum': return `vec3(dot(${A}, vec3(0.2126, 0.7152, 0.0722)))`;
    case 'nmap': return `mxNmap(${A}, (${B}).x, sN, sT, sB)`;
    case 'tri': {
      const w = `mxTriW(${B}, ${num(v[0] ?? 1)})`;
      return `(${img(f[0], `(${A}).zy`)} * ${w}.x + ${img(f[1], `(${A}).xz`)} * ${w}.y + ${img(f[2], `(${A}).xy`)} * ${w}.z)`;
    }
  }
  throw new Error(`Unknown material expression op ${e.op}`);
}

/** Material graph inputs → shading variable and width (3: the whole vec3; 1: its x). `displacement` is applied when tessellating. */
export const MX_TARGETS: Record<string, [string, 1 | 3]> = {
  base_color: ['albedo', 3], roughness: ['rough', 1], metalness: ['metallic', 1], specular: ['reflect', 1], opacity: ['opac', 1],
  transmission: ['transmission', 1], emission_color: ['emit', 3], coat: ['coat', 1], coat_roughness: ['coatRough', 1],
  sheen: ['sheen', 1], sheen_color: ['sheenColor', 3], subsurface: ['sss', 1], subsurface_color: ['sssColor', 3], normal: ['n', 3],
};

/** Image files an expression reads. */
export const mxFiles = (e: Mx): string[] => [...(e.f ?? []), ...(e.in ?? []).flatMap(mxFiles)];
