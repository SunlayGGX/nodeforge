// USDA text: writer (Stage → .usda) and a parser for a practical subset (def/over/class, typed attributes and
// arrays, timeSamples, connections, relationships, metadata, variantSets). References are kept as metadata.
import { Stage, tupleSize, type Attr, type PrimSpec, type VariantSet } from './stage.ts';

/** Metadata value written verbatim (asset paths and prim paths in metadata, e.g. references). */
export type Raw = { raw: string };
const isRaw = (v: any): v is Raw => !!v && typeof v === 'object' && typeof v.raw === 'string';
/** Metadata keys USD writes as list-ops. */
const LISTOPS = new Set(['apiSchemas', 'references', 'payload', 'inherits', 'specializes', 'variantSets']);

// ===================================================================================== writer

const num = (x: number) => (Number.isFinite(x) ? String(x) : x > 0 ? 'inf' : x < 0 ? '-inf' : 'nan');
const str = (s: string) => JSON.stringify(s);

function scalar(type: string, v: any): string {
  if (v === null || v === undefined) return 'None';
  const t = type.replace('[]', '');
  if (t === 'asset') return `@${v}@`;
  if (t === 'string' || t === 'token') return str(String(v));
  if (t === 'bool') return v ? '1' : '0';
  return num(+v);
}

function value(type: string, v: any): string {
  if (v === null || v === undefined) return 'None';
  const n = tupleSize(type), arr = type.endsWith('[]');
  const tuple = (a: number[], o: number) => {
    if (/^matrix/.test(type)) {
      const r = Math.sqrt(n);
      return '( ' + Array.from({ length: r }, (_, i) => '(' + a.slice(o + i * r, o + i * r + r).map(num).join(', ') + ')').join(', ') + ' )';
    }
    return '(' + a.slice(o, o + n).map(num).join(', ') + ')';
  };
  if (!arr) return n > 1 ? tuple(v, 0) : scalar(type, v);
  if (n > 1) return '[' + Array.from({ length: v.length / n }, (_, i) => tuple(v, i * n)).join(', ') + ']';
  return '[' + v.map((x: any) => scalar(type, x)).join(', ') + ']';
}

function metaValue(v: any, ind: string): string {
  if (isRaw(v)) return v.raw;
  if (Array.isArray(v)) return '[' + v.map((x) => metaValue(x, ind)).join(', ') + ']';
  if (typeof v === 'string') return str(v);
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return num(v);
  if (v && typeof v === 'object') {
    const inner = ind + '    ';
    const lines = Object.entries(v).map(([k, x]) => {
      const t = typeof x === 'string' ? 'string' : typeof x === 'boolean' ? 'bool' : typeof x === 'number' ? 'double' : 'dictionary';
      return `${inner}${t} ${k} = ${metaValue(x, inner)}`;
    });
    return `{\n${lines.join('\n')}\n${ind}}`;
  }
  return 'None';
}

/** `( key = value … )` block, or '' when empty. */
function metaBlock(meta: Record<string, any>, ind: string): string {
  const inner = ind + '    ', lines: string[] = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    if (k === 'doc') lines.push(inner + str(v));
    else lines.push(`${inner}${LISTOPS.has(k) ? 'prepend ' : ''}${k} = ${metaValue(v, inner)}`);
  }
  return lines.length ? ` (\n${lines.join('\n')}\n${ind})` : '';
}

function attrLines(name: string, a: Attr, ind: string): string[] {
  const head = `${ind}${a.custom ? 'custom ' : ''}${a.uniform ? 'uniform ' : ''}${a.type} ${name}`, out: string[] = [];
  const meta = a.meta ? metaBlock(a.meta, ind) : '';
  if (a.value !== undefined || (!a.samples && !a.connect)) out.push(head + (a.value !== undefined ? ' = ' + value(a.type, a.value) : '') + meta);
  if (a.samples) out.push(`${head}.timeSamples = {\n${a.samples.map(([t, v]) => `${ind}    ${num(t)}: ${value(a.type, v)},`).join('\n')}\n${ind}}`);
  if (a.connect) out.push(`${head}.connect = ${a.connect.length === 1 ? `<${a.connect[0]}>` : '[' + a.connect.map((c) => `<${c}>`).join(', ') + ']'}`);
  return out;
}

