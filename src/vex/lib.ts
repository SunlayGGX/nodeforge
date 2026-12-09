// VEX builtin library: signatures (for type checking / overloads / the help list) and JS implementations.
// Values: int/float = number, vectors/matrices = flat number[] (row-major, row vectors: v * M), string, arrays = JS arrays.
import { curlNoise, noise3, rand } from './noise.ts';

/** Signature param types: concrete VEX types, or generics `<f>` (float or vector, componentwise), `<n>` (like <f>, keeps int),
 * `<v>` (any vector), `<m>` (any matrix), `<T>` (any, bound once), `<a>` (any; its type is passed to the impl), `&` = by reference.
 * Return `<w>` = the type the call site wants (default float). One trailing type-name arg is passed to the impl:
 * the `<w>` type, else the type of the `<a>` arg, else the bound `<T>`. */
export type Sig = { name: string; ret: string; params: { t: string; ref: boolean }[]; variadic: boolean; key: string; text: string; geo: boolean; cw: boolean };
export const SIGS = new Map<string, Sig[]>();
export const LIB: Record<string, Function> = {};
let nkey = 0;

/** Registers one implementation under one or more `;`-separated signatures. `geo` impls get the run context first. */
export function def(texts: string, fn: Function, geo = false): void {
  const key = 'f' + nkey++;
  LIB[key] = fn;
  for (const text of texts.split(';')) {
    const m = /^\s*(\S+)\s+(\w+)\s*\((.*)\)\s*$/.exec(text);
    if (!m) throw new Error('bad signature ' + text);
    const ps = m[3].split(',').map((s) => s.trim()).filter(Boolean);
    const variadic = ps.at(-1) === '...';
    const params = (variadic ? ps.slice(0, -1) : ps).map((p) => { const t = p.split(/\s+/)[0]; return { t: t.replace('&', ''), ref: t.startsWith('&') }; });
    const sig: Sig = { name: m[2], ret: m[1], params, variadic, key, text: text.trim(), geo, cw: params.some((p) => p.t === '<f>' || p.t === '<n>') };
    if (!SIGS.has(sig.name)) SIGS.set(sig.name, []);
    SIGS.get(sig.name)!.push(sig);
  }
}

export const DIM: Record<string, number> = { int: 1, float: 1, vector2: 2, vector: 3, vector4: 4, matrix2: 4, matrix3: 9, matrix: 16 };
const VEC_OF: Record<number, string> = { 2: 'vector2', 3: 'vector', 4: 'vector4' };
const MAT_OF: Record<number, string> = { 4: 'matrix2', 9: 'matrix3', 16: 'matrix' };

/** Converts a loosely typed JS value (attribute data, parm value) to VEX type `t`. */
export function toType(v: any, t?: string): any {
  if (!t) return v;
  if (t === 'string') return typeof v === 'string' ? v : Array.isArray(v) ? '' : String(v ?? '');
  if (t.endsWith('[]')) return Array.isArray(v) ? v.map((x) => toType(x, t.slice(0, -2))) : [];
  if (typeof v === 'string') v = parseFloat(v) || 0;
  if (typeof v === 'boolean') v = +v;
  const n = DIM[t] ?? 1;
  if (n === 1) { const x = +(Array.isArray(v) ? v[0] : v) || 0; return t === 'int' ? Math.trunc(x) : x; }
  if (!Array.isArray(v)) { const x = +v || 0; return t.startsWith('matrix') ? ident(Math.sqrt(n)).map((e) => e * x) : new Array(n).fill(x); }
  return Array.from({ length: n }, (_, k) => +v[k] || 0);
}

