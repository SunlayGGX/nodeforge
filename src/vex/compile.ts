// VEX type checker + code generator. Emits one JS function per (code, attribute layout) that runs the
// snippet for every element in a tight loop. Vectors/matrices are number[] owned by their variable:
// assignment copies in place, so values never alias (and by-reference function params work).
import { type N, VexError, TYPES } from './parse.ts';
import { DIM, SIGS, type Sig } from './lib.ts';

/** One @binding. `slot` indexes the data arrays passed at run time; `special` is a read-only JS expression. */
export type Bind = { name: string; t: string; m: number; ix: string; store: 'num' | 'int' | 'bool' | 'str' | 'arr' | 'ro'; slot: number; special?: string };
export type Compiled = { fn: Function; written: Set<string> };
type E = { js: string; t: string; simple?: boolean; fresh?: boolean; cond?: string; flex?: 'lit' | 'w' };
type LV = { pre: string[]; ref: string; t: string; swz?: number[] };
type Fn = { name: string; ret: string; params: { t: string; ref: boolean }[]; variadic: false; js: string; node: N };

const isNum = (t: string) => t === 'int' || t === 'float';
const isVec = (t: string) => t === 'vector2' || t === 'vector' || t === 'vector4';
const isMat = (t: string) => t === 'matrix2' || t === 'matrix3' || t === 'matrix';
const isAgg = (t: string) => isVec(t) || isMat(t);
const isArr = (t: string) => t.endsWith('[]');
const elem = (t: string) => t.slice(0, -2);
const VEC_OF: Record<number, string> = { 2: 'vector2', 3: 'vector', 4: 'vector4' };
const zcode = (t: string) => (t === 'string' ? 0 : isArr(t) ? -1 : DIM[t] ?? 1);
const zeroJs = (t: string) => (t === 'string' ? '""' : isArr(t) ? '[]' : isAgg(t) ? `[${new Array(DIM[t]).fill(0)}]` : '0');
const range = (n: number) => Array.from({ length: n }, (_, k) => k);
const SWZ: Record<string, number> = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3 };
const CONSTS: Record<string, number> = {
  M_PI: Math.PI, M_PI_2: Math.PI / 2, M_PI_4: Math.PI / 4, M_TWO_PI: Math.PI * 2, M_E: Math.E, M_SQRT2: Math.SQRT2, M_LN2: Math.LN2, M_LN10: Math.LN10, M_TOLERANCE: 1e-4,
  XFORM_SRT: 0, XFORM_STR: 1, XFORM_RST: 2, XFORM_RTS: 3, XFORM_TSR: 4, XFORM_TRS: 5, XFORM_XYZ: 0, XFORM_XZY: 1, XFORM_YXZ: 2, XFORM_YZX: 3, XFORM_ZXY: 4, XFORM_ZYX: 5,
};
const CMP: Record<string, string> = { '==': '===', '!=': '!==', '<': '<', '>': '>', '<=': '<=', '>=': '>=' };
const wrap = (pre: string[], x: string) => (pre.length ? `(${pre.join(', ')}, ${x})` : `(${x})`);

