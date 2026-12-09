// Runs a VEX snippet over the points / prims / vertices of a geometry, or once for detail.
// Parsing is cached per code string; compiling per code string + attribute layout (names, types, sizes).
import { GROUP_PREFIX, type AttribClass, type Attrib, type Geometry } from '../core/geometry.ts';
import { parse, VexError, type N } from './parse.ts';
import { compile, type Bind, type Compiled } from './compile.ts';
import { DIM, H, LIB, toType } from './lib.ts';
import { applyEdits, runCtx } from './geo.ts';

export type VexOptions = { inputs?: Geometry[]; ch?: (name: string) => any; dt?: number; warn?: (msg: string) => void };

const PREFIX: Record<string, string> = { f: 'float', i: 'int', v: 'vector', p: 'vector4', u: 'vector2', s: 'string', 2: 'matrix2', 3: 'matrix3', 4: 'matrix' };
const KNOWN: Record<string, string> = {
  P: 'vector', N: 'vector', v: 'vector', Cd: 'vector', uv: 'vector', up: 'vector', rest: 'vector', scale: 'vector', force: 'vector', accel: 'vector', torque: 'vector', w: 'vector', center: 'vector', pivot: 'vector', Ce: 'vector',
  orient: 'vector4', rot: 'vector4', backtrack: 'vector4', pscale: 'float', width: 'float', age: 'float', life: 'float', mass: 'float', Alpha: 'float',
  id: 'int', nextid: 'int', ix: 'int', iy: 'int', iz: 'int', resx: 'int', resy: 'int', resz: 'int', name: 'string', instance: 'string',
};
const SPECIAL: Record<string, string> = { ptnum: 'int', primnum: 'int', vtxnum: 'int', elemnum: 'int', numelem: 'int', numpt: 'int', numprim: 'int', numvtx: 'int', Frame: 'float', Time: 'float', TimeInc: 'float', SimFrame: 'float', SimTime: 'float' };
const own = (o: Record<string, string>, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);
const SIZE_T: Record<number, string> = { 2: 'vector2', 3: 'vector', 4: 'vector4', 9: 'matrix3', 16: 'matrix' };

type Parsed = { prog: N[]; refs: Map<string, { pre: string; at: N }> };
const parsed = new Map<string, Parsed | VexError>();
const compiled = new Map<string, Compiled | VexError>();
const cap = (m: Map<string, unknown>) => { if (m.size > 500) m.clear(); };

export function parseVex(code: string): Parsed {
  let p = parsed.get(code);
  if (!p) {
    try {
      const prog = parse(code), refs = new Map<string, { pre: string; at: N }>();
      const walk = (x: any) => {
        if (!x || typeof x !== 'object') return;
        if (Array.isArray(x)) { x.forEach(walk); return; }
        if (x.k === 'at') {
          const r = refs.get(x.name);
          const t = (pre: string) => PREFIX[pre.replace('[]', '')] + (pre.endsWith('[]') ? '[]' : '');
          if (r && r.pre && x.pre && t(r.pre) !== t(x.pre)) throw new VexError(`@${x.name} is used with two types (${t(r.pre)}, ${t(x.pre)})`, x);
          if (!r || (x.pre && !r.pre)) refs.set(x.name, { pre: x.pre, at: x });
        }
        for (const v of Object.values(x)) walk(v);
      };
      walk(prog);
      p = { prog, refs };
    } catch (e) {
      if (!(e instanceof VexError)) throw e;
      p = e;
    }
    cap(parsed);
    parsed.set(code, p);
  }
  if (p instanceof VexError) throw p;
  return p;
}

const attrType = (a: Attrib) => (a.type === 'string' ? 'string' : a.size === 1 ? (a.type === 'int' ? 'int' : 'float') : SIZE_T[a.size] ?? 'float');
const valueType = (v: unknown): string | undefined =>
  typeof v === 'string' ? 'string' : typeof v === 'number' ? 'float' : Array.isArray(v) ? (v.every((x) => typeof x === 'number') ? SIZE_T[v.length] ?? 'float[]' : typeof v[0] === 'string' ? 'string[]' : Array.isArray(v[0]) ? (SIZE_T[v[0].length] ?? 'float') + '[]' : undefined) : undefined;

