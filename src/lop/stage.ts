// USD-style stage: a prim tree with typed attributes, relationships, metadata, variant sets and xformOps.
// A Stage is one composed layer. LOP nodes clone their input (copy-on-write per prim) and author on top.
import { Euler, Matrix4, Quaternion } from 'three';

export type Attr = {
  /** USD value type: 'float3', 'point3f[]', 'token', 'matrix4d' … */
  type: string;
  /** Default value. Tuples are flattened (point3f[] = [x,y,z, x,y,z …]); matrices are 16 numbers in three.js order. */
  value?: any;
  /** Time samples [timeCode, value], sorted. */
  samples?: [number, any][];
  /** Connection targets ('/mat/surface.outputs:surface'). */
  connect?: string[];
  uniform?: boolean;
  custom?: boolean;
  /** Attribute metadata, e.g. { interpolation: 'vertex' }. */
  meta?: Record<string, any>;
};
/** Variant contents: path relative to the owning prim ('/' = the prim itself, '/child' …) → opinions. */
export type Variant = Record<string, PrimSpec>;
export type VariantSet = { sel: string; opts: Record<string, Variant> };
export type PrimSpec = {
  spec: 'def' | 'over' | 'class';
  type: string;
  attrs: Record<string, Attr>;
  rels: Record<string, string[]>;
  /** kind, active, instanceable, apiSchemas, documentation … */
  meta: Record<string, any>;
  vsets?: Record<string, VariantSet>;
};

export const PRIM_TYPES = ['Xform', 'Scope', 'Mesh', 'Points', 'BasisCurves', 'Camera', 'DistantLight', 'DomeLight', 'RectLight', 'SphereLight', 'DiskLight', 'Material', 'Shader', 'PointInstancer', 'RenderSettings'];
export const LIGHT_TYPES = ['DistantLight', 'DomeLight', 'RectLight', 'SphereLight', 'DiskLight'];

export const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const joinPath = (parent: string, name: string) => (parent === '/' ? '' : parent) + '/' + name;
/** Valid prim name: letters, digits, underscore; not starting with a digit. */
export const ident = (s: string) => (s.replace(/\W/g, '_') || '_').replace(/^(\d)/, '_$1');
/** Normalizes a user path ('geo//a b/' → '/geo/a_b'). */
export const cleanPath = (s: string) => '/' + s.split('/').filter(Boolean).map(ident).join('/');

const newSpec = (spec: PrimSpec['spec'] = 'over', type = ''): PrimSpec => ({ spec, type, attrs: {}, rels: {}, meta: {} });

export class Stage {
  /** Path → spec. Map order is the sibling order. */
  prims = new Map<string, PrimSpec>();
  /** Layer metadata: defaultPrim, upAxis, startTimeCode … */
  meta: Record<string, any> = {};
  /** Specs this stage owns (already copied); everything else is shared with the stage it was cloned from. */
  private mine = new Set<string>();
  private flatCache?: Stage;

  clone(): Stage {
    const s = new Stage();
    s.prims = new Map(this.prims);
    s.meta = { ...this.meta };
    return s;
  }
  get(path: string): PrimSpec | undefined {
    return this.prims.get(path);
  }
  /** Writable spec (copied on first write). A missing prim becomes an `over`. Attr objects are replaced, never mutated. */
  edit(path: string): PrimSpec {
    const cur = this.prims.get(path);
    if (cur && this.mine.has(path)) return cur;
    if (!cur) for (let p = parentOf(path); p !== '/' && !this.prims.has(p); p = parentOf(p)) this.ensure(p, 'Xform');
    const p = cur ? { ...cur, attrs: { ...cur.attrs }, rels: { ...cur.rels }, meta: { ...cur.meta }, vsets: cur.vsets && { ...cur.vsets } } : newSpec();
    this.prims.set(path, p);
    this.mine.add(path);
    this.flatCache = undefined;
    return p;
  }
  /** Defines a prim of `type` (missing ancestors become Xforms). */
  define(path: string, type: string): PrimSpec {
    const p = this.edit(path);
    p.spec = 'def';
    p.type = type;
    return p;
  }
  /** Defines the prim if missing, else just makes it a `def` (keeps its type). */
  ensure(path: string, type: string): PrimSpec {
    return this.prims.has(path) ? Object.assign(this.edit(path), { spec: 'def' as const }) : this.define(path, type);
  }
  /** Stores a (shared, read-only) spec as is; missing ancestors become Xforms. */
  put(path: string, spec: PrimSpec): void {
    const up = parentOf(path);
    if (up !== '/' && !this.prims.has(up)) this.ensure(up, 'Xform');
    this.prims.set(path, spec);
    this.mine.delete(path);
    this.flatCache = undefined;
  }
  set(path: string, name: string, type: string, value: any, extra: Partial<Attr> = {}): void {
    this.edit(path).attrs[name] = { type, value, ...extra };
  }
  rel(path: string, name: string, targets: string[]): void {
    this.edit(path).rels[name] = targets;
  }
  /** Removes a prim and its descendants. */
  remove(path: string): void {
    for (const k of [...this.prims.keys()]) if (k === path || k.startsWith(path + '/')) this.prims.delete(k), this.mine.delete(k);
    this.flatCache = undefined;
  }
  /** Parent path → child paths, in order. */
  children(): Map<string, string[]> {
    const m = new Map<string, string[]>();
    for (const k of this.prims.keys()) {
      const p = parentOf(k);
      (m.get(p) ?? m.set(p, []).get(p)!).push(k);
    }
    return m;
  }

