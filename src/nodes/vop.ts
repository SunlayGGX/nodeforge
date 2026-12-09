// Node pack: VOPs (visual VEX). The Attribute VOP SOP compiles its child VOP network into one
// straight-line JavaScript loop over points or prims (vectors split into 3 scalars, attribute arrays
// read and written directly), instead of interpreting nodes per element.
import { defineNode, defineSop, evalRamp, P, type Node, type ParmDef, type Ramp } from '../core/scene.ts';
import type { AttribClass, Geometry } from '../core/geometry.ts';
import { curlNoise, noise3, rand } from '../core/expr.ts';
import { groupMask } from '../core/groups.ts';
import { PointIndex } from '../core/spatial.ts';

/** A value in generated code: 1 (float/int) or 3 (vector) JS expressions. */
type Val = string[];
/** Codegen for one VOP type: values per output (or a lazy getter per output index). */
type Code = (ins: (Val | null)[], p: Record<string, any>, g: Gen, node: Node) => Val[] | ((out: number) => Val);
const VOP_CODE: Record<string, Code> = {};

class Gen {
  setup: string[] = [];
  body: string[] = [];
  K: unknown[] = [];
  D: unknown[] = [];
  writes: { name: string; val: Val; int?: boolean }[] = [];
  n = 0;
  time = false;
  geo: Geometry;
  cls: AttribClass;
  owner: Node;
  frame: number;
  fps: number;
  constructor(geo: Geometry, cls: AttribClass, owner: Node, frame: number, fps: number) {
    this.geo = geo;
    this.cls = cls;
    this.owner = owner;
    this.frame = frame;
    this.fps = fps;
  }
  /** Per-element temporary. */
  t(e: string): string {
    const v = 't' + this.n++;
    this.body.push(`const ${v} = ${e};`);
    return v;
  }
  /** Per-cook value, computed once before the loop. */
  s(e: string): string {
    const v = 's' + this.n++;
    this.setup.push(`const ${v} = ${e};`);
    return v;
  }
  /** Constant passed in at run time, so the code (and its compiled Function) doesn't change with values. */
  k(v: unknown): string {
    return this.s(`K[${this.K.push(v) - 1}]`);
  }
  /** Data reference (attribute arrays), passed in at run time. */
  d(v: unknown): string {
    return this.s(`D[${this.D.push(v) - 1}]`);
  }
  kv(v: number | number[]): Val {
    return Array.isArray(v) ? [0, 1, 2].map((k) => this.k(+(v[k] ?? 0))) : [this.k(+v)];
  }
  /** Reads attribute `name` of the current element (`want` = 1 or 3 components), or `def` when missing. */
  attr(name: string, want: number, def: number | number[]): Val {
    if (name === 'P' && this.cls === 'prim') {
      const c: number[] = [];
      for (let i = 0; i < this.geo.prims.length; i++) this.geo.primCentroid(i).toArray(c, i * 3);
      return comps(this.d(c), 3, want);
    }
    const a = this.geo.attribs(this.cls)[name];
    if (!a || a.type === 'string') return this.kv(def);
    return comps(this.d(a.data), a.size, want);
  }
  normals(): Val {
    if (this.geo.attribs(this.cls).N) return this.attr('N', 3, [0, 0, 0]);
    const N: number[] = this.cls === 'point' ? this.geo.computePointNormals() : [];
    if (this.cls === 'prim') for (let i = 0; i < this.geo.prims.length; i++) this.geo.primNormal(i).normalize().toArray(N, i * 3);
    return comps(this.d(N), 3, 3);
  }
}

const comps = (arr: string, size: number, want: number): Val =>
  Array.from({ length: want }, (_, k) => (size === 1 ? `${arr}[i]` : k < size ? `${arr}[i*${size}+${k}]` : '0'));
/** Component k (floats broadcast to vectors). */
const at = (v: Val, k: number) => v[v.length === 1 ? 0 : k] ?? '0';
const vec3 = (v: Val): Val => [at(v, 0), at(v, 1), at(v, 2)];
const z = (v: Val | null): Val => v ?? ['0'];
/** Component-wise op; the result is a vector if any operand is. */
function cw(g: Gen, vs: Val[], f: (...x: string[]) => string): Val {
  const w = vs.some((v) => v.length > 1) ? 3 : 1;
  return Array.from({ length: w }, (_, k) => g.t(f(...vs.map((v) => at(v, k)))));
}
const posOr = (g: Gen, v: Val | null) => v ?? g.attr('P', 3, [0, 0, 0]);
const isVec = (t: string) => t === 'vector' || t === 'color';