export function compile(prog: N[], binds: Map<string, Bind>, mode: 'stmt' | 'expr'): Compiled {
  const written = new Set<string>(), usedBinds = new Set<Bind>(), usedLib = new Set<string>();
  const fns = new Map<string, Fn[]>();
  let uid = 0, temps: string[] = [], scopes: Map<string, { js: string; t: string }>[] = [new Map()], fnRet: string | null = null, loops = 0;
  const err = (msg: string, at: { l: number; c: number }): never => { throw new VexError(msg, at); };
  const tmp = () => { const t = `$t${uid++}`; temps.push(t); return t; };
  const simp = (e: E): [string, string] => { if (e.simple) return ['', e.js]; const t = tmp(); return [`${t} = ${e.js}, `, t]; };
  const lookup = (name: string) => { for (let i = scopes.length - 1; i >= 0; i--) { const v = scopes[i].get(name); if (v) return v; } };
  const declare = (name: string, t: string, at: N) => {
    if (!TYPES.has(isArr(t) ? elem(t) : t) || t === 'void') err(`Unknown type '${t}'`, at);
    if (scopes[scopes.length - 1].has(name)) err(`'${name}' is already declared in this scope`, at);
    const js = `v_${name}_${uid++}`;
    scopes[scopes.length - 1].set(name, { js, t });
    return js;
  };
  const condOf = (e: E) => e.cond ?? (isNum(e.t) ? e.js : e.t === 'string' ? `(${e.js} !== "")` : isArr(e.t) ? `(${e.js}.length > 0)` : `$.vtrue(${e.js})`);
  const bool = (c: string): E => ({ js: `(${c} ? 1 : 0)`, t: 'int', cond: c });

  // ------------------------------------------------------------------------------------------ conversion
  function conv(e: E, to: string, at: N, explicit = false): E {
    const from = e.t;
    if (from === to) return e;
    if (to === 'float' && from === 'int') return { ...e, t: to };
    if (to === 'int' && from === 'float') return { js: `Math.trunc(${e.js})`, t: to };
    if (isAgg(to) && isNum(from)) {
      const [p, s] = simp(e), n = DIM[to], k = Math.sqrt(n);
      return { js: `(${p}[${range(n).map((i) => (isMat(to) ? (i % (k + 1) === 0 ? s : '0') : s))}])`, t: to, fresh: true };
    }
    if (isVec(to) && isVec(from)) { const [p, s] = simp(e); return { js: `(${p}[${range(DIM[to]).map((k) => (k < DIM[from] ? `${s}[${k}]` : '0'))}])`, t: to, fresh: true }; }
    if (isMat(to) && isMat(from)) {
      const [p, s] = simp(e), a = Math.sqrt(DIM[from]), b = Math.sqrt(DIM[to]);
      return { js: `(${p}[${range(b * b).map((i) => { const r = Math.floor(i / b), c = i % b; return r < a && c < a ? `${s}[${r * a + c}]` : r === c ? '1' : '0'; })}])`, t: to, fresh: true };
    }
    if (isArr(to) && isArr(from) && isNum(elem(to)) && isNum(elem(from))) return elem(to) === 'int' ? { js: `${e.js}.map(Math.trunc)`, t: to, fresh: true } : { ...e, t: to };
    if (explicit && to === 'string' && isNum(from)) return { js: `String(${e.js})`, t: to };
    if (explicit && isNum(to) && from === 'string') return { js: `(+${e.js} || 0)`, t: to };
    return err(`Cannot convert ${from} to ${to}`, at);
  }
  /** Cost of implicitly converting type `a` to `b` (Infinity = not allowed). */
  function cost(a: E, b: string): number {
    if (a.t === b) return 0;
    if (a.flex && (isAgg(b) || isArr(b)) && (isAgg(a.t) || isArr(a.t))) return 1;
    if (a.flex === 'w') return 2;
    if (a.t === 'int' && b === 'float') return 1;
    if (a.t === 'float' && b === 'int') return 3;
    if (isNum(a.t) && isAgg(b)) return 2;
    if ((isVec(a.t) && isVec(b)) || (isMat(a.t) && isMat(b))) return 6;
    if (isArr(a.t) && isArr(b) && isNum(elem(a.t)) && isNum(elem(b))) return 2;
    return Infinity;
  }

  // ------------------------------------------------------------------------------------------ expressions
  function ex(x: N, want?: string): E {
    switch (x.k) {
      case 'num': return { js: x.v < 0 ? `(${x.v})` : String(x.v), t: x.int ? 'int' : 'float', simple: true };
      case 'str': return { js: JSON.stringify(x.v), t: 'string', simple: true };
      case 'id': {
        const v = lookup(x.name);
        if (v) return { js: v.js, t: v.t, simple: true };
        if (x.name in CONSTS) return { js: String(CONSTS[x.name]), t: Number.isInteger(CONSTS[x.name]) && x.name.startsWith('XFORM') ? 'int' : 'float', simple: true };
        return err(`Undefined variable '${x.name}'`, x);
      }
      case 'at': {
        const b = bind(x);
        return { js: b.special ?? `a${b.slot}`, t: b.t, simple: true };
      }
      case 'vec': return literal(x, want);
      case 'call': return call(x, want);
      case 'mem': {
        const o = ex(x.obj), ks = swizzle(o.t, x.name, x);
        const [p, s] = simp(o);
        if (ks.length === 1) return { js: p ? `(${p}${s}[${ks[0]}])` : `${s}[${ks[0]}]`, t: 'float', simple: !p };
        return { js: `(${p}[${ks.map((k) => `${s}[${k}]`)}])`, t: VEC_OF[ks.length], fresh: true };
      }
      case 'idx': {
        const o = ex(x.obj), i = conv(ex(x.index), 'int', x.index);
        if (isVec(o.t)) return { js: `${o.simple ? o.js : `(${o.js})`}[${i.js}]`, t: 'float' };
        if (isArr(o.t)) return { js: `$.ag(${o.js}, ${i.js}, ${zcode(elem(o.t))})`, t: elem(o.t) };
        if (o.t === 'string') return { js: `$.sg(${o.js}, ${i.js})`, t: 'string' };
        return err(`Can't index a ${o.t}${isMat(o.t) ? ' (use getcomp or .xy-style components)' : ''}`, x);
      }
      case 'un': {
        const a = ex(x.a, want);
        if (x.op === '!') return bool(`!${condOf(a)}`);
        if (x.op === '+') return a;
        if (x.op === '~') return { js: `(~${conv(a, 'int', x).js})`, t: 'int' };
        if (isNum(a.t)) return { js: `(-${a.js})`, t: a.t };
        if (isAgg(a.t)) { const [p, s] = simp(a); return { js: `(${p}[${range(DIM[a.t]).map((k) => `-${s}[${k}]`)}])`, t: a.t, fresh: true }; }
        return err(`Can't negate a ${a.t}`, x);
      }
      case 'inc': {
        const L = lval(x.a);
        if (!isNum(L.t)) err(`${x.op} needs an int or float`, x);
        return { js: wrap(L.pre, x.prefix ? `${x.op}${L.ref}` : `${L.ref}${x.op}`), t: L.t };
      }
      case 'bin': return binary(x, want);
      case 'tern': {
        const c = ex(x.cond);
        let a = ex(x.a, want), b = ex(x.b, want);
        const t = a.t === b.t ? a.t : isNum(a.t) && isNum(b.t) ? 'float' : isAgg(a.t) && isNum(b.t) ? a.t : isAgg(b.t) && isNum(a.t) ? b.t : err(`Ternary branches have different types (${a.t}, ${b.t})`, x);
        a = conv(a, t, x.a);
        b = conv(b, t, x.b);
        return { js: `(${condOf(c)} ? ${a.js} : ${b.js})`, t };
      }
      case 'asg': {
        const L = lval(x.a);
        if (x.op === '=') return store(L, ex(x.b, L.t), x);
        if (L.swz) err('Compound assignment to a multi-component swizzle is not supported', x);
        return store(L, arith(x.op.slice(0, -1), { js: L.ref, t: L.t, simple: true }, ex(x.b, L.t), x), x);
      }
      case 'seq': { const items = x.items.map((i: N) => ex(i)); return { js: `(${items.map((i: E) => i.js).join(', ')})`, t: items.at(-1).t }; }
    }
    return err(`Unexpected ${x.k}`, x);
  }

  function bind(x: N): Bind {
    const b = binds.get(x.name);
    if (!b) return err(`Unknown binding @${x.name}`, x);
    if (fnRet !== null && !b.special) err(`@${x.name} can't be used inside a function; pass it as an argument`, x);
    usedBinds.add(b);
    return b;
  }

  function swizzle(t: string, name: string, at: N): number[] {
    if (isMat(t) && name.length === 2) {
      const n = Math.sqrt(DIM[t]), [r, c] = [...name].map((ch) => SWZ[ch]);
      if (r < n && c < n) return [r * n + c];
    }
    const ks = [...name].map((ch) => SWZ[ch]);
    if (!isVec(t) || ks.some((k) => k === undefined || k >= DIM[t]) || ks.length > 4) return err(`No component '.${name}' on ${t}`, at);
    return ks;
  }

  function literal(x: N, want?: string): E {
    let items: N[] = x.items;
    if (want && isMat(want)) items = items.flatMap((i) => (i.k === 'vec' ? i.items : [i]));
    if (want && isAgg(want)) {
      if (items.length !== DIM[want]) err(`Expected ${DIM[want]} values for ${want}, got ${items.length}`, x);
      const es = items.map((i) => conv(ex(i, 'float'), 'float', i));
      return { js: `[${es.map((e) => e.js)}]`, t: want, fresh: true, flex: 'lit' };
    }
    if (want && isArr(want)) {
      const et = elem(want), es = items.map((i) => conv(ex(i, et), et, i));
      return { js: `[${es.map((e) => (isAgg(et) && !e.fresh ? `$.copy(${e.js})` : e.js))}]`, t: want, fresh: true, flex: 'lit' };
    }
    const es = items.map((i) => ex(i));
    if (es.length >= 2 && es.length <= 4 && es.every((e) => isNum(e.t))) return { js: `[${es.map((e) => e.js)}]`, t: VEC_OF[es.length], fresh: true, flex: 'lit' };
    const et = es.length ? (es.every((e) => isNum(e.t)) ? 'float' : es[0].t) : 'float';
    if (isArr(et)) err('Arrays of arrays are not supported', x);
    return { ...literal(x, et + '[]'), flex: 'lit' };
  }

  function arith(op: string, A: E, B: E, at: N): E {
    if (op === '+' && (A.t === 'string' || B.t === 'string')) {
      if ((A.t === 'string' || isNum(A.t)) && (B.t === 'string' || isNum(B.t))) return { js: `(${A.js} + ${B.js})`, t: 'string' };
    }
    if (isNum(A.t) && isNum(B.t)) {
      const t = A.t === 'int' && B.t === 'int' ? 'int' : 'float';
      if (t === 'int' && op === '/') return { js: `$.idiv(${A.js}, ${B.js})`, t };
      if (t === 'int' && op === '%') return { js: `$.imod(${A.js}, ${B.js})`, t };
      if (['&', '|', '^', '<<', '>>'].includes(op)) return { js: `(${conv(A, 'int', at).js} ${op} ${conv(B, 'int', at).js})`, t: 'int' };
      return { js: `(${A.js} ${op} ${B.js})`, t };
    }
    if (!['+', '-', '*', '/', '%'].includes(op) || !(isNum(A.t) || isAgg(A.t)) || !(isNum(B.t) || isAgg(B.t))) return err(`Operator ${op} can't be used on ${A.t} and ${B.t}`, at);
    if (op === '*' && isMat(A.t) && isMat(B.t)) return { js: `$.mmul(${A.js}, ${conv(B, A.t, at).js})`, t: A.t, fresh: true };
    if (op === '*' && isVec(A.t) && isMat(B.t)) {
      const n = Math.sqrt(DIM[B.t]);
      if (DIM[A.t] !== n && !(A.t === 'vector' && n === 4)) err(`Can't multiply ${A.t} by ${B.t}`, at);
      return { js: `$.vmul(${A.js}, ${B.js})`, t: A.t, fresh: true };
    }
    if (op === '*' && isMat(A.t) && isVec(B.t)) return { js: `$.mvmul(${A.js}, ${B.js})`, t: B.t, fresh: true };
    if ((isMat(A.t) && isVec(B.t)) || (isVec(A.t) && isMat(B.t)) || (op === '/' && isMat(B.t))) return err(`Operator ${op} can't be used on ${A.t} and ${B.t}`, at);
    const R = isAgg(A.t) ? A.t : B.t;
    if (isAgg(A.t) && A.t !== R) A = conv(A, R, at);
    if (isAgg(B.t) && B.t !== R) B = conv(B, R, at);
    const [pa, a] = simp(A), [pb, b] = simp(B);
    const ai = (k: number) => (isNum(A.t) ? a : `${a}[${k}]`), bi = (k: number) => (isNum(B.t) ? b : `${b}[${k}]`);
    return { js: `(${pa}${pb}[${range(DIM[R]).map((k) => `${ai(k)} ${op} ${bi(k)}`)}])`, t: R, fresh: true };
  }

  function binary(x: N, want?: string): E {
    const op: string = x.op;
    if (op === '&&' || op === '||') return bool(`(${condOf(ex(x.a))} ${op} ${condOf(ex(x.b))})`);
    const arithmetic = !(op in CMP);
    let A = ex(x.a, arithmetic ? want : undefined), B = ex(x.b, arithmetic ? want : undefined);
    // re-type a call/literal whose type depends on context (point(), {..}) after the other operand
    const retype = (e: E, node: N, other: E) =>
      e.flex && !other.flex && e.t !== other.t && ((isVec(other.t) && (e.flex === 'w' || isVec(e.t))) || (e.flex === 'w' && isNum(other.t) && !arithmetic)) ? ex(node, other.t) : e;
    A = retype(A, x.a, B);
    B = retype(B, x.b, A);
    if (arithmetic) return arith(op, A, B, x);
    if ((isNum(A.t) && isNum(B.t)) || (A.t === 'string' && B.t === 'string')) return bool(`(${A.js} ${CMP[op]} ${B.js})`);
    if ((op === '==' || op === '!=') && A.t === B.t) return bool(`${op === '!=' ? '!' : ''}$.eq(${A.js}, ${B.js})`);
    return err(`Can't compare ${A.t} ${op} ${B.t}`, x);
  }

  function lval(x: N): LV {
    if (x.k === 'id') {
      const v = lookup(x.name);
      if (!v) return err(x.name in CONSTS ? `Can't assign to constant ${x.name}` : `Undefined variable '${x.name}'`, x);
      return { pre: [], ref: v.js, t: v.t };
    }
    if (x.k === 'at') {
      const b = bind(x);
      if (b.store === 'ro') err(`@${x.name} is read-only`, x);
      written.add(b.name);
      return { pre: [], ref: `a${b.slot}`, t: b.t };
    }
    if (x.k === 'mem') {
      const o = lval(x.obj), ks = swizzle(o.t, x.name, x);
      return ks.length === 1 ? { pre: o.pre, ref: `${o.ref}[${ks[0]}]`, t: 'float' } : { ...o, t: VEC_OF[ks.length], swz: ks };
    }
    if (x.k === 'idx') {
      const o = lval(x.obj), i = conv(ex(x.index), 'int', x.index), pre = [...o.pre];
      let ix = i.js;
      if (isVec(o.t)) {
        if (!i.simple) { ix = tmp(); pre.push(`${ix} = ${i.js}`); }
        return { pre, ref: `${o.ref}[${ix}]`, t: 'float' };
      }
      if (isArr(o.t)) {
        const t = tmp();
        pre.push(`${t} = $.ai(${o.ref}, ${i.js}, ${zcode(elem(o.t))})`);
        return { pre, ref: `${o.ref}[${t}]`, t: elem(o.t) };
      }
      return err(`Can't assign into a ${o.t}`, x);
    }
    return err('This expression is not assignable', x);
  }

  function store(L: LV, R: E, at: N): E {
    if (L.swz) return { js: wrap(L.pre, `$.sws(${L.ref}, [${L.swz}], ${conv(R, L.t, at).js})`), t: L.t };
    const r = conv(R, L.t, at);
    if (isAgg(L.t)) return { js: wrap(L.pre, `$.cp(${L.ref}, ${r.js})`), t: L.t };
    if (isArr(L.t)) return { js: wrap(L.pre, `$.acp(${L.ref}, ${r.js})`), t: L.t };
    return { js: wrap(L.pre, `${L.ref} = ${r.js}`), t: L.t };
  }

  // ------------------------------------------------------------------------------------------ calls
  type Match = { sig: Sig | Fn; cost: number; bound: Record<string, string>; ret: string };
  function match(sig: Sig | Fn, args: E[], want?: string): Match | null {
    const ps = sig.params;
    if (args.length < ps.length || (!sig.variadic && args.length > ps.length)) return null;
    const bound: Record<string, string> = {};
    let c = 0;
    for (const g of ['<f>', '<n>', '<v>', '<m>']) {
      const at = ps.flatMap((p, i) => (p.t === g ? [args[i]] : []));
      if (!at.length) continue;
      const aggs = [...new Set(at.filter((a) => !isNum(a.t)).map((a) => a.t))];
      if (aggs.length > 1 || aggs.some((t) => (g === '<m>' ? !isMat(t) : !isVec(t)))) return null;
      if ((g === '<v>' || g === '<m>') && at.some((a) => isNum(a.t))) return null;
      bound[g] = aggs[0] ?? (g === '<n>' && at.every((a) => a.t === 'int') ? 'int' : 'float');
      c += at.filter((a) => a.t !== bound[g]).length;
    }
    ps.forEach((p, i) => { if (p.t === '<T>[]') { if (!isArr(args[i].t)) c = Infinity; else bound['<T>'] ??= elem(args[i].t); } });
    ps.forEach((p, i) => { if (p.t === '<T>') bound['<T>'] ??= args[i].t; });
    ps.forEach((p, i) => {
      const t = p.t === '<T>' ? bound['<T>'] : p.t === '<T>[]' ? bound['<T>'] + '[]' : p.t;
      if (!t.startsWith('<')) c += p.ref && args[i].t !== t ? Infinity : cost(args[i], t);
    });
    if (c === Infinity) return null;
    const ret = sig.ret === '<w>' ? (want && want !== 'void' ? want : 'float') : sig.ret === '<T>[]' ? bound['<T>'] + '[]' : bound[sig.ret] ?? sig.ret;
    return { sig, cost: c, bound, ret };
  }

  function call(x: N, want?: string): E {
    const name: string = x.name;
    if (TYPES.has(name) && name !== 'void') {
      if (x.args.length !== 1) err(`${name}() cast takes one argument`, x);
      return conv(ex(x.args[0], name), name, x, true);
    }
    if (name === 'set' && !fns.has(name)) return setCall(x, want);
    if (name === 'array' && !fns.has(name)) return literal({ ...x, k: 'vec', items: x.args }, want && isArr(want) ? want : undefined);
    const cands: (Sig | Fn)[] | undefined = fns.get(name) ?? SIGS.get(name);
    if (!cands) return err(`Unknown function ${name}()`, x);
    let args = x.args.map((a: N) => ex(a));
    let best: Match | null = null;
    for (const s of cands) {
      const m = match(s, args, want);
      if (m && (!best || m.cost < best.cost || (m.cost === best.cost && m.ret === want && best.ret !== want))) best = m;
    }
    if (!best) return err(`No version of ${name}() takes (${args.map((a: E) => a.t).join(', ')})`, x);
    const { sig, bound, ret } = best;
    const pt = (i: number) => { const t = sig.params[i]?.t; return t === '<T>' ? bound['<T>'] : t === '<T>[]' ? bound['<T>'] + '[]' : t; };
    // retype context-dependent args (literals, point()) to the chosen parameter types
    args = args.map((a: E, i: number) => { const t = pt(i) && !pt(i).startsWith('<') ? pt(i) : undefined; return a.flex && t && a.t !== t ? ex(x.args[i], t) : a; });
    const pre: string[] = [];
    const js = args.map((a: E, i: number) => {
      const p = sig.params[i], t = pt(i);
      if (p?.ref) {
        const L = lval(x.args[i]);
        pre.push(...L.pre);
        if (isNum(L.t) || L.t === 'string') return `(v) => { ${L.ref} = v; }`;
        return L.ref;
      }
      if (!p || t.startsWith('<')) {
        if (p && (p.t === '<f>' || p.t === '<n>') && isNum(a.t) && !isNum(bound[p.t])) return a.js;
        return p && bound[p.t] ? conv(a, bound[p.t], x.args[i]).js : a.js;
      }
      // user functions take vectors/arrays by reference
      if ('node' in sig && (isAgg(t) || isArr(t)) && a.t === t) { markRoot(x.args[i]); return a.js; }
      return conv(a, t, x.args[i]).js;
    });
    if ('node' in sig) return { js: wrap(pre, `${sig.js}(${js})`), t: ret };
    const s = sig as Sig;
    usedLib.add(s.key);
    const ta = s.ret === '<w>' ? ret : s.params.findIndex((p) => p.t === '<a>') >= 0 ? args[s.params.findIndex((p) => p.t === '<a>')].t : bound['<T>'];
    if (ta) js.push(JSON.stringify(ta));
    const f = `L_${s.key}`, cwT = s.cw ? bound['<f>'] ?? bound['<n>'] : undefined;
    const body = cwT && isVec(cwT) ? (js.length === 1 ? `$.cw1(${f}, ${js[0]})` : `$.cw(${f}, ${DIM[cwT]}, ${js})`) : `${f}(${s.geo ? ['G', ...js] : js})`;
    const ambiguous = s.ret === '<w>' || (SIGS.get(name)?.some((o) => o.ret !== s.ret && o.params.length === s.params.length) ?? false);
    return { js: wrap(pre, body), t: ret, fresh: true, flex: want ? undefined : ambiguous ? 'w' : undefined };
  }
  const markRoot = (x: N) => {
    while (x.k === 'idx' || x.k === 'mem') x = x.obj;
    const b = x.k === 'at' ? binds.get(x.name) : undefined;
    if (b && b.store !== 'ro' && !b.special) written.add(b.name);
  };

  function setCall(x: N, want?: string): E {
    const es = x.args.map((a: N) => ex(a));
    const n = es.reduce((s: number, e: E) => s + (isNum(e.t) ? 1 : isVec(e.t) ? DIM[e.t] : err(`set() can't take a ${e.t}`, x)), 0);
    const t = want && isAgg(want) && DIM[want] === n ? want : VEC_OF[n] ?? ({ 9: 'matrix3', 16: 'matrix' } as Record<number, string>)[n] ?? err(`set() with ${n} values`, x);
    return { js: `[${es.map((e: E) => (isNum(e.t) ? e.js : `...${e.js}`))}]`, t, fresh: true, flex: 'lit' };
  }

  // ------------------------------------------------------------------------------------------ statements
  const block = (body: N[]) => { scopes.push(new Map()); const s = body.map(stmt).join('\n'); scopes.pop(); return s; };
  function decl(x: N): string {
    const parts = x.vars.map((v: N) => {
      let init = zeroJs(v.t);
      if (v.init) {
        const e = conv(ex(v.init, v.t), v.t, v.init);
        init = !e.fresh && (isAgg(v.t) || isArr(v.t)) ? `$.copy(${e.js})` : e.js;
      }
      return `${declare(v.name, v.t, v)} = ${init}`;
    });
    return `let ${parts.join(', ')}`;
  }
  const loop = (body: N) => { loops++; const s = stmt(body); loops--; return s; };
  function stmt(x: N): string {
    switch (x.k) {
      case 'block': return `{\n${block(x.body)}\n}`;
      case 'empty': return ';';
      case 'decl': return decl(x) + ';';
      case 'expr': return ex(x.e, 'void').js + ';';
      case 'if': return `if (${condOf(ex(x.cond))}) ${stmt(x.a)}${x.b ? ` else ${stmt(x.b)}` : ''}`;
      case 'while': return `while (${condOf(ex(x.cond))}) ${loop(x.body)}`;
      case 'do': return `do ${loop(x.body)} while (${condOf(ex(x.cond))});`;
      case 'for': {
        scopes.push(new Map());
        const init = x.init ? (x.init.k === 'decl' ? decl(x.init) : ex(x.init.e).js) : '';
        const s = `for (${init}; ${x.cond ? condOf(ex(x.cond)) : ''}; ${x.step ? ex(x.step).js : ''}) ${loop(x.body)}`;
        scopes.pop();
        return s;
      }
      case 'foreach': {
        const arr = ex(x.arr);
        if (!isArr(arr.t)) err(`foreach needs an array, got ${arr.t}`, x.arr);
        scopes.push(new Map());
        const a = `$a${uid++}`, i = x.idx ? declare(x.idx.name, x.idx.t ?? 'int', x.idx) : `$i${uid++}`;
        if (x.idx && (x.idx.t ?? 'int') !== 'int') err('foreach index must be an int', x.idx);
        const vt = x.v.t ?? elem(arr.t), e = conv({ js: `${a}[${i}]`, t: elem(arr.t), simple: true }, vt, x.v);
        const v = declare(x.v.name, vt, x.v);
        const s = `{ const ${a} = ${arr.js}; for (let ${i} = 0; ${i} < ${a}.length; ${i}++) { let ${v} = ${isAgg(vt) && !e.fresh ? `$.copy(${e.js})` : e.js};\n${loop(x.body)}\n} }`;
        scopes.pop();
        return s;
      }
      case 'break': case 'continue':
        if (!loops) err(`${x.k} outside of a loop`, x);
        return x.k + ';';
      case 'return':
        if (fnRet === null) return x.e ? err("The snippet can't return a value", x) : 'break $body;';
        if (fnRet === 'void') return x.e ? err("A void function can't return a value", x) : 'return;';
        if (!x.e) err(`Missing return value (${fnRet})`, x);
        return `return ${conv(ex(x.e, fnRet), fnRet, x.e).js};`;
      case 'func': return err('Functions can only be defined at the top level', x);
    }
    return err(`Unexpected ${x.k}`, x);
  }

  // user functions: register all signatures first so they can call each other in any order
  const funcs = prog.filter((s) => s.k === 'func');
  for (const f of funcs) {
    if (!TYPES.has(isArr(f.ret) ? elem(f.ret) : f.ret)) err(`Unknown type '${f.ret}'`, f);
    const list = fns.get(f.name) ?? [];
    list.push({ name: f.name, ret: f.ret, params: f.params.map((p: N) => ({ t: p.t, ref: false })), variadic: false, js: `u_${f.name}_${uid++}`, node: f });
    fns.set(f.name, list);
  }
  const fnCode = [...fns.values()].flat().map((f) => {
    const saved = [temps, scopes, fnRet, loops] as const;
    temps = []; scopes = [new Map()]; fnRet = f.ret; loops = 0;
    const ps = f.node.params.map((p: N) => declare(p.name, p.t, p));
    const body = block(f.node.body);
    const s = `function ${f.js}(${ps}) {\n${temps.length ? `let ${temps};\n` : ''}${body}\n${f.ret === 'void' ? '' : `return ${zeroJs(f.ret)};`}\n}`;
    [temps, scopes, fnRet, loops] = saved;
    return s;
  });

  const main = prog.filter((s) => s.k !== 'func');
  // expr mode: the value of the last expression statement is the per-element result
  const last = mode === 'expr' ? main.pop() : undefined;
  if (mode === 'expr' && last?.k !== 'expr') err('Expected an expression', last ?? { l: 1, c: 1 });
  let body = main.map(stmt).join('\n');
  if (last) body += `\nR[$i] = !!${condOf(ex(last.e))};`;

  // per-element loads/stores of the bound attributes
  const loads: string[] = [], stores: string[] = [], decls: string[] = [];
  for (const b of usedBinds) {
    if (b.special) continue;
    const a = `a${b.slot}`, d = `d${b.slot}`, n = DIM[b.t];
    decls.push(`const ${d} = D[${b.slot}];`);
    if (isAgg(b.t)) {
      decls.push(`const ${a} = ${zeroJs(b.t)};`);
      loads.push(...range(n).map((k) => `${a}[${k}] = ${k < b.m ? `${d}[${b.ix} * ${b.m} + ${k}]${b.store === 'ro' ? ' ?? 0' : ''}` : '0'};`));
      if (written.has(b.name)) stores.push(...range(Math.min(n, b.m)).map((k) => `${d}[${b.ix} * ${b.m} + ${k}] = ${a}[${k}];`));
      continue;
    }
    decls.push(`let ${a};`);
    const z = zeroJs(b.t);
    loads.push(`${a} = ${b.m ? (b.store === 'arr' ? `$.copy(${d}[${b.ix}])` : `${d}[${b.ix}]${b.store === 'ro' ? ` ?? ${z}` : ''}`) : z};`);
    if (written.has(b.name) && b.m) stores.push(`${d}[${b.ix}] = ${b.store === 'bool' ? `${a} ? 1 : 0` : b.store === 'int' ? `Math.trunc(${a})` : a};`);
  }
  const hoist = [...usedLib].map((k) => `const L_${k} = L.${k};`).join('\n');
  const src = `"use strict";\n${hoist}\nlet $i = 0${temps.length ? ', ' + temps : ''};\n${fnCode.join('\n')}\n${decls.join('\n')}
for ($i = 0; $i < n; $i++) {\n${loads.join('\n')}\n$body: {\n${body}\n}\n${stores.join('\n')}\n}`;
  try {
    return { fn: new Function('L', '$', 'G', 'D', 'n', 'R', '$F', '$T', '$dt', '$np', '$nr', '$nv', 'V2P', 'V2R', src), written };
  } catch (e) {
    throw new Error(`VEX internal codegen error: ${(e as Error).message}\n${src}`);
  }
}