/** Runs `code` per element of `cls` (in place). mode 'expr' returns the last expression's truth per element. */
export function runVex(geo: Geometry, cls: AttribClass | 'detail', code: string, mode: 'stmt' | 'expr', F: number, T: number, opts: VexOptions = {}): boolean[] {
  const { prog, refs } = parseVex(code);
  const inputs = opts.inputs?.length ? opts.inputs : [geo];
  const seen = new Set<string>();
  const G = runCtx(geo, inputs, opts.ch, (m) => { if (!seen.has(m)) { seen.add(m); (opts.warn ?? console.warn)(m); } });
  const detail = cls === 'detail';
  const tmpP = cls === 'prim' && refs.has('P') && !geo.primAttribs.P;
  if (tmpP) { const P = geo.addAttrib('prim', 'P', 3); for (let i = 0; i < geo.prims.length; i++) geo.primCentroid(i).toArray(P.data, i * 3); }
  try {
    return run();
  } finally {
    if (tmpP) delete geo.primAttribs.P;
    applyEdits(G);
  }

  function run(): boolean[] {
  let V2P: Int32Array | null = null, V2R: Int32Array | null = null;
  if (cls === 'vertex') {
    V2P = new Int32Array(geo.numVertices), V2R = new Int32Array(geo.numVertices);
    let k = 0;
    geo.prims.forEach((p, r) => { for (const pt of p.pts) (V2P![k] = pt), (V2R![k++] = r); });
  }

  // resolve every @binding to a typed data slot
  const binds = new Map<string, Bind>(), data: any[][] = [], detailBack: [string, Bind][] = [];
  const add = (b: Omit<Bind, 'slot'>, d: any[]) => { binds.set(b.name, { ...b, slot: data.length }); data.push(d); };
  for (const [name, { pre, at }] of refs) {
    const pt = pre ? PREFIX[pre.replace('[]', '')] + (pre.endsWith('[]') ? '[]' : '') : undefined;
    if (pre.startsWith('d')) throw new VexError('dict attributes are not supported', at);
    if (own(SPECIAL, name)) {
      const special = { ptnum: cls === 'vertex' ? 'V2P[$i]' : '$i', primnum: cls === 'vertex' ? 'V2R[$i]' : '$i', numelem: 'n', numpt: '$np', numprim: '$nr', numvtx: '$nv', Frame: '$F', Time: '$T', TimeInc: '$dt', SimFrame: '$F', SimTime: '$T' }[name] ?? '$i';
      add({ name, t: SPECIAL[name], m: 1, ix: '', store: 'ro', special }, []);
      continue;
    }
    const op = /^opinput(\d+)_(\w+)$/.exec(name);
    const src = op ? inputs[+op[1]] : geo, aname = op ? op[2] : name.startsWith('group_') ? GROUP_PREFIX + name.slice(6) : name;
    const group = aname.startsWith(GROUP_PREFIX);
    if (detail) {
      const v = src?.detail[aname];
      const t = group ? 'int' : pt ?? valueType(v) ?? own(KNOWN, aname) ?? 'float';
      if (v === undefined && mode === 'stmt' && !op) geo.detail[aname] = toType(0, t);
      const val = op ? v : geo.detail[aname];
      const flat = t.endsWith('[]') ? [toType(val, t)] : DIM[t] > 1 ? toType(val, t) : [toType(val ?? 0, t)];
      add({ name, t, m: val === undefined ? 0 : DIM[t] > 1 ? DIM[t] : 1, ix: '0', store: op ? 'ro' : t.endsWith('[]') ? 'arr' : t === 'string' ? 'str' : 'num' }, flat);
      if (!op) detailBack.push([aname, binds.get(name)!]);
      continue;
    }
    const c = cls as AttribClass;
    let a = src?.attribs(c)[aname], ix = '$i';
    if (!a && c === 'vertex' && src?.points[aname]) (a = src.points[aname]), (ix = 'V2P[$i]'); // shortcut: missing vertex attribs fall back to the point attrib (read and write)
    const t = group ? 'int' : pt ?? (a ? attrType(a) : own(KNOWN, aname) ?? 'float');
    if (t.endsWith('[]')) throw new VexError(`Array attributes (@${name}) are only supported on detail`, at); // shortcut: per-element arrays need Attrib support for ragged data
    if (a && (a.type === 'string') !== (t === 'string')) throw new VexError(`@${name} is a ${attrType(a)} attribute, not ${t}`, at);
    if (!a && mode === 'stmt' && !op) a = t === 'string' ? geo.addStringAttrib(c, aname) : geo.addAttrib(c, aname, DIM[t], [], t === 'int' ? 'int' : undefined);
    const store = op ? 'ro' : group ? 'bool' : t === 'string' ? 'str' : a?.type === 'int' && t !== 'int' ? 'int' : 'num';
    add({ name, t, m: a ? a.size : op ? DIM[t] ?? 1 : 0, ix, store }, a?.data ?? []);
  }

  const key = `${mode}|${cls}|${[...binds.values()].map((b) => `${b.name}:${b.t}:${b.m}:${b.ix}:${b.store}`).join(',')}\0${code}`;
  let c = compiled.get(key);
  if (!c) {
    try { c = compile(prog, binds, mode); } catch (e) { if (!(e instanceof VexError)) throw e; c = e; }
    cap(compiled);
    compiled.set(key, c);
  }
  if (c instanceof VexError) throw c;

  const n = detail ? 1 : geo.count(cls as AttribClass), R = new Array<boolean>(mode === 'expr' ? n : 0);
  c.fn(LIB, H, G, data, n, R, F, T, opts.dt ?? 1 / 24, geo.numPoints, geo.prims.length, geo.numVertices, V2P, V2R);
  for (const [aname, b] of detailBack) if (c.written.has(b.name) || !(aname in geo.detail)) geo.detail[aname] = b.m > 1 || DIM[b.t] > 1 ? data[b.slot].slice() : data[b.slot][0];
  return R;
  }
}