function vop(type: string, label: string, category: string, ins: string[], outs: string[], parms: ParmDef[], help: string, code: Code) {
  VOP_CODE[type] = code;
  defineNode({
    context: 'vop', type, label, category, icon: 'vop', inputs: ins.length, inputLabels: ins, outputs: outs.length, outputLabels: outs, parms, help,
    // VOPs are compiled by their Attribute VOP, never cooked on their own
    cook: () => (outs.length > 1 ? [] : null),
  });
}

// ================================================================================ runtime helpers

const fbm = (x: number, y: number, z: number, oct: number, rough: number) => {
  let s = 0, a = 1, f = 1;
  for (let o = 0; o < Math.min(oct, 16); o++, a *= rough, f *= 2) s += a * noise3(x * f, y * f, z * f);
  return s;
};
type Lut = { c: number; d: Float64Array };
type AttrRef = { d: ArrayLike<number>; s: number; n: number } | null;

function runtime(inputs: Geometry[]) {
  const indexes = new Map<number, PointIndex>();
  const ref = (A: AttrRef[], f: number, e: number) => { const a = A[f | 0]; return a && e >= 0 && e < a.n ? a : null; };
  return {
    rand, fbm,
    curl(x: number, y: number, z: number, oct: number, rough: number) {
      const s = [0, 0, 0];
      let a = 1, f = 1;
      for (let o = 0; o < Math.min(oct, 16); o++, a *= rough, f *= 2) {
        const c = curlNoise(x * f, y * f, z * f);
        s[0] += a * c[0], s[1] += a * c[1], s[2] += a * c[2];
      }
      return s;
    },
    // shortcut: ramps are sampled into a 256-entry table (constant/smooth keys are slightly softened); evaluate exactly if that matters
    lut(r: Ramp): Lut {
      const c = r.color ? 3 : 1, d = new Float64Array(256 * c);
      for (let i = 0; i < 256; i++) {
        const v = evalRamp(r, i / 255);
        for (let k = 0; k < c; k++) d[i * c + k] = typeof v === 'number' ? v : v[k] ?? 0;
      }
      return { c, d };
    },
    ramp(L: Lut, t: number, k: number) {
      const u = Math.min(1, Math.max(0, t || 0)) * 255, j = Math.min(254, Math.floor(u)), f = u - j;
      return L.d[j * L.c + k] * (1 - f) + L.d[(j + 1) * L.c + k] * f;
    },
    /** Attribute of every input (unmodified input geometry, as in VEX). */
    attr(name: string, cls: string): AttrRef[] {
      return inputs.map((geo) => {
        if (cls === 'detail') {
          const v = geo.detail[name];
          return typeof v === 'number' ? { d: [v], s: 1, n: 1 } : Array.isArray(v) ? { d: v, s: v.length, n: 1 } : null;
        }
        const a = geo.attribs(cls as AttribClass)[name];
        return a && a.type !== 'string' ? { d: a.data, s: a.size, n: geo.count(cls as AttribClass) } : null;
      });
    },
    ga(A: AttrRef[], f: number, e: number, k: number) {
      const a = ref(A, f, (e |= 0));
      return !a ? 0 : a.s === 1 ? a.d[e] : k < a.s ? a.d[e * a.s + k] : 0;
    },
    has: (A: AttrRef[], f: number, e: number) => (ref(A, f, e | 0) ? 1 : 0),
    near(f: number, x: number, y: number, z: number) {
      const geo = inputs[f | 0];
      if (!geo?.numPoints) return -1;
      let ix = indexes.get(f | 0);
      if (!ix) indexes.set(f | 0, (ix = new PointIndex(geo.P)));
      return ix.nearest(x, y, z);
    },
  };
}

// ================================================================================ Attribute VOP