// ---------------------------------------------------------------------------------- runtime helpers ($)
export const zeroT = (t: string): any => (t === 'string' ? '' : t.endsWith('[]') ? [] : DIM[t] > 1 ? new Array(DIM[t]).fill(0) : 0);
const zeroOf = (z: number) => (z === 0 ? '' : z === 1 ? 0 : z < 0 ? [] : new Array(z).fill(0));
const copy = (v: any): any => (Array.isArray(v) ? v.map(copy) : v);
export const H = {
  copy,
  /** In-place copy (vector/matrix variables own their array, so values never alias). */
  cp(d: any[], s: any[]) { for (let k = 0; k < d.length; k++) d[k] = s[k]; return d; },
  acp(d: any[], s: any[]) { const c = s.map(copy); d.length = 0; for (const x of c) d.push(x); return d; },
  /** Array read: negative indices count from the end, out of range reads the zero value. */
  ag(a: any[], i: number, z: number) { if (i < 0) i += a.length; return i >= 0 && i < a.length ? a[i] : zeroOf(z); },
  /** Array write index: grows the array as needed. */
  ai(a: any[], i: number, z: number) { if (i < 0) i += a.length; i = Math.max(0, Math.trunc(i)); while (a.length <= i) a.push(zeroOf(z)); return i; },
  sg(s: string, i: number) { if (i < 0) i += s.length; return s[i] ?? ''; },
  idiv: (a: number, b: number) => (b ? Math.trunc(a / b) : 0),
  imod: (a: number, b: number) => (b ? a % b : 0),
  eq(a: any, b: any): boolean { return Array.isArray(a) ? a.length === b.length && a.every((x, k) => H.eq(x, b[k])) : a === b; },
  vtrue: (a: number[]) => a.some((x) => x !== 0),
  sws(d: number[], ks: number[], s: number[]) { ks.forEach((k, j) => (d[k] = s[j])); return s; },
  cw1(f: (x: number) => number, a: number[]) { const r = new Array(a.length); for (let k = 0; k < a.length; k++) r[k] = f(a[k]); return r; },
  cw(f: Function, n: number, ...a: any[]) {
    const r = new Array(n), x = new Array(a.length);
    for (let k = 0; k < n; k++) { for (let j = 0; j < a.length; j++) x[j] = typeof a[j] === 'number' ? a[j] : a[j][k]; r[k] = f(...x); }
    return r;
  },
  mmul,
  /** Row vector times matrix; vector * 4x4 is a full (homogeneous) transform. */
  vmul(v: number[], m: number[]) {
    const n = Math.sqrt(m.length), r = new Array(v.length).fill(0);
    if (v.length === n) { for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) r[j] += v[k] * m[k * n + j]; return r; }
    let w = m[n * n - 1];
    for (let k = 0; k < n - 1; k++) w += v[k] * m[k * n + n - 1];
    for (let j = 0; j < v.length; j++) { r[j] = m[(n - 1) * n + j]; for (let k = 0; k < n - 1; k++) r[j] += v[k] * m[k * n + j]; }
    return w && w !== 1 ? r.map((x) => x / w) : r;
  },
  mvmul(m: number[], v: number[]) { return H.vmul(v, transpose(m)); },
};

function ident(n: number): number[] { const r = new Array(n * n).fill(0); for (let i = 0; i < n; i++) r[i * n + i] = 1; return r; }
function mmul(a: number[], b: number[]) {
  const n = Math.sqrt(a.length), r = new Array(a.length).fill(0);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) r[i * n + j] += a[i * n + k] * b[k * n + j];
  return r;
}
function transpose(m: number[]) { const n = Math.sqrt(m.length); return m.map((_, i) => m[(i % n) * n + Math.floor(i / n)]); }
/** Gauss-Jordan inverse; returns [inverse (zeros if singular), determinant]. */
function invdet(m: number[]): [number[], number] {
  const n = Math.sqrt(m.length), a = m.slice(), r = ident(n);
  let det = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(a[i * n + c]) > Math.abs(a[p * n + c])) p = i;
    const pv = a[p * n + c];
    if (Math.abs(pv) < 1e-300) return [new Array(n * n).fill(0), 0];
    if (p !== c) { det = -det; for (let k = 0; k < n; k++) { [a[c * n + k], a[p * n + k]] = [a[p * n + k], a[c * n + k]]; [r[c * n + k], r[p * n + k]] = [r[p * n + k], r[c * n + k]]; } }
    det *= pv;
    for (let k = 0; k < n; k++) { a[c * n + k] /= pv; r[c * n + k] /= pv; }
    for (let i = 0; i < n; i++) if (i !== c) { const f = a[i * n + c]; if (f) for (let k = 0; k < n; k++) { a[i * n + k] -= f * a[c * n + k]; r[i * n + k] -= f * r[c * n + k]; } }
  }
  return [r, det];
}
const embed4 = (m: number[]) => [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, 0, 0, 0, 1];
/** Row-vector rotation matrix (3x3) about `axis` by `a` radians. */
function rotm(a: number, axis: number[]) {
  const [x, y, z] = normalize(axis), c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, t * x * y - s * z, t * y * y + c, t * y * z + s * x, t * x * z + s * y, t * y * z - s * x, t * z * z + c];
}
const fit3 = (m: number[], n: number) => (n === 16 && m.length === 9 ? embed4(m) : m);

