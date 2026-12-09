import { GROUP_PREFIX, type AttribClass, type Geometry } from './geometry.ts';
import { PointIndex } from './spatial.ts';
import { runVex } from '../vex/run.ts';
import { VexError } from '../vex/parse.ts';
import { curlNoise, noise3, rand } from '../vex/noise.ts';

export { curlNoise, noise3, rand };
type Vec = ArrayLike<number>;

/** Seeded sequence generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const v3 = (a: Vec | number): number[] => (typeof a === 'number' ? [a, a, a] : [a[0], a[1], a[2]]);
const map2 = (a: Vec | number, b: Vec | number, f: (x: number, y: number) => number) => {
  if (typeof a === 'number' && typeof b === 'number') return f(a, b);
  const n = Math.max(typeof a === 'number' ? 0 : a.length, typeof b === 'number' ? 0 : b.length);
  return Array.from({ length: n }, (_, k) => f(typeof a === 'number' ? a : a[k] ?? 0, typeof b === 'number' ? b : b[k] ?? 0));
};

/**
 * Names visible inside parameter expressions and wrangle snippets (on top of Math.*).
 * Vector helpers take arrays or attribute views and return plain arrays.
 */
export const scope: object = Object.assign(Object.create(Math), {
  clamp,
  fit: (v: number, a: number, b: number, c: number, d: number) => c + (d - c) * clamp((v - a) / (b - a || 1), 0, 1),
  fit01: (v: number, c: number, d: number) => c + (d - c) * clamp(v, 0, 1),
  fit10: (v: number, c: number, d: number) => d + (c - d) * clamp(v, 0, 1),
  fit11: (v: number, c: number, d: number) => c + (d - c) * clamp((v + 1) / 2, 0, 1),
  efit: (v: number, a: number, b: number, c: number, d: number) => c + ((d - c) * (v - a)) / (b - a || 1),
  lerp: (a: any, b: any, t: number) => map2(a, b, (x, y) => x + (y - x) * t),
  smooth: (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a || 1), 0, 1); return t * t * (3 - 2 * t); },
  radians: (d: number) => (d * Math.PI) / 180,
  degrees: (r: number) => (r * 180) / Math.PI,
  frac: (x: number) => x - Math.floor(x),
  rint: Math.round,
  rand: (s: number | Vec) => (typeof s === 'number' ? rand(s) : rand(s[0] * 17.1 + (s[1] ?? 0) * 31.7 + (s[2] ?? 0) * 7.3)),
  random: (s: number | Vec) => (typeof s === 'number' ? rand(s) : rand(s[0] * 17.1 + (s[1] ?? 0) * 31.7 + (s[2] ?? 0) * 7.3)),
  noise: (x: number | Vec, y = 0, z = 0) => (typeof x === 'number' ? noise3(x, y, z) : noise3(x[0], x[1], x[2])) * 0.5 + 0.5,
  snoise: (x: number | Vec, y = 0, z = 0) => (typeof x === 'number' ? noise3(x, y, z) : noise3(x[0], x[1], x[2])),
  curlnoise: (p: Vec) => curlNoise(p[0], p[1], p[2]),
  vnoise: (p: Vec) => [noise3(p[0], p[1], p[2]), noise3(p[0] + 31.4, p[1] + 47.2, p[2] + 12.9), noise3(p[0] - 19.1, p[1] + 8.3, p[2] - 33.7)],
  set: (...a: number[]) => a,
  vec: (x: number, y = x, z = x) => [x, y, z],
  add: (a: any, b: any) => map2(a, b, (x, y) => x + y),
  sub: (a: any, b: any) => map2(a, b, (x, y) => x - y),
  mul: (a: any, b: any) => map2(a, b, (x, y) => x * y),
  div: (a: any, b: any) => map2(a, b, (x, y) => x / y),
  dot: (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + (a[2] ?? 0) * (b[2] ?? 0),
  cross: (a: Vec, b: Vec) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  length: (a: Vec) => Math.hypot(...Array.from(a)),
  length2: (a: Vec) => Array.from(a).reduce((s, x) => s + x * x, 0),
  normalize: (a: Vec) => { const l = Math.hypot(...Array.from(a)) || 1; return Array.from(a, (x) => x / l); },
  distance: (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1], (a[2] ?? 0) - (b[2] ?? 0)),
  distance2: (a: Vec, b: Vec) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + ((a[2] ?? 0) - (b[2] ?? 0)) ** 2,
  hsvtorgb: (h: number | Vec, s?: number, v?: number) => {
    if (typeof h !== 'number') [h, s, v] = [h[0], h[1], h[2]];
    const f = (n: number) => { const k = (n + (h as number) * 6) % 6; return v! - v! * s! * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5), f(3), f(1)];
  },
  luminance: (c: Vec) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2],
  opdigits: (s: string) => { const m = /(\d+)$/.exec(String(s)); return m ? +m[1] : 0; },
  padzero: (n: number, v: number) => String(Math.trunc(v)).padStart(n, '0'),
  itoa: (v: number) => String(Math.trunc(v)),
  atof: (s: string) => parseFloat(s) || 0,
  strlen: (s: string) => String(s).length,
  sprintf: (fmt: string, ...a: unknown[]) => { let i = 0; return fmt.replace(/%[-+ 0#]*\d*(?:\.\d+)?[dfgsx]/g, () => String(a[i++])); },
});

// ------------------------------------------------------------------------------- parameter expressions

const exprCache = new Map<string, Function>();

/**
 * Evaluates a parameter expression such as `sin($F * 0.1) * 2` or `ch("../box1/sizex") / 2`.
 * `vars` holds $-variables ($F, $T, $FPS, $OS …), `fns` holds context functions (ch, point, bbox …).
 * Expressions are JavaScript and run with full page privileges (like Python in .hip files):
 * only open scene files you trust.
 */
export function evalExpr(src: string, vars: Record<string, unknown>, fns: Record<string, unknown> = {}): unknown {
  let fn = exprCache.get(src);
  if (!fn) {
    fn = new Function('S', 'V', 'X', `with (S) with (X) with (V) { return (${src}\n); }`);
    exprCache.set(src, fn);
  }
  return fn(scope, vars, fns);
}

// ------------------------------------------------------------------------------- wrangle snippets
// Snippets are VEX (src/vex). Old JavaScript-flavoured snippets (`const t = ...`, `=>`) fall back to the legacy runtime below.
// shortcut: legacy JS wrangle path kept verbatim for old scenes, delete once saved scenes are migrated to VEX

const SPECIAL: Record<string, string> = {
  ptnum: '$i', primnum: '$i', elemnum: '$i', numpt: '$n', numprim: '$n', numelem: '$n', Frame: '$F', Time: '$T', TimeInc: '$dt',
};
const KNOWN_SIZE: Record<string, number> = { P: 3, N: 3, Cd: 3, v: 3, up: 3, scale: 3, orient: 4, force: 3, uv: 3, rest: 3, w: 3 };
const PREFIX: Record<string, { size: number; type?: 'int' | 'string' }> = {
  f: { size: 1 }, i: { size: 1, type: 'int' }, v: { size: 3 }, p: { size: 4 }, u: { size: 2 }, s: { size: 1, type: 'string' },
};

type Ref = { name: string; size: number; type?: 'int' | 'string' };
type Compiled = { fn: Function; refs: Ref[] };
const snippetCache = new Map<string, Compiled>();

function compileSnippet(code: string, mode: 'stmt' | 'expr'): Compiled {
  const key = mode + '\0' + code;
  let c = snippetCache.get(key);
  if (c) return c;
  const refs = new Map<string, Ref>();
  const js = code.replace(/(?<![\w$@])([fivpus]?)@([A-Za-z_]\w*)/g, (_, pre: string, name: string) => {
    if (SPECIAL[name]) return SPECIAL[name];
    const attr = name.startsWith('group_') ? GROUP_PREFIX + name.slice(6) : name;
    const ref: Ref = name.startsWith('group_')
      ? { name: attr, size: 1, type: 'int' }
      : { name: attr, size: PREFIX[pre]?.size ?? KNOWN_SIZE[name] ?? refs.get(attr)?.size ?? 1, type: PREFIX[pre]?.type ?? refs.get(attr)?.type };
    if (!refs.has(attr) || pre) refs.set(attr, ref);
    return `$a[${JSON.stringify(attr)}]`;
  });
  const body = mode === 'expr' ? `return (${js}\n);` : js;
  const fn = new Function('S', '$a', '$i', '$n', '$F', '$T', '$dt', `with (S) { ${body}\n }`);
  c = { fn, refs: [...refs.values()] };
  snippetCache.set(key, c);
  return c;
}

const COMPONENTS = ['x', 'y', 'z', 'w'];
const COLOR = ['r', 'g', 'b', 'a'];

export type SnippetOptions = {
  /** Input geometries for point(1, ...) etc. Input 0 defaults to the geometry being processed. */
  inputs?: Geometry[];
  /** ch("parm") lookup for the wrangle node's own (spare) parameters. */
  ch?: (name: string) => any;
  dt?: number;
  /** Receives warning() messages (e.g. ctx.warn); defaults to console.warn. */
  warn?: (msg: string) => void;
};

const LOOKS_JS = /\b(?:let|const|var)\s+[A-Za-z_$][\w$]*\s*=|=>|\bfunction\s*\w*\s*\(|===|!==|\bMath\.|\.(?:length|push|map|forEach)\b|\bnew\s+[A-Z]|\b(?:true|false|null|undefined)\b/;

/**
 * Runs VEX `code` once per point / prim / vertex of `geo` (in place), or once for 'detail'.
 * mode 'stmt': statements; referenced @attributes are created (type from prefix, known name or existing attribute).
 * mode 'expr': the value of the last expression statement decides each element (returns one result per element).
 * For prims, `@P` is the prim centroid (read-only). Geometry creation/removal (addpoint, removeprim …)
 * is applied after the loop, like VEX. Parse/type errors throw with line:col.
 */
export function runSnippet(geo: Geometry, cls: AttribClass | 'detail', code: string, mode: 'stmt' | 'expr', F: number, T: number, opts: SnippetOptions = {}): boolean[] {
  try {
    return runVex(geo, cls, code, mode, F, T, opts);
  } catch (e) {
    if (!(e instanceof VexError) || !LOOKS_JS.test(code)) throw e;
    try {
      compileSnippet(code, mode);
    } catch {
      throw e; // not valid JS either: the VEX error is the useful one
    }
    if (cls === 'vertex') throw e;
    return runLegacy(geo, cls, code, mode, F, T, opts);
  }
}

function runLegacy(geo: Geometry, cls: 'point' | 'prim' | 'detail', code: string, mode: 'stmt' | 'expr', F: number, T: number, opts: SnippetOptions): boolean[] {
  const { fn, refs } = compileSnippet(code, mode);
  const inputs = opts.inputs?.length ? opts.inputs : [geo];
  const S = Object.create(scope);
  const pending = vexGeometryFunctions(S, geo, inputs, opts.ch);

  const $a: Record<string, unknown> = {};
  let idx = 0;
  let n = 1;
  let tmpP = false;
  if (cls === 'detail') {
    for (const r of refs) {
      if (mode === 'stmt' && !(r.name in geo.detail)) geo.detail[r.name] = r.type === 'string' ? '' : r.size > 1 ? new Array(r.size).fill(0) : 0;
      Object.defineProperty($a, r.name, { get: () => geo.detail[r.name], set: (v) => { geo.detail[r.name] = Array.isArray(v) ? [...v] : v; } });
    }
  } else {
    n = geo.count(cls);
    tmpP = cls === 'prim' && !geo.primAttribs.P;
    if (tmpP) {
      const P = geo.addAttrib('prim', 'P', 3);
      for (let i = 0; i < n; i++) geo.primCentroid(i).toArray(P.data, i * 3);
    }
    if (mode === 'stmt')
      for (const r of refs)
        if (!geo.attribs(cls)[r.name]) r.type === 'string' ? geo.addStringAttrib(cls, r.name) : geo.addAttrib(cls, r.name, r.size, [], r.type);
    for (const [name, a] of Object.entries(geo.attribs(cls))) {
      if (a.size === 1) {
        const str = a.type === 'string';
        Object.defineProperty($a, name, { get: () => a.data[idx], set: (v) => { a.data[idx] = str ? String(v) : +v; } });
        continue;
      }
      // One reusable view per attribute: v[0], v.x, v.r ... map to the current element.
      const view: Record<string | number, number> = {};
      for (let k = 0; k < a.size; k++) {
        const prop = { get: () => a.data[idx * a.size + k], set: (v: number) => { a.data[idx * a.size + k] = +v; } };
        Object.defineProperty(view, k, prop);
        Object.defineProperty(view, COMPONENTS[k], prop);
        Object.defineProperty(view, COLOR[k], prop);
      }
      Object.defineProperty(view, 'length', { value: a.size });
      Object.defineProperty(view, Symbol.iterator, { value: function* () { for (let k = 0; k < a.size; k++) yield a.data[idx * a.size + k]; } });
      Object.defineProperty($a, name, {
        get: () => view,
        set: (v: number | ArrayLike<number>) => {
          const vals = typeof v === 'number' ? new Array(a.size).fill(v) : Array.from({ length: a.size }, (_, k) => +v[k] || 0);
          for (let k = 0; k < a.size; k++) a.data[idx * a.size + k] = vals[k];
        },
      });
    }
  }
  // unknown attributes read as 0 (expression mode) instead of throwing
  for (const r of refs) if (!Object.getOwnPropertyDescriptor($a, r.name)) Object.defineProperty($a, r.name, { get: () => (r.size > 1 ? new Array(r.size).fill(0) : 0), set: () => {} });

  const res = new Array<boolean>(mode === 'expr' ? n : 0);
  const dt = opts.dt ?? 1 / 24;
  for (idx = 0; idx < n; idx++) {
    const r = fn(S, $a, idx, n, F, T, dt);
    if (mode === 'expr') res[idx] = !!r;
  }
  if (tmpP) delete geo.primAttribs.P;
  pending.apply();
  return res;
}

/** Installs VEX-style geometry functions into scope `S`; returns the deferred edit queue. */
function vexGeometryFunctions(S: any, geo: Geometry, inputs: Geometry[], ch?: (name: string) => any) {
  const inp = (i: number | string): Geometry | null => (typeof i === 'number' && inputs[i]) || (i === 0 ? geo : null);
  const need = (i: number | string) => { const g = inp(i); if (!g) throw new Error(`Input ${i} is not connected`); return g; };
  const indexes = new Map<Geometry, PointIndex>();
  const index = (g: Geometry) => { let x = indexes.get(g); if (!x) indexes.set(g, (x = new PointIndex(g.P))); return x; };
  const read = (g: Geometry, cls: AttribClass, name: string, i: number) => {
    const a = g.attribs(cls)[name.startsWith('group_') ? GROUP_PREFIX + name.slice(6) : name];
    if (!a || i < 0 || i >= g.count(cls)) return 0;
    return a.size === 1 ? a.data[i] : a.data.slice(i * a.size, i * a.size + a.size);
  };
  const addPts: number[][] = [], addPrims: { pts: number[]; closed: boolean }[] = [];
  const rmPts = new Set<number>(), rmPrims = new Set<number>();
  const sets: [AttribClass, string, number, any][] = [];
  const n0 = geo.numPoints, p0 = geo.prims.length;

  Object.assign(S, {
    point: (i: number, name: string, pt: number) => read(need(i), 'point', name, pt),
    prim: (i: number, name: string, pr: number) => read(need(i), 'prim', name, pr),
    detail: (i: number, name: string) => need(i).detail[name] ?? 0,
    npoints: (i: number) => need(i).numPoints,
    nprims: (i: number) => need(i).prims.length,
    primpoints: (i: number, pr: number) => need(i).prims[pr]?.pts.slice() ?? [],
    pointprims: (i: number, pt: number) => need(i).prims.flatMap((p, k) => (p.pts.includes(pt) ? [k] : [])),
    neighbours: (i: number, pt: number) => {
      const s = new Set<number>();
      for (const p of need(i).prims) {
        const k = p.pts.indexOf(pt);
        if (k < 0) continue;
        if (k > 0 || p.closed) s.add(p.pts[(k - 1 + p.pts.length) % p.pts.length]);
        if (k < p.pts.length - 1 || p.closed) s.add(p.pts[(k + 1) % p.pts.length]);
      }
      s.delete(pt);
      return [...s];
    },
    nearpoint: (i: number, p: Vec, maxd = Infinity) => index(need(i)).nearest(p[0], p[1], p[2], maxd),
    nearpoints: (i: number, p: Vec, maxd: number, maxn = Infinity) => index(need(i)).within(p[0], p[1], p[2], maxd, maxn),
    pcfind: (i: number, _ch: string, p: Vec, maxd: number, maxn = Infinity) => index(need(i)).within(p[0], p[1], p[2], maxd, maxn),
    haspointattrib: (i: number, name: string) => !!need(i).points[name],
    hasprimattrib: (i: number, name: string) => !!need(i).primAttribs[name],
    addpoint: (_h: number, p: Vec | number) => {
      if (typeof p === 'number') { const s = geo.P; addPts.push([s[p * 3], s[p * 3 + 1], s[p * 3 + 2]]); }
      else addPts.push([p[0], p[1], p[2]]);
      return n0 + addPts.length - 1;
    },
    addprim: (_h: number, type: string, ...pts: (number | number[])[]) => {
      addPrims.push({ pts: pts.flat(), closed: type !== 'polyline' });
      return p0 + addPrims.length - 1;
    },
    addvertex: (_h: number, pr: number, pt: number) => { if (pr >= p0) addPrims[pr - p0]?.pts.push(pt); },
    removepoint: (_h: number, pt: number) => { rmPts.add(pt); },
    removeprim: (_h: number, pr: number, andPoints = false) => {
      rmPrims.add(pr);
      if (andPoints && pr < p0) for (const pt of geo.prims[pr].pts) rmPts.add(pt);
    },
    setpointattrib: (_h: number, name: string, pt: number, v: any) => { sets.push(['point', name, pt, v]); },
    setprimattrib: (_h: number, name: string, pr: number, v: any) => { sets.push(['prim', name, pr, v]); },
    setdetailattrib: (_h: number, name: string, v: any) => { geo.detail[name] = v; },
    setpointgroup: (_h: number, g: string, pt: number, v: number) => { sets.push(['point', GROUP_PREFIX + g, pt, v ? 1 : 0]); },
    setprimgroup: (_h: number, g: string, pr: number, v: number) => { sets.push(['prim', GROUP_PREFIX + g, pr, v ? 1 : 0]); },
    inpointgroup: (i: number, g: string, pt: number) => read(need(i), 'point', GROUP_PREFIX + g, pt),
    inprimgroup: (i: number, g: string, pr: number) => read(need(i), 'prim', GROUP_PREFIX + g, pr),
    geoself: () => 0,
    ch: (name: string) => ch?.(name) ?? 0,
    chf: (name: string) => +(ch?.(name) ?? 0),
    chi: (name: string) => Math.round(+(ch?.(name) ?? 0)),
    chv: (name: string) => ch?.(name) ?? [0, 0, 0],
    chs: (name: string) => String(ch?.(name) ?? ''),
    chramp: (name: string, t: number) => { const r = ch?.(name); return typeof r === 'function' ? r(t) : 0; },
  });

  return {
    apply() {
      for (const p of addPts) geo.addPoint(p[0], p[1], p[2]);
      for (const p of addPrims) geo.addPrim(p.pts, p.closed);
      for (const [cls, name, i, v] of sets) {
        const str = typeof v === 'string';
        const size = Array.isArray(v) ? v.length : 1;
        const a = geo.attribs(cls)[name] ?? (str ? geo.addStringAttrib(cls, name) : geo.addAttrib(cls, name, size, [], name.startsWith(GROUP_PREFIX) ? 'int' : undefined));
        if (i < 0 || i >= geo.count(cls)) continue;
        if (a.size === 1) a.data[i] = str ? v : +v;
        else for (let k = 0; k < a.size; k++) a.data[i * a.size + k] = +(v?.[k] ?? 0);
      }
      if (rmPrims.size) geo.keepPrimsOnly(geo.prims.map((_, i) => !rmPrims.has(i)));
      if (rmPts.size) geo.keepPoints(Array.from({ length: geo.numPoints }, (_, i) => !rmPts.has(i)));
    },
  };
}