/** The spare parm a Parameter / Ramp Parameter VOP promotes to its Attribute VOP. */
function promoted(n: Node, p: Record<string, any>): ParmDef | null {
  const t = n.def.type;
  if (t !== 'parameter' && t !== 'rampparm') return null;
  const name = String(p.parmname).trim(), label = p.parmlabel || name, owner = n.parent!.owner;
  if (!/^[A-Za-z_]\w*$/.test(name) || owner.def.parms.some((d) => d.name === name)) throw new Error(`${n.name}: bad parameter name "${name}"`);
  if (t === 'rampparm') return P.ramp(name, label, p.ramptype === 'color');
  if (p.parmtype === 'vector') return P.vec3(name, label, p.vectordef);
  if (p.parmtype === 'color') return P.color(name, label, p.vectordef);
  return p.parmtype === 'int' ? P.int(name, label, Math.round(p.floatdef)) : P.float(name, label, p.floatdef);
}

/** Adds or updates a promoted spare parm; values already set on the owner are kept. */
function promote(owner: Node, d: ParmDef) {
  const i = owner.spare.findIndex((s) => s.name === d.name);
  if (i < 0) owner.spare.push(d);
  else if (JSON.stringify(owner.spare[i]) !== JSON.stringify(d)) owner.spare[i] = d;
}

const FNS = new Map<string, Function>();

defineSop({
  type: 'attribvop', label: 'Attribute VOP', category: 'Attribute', inputs: 4, minInputs: 1, icon: 'vop',
  inputLabels: ['Geometry', 'Input 2', 'Input 3', 'Input 4'],
  parms: [P.menu('class', 'Run Over', ['point', 'prim'], { menuLabels: ['Points', 'Primitives'] }), P.group()],
  childContext: 'vop',
  initChildren(node) {
    const net = node.net!;
    const gl = net.add('geometryvopglobal', { name: 'geometryvopglobal1', x: 0, y: 0 });
    const out = net.add('geometryvopoutput', { name: 'geometryvopoutput1', x: 480, y: 0 });
    net.connect(gl, out, 0, 0);
  },
  help: 'Runs a VOP network over points or primitives. Dive inside to wire VOP nodes between Geometry VOP Global Parameters (inputs) and Geometry VOP Output; Bind Export writes any attribute. Parameter and Ramp Parameter VOPs appear as parameters on this node. The network is compiled to JavaScript once and reused while it does not change.',
  cook(inputs, p, ctx) {
    const owner = ctx.node, scene = ctx.scene, kids = owner.net!.list();
    const kp = new Map(kids.map((n) => [n, scene.evalParms(n, ctx.frame)]));
    for (const [n, q] of kp) { const d = promoted(n, q); if (d) promote(owner, d); }
    const st = owner.state;
    const key = JSON.stringify([p, kids.map((n) => [n.id, n.type, n.inputs, kp.get(n)])]) + inputs.map((g) => g.uid).join() + (st?.time ? '|' + ctx.frame : '');
    if (st?.key === key) {
      owner.timeDep ||= st.time;
      return st.geo;
    }
    for (const n of kids) n.error = undefined;
    const geo = inputs[0].clone(), cls: AttribClass = p.class;
    const g = new Gen(geo, cls, owner, ctx.frame, ctx.fps);

    // depth-first from the outputs: emits each node's code after its inputs' code
    const vals = new Map<Node, ReturnType<Code>>(), lazy = new Map<string, Val>(), visiting = new Set<Node>();
    const get = (n: Node, out: number): Val | null => {
      let r = vals.get(n);
      if (!r) {
        if (visiting.has(n)) throw Object.assign(new Error(`VOP network has a cycle through ${n.name}`), { node: n });
        const code = VOP_CODE[n.def.type];
        if (!code) throw Object.assign(new Error(`${n.def.label} (${n.name}) can't run in an Attribute VOP`), { node: n });
        visiting.add(n);
        const q = kp.get(n)!;
        try {
          // unconnected inputs use the parm of the same name, if any
          const ins = (n.def.inputLabels ?? []).map((L, i) => {
            const c = n.inputConn(i);
            return c ? get(c.node, c.out) : typeof q[L] === 'number' || Array.isArray(q[L]) ? g.kv(q[L]) : null;
          });
          r = code(ins, q, g, n);
        } catch (e) {
          const err = e as Error & { node?: Node };
          (err.node ?? n).error ??= err.message;
          err.node ??= n;
          throw e;
        }
        visiting.delete(n);
        vals.set(n, r);
      }
      if (typeof r !== 'function') return r[out] ?? null;
      const k = n.id + ':' + out;
      let v = lazy.get(k);
      if (!v) lazy.set(k, (v = r(out)));
      return v;
    };
    const roots = kids.filter((n) => n.def.type === 'geometryvopoutput' || n.def.type === 'bindexport');
    if (!roots.length) ctx.warn('No Geometry VOP Output or Bind Export node inside');
    for (const r of roots) get(r, 0);

    // writes go last, after every read of the element
    const post: string[] = [];
    for (const w of g.writes) {
      if (w.name === 'P' && cls === 'prim') continue; // shortcut: prim P is the centroid and read-only, like wrangles
      const size = w.name === 'P' ? 3 : w.val.length;
      const ts = Array.from({ length: size }, (_, k) => g.t(w.int ? `Math.trunc(${at(w.val, k)})` : at(w.val, k)));
      const d = g.d(geo.addAttrib(cls, w.name, size, [], w.int ? 'int' : undefined).data);
      ts.forEach((t, k) => post.push(size === 1 ? `${d}[i] = ${t};` : `${d}[i*${size}+${k}] = ${t};`));
    }
    const src = `${g.setup.join('\n')}\nfor (let i = 0; i < n; i++) {\nif (M !== null && !M[i]) continue;\n${g.body.join('\n')}\n${post.join('\n')}\n}`;
    let fn = FNS.get(src);
    if (!fn) {
      if (FNS.size > 256) FNS.clear();
      FNS.set(src, (fn = new Function('K', 'D', 'R', 'n', 'M', src)));
    }
    const mask = p.group ? groupMask(geo, cls, p.group, ctx.frame, ctx.time) : null;
    fn(g.K, g.D, runtime(inputs), geo.count(cls), mask);
    owner.state = { key, geo, time: g.time, code: src };
    owner.timeDep ||= g.time;
    return geo;
  },
});