// ---------------------------------------------------------------------------------- vectors / quaternions
const dot = (a: number[], b: number[]) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; };
const length = (a: number[]) => Math.sqrt(dot(a, a));
function normalize(a: number[]) { const l = length(a); return l ? a.map((x) => x / l) : a.map(() => 0); }
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const qmul = (a: number[], b: number[]) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const quat = (a: number, axis: number[]) => { const n = normalize(axis), s = Math.sin(a / 2); return [n[0] * s, n[1] * s, n[2] * s, Math.cos(a / 2)]; };
function qrot(q: number[], v: number[]) {
  const u = [q[0], q[1], q[2]], t = cross(u, v).map((x) => 2 * x), c = cross(u, t);
  return [v[0] + q[3] * t[0] + c[0], v[1] + q[3] * t[1] + c[1], v[2] + q[3] * t[2] + c[2]];
}
function qconvert(q: number[]): number[] {
  const [x, y, z, w] = normalize(q);
  return transpose([1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y), 2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]);
}
function mat2quat(rm: number[]): number[] {
  const m = transpose(rm.length === 16 ? [rm[0], rm[1], rm[2], rm[4], rm[5], rm[6], rm[8], rm[9], rm[10]] : rm), tr = m[0] + m[4] + m[8];
  let q: number[];
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [(m[7] - m[5]) / s, (m[2] - m[6]) / s, (m[3] - m[1]) / s, s / 4]; }
  else if (m[0] > m[4] && m[0] > m[8]) { const s = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2; q = [s / 4, (m[1] + m[3]) / s, (m[2] + m[6]) / s, (m[7] - m[5]) / s]; }
  else if (m[4] > m[8]) { const s = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2; q = [(m[1] + m[3]) / s, s / 4, (m[5] + m[7]) / s, (m[2] - m[6]) / s]; }
  else { const s = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2; q = [(m[2] + m[6]) / s, (m[5] + m[7]) / s, s / 4, (m[3] - m[1]) / s]; }
  return normalize(q);
}
function slerp(a: number[], b: number[], t: number) {
  let d = dot(a, b);
  if (d < 0) { b = b.map((x) => -x); d = -d; }
  if (d > 0.9995) return normalize(a.map((x, k) => x + (b[k] - x) * t));
  const th = Math.acos(d), s = Math.sin(th), wa = Math.sin((1 - t) * th) / s, wb = Math.sin(t * th) / s;
  return a.map((x, k) => x * wa + b[k] * wb);
}
function dihedral(a: number[], b: number[]) {
  const u = normalize(a), v = normalize(b), w = 1 + dot(u, v);
  if (w < 1e-8) { const p = Math.abs(u[0]) < 0.9 ? cross(u, [1, 0, 0]) : cross(u, [0, 1, 0]); return [...normalize(p), 0]; }
  return normalize([...cross(u, v), w]);
}
const ORDERS = ['xyz', 'xzy', 'yxz', 'yzx', 'zxy', 'zyx'];
const AXIS: Record<string, number[]> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
function euler2quat(r: number[], order: number) {
  let q = [0, 0, 0, 1];
  for (const c of ORDERS[order] ?? 'xyz') q = qmul(quat(r['xyz'.indexOf(c)], AXIS[c]), q);
  return q;
}
/** Houdini maketransform: trs order (XFORM_SRT..), rotation order (XFORM_XYZ..), rotations in degrees. */
function maketransform(trs: number, xyz: number, t: number[], r: number[], s: number[] = [1, 1, 1]) {
  let R = ident(4);
  for (const c of ORDERS[xyz] ?? 'xyz') R = mmul(R, embed4(rotm((r['xyz'.indexOf(c)] * Math.PI) / 180, AXIS[c])));
  const S = [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1], T = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
  const M: Record<string, number[]> = { S, R, T };
  return [...(['SRT', 'STR', 'RST', 'RTS', 'TSR', 'TRS'][trs] ?? 'SRT')].reduce((acc, c) => mmul(acc, M[c]), ident(4));
}
function basis(zaxis: number[], yaxis: number[]) {
  const z = normalize(zaxis), x = normalize(cross(yaxis, z)), y = cross(z, x);
  return [...x, ...y, ...z];
}