  /** The stage with every variant selection applied (variant opinions are weaker than local ones). */
  flat(): Stage {
    if (this.flatCache) return this.flatCache;
    if (![...this.prims.values()].some((p) => p.vsets)) return this;
    const out = this.clone();
    // shortcut: one level of variants (variants authored inside variants are not applied), upgrade when nesting is needed
    for (const [path, p] of this.prims)
      for (const vs of Object.values(p.vsets ?? {}))
        for (const [rel, spec] of Object.entries(vs.opts[vs.sel] ?? {})) {
          const target = rel === '/' ? path : path + rel, cur = out.prims.get(target);
          out.put(target, cur ? over(cur, spec) : spec);
        }
    out.flatCache = out;
    return (this.flatCache = out);
  }
}

/** Composes two opinions on one prim: `strong` wins per attribute / relationship / metadata key. */
export function over(strong: PrimSpec, weak: PrimSpec): PrimSpec {
  const vsets = strong.vsets || weak.vsets ? { ...weak.vsets, ...strong.vsets } : undefined;
  return {
    spec: strong.spec === 'over' ? weak.spec : strong.spec, type: strong.type || weak.type,
    attrs: { ...weak.attrs, ...strong.attrs }, rels: { ...weak.rels, ...strong.rels }, meta: { ...weak.meta, ...strong.meta }, vsets,
  };
}

/** Composes layers given strongest first (USD sublayer order). */
export function compose(layers: Stage[]): Stage {
  const out = new Stage();
  for (const s of [...layers].reverse()) {
    for (const [path, spec] of s.prims) {
      const cur = out.prims.get(path);
      out.prims.set(path, cur ? over(spec, cur) : spec);
    }
    out.meta = { ...out.meta, ...s.meta };
  }
  return out;
}

/** Copies the subtree at `src` of `from` to `dst` in `into`, as weaker (reference) or stronger (graft) opinions. */
export function graft(into: Stage, from: Stage, src: string, dst: string, weaker: boolean): void {
  for (const [path, spec] of from.prims) {
    if (path !== src && !path.startsWith(src === '/' ? '/' : src + '/')) continue;
    const target = src === '/' ? joinPath(dst, path.slice(1)) : dst + path.slice(src.length);
    const cur = into.get(target);
    into.put(target, !cur ? spec : weaker ? over(cur, spec) : over(spec, cur));
  }
}

/** The prim a reference/payload targets: explicit path, else defaultPrim, else the first root prim. */
export function defaultPrim(s: Stage, path = ''): string {
  if (path) return cleanPath(path);
  if (s.meta.defaultPrim) return '/' + s.meta.defaultPrim;
  return [...s.prims.keys()].find((k) => parentOf(k) === '/') ?? '/';
}

// ------------------------------------------------------------------------------------- values

/** Number of floats per element of a value type (3 for point3f[], 16 for matrix4d). */
export function tupleSize(type: string): number {
  const t = type.replace('[]', '');
  const m = /^matrix(\d)d$/.exec(t);
  if (m) return +m[1] * +m[1];
  if (/^quat[dfh]$/.test(t)) return 4;
  const v = /^(?:float|double|half|int|color|point|normal|vector|texCoord)(\d)[dfh]?$/.exec(t);
  return v ? +v[1] : 1;
}

/** Attribute value at a time code: time samples (linear for numbers) else the default. */
export function attrAt(a: Attr | undefined, time: number): any {
  if (!a) return undefined;
  const s = a.samples;
  if (!s?.length) return a.value;
  if (time <= s[0][0]) return s[0][1];
  let i = 0;
  while (i + 1 < s.length && s[i + 1][0] <= time) i++;
  if (i + 1 >= s.length) return s[i][1];
  const [t0, v0] = s[i], [t1, v1] = s[i + 1], u = (time - t0) / (t1 - t0);
  if (typeof v0 === 'number' && typeof v1 === 'number') return v0 + (v1 - v0) * u;
  if (Array.isArray(v0) && Array.isArray(v1) && v0.length === v1.length && typeof v0[0] === 'number') return v0.map((x: number, k: number) => x + (v1[k] - x) * u);
  return v0;
}

// ------------------------------------------------------------------------------------- transforms

const DEG = Math.PI / 180;