// ================================================================================ globals and outputs

const GLOBALS = ['P', 'v', 'force', 'Cd', 'N', 'ptnum', 'numpt', 'Time', 'Frame', 'TimeInc', 'OpInput1', 'OpInput2', 'OpInput3', 'OpInput4'];
const OUTS = ['P', 'v', 'force', 'Cd', 'N'];

vop('geometryvopglobal', 'Geometry VOP Global Parameters', 'Globals', [], GLOBALS, [],
  'Values of the current element: P (centroid for prims), velocity, force, color, normal (computed when missing), element number and count, time, and the input handles for Get Attribute.',
  (_i, _p, g) => (o) => {
    const name = GLOBALS[o];
    if (name === 'N') return g.normals();
    if (name === 'Cd') return g.attr('Cd', 3, [1, 1, 1]);
    if (OUTS.includes(name)) return g.attr(name, 3, [0, 0, 0]);
    if (name === 'ptnum') return ['i'];
    if (name === 'numpt') return ['n'];
    if (name.startsWith('OpInput')) return [String(+name.slice(7) - 1)];
    g.time = true;
    return [g.k(name === 'Time' ? (g.frame - 1) / g.fps : name === 'Frame' ? g.frame : 1 / g.fps)];
  });

vop('geometryvopoutput', 'Geometry VOP Output', 'Globals', OUTS, [], [],
  'Writes the connected values back to the element (creating the attribute if needed). Unconnected inputs leave the attribute unchanged.',
  (ins, _p, g) => {
    ins.forEach((v, k) => v && g.writes.push({ name: OUTS[k], val: vec3(v) }));
    return [];
  });

// ================================================================================ parameters and attributes

const TYPES = ['float', 'int', 'vector', 'color'], TYPE_LABELS = ['Float', 'Integer', 'Vector', 'Color'];
const typed = (menu: string) => [
  P.float('floatdef', 'Default', 0, { hideWhen: (p) => isVec(p[menu]) }),
  P.vec3('vectordef', 'Default', [0, 0, 0], { hideWhen: (p) => !isVec(p[menu]) }),
];
const typedValue = (g: Gen, type: string, v: any): Val => (isVec(type) ? g.kv(v) : g.kv(type === 'int' ? Math.round(+v) : +v));