// ---------------------------------------------------------------------------------- strings
function fmtNum(c: string, x: any, p?: string): string {
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return '{' + x.map((v) => fmtNum(c, v, p)).join(',') + '}';
  x = +x;
  switch (c) {
    case 'd': case 'i': return String(Math.trunc(x));
    case 'f': return x.toFixed(p ? +p : 6);
    case 'e': return x.toExponential(p ? +p : 6);
    case 'x': return Math.trunc(x).toString(16);
    case 'X': return Math.trunc(x).toString(16).toUpperCase();
    case 'c': return String.fromCharCode(x);
    default: return String(+x.toPrecision(p ? +p : 6));
  }
}
export function sprintf(fmt: string, ...a: any[]): string {
  let i = 0;
  return String(fmt).replace(/%([-+ 0#]*)(\d*)(?:\.(\d+))?([dicfgeEsxXp%])/g, (_, fl: string, w: string, p: string, c: string) => {
    if (c === '%') return '%';
    let s = fmtNum(c === 's' ? 'g' : c, a[i++], p);
    if (fl.includes('+') && /^\d/.test(s)) s = '+' + s;
    if (w && s.length < +w) s = fl.includes('-') ? s.padEnd(+w) : fl.includes('0') && c !== 's' ? s.padStart(+w, '0') : s.padStart(+w);
    return s;
  });
}

// ---------------------------------------------------------------------------------- definitions
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const M = Math as any;
for (const f of ['sin', 'cos', 'tan', 'asin', 'acos', 'sinh', 'cosh', 'tanh', 'sqrt', 'exp', 'log', 'log10', 'floor', 'ceil', 'trunc']) def(`<f> ${f}(<f> x)`, M[f]);
def('<f> atan(<f> x); <f> atan(<f> y, <f> x)', (y: number, x?: number) => (x === undefined ? Math.atan(y) : Math.atan2(y, x)));
def('<f> atan2(<f> y, <f> x)', Math.atan2);
def('<f> round(<f> x); <f> rint(<f> x)', (x: number) => Math.sign(x) * Math.round(Math.abs(x)));
def('<f> frac(<f> x)', (x: number) => x - Math.floor(x));
def('<f> radians(<f> deg)', (d: number) => (d * Math.PI) / 180);
def('<f> degrees(<f> rad)', (r: number) => (r * 180) / Math.PI);
def('<n> abs(<n> x)', Math.abs);
def('<n> sign(<n> x)', Math.sign);
def('<f> pow(<f> x, <f> y)', Math.pow);
def('<n> min(<n> a, <n> b); <n> min(<n> a, <n> b, <n> c)', Math.min);
def('<n> max(<n> a, <n> b); <n> max(<n> a, <n> b, <n> c)', Math.max);
def('<n> clamp(<n> x, <n> min, <n> max)', clamp);
def('<f> fit(<f> x, <f> omin, <f> omax, <f> nmin, <f> nmax)', (v: number, a: number, b: number, c: number, d: number) => c + (d - c) * clamp((v - a) / (b - a || 1), 0, 1));
def('<f> fit01(<f> x, <f> nmin, <f> nmax)', (v: number, c: number, d: number) => c + (d - c) * clamp(v, 0, 1));
def('<f> fit10(<f> x, <f> nmin, <f> nmax)', (v: number, c: number, d: number) => d + (c - d) * clamp(v, 0, 1));
def('<f> fit11(<f> x, <f> nmin, <f> nmax)', (v: number, c: number, d: number) => c + (d - c) * clamp((v + 1) / 2, 0, 1));
def('<f> efit(<f> x, <f> omin, <f> omax, <f> nmin, <f> nmax)', (v: number, a: number, b: number, c: number, d: number) => c + ((d - c) * (v - a)) / (b - a || 1));
def('<f> lerp(<f> a, <f> b, <f> t)', (a: number, b: number, t: number) => a + (b - a) * t);
def('<f> smooth(<f> min, <f> max, <f> x)', (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a || 1), 0, 1); return t * t * (3 - 2 * t); });
def('<f> add(<f> a, <f> b)', (a: number, b: number) => a + b);
def('<f> sub(<f> a, <f> b)', (a: number, b: number) => a - b);
def('<f> mul(<f> a, <f> b)', (a: number, b: number) => a * b);
def('<f> div(<f> a, <f> b)', (a: number, b: number) => a / b);