/** Local matrix from xformOpOrder (ops multiply left to right, so the last op applies first, as in USD). */
export function localMatrix(p: PrimSpec, time: number): Matrix4 {
  const m = new Matrix4();
  for (const raw of (attrAt(p.attrs.xformOpOrder, time) as string[] | undefined) ?? []) {
    const inv = raw.startsWith('!invert!'), name = inv ? raw.slice(8) : raw;
    const v = attrAt(p.attrs[name], time);
    if (v === undefined || v === null) continue;
    const op = name.split(':')[1] ?? '', o = new Matrix4();
    if (op === 'translate') o.makeTranslation(v[0], v[1], v[2]);
    else if (op === 'scale') o.makeScale(v[0], v[1], v[2]);
    else if (op === 'rotateXYZ') o.makeRotationFromEuler(new Euler(v[0] * DEG, v[1] * DEG, v[2] * DEG, 'ZYX'));
    else if (op === 'rotateX') o.makeRotationX(v * DEG);
    else if (op === 'rotateY') o.makeRotationY(v * DEG);
    else if (op === 'rotateZ') o.makeRotationZ(v * DEG);
    else if (op === 'orient') o.makeRotationFromQuaternion(new Quaternion(v[1], v[2], v[3], v[0]));
    else if (op === 'transform') o.fromArray(v);
    // shortcut: other rotation orders and !resetXformStack! are ignored, add them when files need them
    m.multiply(inv ? o.invert() : o);
  }
  return m;
}

export function worldMatrix(s: Stage, path: string, time: number): Matrix4 {
  const m = new Matrix4();
  for (let p = path; p !== '/'; p = parentOf(p)) {
    const spec = s.get(p);
    if (spec) m.premultiply(localMatrix(spec, time));
  }
  return m;
}

/** Adds a matrix op `xformOp:transform:<suffix>` applied after the prim's existing ops (i.e. in parent space). */
export function addTransform(s: Stage, path: string, suffix: string, m: Matrix4): void {
  const name = suffix ? `xformOp:transform:${suffix}` : 'xformOp:transform';
  const p = s.edit(path), order: string[] = (p.attrs.xformOpOrder?.value as string[]) ?? [];
  p.attrs[name] = { type: 'matrix4d', value: m.toArray() };
  p.attrs.xformOpOrder = { type: 'token[]', value: [name, ...order.filter((o) => o !== name)], uniform: true };
}

/** Translate / rotateXYZ / scale ops (USD's common transform stack). */
export function setTRS(s: Stage, path: string, t: number[], r: number[], sc: number[] = [1, 1, 1]): void {
  s.set(path, 'xformOp:translate', 'double3', [...t]);
  s.set(path, 'xformOp:rotateXYZ', 'float3', [...r]);
  s.set(path, 'xformOp:scale', 'float3', [...sc]);
  s.set(path, 'xformOpOrder', 'token[]', ['xformOp:translate', 'xformOp:rotateXYZ', 'xformOp:scale'], { uniform: true });
}

// ------------------------------------------------------------------------------------- patterns

const globRe = (g: string) =>
  new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*\*|\*|\?/g, (m) => (m === '**' ? '.*' : m === '*' ? '[^/]*' : '[^/]')) + '$');

/** Members of a collection authored as collection:<name>:includes / excludes on `owner`. */
export function collectionMembers(s: Stage, owner: string, name: string): string[] {
  const p = s.get(owner);
  if (!p) return [];
  const inc = p.rels[`collection:${name}:includes`] ?? [], exc = new Set(p.rels[`collection:${name}:excludes`] ?? []);
  const deep = (attrAt(p.attrs[`collection:${name}:expansionRule`], 0) ?? 'expandPrims') !== 'explicitOnly';
  return [...s.prims.keys()].filter((k) => !exc.has(k) && inc.some((i) => k === i || (deep && k.startsWith(i + '/'))));
}

/**
 * Houdini-style prim pattern: space-separated globs (`/geo/*`, `/geo/**`, `?`), `%type:Mesh`, `%kind:component`,
 * `/collections.collection:name`; a leading `^` or `!` removes matches. Result is in stage order.
 */
export function matchPrims(s: Stage, pattern: string): string[] {
  const f = s.flat(), all = [...f.prims.keys()], out = new Set<string>();
  for (let tok of pattern.trim().split(/\s+/).filter(Boolean)) {
    const neg = tok[0] === '^' || tok[0] === '!';
    if (neg) tok = tok.slice(1);
    let hits: string[];
    const col = /^(.*)\.collection:(\w+)$/.exec(tok), kv = /^%(type|kind):(\w+)$/.exec(tok);
    if (col) hits = collectionMembers(f, col[1], col[2]);
    else if (kv) hits = all.filter((k) => (kv[1] === 'type' ? f.get(k)!.type : f.get(k)!.meta.kind) === kv[2]);
    else {
      const re = globRe(tok);
      hits = all.filter((k) => re.test(k));
    }
    for (const h of hits) neg ? out.delete(h) : out.add(h);
  }
  return all.filter((k) => out.has(k));
}