vop('constant', 'Constant', 'Parameters', [], ['Value'], [P.menu('consttype', 'Constant Type', TYPES, { menuLabels: TYPE_LABELS }), ...typed('consttype')],
  'A constant float, integer or vector.',
  (_i, p, g) => [typedValue(g, p.consttype, isVec(p.consttype) ? p.vectordef : p.floatdef)]);

vop('parameter', 'Parameter', 'Parameters', [], ['value'],
  [P.string('parmname', 'Name', 'parm'), P.string('parmlabel', 'Label', 'Parm'), P.menu('parmtype', 'Type', TYPES, { menuLabels: TYPE_LABELS }), ...typed('parmtype')],
  'Creates a parameter on the Attribute VOP and outputs its value.',
  (_i, p, g, n) => [typedValue(g, p.parmtype, g.owner.scene.parm(g.owner, promoted(n, p)!.name, g.frame))]);

vop('rampparm', 'Ramp Parameter', 'Parameters', ['input'], ['ramp'],
  [P.string('parmname', 'Name', 'ramp'), P.string('parmlabel', 'Label', 'Ramp'), P.menu('ramptype', 'Ramp Type', ['float', 'color'], { menuLabels: ['Float', 'Color'] }), P.float('input', 'Position', 0)],
  'Creates a ramp parameter on the Attribute VOP and looks it up at the input position (0–1).',
  (ins, p, g, n) => {
    const L = g.s(`R.lut(${g.k(g.owner.scene.parm(g.owner, promoted(n, p)!.name, g.frame))})`), t = z(ins[0])[0];
    return [Array.from({ length: p.ramptype === 'color' ? 3 : 1 }, (_, k) => g.t(`R.ramp(${L}, ${t}, ${k})`))];
  });

const BIND_TYPES = ['float', 'int', 'vector'];
vop('bind', 'Bind', 'Geometry', [], ['value'],
  [P.string('attribname', 'Name', 'Cd'), P.menu('attribtype', 'Type', BIND_TYPES, { menuLabels: TYPE_LABELS.slice(0, 3) }), ...typed('attribtype')],
  'Reads an attribute of the current element (the default when it does not exist).',
  (_i, p, g) => [isVec(p.attribtype) ? g.attr(p.attribname, 3, p.vectordef) : g.attr(p.attribname, 1, p.floatdef)]);

vop('bindexport', 'Bind Export', 'Geometry', ['input'], [],
  [P.string('attribname', 'Name', 'Cd'), P.menu('attribtype', 'Type', BIND_TYPES, { menuLabels: TYPE_LABELS.slice(0, 3) })],
  'Writes the input to an attribute of the current element, creating it if needed.',
  (ins, p, g) => {
    if (ins[0] && p.attribname) g.writes.push({ name: p.attribname, val: isVec(p.attribtype) ? vec3(ins[0]) : [ins[0][0]], int: p.attribtype === 'int' });
    return [];
  });

vop('getattrib', 'Get Attribute', 'Geometry', ['file', 'ptnum'], ['adata', 'success'],
  [P.string('attribname', 'Attribute', 'P'), P.menu('attribclass', 'Class', ['point', 'prim', 'detail'], { menuLabels: ['Point', 'Primitive', 'Detail'] }),
    P.menu('type', 'Type', ['float', 'vector'], { menuLabels: ['Float', 'Vector'] }), P.int('file', 'Input', 0), P.int('ptnum', 'Element', 0)],
  'Reads an attribute of any element of an input (connect an OpInput global to "file"). success is 1 when it exists.',
  (ins, p, g) => {
    const A = g.s(`R.attr(${g.k(p.attribname)}, ${g.k(p.attribclass)})`), f = z(ins[0])[0], e = p.attribclass === 'detail' ? '0' : z(ins[1])[0];
    return [Array.from({ length: p.type === 'vector' ? 3 : 1 }, (_, k) => g.t(`R.ga(${A}, ${f}, ${e}, ${k})`)), [g.t(`R.has(${A}, ${f}, ${e})`)]];
  });