def('float length(<v> v)', length);
def('float length2(<v> v)', (a: number[]) => dot(a, a));
def('<v> normalize(<v> v)', normalize);
def('float dot(<v> a, <v> b)', dot);
def('vector cross(vector a, vector b)', cross);
def('float distance(<v> a, <v> b)', (a: number[], b: number[]) => Math.sqrt(a.reduce((s, x, k) => s + (x - b[k]) ** 2, 0)));
def('float distance2(<v> a, <v> b)', (a: number[], b: number[]) => a.reduce((s, x, k) => s + (x - b[k]) ** 2, 0));
def('vector reflect(vector dir, vector normal)', (d: number[], n: number[]) => { const k = 2 * dot(d, n); return d.map((x, i) => x - k * n[i]); });
def('vector refract(vector dir, vector normal, float eta)', (d: number[], n: number[], eta: number) => {
  const c = dot(n, d), k = 1 - eta * eta * (1 - c * c);
  return k < 0 ? [0, 0, 0] : d.map((x, i) => eta * x - (eta * c + Math.sqrt(k)) * n[i]);
});
def('float avg(<v> v)', (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length);
def('float sum(<v> v)', (a: number[]) => a.reduce((s, x) => s + x, 0));
def('float max(<v> v)', (a: number[]) => Math.max(...a));
def('float min(<v> v)', (a: number[]) => Math.min(...a));
def('float getcomp(<v> v, int i)', (a: number[], i: number) => a[i] ?? 0);
def('void setcomp(&<v> v, float value, int i)', (a: number[], x: number, i: number) => { if (i >= 0 && i < a.length) a[i] = x; });
def('float luminance(vector rgb)', (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]);
def('vector hsvtorgb(vector hsv)', ([h, s, v]: number[]) => { const f = (n: number) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); }; return [f(5), f(3), f(1)]; });
def('vector rgbtohsv(vector rgb)', ([r, g, b]: number[]) => {
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  const h = !d ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, mx ? d / mx : 0, mx];
});

// noise: one Perlin source (expr.ts noise3); vector results use decorrelated offsets.
// shortcut: 4D noise folds w into the 3D lookup and onoise/xnoise/anoise are Perlin variants, add real simplex/4D if looks matter
const np = (p: any, y = 0): number[] => (typeof p === 'number' ? [p, y, 0] : p.length === 4 ? [p[0] + p[3] * 0.71, p[1] - p[3] * 0.43, p[2] + p[3] * 0.29] : [p[0], p[1], p[2] ?? 0]);
const n3 = (p: number[]) => noise3(p[0], p[1], p[2]);
const nv = (p: number[]) => [n3(p), noise3(p[0] + 31.4, p[1] + 47.2, p[2] + 12.9), noise3(p[0] - 19.1, p[1] + 8.3, p[2] - 33.7)];
const NOISE: Record<string, (x: number) => number> = { noise: (x) => x * 0.5 + 0.5, onoise: (x) => x * 0.5 + 0.5, xnoise: (x) => x * 0.5 + 0.5, snoise: (x) => x, anoise: (x) => 1 - Math.abs(x) };
for (const [name, f] of Object.entries(NOISE)) {
  def(`float ${name}(float x); float ${name}(float x, float y); float ${name}(<v> p)`, (p: any, y?: number) => f(n3(np(p, y))));
  def(`vector ${name}(float x); vector ${name}(<v> p)`, (p: any) => nv(np(p)).map(f));
}
def('vector curlnoise(<v> p)', (p: any) => { const q = np(p); return curlNoise(q[0], q[1], q[2]); });