/** Writes the body (properties, children, variant sets) of the prim at `path` of a path→spec map. */
function body(prims: Map<string, PrimSpec>, kids: Map<string, string[]>, path: string, ind: string, out: string[]): void {
  const p = prims.get(path);
  if (p) {
    for (const [k, a] of Object.entries(p.attrs)) out.push(...attrLines(k, a, ind));
    for (const [k, t] of Object.entries(p.rels)) out.push(`${ind}rel ${k}${t.length ? ' = ' + (t.length === 1 ? `<${t[0]}>` : '[' + t.map((x) => `<${x}>`).join(', ') + ']') : ''}`);
  }
  for (const c of kids.get(path) ?? []) {
    if (out.at(-1) !== `${ind.slice(4)}{`) out.push('');
    prim(prims, kids, c, ind, out);
  }
  for (const [name, vs] of Object.entries(p?.vsets ?? {})) {
    out.push('', `${ind}variantSet ${str(name)} = {`);
    for (const [v, contents] of Object.entries(vs.opts)) {
      const m = new Map(Object.entries(contents)), vk = childMap(m);
      out.push(`${ind}    ${str(v)} {`);
      body(m, vk, '/', ind + '        ', out);
      out.push(`${ind}    }`);
    }
    out.push(`${ind}}`);
  }
}

function prim(prims: Map<string, PrimSpec>, kids: Map<string, string[]>, path: string, ind: string, out: string[]): void {
  const p = prims.get(path)!;
  const meta = { ...p.meta };
  if (p.vsets) {
    meta.variants = Object.fromEntries(Object.entries(p.vsets).map(([k, v]) => [k, v.sel]));
    meta.variantSets = Object.keys(p.vsets);
  }
  out.push(`${ind}${p.spec} ${p.type ? p.type + ' ' : ''}${str(path.slice(path.lastIndexOf('/') + 1))}${metaBlock(meta, ind)}`, `${ind}{`);
  body(prims, kids, path, ind + '    ', out);
  out.push(`${ind}}`);
}

function childMap(prims: Map<string, PrimSpec>): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const k of prims.keys()) {
    if (k === '/') continue;
    const up = k.slice(0, k.lastIndexOf('/')) || '/';
    (m.get(up) ?? m.set(up, []).get(up)!).push(k);
  }
  return m;
}

/** Stage → .usda text (the stage's own opinions; variants stay unflattened). */
export function toUSDA(s: Stage): string {
  const out = ['#usda 1.0', metaBlock(s.meta, '').trimStart()].filter(Boolean);
  const kids = childMap(s.prims);
  for (const c of kids.get('/') ?? []) out.push(''), prim(s.prims, kids, c, '', out);
  return out.join('\n') + '\n';
}

// ===================================================================================== parser

type Tok = { k: 'id' | 'str' | 'num' | 'asset' | 'path' | 'p' | 'eof'; v: string; line: number };