vop('nearpoint', 'Near Point', 'Geometry', ['file', 'ptpos'], ['ptnum'], [P.int('file', 'Input', 0)],
  'Number of the point of an input nearest to a position (P by default); -1 when the input has no points.',
  (ins, _p, g) => { const q = vec3(posOr(g, ins[1])); return [[g.t(`R.near(${z(ins[0])[0]}, ${q[0]}, ${q[1]}, ${q[2]})`)]]; });

// ================================================================================ math

const MULTI = ['input1', 'input2', 'input3', 'input4'];
const variadic = (type: string, label: string, out: string, empty: string, help: string, op: (a: string, b: string) => string) =>
  vop(type, label, 'Math', MULTI, [out], [], help + ' Unconnected inputs are skipped; floats broadcast to vectors.', (ins, _p, g) => {
    const vs = ins.filter((v): v is Val => !!v);
    return [vs.length ? vs.slice(1).reduce((acc, v) => cw(g, [acc, v], op), vs[0]) : [empty]];
  });
variadic('add', 'Add', 'sum', '0', 'Sum of the inputs.', (a, b) => `${a} + ${b}`);
variadic('subtract', 'Subtract', 'diff', '0', 'input1 minus the other inputs.', (a, b) => `${a} - ${b}`);
variadic('multiply', 'Multiply', 'product', '1', 'Product of the inputs.', (a, b) => `${a} * ${b}`);
variadic('divide', 'Divide', 'div', '0', 'input1 divided by the other inputs (division by zero gives 0).', (a, b) => `(${b} !== 0 ? ${a} / ${b} : 0)`);

vop('negate', 'Negate', 'Math', ['val'], ['negated'], [], 'Negates the input.', (ins, _p, g) => [cw(g, [z(ins[0])], (x) => `-${x}`)]);
vop('abs', 'Absolute', 'Math', ['val'], ['absval'], [], 'Absolute value.', (ins, _p, g) => [cw(g, [z(ins[0])], (x) => `Math.abs(${x})`)]);

const FUNCS: Record<string, (x: string) => string> = {
  floor: (x) => `Math.floor(${x})`, ceil: (x) => `Math.ceil(${x})`, frac: (x) => `${x} - Math.floor(${x})`, round: (x) => `Math.round(${x})`,
  sqrt: (x) => `Math.sqrt(${x})`, exp: (x) => `Math.exp(${x})`, log: (x) => `Math.log(${x})`, sign: (x) => `Math.sign(${x})`,
  sin: (x) => `Math.sin(${x})`, cos: (x) => `Math.cos(${x})`, tan: (x) => `Math.tan(${x})`, asin: (x) => `Math.asin(${x})`, acos: (x) => `Math.acos(${x})`, atan: (x) => `Math.atan(${x})`,
};
vop('mathfunc', 'Math Function', 'Math', ['val'], ['result'], [P.menu('func', 'Function', ['floor', 'ceil', 'frac', 'round', 'sqrt', 'exp', 'log', 'sign'])],
  'Floor, ceiling, fractional part, round, square root, exp, log or sign, per component.',
  (ins, p, g) => [cw(g, [z(ins[0])], FUNCS[p.func] ?? FUNCS.floor)]);
vop('trig', 'Trigonometry', 'Math', ['val'], ['result'], [P.menu('func', 'Function', ['sin', 'cos', 'tan', 'asin', 'acos', 'atan'], { menuLabels: ['Sine', 'Cosine', 'Tangent', 'Arc Sine', 'Arc Cosine', 'Arc Tangent'] })],
  'Sine, cosine, tangent and their inverses (radians), per component.',
  (ins, p, g) => [cw(g, [z(ins[0])], FUNCS[p.func] ?? FUNCS.sin)]);

vop('power', 'Power', 'Math', ['val', 'exp'], ['pow'], [P.float('exp', 'Exponent', 2)], 'val raised to exp.',
  (ins, _p, g) => [cw(g, [z(ins[0]), z(ins[1])], (a, b) => `Math.pow(${a}, ${b})`)]);
vop('max', 'Maximum', 'Math', ['input1', 'input2'], ['max'], [], 'Larger of the inputs, per component.',
  (ins, _p, g) => [cw(g, [z(ins[0]), z(ins[1])], (a, b) => `Math.max(${a}, ${b})`)]);