const seed = (s: any, s2 = 0) => (typeof s === 'number' ? s + s2 * 113.7 : s[0] * 17.1 + (s[1] ?? 0) * 31.7 + (s[2] ?? 0) * 7.3 + (s[3] ?? 0) * 3.1);
const rnd = (s: number, t?: string) => (DIM[t ?? 'float'] > 1 ? Array.from({ length: DIM[t!] }, (_, k) => rand(s + k * 101.3)) : rand(s));
def('<w> rand(float seed); <w> rand(<v> seed); <w> random(float seed); <w> random(<v> seed)', (s: any, t?: string) => rnd(seed(s), t));
def('<w> rand(float seed, float seed2); <w> random(float seed, float seed2)', (s: number, s2: number, t?: string) => rnd(seed(s, s2), t));
def('float hscript_rand(float seed)', (s: number) => rand(s));

// matrices & quaternions
for (const [t, n] of [['matrix', 4], ['matrix3', 3], ['matrix2', 2]] as const) def(`${t} ident()`, () => ident(n));
def('<m> transpose(<m> m)', transpose);
def('<m> invert(<m> m)', (m: number[]) => invdet(m)[0]);
def('float invert(float x)', (x: number) => (x ? 1 / x : 0));
def('float determinant(<m> m)', (m: number[]) => invdet(m)[1]);
def('void rotate(&<m> m, float angle, vector axis)', (m: number[], a: number, ax: number[]) => H.cp(m, mmul(m, fit3(rotm(a, ax), m.length))));
def('void scale(&<m> m, vector s)', (m: number[], s: number[]) => H.cp(m, mmul(m, fit3([s[0], 0, 0, 0, s[1], 0, 0, 0, s[2]], m.length))));
def('void translate(&matrix m, vector t)', (m: number[], t: number[]) => H.cp(m, mmul(m, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1])));
def('matrix maketransform(int trs, int xyz, vector t, vector r); matrix maketransform(int trs, int xyz, vector t, vector r, vector s)', maketransform);
def('matrix3 maketransform(vector zaxis, vector yaxis)', basis);
def('matrix maketransform(vector zaxis, vector yaxis, vector t)', (z: number[], y: number[], t: number[]) => { const m = embed4(basis(z, y)); m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; return m; });
// VEX lookat orients the -Z axis toward the target (camera convention)
def('matrix3 lookat(vector from, vector to); matrix3 lookat(vector from, vector to, vector up)', (f: number[], t: number[], up = [0, 1, 0]) => basis(f.map((x, k) => x - t[k]), up));
def('vector4 quaternion(float angle, vector axis)', quat);
def('vector4 quaternion(vector angleaxis)', (v: number[]) => (length(v) ? quat(length(v), v) : [0, 0, 0, 1]));
def('vector4 quaternion(matrix3 m)', mat2quat);
def('vector qrotate(vector4 q, vector v)', qrot);
def('vector4 qmultiply(vector4 a, vector4 b)', qmul);
def('vector4 qinvert(vector4 q)', (q: number[]) => { const d = dot(q, q) || 1; return [-q[0] / d, -q[1] / d, -q[2] / d, q[3] / d]; });
def('vector4 slerp(vector4 a, vector4 b, float t)', slerp);
def('matrix3 qconvert(vector4 q)', qconvert);
def('vector4 dihedral(vector a, vector b)', dihedral);
def('matrix3 dihedral(vector a, vector b)', (a: number[], b: number[]) => qconvert(dihedral(a, b)));
def('vector4 eulertoquaternion(vector rot, int order)', euler2quat);