const LEX = /(\s+)|(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(@[^@]*@)|(<[^>]*>)|(-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|(-?[A-Za-z_][\w:.]*)|([()[\]{}=,:;])|(.)/gy;

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let line = 1, m: RegExpExecArray | null;
  LEX.lastIndex = 0;
  while ((m = LEX.exec(src))) {
    const v = m[0];
    if (m[9]) throw new Error(`USDA line ${line}: unexpected "${v}"`);
    if (!m[1] && !m[2]) out.push({ k: m[3] ? 'str' : m[4] ? 'asset' : m[5] ? 'path' : m[6] ? 'num' : m[7] ? 'id' : 'p', v, line });
    for (let i = v.indexOf('\n'); i >= 0; i = v.indexOf('\n', i + 1)) line++;
  }
  out.push({ k: 'eof', v: '', line });
  return out;
}

const unquote = (s: string) => {
  if (s.startsWith('"""') || s.startsWith("'''")) return s.slice(3, -3);
  if (s[0] === "'") s = '"' + s.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"') + '"';
  return JSON.parse(s) as string;
};
const PRIM_SPECS = new Set(['def', 'over', 'class']);
const QUALIFIERS = new Set(['custom', 'uniform', 'varying', 'config']);
const LISTOP_WORDS = new Set(['prepend', 'append', 'add', 'delete', 'reorder']);

class Parser {
  toks: Tok[];
  i = 0;
  constructor(src: string) {
    this.toks = lex(src);
  }
  peek(o = 0): Tok {
    return this.toks[Math.min(this.i + o, this.toks.length - 1)];
  }
  next(): Tok {
    return this.toks[Math.min(this.i++, this.toks.length - 1)];
  }
  fail(msg: string, t = this.peek()): never {
    throw new Error(`USDA line ${t.line}: ${msg}${t.k === 'eof' ? ' (end of file)' : ` near "${t.v.slice(0, 30)}"`}`);
  }
  is(v: string): boolean {
    const t = this.peek();
    return t.k === 'p' && t.v === v;
  }
  eat(v: string): boolean {
    return this.is(v) ? (this.i++, true) : false;
  }
  expect(v: string): void {
    if (!this.eat(v)) this.fail(`expected "${v}"`);
  }
  word(): string {
    const t = this.next();
    if (t.k !== 'id') this.fail('expected a name', t);
    return t.v;
  }
  string(): string {
    const t = this.next();
    if (t.k !== 'str') this.fail('expected a string', t);
    return unquote(t.v);
  }

  /** Raw value: numbers, strings, tuples/lists (nested arrays), dictionaries. `meta` keeps @asset@ and </path> verbatim. */
  raw(meta: boolean): any {
    const t = this.next();
    if (t.k === 'num') return Number(t.v);
    if (t.k === 'str') return unquote(t.v);
    if (t.k === 'asset' || t.k === 'path') {
      if (!meta) return t.v.slice(1, -1);
      let r = t.v;
      if (t.k === 'asset' && this.peek().k === 'path') r += this.next().v; // reference: @file@</prim>
      return { raw: r } as Raw;
    }
    if (t.k === 'id') {
      if (t.v === 'true' || t.v === 'false') return t.v === 'true';
      if (t.v === 'None') return null;
      if (t.v === 'inf' || t.v === '-inf' || t.v === 'nan') return t.v === 'nan' ? NaN : t.v === 'inf' ? Infinity : -Infinity;
      return t.v; // bare token (e.g. kind = component in hand-written files)
    }
    if (t.k === 'p' && (t.v === '(' || t.v === '[')) {
      const close = t.v === '(' ? ')' : ']', out: any[] = [];
      while (!this.eat(close)) {
        out.push(this.raw(meta));
        if (!this.eat(',') && !this.is(close)) this.fail(`expected "," or "${close}"`);
      }
      return out;
    }
    if (t.k === 'p' && t.v === '{') return this.dict();
    this.fail('expected a value', t);
  }

  dict(): Record<string, any> {
    const out: Record<string, any> = {};
    while (!this.eat('}')) {
      this.word(); // value type (ignored: JS values carry their own)
      if (this.eat('[')) this.expect(']');
      const key = this.peek().k === 'str' ? this.string() : this.word();
      this.expect('=');
      out[key] = this.raw(true);
      this.eat(';');
    }
    return out;
  }

  meta(): Record<string, any> {
    this.expect('(');
    const out: Record<string, any> = {};
    while (!this.eat(')')) {
      if (this.peek().k === 'str') {
        out.doc = this.string();
        continue;
      }
      if (LISTOP_WORDS.has(this.peek().v)) this.next();
      const key = this.word();
      this.expect('=');
      out[key] = this.raw(true);
      this.eat(';');
    }
    return out;
  }

  value(type: string): any {
    const v = this.raw(false);
    if (v === null) return null;
    const bool = (x: any) => (typeof x === 'number' ? x !== 0 : !!x);
    if (type.startsWith('bool')) return Array.isArray(v) ? v.map(bool) : bool(v);
    if (tupleSize(type) > 1 && Array.isArray(v)) return v.flat(2);
    return v;
  }

  targets(): string[] {
    const t = this.raw(false);
    return t === null ? [] : Array.isArray(t) ? t : [t];
  }

  property(p: PrimSpec): void {
    const q = new Set<string>();
    while (QUALIFIERS.has(this.peek().v) || LISTOP_WORDS.has(this.peek().v)) q.add(this.next().v);
    if (this.peek().v === 'rel') {
      this.next();
      const name = this.word();
      p.rels[name] = this.eat('=') ? this.targets() : [];
      if (this.is('(')) this.meta();
      return;
    }
    let type = this.word();
    if (this.eat('[')) this.expect(']'), (type += '[]');
    let name = this.word(), field = '';
    const m = /\.(timeSamples|connect)$/.exec(name);
    if (m) (field = m[1]), (name = name.slice(0, -m[0].length));
    const a: Attr = (p.attrs[name] = { ...p.attrs[name], type });
    if (q.has('custom')) a.custom = true;
    if (q.has('uniform')) a.uniform = true;
    if (this.eat('=')) {
      if (field === 'timeSamples') {
        this.expect('{');
        a.samples = [];
        while (!this.eat('}')) {
          const t = this.next();
          if (t.k !== 'num') this.fail('expected a time code', t);
          this.expect(':');
          a.samples.push([Number(t.v), this.value(type)]);
          this.eat(',');
        }
      } else if (field === 'connect') a.connect = this.targets();
      else a.value = this.value(type);
    }
    if (this.is('(')) a.meta = this.meta();
  }

  variantSet(p: PrimSpec): void {
    this.next();
    const name = this.string();
    this.expect('=');
    this.expect('{');
    const vs: VariantSet = (p.vsets ??= {})[name] ?? { sel: '', opts: {} };
    p.vsets[name] = vs;
    while (!this.eat('}')) {
      const v = this.string();
      if (this.is('(')) this.meta();
      this.expect('{');
      const self: PrimSpec = { spec: 'over', type: '', attrs: {}, rels: {}, meta: {} };
      const m = new Map<string, PrimSpec>([['/', self]]);
      this.body(m, '/', self);
      vs.opts[v] = Object.fromEntries(m);
    }
  }

  /** Prim body up to and including the closing brace. */
  body(map: Map<string, PrimSpec>, path: string, p: PrimSpec): void {
    while (!this.eat('}')) {
      const t = this.peek();
      if (t.k === 'eof') this.fail('missing "}"');
      if (t.k === 'id' && PRIM_SPECS.has(t.v)) this.prim(map, path);
      else if (t.v === 'variantSet') this.variantSet(p);
      else this.property(p);
      this.eat(';');
    }
  }

  prim(map: Map<string, PrimSpec>, parent: string): void {
    const spec = this.word() as PrimSpec['spec'];
    const type = this.peek().k === 'id' ? this.word() : '';
    const name = this.string();
    const meta = this.is('(') ? this.meta() : {};
    const p: PrimSpec = { spec, type, attrs: {}, rels: {}, meta };
    const sel = meta.variants as Record<string, string> | undefined;
    if (sel) p.vsets = Object.fromEntries(Object.entries(sel).map(([k, v]) => [k, { sel: String(v), opts: {} }]));
    delete meta.variants;
    delete meta.variantSets;
    const path = (parent === '/' ? '' : parent) + '/' + name;
    map.set(path, p);
    this.expect('{');
    this.body(map, path, p);
  }
}

/** Parses .usda text into a Stage. Throws with a line number on syntax errors. */
export function parseUSDA(text: string): Stage {
  if (!/^#usda\s/.test(text.trimStart())) throw new Error('Not a USDA file (missing "#usda 1.0" header)');
  const ps = new Parser(text), s = new Stage();
  if (ps.is('(')) s.meta = ps.meta();
  while (ps.peek().k !== 'eof') {
    if (!PRIM_SPECS.has(ps.peek().v)) ps.fail('expected def, over or class');
    ps.prim(s.prims, '/');
  }
  return s;
}