vop('min', 'Minimum', 'Math', ['input1', 'input2'], ['min'], [], 'Smaller of the inputs, per component.',
  (ins, _p, g) => [cw(g, [z(ins[0]), z(ins[1])], (a, b) => `Math.min(${a}, ${b})`)]);
vop('clamp', 'Clamp', 'Math', ['val', 'min', 'max'], ['clamp'], [P.float('min', 'Min', 0), P.float('max', 'Max', 1)], 'Limits val to [min, max].',
  (ins, _p, g) => [cw(g, [z(ins[0]), z(ins[1]), z(ins[2])], (v, a, b) => `Math.min(${b}, Math.max(${a}, ${v}))`)]);
vop('fit', 'Fit Range', 'Math', ['val', 'srcmin', 'srcmax', 'destmin', 'destmax'], ['shift'],
  [P.float('srcmin', 'Source Min', 0), P.float('srcmax', 'Source Max', 1), P.float('destmin', 'Destination Min', 0), P.float('destmax', 'Destination Max', 1)],
  'Maps val from the source range to the destination range (clamped).',
  (ins, _p, g) => [cw(g, ins.map(z), (v, a, b, c, d) => `${c} + (${d} - ${c}) * Math.min(1, Math.max(0, (${v} - ${a}) / ((${b} - ${a}) || 1)))`)]);
vop('mix', 'Mix', 'Math', ['input1', 'input2', 'bias'], ['blend'], [P.float('bias', 'Bias', 0.5)], 'Linear blend: input1 at bias 0, input2 at bias 1.',
  (ins, _p, g) => [cw(g, ins.map(z), (a, b, t) => `${a} + (${b} - ${a}) * ${t}`)]);

// ================================================================================ vectors and conversion

const len = (v: Val) => `Math.sqrt(${v[0]} * ${v[0]} + ${v[1]} * ${v[1]} + ${v[2]} * ${v[2]})`;
vop('length', 'Length', 'Vector', ['vec'], ['len'], [], 'Length of a vector.', (ins, _p, g) => [[g.t(len(vec3(z(ins[0]))))]]);
vop('normalize', 'Normalize', 'Vector', ['vec'], ['nvec'], [], 'Unit-length vector (zero stays zero).', (ins, _p, g) => {
  const v = vec3(z(ins[0])), l = g.t(`${len(v)} || 1`);
  return [v.map((c) => g.t(`${c} / ${l}`))];
});
vop('dot', 'Dot Product', 'Vector', ['vec1', 'vec2'], ['dotprod'], [], 'Dot product of two vectors.', (ins, _p, g) => {
  const a = vec3(z(ins[0])), b = vec3(z(ins[1]));
  return [[g.t(`${a[0]} * ${b[0]} + ${a[1]} * ${b[1]} + ${a[2]} * ${b[2]}`)]];
});
vop('crossproduct', 'Cross Product', 'Vector', ['input1', 'input2'], ['crossprod'], [], 'Cross product of two vectors.', (ins, _p, g) => {
  const a = vec3(z(ins[0])), b = vec3(z(ins[1]));
  return [[1, 2, 0].map((j, k) => { const l = (k + 2) % 3; return g.t(`${a[j]} * ${b[l]} - ${a[l]} * ${b[j]}`); })];
});
vop('distance', 'Distance', 'Vector', ['p1', 'p2'], ['dist'], [], 'Distance between two positions.', (ins, _p, g) => {
  const d = cw(g, [vec3(z(ins[0])), vec3(z(ins[1]))], (a, b) => `${a} - ${b}`);
  return [[g.t(len(d))]];
});
vop('floattovec', 'Float to Vector', 'Conversion', ['fval1', 'fval2', 'fval3'], ['vec'],
  [P.float('fval1', 'Value 1', 0), P.float('fval2', 'Value 2', 0), P.float('fval3', 'Value 3', 0)], 'Builds a vector from three floats.',
  (ins) => [ins.map((v) => z(v)[0])]);
vop('vectofloat', 'Vector to Float', 'Conversion', ['vec'], ['fval1', 'fval2', 'fval3'], [], 'Splits a vector into its three components.',
  (ins) => vec3(z(ins[0])).map((c) => [c]));

// ================================================================================ logic

