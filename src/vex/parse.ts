// VEX lexer + recursive-descent parser. Produces a loose AST (`N`) where every node carries line/col.

export type N = { k: string; l: number; c: number; [x: string]: any };
type Tok = { k: 'num' | 'str' | 'id' | 'op' | 'at' | 'eof'; v: string; l: number; c: number; int?: boolean; pre?: string };

export class VexError extends Error {
  line: number;
  col: number;
  constructor(msg: string, at: { l: number; c: number }) {
    super(`VEX ${at.l}:${at.c}: ${msg}`);
    this.line = at.l;
    this.col = at.c;
  }
}

export const TYPES = new Set(['int', 'float', 'vector2', 'vector', 'vector4', 'matrix2', 'matrix3', 'matrix', 'string', 'void']);
const OPS = ['<<=', '>>=', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>', ...'+-*/%=<>!&|^~?:;,.(){}[]'];
const RE: Record<string, RegExp> = {
  ws: /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/y,
  pp: /#[^\n]*/y,
  at: /(?:([fivpusd234])(\[\])?)?@([A-Za-z_]\w*)/y,
  num: /0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y,
  id: /[A-Za-z_]\w*/y,
  str: /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/y,
};

export function lex(src: string): Tok[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  const pos = (o: number) => { let l = starts.length - 1; while (starts[l] > o) l--; return { l: l + 1, c: o - starts[l] + 1 }; };
  const toks: Tok[] = [];
  const at = (re: RegExp, o: number) => { re.lastIndex = o; return re.exec(src); };
  let o = 0;
  while (o < src.length) {
    let m = at(RE.ws, o);
    if (m) { o += m[0].length; continue; }
    const p = pos(o);
    if (src[o] === '#') {
      m = at(RE.pp, o)!;
      if (!/^#\s*(include|pragma)\b/.test(m[0])) throw new VexError('Preprocessor directives other than #include are not supported', p);
      o += m[0].length;
      continue;
    }
    if ((m = at(RE.at, o))) toks.push({ k: 'at', v: m[3], pre: (m[1] ?? '') + (m[2] ?? ''), ...p });
    else if ((m = at(RE.num, o))) toks.push({ k: 'num', v: m[0], int: !/[.eE]/.test(m[0]) || /^0x/i.test(m[0]), ...p });
    else if ((m = at(RE.id, o))) toks.push({ k: 'id', v: m[0], ...p });
    else if ((m = at(RE.str, o))) toks.push({ k: 'str', v: m[0].slice(1, -1).replace(/\\(.)/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r', 0: '\0' } as Record<string, string>)[c] ?? c), ...p });
    else {
      const op = OPS.find((s) => src.startsWith(s, o));
      if (!op) throw new VexError(`Unexpected character '${src[o]}'`, p);
      toks.push({ k: 'op', v: op, ...p });
      o += op.length;
      continue;
    }
    o += m[0].length;
  }
  toks.push({ k: 'eof', v: '', ...pos(src.length) });
  return toks;
}

const BIN: Record<string, number> = { '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5, '==': 6, '!=': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10 };
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

/** Parses a snippet into a list of top-level statements (function definitions included). */
export function parse(src: string): N[] {
  const t = lex(src);
  let i = 0;
  const peek = (d = 0) => t[Math.min(i + d, t.length - 1)];
  const is = (v: string, d = 0) => { const x = peek(d); return (x.k === 'op' || x.k === 'id') && x.v === v; };
  const node = (k: string, at: { l: number; c: number }, o: object = {}): N => ({ k, l: at.l, c: at.c, ...o });
  const fail = (msg: string, at: Tok = peek()): never => { throw new VexError(at.k === 'eof' ? `${msg} (unexpected end of code)` : `${msg}, found '${at.v}'`, at); };
  const eat = (v: string) => { if (!is(v)) fail(`Expected '${v}'`); return t[i++]; };
  const accept = (v: string) => (is(v) ? (i++, true) : false);
  const ident = () => (peek().k === 'id' ? t[i++].v : fail('Expected a name'));
  const isType = (d = 0) => peek(d).k === 'id' && TYPES.has(peek(d).v);
  const semi = () => { if (!accept(';') && !is('}') && peek().k !== 'eof') fail("Expected ';'"); };

  function type(): string {
    const v = ident();
    if (is('[') && is(']', 1)) { i += 2; return v + '[]'; }
    return v;
  }

  // ---------------------------------------------------------------- expressions
  function primary(): N {
    const x = peek();
    if (x.k === 'num') { i++; return node('num', x, { v: Number(x.v), int: x.int }); }
    if (x.k === 'str') { i++; return node('str', x, { v: x.v }); }
    if (x.k === 'at') { i++; return node('at', x, { name: x.v, pre: x.pre }); }
    if (x.k === 'id') {
      i++;
      if (is('(')) return node('call', x, { name: x.v, args: list(')') });
      return node('id', x, { name: x.v });
    }
    if (accept('(')) { const e = expr(); eat(')'); return e; }
    if (is('{') || is('[')) { i++; return node('vec', x, { items: list(x.v === '{' ? '}' : ']', true) }); }
    return fail('Expected an expression');
  }
  function list(close: string, opened = false): N[] {
    if (!opened) eat('(');
    const out: N[] = [];
    if (!accept(close)) { do out.push(assign()); while (accept(',')); eat(close); }
    return out;
  }
  function postfix(): N {
    let e = primary();
    for (;;) {
      const x = peek();
      if (accept('[')) { e = node('idx', x, { obj: e, index: expr() }); eat(']'); }
      else if (accept('.')) e = node('mem', x, { obj: e, name: ident() });
      else if (is('++') || is('--')) { i++; e = node('inc', x, { op: x.v, a: e, prefix: false }); }
      else return e;
    }
  }
  function unary(): N {
    const x = peek();
    if (x.k === 'op' && ['-', '+', '!', '~'].includes(x.v)) { i++; return node('un', x, { op: x.v, a: unary() }); }
    if (is('++') || is('--')) { i++; return node('inc', x, { op: x.v, a: unary(), prefix: true }); }
    return postfix();
  }
  function binary(min: number): N {
    let a = unary();
    for (;;) {
      const x = peek(), p = x.k === 'op' ? BIN[x.v] : undefined;
      if (p === undefined || p < min) return a;
      i++;
      a = node('bin', x, { op: x.v, a, b: binary(p + 1) });
    }
  }
  function ternary(): N {
    const c = binary(1), x = peek();
    if (!accept('?')) return c;
    const a = assign();
    eat(':');
    return node('tern', x, { cond: c, a, b: assign() });
  }
  function assign(): N {
    const a = ternary(), x = peek();
    if (x.k === 'op' && ASSIGN.has(x.v)) { i++; return node('asg', x, { op: x.v, a, b: assign() }); }
    return a;
  }
  function expr(): N {
    const a = assign(), x = peek();
    if (!is(',')) return a;
    const items = [a];
    while (accept(',')) items.push(assign());
    return node('seq', x, { items });
  }

  // ---------------------------------------------------------------- statements
  function decl(ty: string, at: Tok, end = true): N {
    const vars: N[] = [];
    do {
      const x = peek(), name = ident();
      const arr = is('[') && is(']', 1) ? ((i += 2), true) : false;
      vars.push(node('var', x, { name, t: arr ? ty + '[]' : ty, init: accept('=') ? assign() : undefined }));
    } while (accept(','));
    if (end) semi();
    return node('decl', at, { vars });
  }
  function func(ret: string, at: Tok): N {
    const name = ident();
    eat('(');
    const params: N[] = [];
    let ty = '';
    while (!is(')')) {
      while (is('const') || is('export')) i++;
      if (isType()) ty = type();
      else if (!ty) fail('Expected a parameter type');
      const x = peek(), pname = ident();
      params.push(node('param', x, { name: pname, t: is('[') && is(']', 1) ? ((i += 2), ty + '[]') : ty }));
      if (!accept(';') && !accept(',')) break;
    }
    eat(')');
    if (!is('{')) fail("Expected '{' to start the function body");
    return node('func', at, { ret, name, params, body: stmt().body });
  }
  function stmt(top = false): N {
    const x = peek();
    if (accept('{')) {
      const body: N[] = [];
      while (!accept('}')) { if (peek().k === 'eof') fail("Expected '}'"); body.push(stmt()); }
      return node('block', x, { body });
    }
    if (accept(';')) return node('empty', x);
    if (accept('if')) {
      eat('(');
      const c = expr();
      eat(')');
      const a = stmt();
      return node('if', x, { cond: c, a, b: accept('else') ? stmt() : undefined });
    }
    if (accept('while')) { eat('('); const c = expr(); eat(')'); return node('while', x, { cond: c, body: stmt() }); }
    if (accept('do')) {
      const body = stmt();
      eat('while'); eat('(');
      const c = expr();
      eat(')'); semi();
      return node('do', x, { cond: c, body });
    }
    if (accept('for')) {
      eat('(');
      const init = is(';') ? undefined : isType() && peek(1).k === 'id' ? decl(type(), x, false) : node('expr', x, { e: expr() });
      eat(';');
      const c = is(';') ? undefined : expr();
      eat(';');
      const step = is(')') ? undefined : expr();
      eat(')');
      return node('for', x, { init, cond: c, step, body: stmt() });
    }
    if (accept('foreach')) {
      eat('(');
      const parts: N[] = [];
      for (;;) {
        const y = peek();
        if (isType() && (peek(1).k === 'id' || is('[', 1))) { const ty = type(); parts.push(node('var', peek(), { t: ty, name: ident() })); }
        else if (peek().k === 'id' && is(';', 1)) parts.push(node('var', y, { name: ident() }));
        else break;
        eat(';');
      }
      if (parts.length < 1 || parts.length > 2) fail('foreach expects ([int index;] [type] value; array)');
      const arr = expr();
      eat(')');
      return node('foreach', x, { idx: parts.length === 2 ? parts[0] : undefined, v: parts.at(-1), arr, body: stmt() });
    }
    if (accept('break') || accept('continue')) { semi(); return node(x.v, x); }
    if (accept('return')) {
      const e = is(';') || is('}') ? undefined : expr();
      semi();
      return node('return', x, { e });
    }
    if (is('function')) {
      if (!top) fail('Functions can only be defined at the top level');
      i++;
      return func(type(), x);
    }
    if (accept('const') && !isType()) throw new VexError("Expected a type after 'const' (e.g. const float x = 1;)", peek());
    if (peek().k === 'id' && !isType() && peek(1).k === 'id') throw new VexError(`Unknown type '${peek().v}'`, peek());
    if (isType() && (peek(1).k === 'id' || (is('[', 1) && is(']', 2)))) {
      const ty = type();
      if (peek().k === 'id' && is('(', 1)) {
        if (!top) fail('Functions can only be defined at the top level');
        return func(ty, x);
      }
      if (ty === 'void') fail("Variables can't be void");
      return decl(ty, x);
    }
    const e = expr();
    semi();
    return node('expr', x, { e });
  }

  const out: N[] = [];
  while (peek().k !== 'eof') out.push(stmt(true));
  return out;
}