// strings
def('string sprintf(string format, ...)', sprintf);
def('void printf(string format, ...)', (f: string, ...a: any[]) => console.log(sprintf(f, ...a).replace(/\n$/, '')));
def('string itoa(int i)', (v: number) => String(Math.trunc(v)));
def('int atoi(string s); int atoi(string s, int base)', (s: string, b = 10) => parseInt(s, b) || 0);
def('float atof(string s)', (s: string) => parseFloat(s) || 0);
def('int len(string s); int strlen(string s)', (s: string) => s.length);
def('int len(<v> v); int len(<m> m); int len(<T>[] a)', (a: any[]) => a.length);
def('string concat(string a, ...)', (...a: string[]) => a.join(''));
def('string[] split(string s); string[] split(string s, string sep)', (s: string, sep?: string) => (sep ? s.split(sep) : s.trim().split(/\s+/)).filter((x) => x !== ''));
def('string join(string[] parts, string sep); string join(string[] parts)', (a: string[], sep = ' ') => a.join(sep));
def('int startswith(string s, string prefix)', (s: string, p: string) => +s.startsWith(p));
def('int endswith(string s, string suffix)', (s: string, p: string) => +s.endsWith(p));
def('int find(string s, string needle)', (s: string, n: string) => s.indexOf(n));
def('string replace(string s, string old, string new)', (s: string, a: string, b: string) => (a ? s.split(a).join(b) : s));
def('int re_match(string regex, string s)', (r: string, s: string) => +new RegExp(`^(?:${r})$`).test(s));
def('string re_replace(string regex, string replacement, string s)', (r: string, b: string, s: string) => s.replace(new RegExp(r, 'g'), b.replace(/\\(\d)/g, '$$$1')));
def('string upper(string s)', (s: string) => s.toUpperCase());
def('string lower(string s)', (s: string) => s.toLowerCase());
def('string strip(string s)', (s: string) => s.trim());
def('string reverse(string s)', (s: string) => [...s].reverse().join(''));

// arrays
def('void resize(&<T>[] a, int n)', (a: any[], n: number, t: string) => { a.length = Math.min(a.length, n); while (a.length < n) a.push(zeroT(t)); });
def('void append(&<T>[] a, <T> v); void push(&<T>[] a, <T> v)', (a: any[], v: any) => { a.push(copy(v)); });
def('void append(&<T>[] a, <T>[] b)', (a: any[], b: any[]) => { a.push(...b.map(copy)); });
def('<T> pop(&<T>[] a)', (a: any[], t: string) => a.pop() ?? zeroT(t));
def('<T> pop(&<T>[] a, int i); <T> removeindex(&<T>[] a, int i)', (a: any[], i: number, t: string) => { if (i < 0) i += a.length; return i >= 0 && i < a.length ? a.splice(i, 1)[0] : zeroT(t); });
def('void insert(&<T>[] a, int i, <T> v)', (a: any[], i: number, v: any) => { if (i < 0) i += a.length; a.splice(Math.max(0, i), 0, copy(v)); });
def('int removevalue(&<T>[] a, <T> v)', (a: any[], v: any) => { const i = a.findIndex((x) => H.eq(x, v)); if (i >= 0) a.splice(i, 1); return +(i >= 0); });
def('int find(<T>[] a, <T> v)', (a: any[], v: any) => a.findIndex((x) => H.eq(x, v)));
def('int isvalidindex(<T>[] a, int i)', (a: any[], i: number) => +(i >= 0 && i < a.length));
const cmp = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);
def('<T>[] sort(<T>[] a)', (a: any[]) => a.map(copy).sort(cmp));
def('<T>[] reverse(<T>[] a)', (a: any[]) => a.map(copy).reverse());
def('int[] argsort(<T>[] a)', (a: any[]) => a.map((_, i) => i).sort((i, j) => cmp(a[i], a[j]) || i - j));
def('<T> max(<T>[] a)', (a: number[]) => (a.length ? Math.max(...a) : 0));
def('<T> min(<T>[] a)', (a: number[]) => (a.length ? Math.min(...a) : 0));
def('<T> sum(<T>[] a)', (a: any[], t: string) => a.reduce((s, x) => (Array.isArray(x) ? s.map((y: number, k: number) => y + x[k]) : s + x), zeroT(t)));
def('float avg(<T>[] a)', (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0));