const CMP = ['==', '<', '>', '<=', '>=', '!='];
vop('compare', 'Compare', 'Logic', ['input1', 'input2'], ['bool'],
  [P.menu('cmp', 'Test', CMP, { menuLabels: ['Equal', 'Less Than', 'Greater Than', 'Less or Equal', 'Greater or Equal', 'Not Equal'] }), P.float('input2', 'Compare To', 0)],
  'Outputs 1 when the test holds for the (first components of the) inputs, else 0.',
  (ins, p, g) => [[g.t(`+(${z(ins[0])[0]} ${CMP.includes(p.cmp) ? p.cmp : '=='} ${z(ins[1])[0]})`)]]);
vop('twoway', 'Two Way Switch', 'Logic', ['condition', 'input1', 'input2'], ['result'], [], 'input1 when condition is non-zero, else input2.',
  (ins, _p, g) => [cw(g, [[z(ins[0])[0]], z(ins[1]), z(ins[2])], (c, a, b) => `(${c} !== 0 ? ${a} : ${b})`)]);

// ================================================================================ noise

vop('random', 'Random', 'Noise', ['pos'], ['rand'], [P.menu('signature', 'Signature', ['float', 'vector'], { menuLabels: ['Float', 'Vector'] })],
  'Deterministic random value(s) in [0, 1) seeded by the input (P by default).',
  (ins, p, g) => {
    const v = posOr(g, ins[0]), s = v.length === 1 ? v[0] : g.t(`${v[0]} * 17.1 + ${v[1]} * 31.7 + ${v[2]} * 7.3`);
    return [(p.signature === 'vector' ? ['', ' + 0.371', ' + 0.719'] : ['']).map((o) => g.t(`R.rand(${s}${o})`))];
  });

const NOISE_IN = ['pos', 'freq', 'offset', 'amp', 'rough', 'turb'];
const noiseParms = (octaves: number) => [
  P.vec3('freq', 'Frequency', [1, 1, 1]), P.vec3('offset', 'Offset', [0, 0, 0]), P.float('amp', 'Amplitude', 1),
  P.float('rough', 'Roughness', 0.5), P.int('turb', 'Max Octaves', octaves),
];
const SIGNATURE = P.menu('signature', 'Signature', ['float', 'vector'], { menuLabels: ['Float', 'Vector'] });
const noiseCode = (curl: boolean): Code => (ins, p, g) => {
  const pos = posOr(g, ins[0]), [freq, off, amp, rough, oct] = ins.slice(1).map(z);
  const q = [0, 1, 2].map((k) => g.t(`${at(pos, k)} * ${at(freq, k)} - ${at(off, k)}`));
  const args = (o: string[]) => `${q[0]}${o[0]}, ${q[1]}${o[1]}, ${q[2]}${o[2]}, ${oct[0]}, ${rough[0]}`;
  if (curl) {
    const c = g.t(`R.curl(${args(['', '', ''])})`);
    return [[0, 1, 2].map((k) => g.t(`${at(amp, k)} * ${c}[${k}]`))];
  }
  if (p.signature !== 'vector') return [[g.t(`${amp[0]} * R.fbm(${args(['', '', ''])})`)]];
  // decorrelated components, like vnoise()
  const offs = [['', '', ''], [' + 31.4', ' + 47.2', ' + 12.9'], [' - 19.1', ' + 8.3', ' - 33.7']];
  return [offs.map((o, k) => g.t(`${at(amp, k)} * R.fbm(${args(o)})`))];
};
vop('turbnoise', 'Turbulent Noise', 'Noise', NOISE_IN, ['noise'], [SIGNATURE, ...noiseParms(5)],
  'Fractal Perlin noise (about -amp..amp) at pos * freq - offset; P by default. Roughness scales each further octave.', noiseCode(false));
vop('aanoise', 'Anti-Aliased Noise', 'Noise', NOISE_IN, ['noise'], [SIGNATURE, ...noiseParms(8)],
  'Fractal Perlin noise like Turbulent Noise (no filtering: the name is kept for familiarity).', noiseCode(false));
vop('curlnoise', 'Curl Noise', 'Noise', NOISE_IN, ['noise'], noiseParms(3),
  'Divergence-free vector noise (curl of Perlin noise), good for swirling motion.', noiseCode(true));
