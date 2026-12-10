// JavaScript 'hou' API (Houdini-like names) for the JavaScript shell; the Python `hou` module (src/python/hou_py.ts)
// wraps these classes. DOM-free: runs in Node tests.
import type { App } from '../app.ts';
import { Geometry, GROUP_PREFIX, type Attrib, type AttribClass } from '../core/geometry.ts';
import { channelNames, exprLanguages, multiCount, parmSize, type Node, type ParmDef, type ParmValue } from '../core/scene.ts';

/** Writes component `k` of a parm's raw value (the whole value for scalar parms). */
export function setComponent(n: Node, d: ParmDef, k: number, v: ParmValue): void {
  let val = v;
  if (parmSize(d.type) > 1) {
    const cur = n.parms[d.name] ?? d.default;
    const arr = [...(Array.isArray(cur) ? cur : [cur])] as (number | string)[];
    arr[k] = v as number | string;
    val = arr;
  }
  n.scene.setParm(n, d.name, val);
}

/** Geometry a Python SOP is cooking, by node: Node.geometry() hands it out writable while the cook runs. */
export const cookGeometry = new Map<Node, Geometry>();

let batching = 0;
let pending: App | null = null;
/** Opens (+1) or closes (-1) an edit batch; see batchEdits. For code that awaits (the Python shell). */
export function editBatch(delta: 1 | -1): void {
  batching += delta;
}
/**
 * Groups edits (scripts, Python cooks): inside, edits only touch the scene and one app.changed() (one undo step)
 * follows in a microtask, so panes never redraw in the middle of a cook.
 */
export function batchEdits<T>(fn: () => T): T {
  editBatch(1);
  try {
    return fn();
  } finally {
    editBatch(-1);
  }
}
function changed(app: App): void {
  if (!batching) return app.changed();
  app.scene.touch();
  if (!pending) queueMicrotask(() => { const a = pending!; pending = null; a.changed(); });
  pending = app;
}

const wrap = (app: App, n: Node | null | undefined): HouNode | null => (n ? new HouNode(app, n) : null);

export class HouNode {
  app: App;
  private id: string;
  private last: Node;
  constructor(app: App, n: Node) {
    this.app = app;
    this.id = n.id;
    this.last = n;
  }
  /** Resolved by id so wrappers stay valid after undo/redo rebuilds the scene. */
  get n(): Node {
    return (this.last = this.app.scene.nodesById.get(this.id) ?? this.last);
  }
  private edit<T>(r: T): T {
    this.app.scene.touch();
    changed(this.app);
    return r;
  }
  toString(): string { return `<hou.Node ${this.n.type} at ${this.n.path()}>`; }
  /** Unique id of the node in this session (stable across undo). */
  sessionId(): string { return this.id; }
  name(): string { return this.n.name; }
  setName(name: string): HouNode {
    this.n.name = this.n.parent?.uniqueName(name) ?? name;
    return this.edit(this);
  }
  path(): string { return this.n.path(); }
  type() {
    const d = this.n.def;
    return { name: () => d.type, description: () => d.label, category: () => d.context, toString: () => `<hou.NodeType ${d.context}/${d.type}>` };
  }
  parent(): HouNode | null { return wrap(this.app, this.n.parent?.owner); }
  children(): HouNode[] { return (this.n.net?.list() ?? []).map((c) => new HouNode(this.app, c)); }
  /** Node at a path relative to this one ('box1', '../geo2'). */
  node(path: string): HouNode | null { return wrap(this.app, this.app.scene.node(path, this.n)); }
  createNode(type: string, name?: string): HouNode {
    if (!this.n.net) throw new Error(`${this.path()} is not a network`);
    const last = this.n.net.list().at(-1);
    const c = this.n.net.add(type, { name, x: last?.x ?? 0, y: last ? last.y + 70 : 0 });
    return this.edit(new HouNode(this.app, c));
  }
  destroy(): void {
    if (!this.n.parent) throw new Error(`${this.path()} can't be deleted`);
    this.n.parent.remove(this.n);
    this.app.select(this.app.selection.filter((x) => x !== this.n));
    this.edit(undefined);
  }
  setInput(i: number, src: HouNode | null, out = 0): HouNode {
    const net = this.n.parent!;
    if (src) net.connect(src.n, this.n, i, out);
    else net.disconnect(this.n, i);
    return this.edit(this);
  }
  inputs(): (HouNode | null)[] { return this.n.inputs.map((_, i) => wrap(this.app, this.n.inputConn(i)?.node)); }
  outputs(): HouNode[] { return this.n.outputs().map((o) => new HouNode(this.app, o)); }
  setDisplayFlag(on = true): HouNode {
    this.n.parent?.setDisplay(this.n, on);
    return this.edit(this);
  }
  isDisplayFlagSet(): boolean { return !!this.n.flags.display; }
  setBypassFlag(on = true): HouNode {
    this.n.flags.bypass = on;
    return this.edit(this);
  }
  isBypassed(): boolean { return !!this.n.flags.bypass; }
  setSelected(on = true): void {
    this.app.select(on ? [this.n] : this.app.selection.filter((x) => x !== this.n), on);
  }
  /** Network editor position in pixels (y down). */
  position(): number[] { return [this.n.x, this.n.y]; }
  setPosition(x: number, y: number): HouNode {
    this.n.x = x;
    this.n.y = y;
    return this.edit(this);
  }
  /** Parameter expression language: 'hscript' or 'python'. */
  expressionLanguage(): string { return this.n.exprLang ?? 'hscript'; }
  setExpressionLanguage(lang: string): HouNode {
    if (lang !== 'hscript' && !exprLanguages[lang]) throw new Error(`Unknown expression language "${lang}"`);
    this.n.exprLang = lang === 'hscript' ? undefined : lang;
    return this.edit(this);
  }
  /** A single (component) parm: 'tx', 'scale', 'group'. Vector parms by name are tuples: use parmTuple('t'). */
  parm(name: string): HouParm | null {
    for (const d of this.n.allParms()) {
      if (d.name === name && parmSize(d.type) === 1) return new HouParm(this.app, this.n, d, 0);
      const k = channelNames(d).indexOf(name);
      if (k >= 0) return new HouParm(this.app, this.n, d, k);
    }
    return null;
  }
  parmTuple(name: string): HouParmTuple | null {
    const d = this.n.parmDef(name);
    return d ? new HouParmTuple(this.app, this.n, d) : null;
  }
  parms(): HouParm[] {
    return this.n.allParms().flatMap((d) => Array.from({ length: parmSize(d.type) }, (_, k) => new HouParm(this.app, this.n, d, k)));
  }
  /** Sets several parms at once ({ tx: 1, t: [0, 1, 0], group: '0-3' }) as one undo step. */
  setParms(values: Record<string, unknown>): HouNode {
    for (const [k, v] of Object.entries(values)) {
      const p = this.parm(k) ?? this.parmTuple(k);
      if (!p) throw new Error(`${this.path()}: no parameter "${k}"`);
      p.write(v);
    }
    return this.edit(this);
  }
  /**
   * Cooked geometry: the SOP's output, or an object's displayed SOP (read-only); while a Python SOP cooks, its own
   * writable geometry. Null for non-geometry nodes.
   */
  geometry(): HouGeometry | null {
    const own = cookGeometry.get(this.n);
    if (own) return new HouGeometry(own, this.n);
    const sc = this.app.scene;
    const g = this.n.context === 'obj' ? sc.objectGeometry(this.n) : sc.cook(this.n);
    return g instanceof Geometry ? new HouGeometry(g) : null;
  }
  cook(force = false): void {
    if (force) this.n.sig = undefined;
    this.app.scene.cook(this.n);
  }
  errors(): string[] { return this.n.error ? [this.n.error] : []; }
  warnings(): string[] { return this.n.warning ? [this.n.warning] : []; }
  /** Arranges children top to bottom by input depth. */
  layoutChildren(): void {
    const net = this.n.net;
    if (!net) return;
    const memo = new Map<Node, number>();
    const depth = (x: Node): number => {
      let v = memo.get(x);
      if (v !== undefined) return v;
      memo.set(x, 0); // guards against cycles
      v = 1 + Math.max(-1, ...x.inputs.map((_, i) => { const c = x.inputConn(i); return c ? depth(c.node) : -1; }));
      memo.set(x, v);
      return v;
    };
    const cols = new Map<number, number>();
    for (const c of net.list()) {
      const d = depth(c), i = cols.get(d) ?? 0;
      cols.set(d, i + 1);
      c.x = i * 200;
      c.y = d * 70;
    }
    this.edit(undefined);
  }
}

export class HouParm {
  app: App;
  private hn: HouNode;
  d: ParmDef;
  k: number;
  constructor(app: App, n: Node, d: ParmDef, k: number) {
    this.app = app;
    this.hn = new HouNode(app, n);
    this.d = d;
    this.k = k;
  }
  get n(): Node { return this.hn.n; }
  private get chan(): string | undefined { return channelNames(this.d)[this.k]; }
  private needChan(): string {
    if (!this.chan) throw new Error(`${this.name()} can't be animated`);
    return this.chan;
  }
  toString(): string { return `<hou.Parm ${this.name()} in ${this.n.path()}>`; }
  name(): string { return this.chan ?? this.d.name; }
  description(): string { return this.d.label; }
  node(): HouNode { return this.hn; }
  tuple(): HouParmTuple { return new HouParmTuple(this.app, this.n, this.d); }
  evalAtFrame(f: number): any {
    if (this.d.type === 'multi') return multiCount(this.d, this.n); // a multiparm evaluates to its instance count
    const v = this.app.scene.parm(this.n, this.d.name, f);
    return parmSize(this.d.type) > 1 ? v[this.k] : v;
  }
  eval(): any { return this.evalAtFrame(this.app.scene.frame); }
  evalAsFloat(): number { return Number(this.eval()); }
  evalAsInt(): number { return Math.round(Number(this.eval())); }
  evalAsString(): string { return String(this.eval()); }
  /** Raw (unevaluated) value: a number or an expression string. */
  rawValue(): ParmValue {
    const raw = this.n.parms[this.d.name] ?? this.d.default;
    return Array.isArray(raw) ? raw[this.k] : raw;
  }
  /** Writes without recording an undo step (keyframed channels get a key at the current frame). */
  write(v: unknown): void {
    const chan = this.chan, sc = this.app.scene;
    if (chan && this.n.channels[chan]?.length && typeof v !== 'string') sc.setKey(this.n, chan, sc.frame, Number(v));
    else setComponent(this.n, this.d, this.k, (this.d.type === 'toggle' && typeof v !== 'string' ? !!v : v) as ParmValue);
  }
  set(v: unknown): HouParm {
    this.write(v);
    changed(this.app);
    return this;
  }
  expression(): string {
    const r = this.rawValue();
    if (typeof r !== 'string' || r.trim() === '' || Number.isFinite(Number(r))) throw new Error(`${this.name()} has no expression`);
    return r;
  }
  /** Sets an expression ('$F * 2', 'ch("../tx")'). Replaces keyframes on this channel. */
  setExpression(s: string): HouParm {
    if (this.chan) delete this.n.channels[this.chan];
    setComponent(this.n, this.d, this.k, s);
    changed(this.app);
    return this;
  }
  setKeyframe(frame: number, value: number = this.evalAtFrame(frame)): HouParm {
    this.app.scene.setKey(this.n, this.needChan(), frame, value);
    changed(this.app);
    return this;
  }
  keyframes(): { frame: number; value: number; interp: string }[] {
    return (this.n.channels[this.chan ?? ''] ?? []).map((k) => ({ frame: k.f, value: k.v, interp: k.interp ?? 'bezier' }));
  }
  deleteAllKeyframes(): HouParm {
    delete this.n.channels[this.needChan()];
    this.app.scene.touch();
    changed(this.app);
    return this;
  }
}

export class HouParmTuple {
  app: App;
  private hn: HouNode;
  d: ParmDef;
  constructor(app: App, n: Node, d: ParmDef) {
    this.app = app;
    this.hn = new HouNode(app, n);
    this.d = d;
  }
  get n(): Node { return this.hn.n; }
  toString(): string { return `<hou.ParmTuple ${this.d.name} in ${this.n.path()}>`; }
  name(): string { return this.d.name; }
  node(): HouNode { return this.hn; }
  parms(): HouParm[] { return Array.from({ length: parmSize(this.d.type) }, (_, k) => new HouParm(this.app, this.n, this.d, k)); }
  eval(): any { return this.app.scene.parm(this.n, this.d.name); }
  write(v: unknown): void {
    const ps = this.parms();
    if (ps.length === 1) return ps[0].write(v);
    if (!Array.isArray(v)) throw new Error(`${this.d.name} needs ${ps.length} values`);
    ps.forEach((p, k) => v[k] !== undefined && p.write(v[k]));
  }
  set(v: unknown): HouParmTuple {
    this.write(v);
    changed(this.app);
    return this;
  }
  setKeyframe(frame: number, values?: number[]): HouParmTuple {
    this.parms().forEach((p, k) => this.app.scene.setKey(this.n, channelNames(this.d)[k] ?? this.d.name, frame, values?.[k] ?? p.evalAtFrame(frame)));
    changed(this.app);
    return this;
  }
}

const cast = (a: Attrib, x: unknown) => (a.type === 'string' ? String(x) : a.type === 'int' ? Math.round(Number(x)) : Number(x));

export class HouPoint {
  geo: HouGeometry;
  i: number;
  constructor(geo: HouGeometry, i: number) {
    this.geo = geo;
    this.i = i;
  }
  toString(): string { return `<hou.Point #${this.i}>`; }
  number(): number { return this.i; }
  position(): number[] { return this.geo.elemValue('point', this.i, 'P') as number[]; }
  setPosition(p: number[]): void { this.geo.setElemValue('point', this.i, 'P', p); }
  attribValue(name: string): any { return this.geo.elemValue('point', this.i, name); }
  setAttribValue(name: string, v: number | string | number[]): void { this.geo.setElemValue('point', this.i, name, v); }
}

export class HouPrim {
  geo: HouGeometry;
  i: number;
  constructor(geo: HouGeometry, i: number) {
    this.geo = geo;
    this.i = i;
  }
  toString(): string { return `<hou.Prim #${this.i} of ${this.numVertices()} vertices>`; }
  number(): number { return this.i; }
  numVertices(): number { return this.geo.g.prims[this.i].pts.length; }
  points(): HouPoint[] { return this.geo.primPoints(this.i).map((p) => new HouPoint(this.geo, p)); }
  isClosed(): boolean { return this.geo.g.prims[this.i].closed; }
  attribValue(name: string): any { return this.geo.elemValue('prim', this.i, name); }
  setAttribValue(name: string, v: number | string | number[]): void { this.geo.setElemValue('prim', this.i, name, v); }
  /** Appends a vertex using point `pt` (writable geometry only). */
  addVertex(pt: HouPoint | number): void { this.geo.addVertex(this.i, typeof pt === 'number' ? pt : pt.i); }
}

export class HouGeometry {
  g: Geometry;
  private owner: Node | null;
  constructor(g: Geometry, owner: Node | null = null) {
    this.g = g;
    this.owner = owner;
  }
  /** Writable only while it's the geometry its Python SOP is cooking: anything else is a node's cached output. */
  private edit(): Geometry {
    if (!this.owner || cookGeometry.get(this.owner) !== this.g) throw new Error('GeometryPermissionError: geometry is read-only (only a Python SOP can change its own geometry, while it cooks)');
    return this.g;
  }
  private attrib(cls: AttribClass, name: string): Attrib {
    const a = this.g.attribs(cls)[name];
    if (!a) throw new Error(`No ${cls} attribute "${name}"`);
    return a;
  }
  toString(): string { return `<hou.Geometry ${this.g.numPoints} points, ${this.g.prims.length} prims>`; }
  numPoints(): number { return this.g.numPoints; }
  numPrims(): number { return this.g.prims.length; }
  points(): HouPoint[] { return Array.from({ length: this.g.numPoints }, (_, i) => new HouPoint(this, i)); }
  prims(): HouPrim[] { return this.g.prims.map((_, i) => new HouPrim(this, i)); }
  pointAttribs(): string[] { return Object.keys(this.g.points).filter((k) => !k.startsWith(GROUP_PREFIX)); }
  primAttribs(): string[] { return Object.keys(this.g.primAttribs).filter((k) => !k.startsWith(GROUP_PREFIX)); }
  vertexAttribs(): string[] { return Object.keys(this.g.vertexAttribs).filter((k) => !k.startsWith(GROUP_PREFIX)); }
  globalAttribs(): string[] { return Object.keys(this.g.detail); }
  attribValue(name: string): unknown { return this.g.detail[name]; }
  setGlobalAttribValue(name: string, v: unknown): void { this.edit().detail[name] = v; }
  pointGroups(): string[] { return this.g.groupNames('point'); }
  primGroups(): string[] { return this.g.groupNames('prim'); }
  boundingBox() {
    const { min, max } = this.g.bbox();
    const a = min.toArray(), b = max.toArray();
    return {
      minvec: () => a, maxvec: () => b,
      sizevec: () => b.map((v, i) => v - a[i]), center: () => b.map((v, i) => (v + a[i]) / 2),
      toString: () => `<hou.BoundingBox [${a.join(', ')}] - [${b.join(', ')}]>`,
    };
  }
  /** Size and data type of an attribute ('global' = detail), or null if missing. */
  findAttrib(cls: AttribClass | 'global', name: string): { name: string; size: number; type: 'float' | 'int' | 'string' } | null {
    if (cls !== 'global') {
      const a = this.g.attribs(cls)[name];
      return a ? { name, size: a.size, type: a.type ?? 'float' } : null;
    }
    if (!(name in this.g.detail)) return null;
    const v = this.g.detail[name], arr = Array.isArray(v) ? v : [v];
    return { name, size: arr.length, type: typeof arr[0] === 'string' ? 'string' : arr.every(Number.isInteger) ? 'int' : 'float' };
  }
  /** Creates an attribute; the default's type and length give its type and size. */
  addAttrib(cls: AttribClass | 'global', name: string, def: number | string | number[], type?: 'float' | 'int'): void {
    const g = this.edit();
    if (cls === 'global') g.detail[name] = Array.isArray(def) ? [...def] : def;
    else if (typeof def === 'string') g.addStringAttrib(cls, name, def);
    else g.addAttrib(cls, name, Array.isArray(def) ? def.length : 1, Array.isArray(def) ? def : [def], type);
  }
  /** Value of attribute `name` on element `i`: a number, a string, or an array when the size is above 1. */
  elemValue(cls: AttribClass, i: number, name: string): number | string | number[] {
    const a = this.attrib(cls, name);
    if (!(i >= 0 && (i + 1) * a.size <= a.data.length)) throw new Error(`No ${cls} ${i}`);
    return a.size === 1 ? a.data[i] : a.data.slice(i * a.size, (i + 1) * a.size);
  }
  setElemValue(cls: AttribClass, i: number, name: string, v: number | string | number[]): void {
    this.edit();
    const a = this.attrib(cls, name), vals = Array.isArray(v) ? v : [v];
    if (!(i >= 0 && (i + 1) * a.size <= a.data.length)) throw new Error(`No ${cls} ${i}`);
    if (vals.length !== a.size) throw new Error(`"${name}" needs ${a.size} value${a.size > 1 ? 's' : ''}`);
    for (let k = 0; k < a.size; k++) a.data[i * a.size + k] = cast(a, vals[k]);
  }
  /** All values of an attribute, flat: a Float64Array for numbers (fast to move into Python), else an array of strings. */
  attribValues(cls: AttribClass, name: string): Float64Array | string[] {
    const a = this.attrib(cls, name);
    return a.type === 'string' ? a.data.slice() : Float64Array.from(a.data);
  }
  setAttribValues(cls: AttribClass, name: string, values: ArrayLike<number | string>): void {
    const g = this.edit(), a = this.attrib(cls, name), n = g.count(cls) * a.size;
    if (values.length !== n) throw new Error(`"${name}" needs ${n} values, got ${values.length}`);
    a.data = Array.from(values, (x) => cast(a, x));
  }
  createPoint(): HouPoint { return new HouPoint(this, this.edit().addPoint(0, 0, 0)); }
  /** Adds points at flat xyz positions; returns the index of the first. */
  createPoints(xyz: ArrayLike<number>): number {
    const g = this.edit(), first = g.numPoints;
    for (let i = 0; i + 2 < xyz.length; i += 3) g.addPoint(xyz[i], xyz[i + 1], xyz[i + 2]);
    return first;
  }
  /** A new polygon (closed) or polyline (open) without vertices: add them with addVertex. */
  createPolygon(closed = true): HouPrim { return new HouPrim(this, this.edit().addPrim([], closed)); }
  addVertex(prim: number, pt: number): void {
    const g = this.edit();
    if (!g.prims[prim]) throw new Error(`No prim ${prim}`);
    if (!(pt >= 0 && pt < g.numPoints)) throw new Error(`No point ${pt}`);
    const va = Object.values(g.vertexAttribs);
    if (va.length) {
      const at = g.vertexOffsets()[prim + 1];
      for (const a of va) a.data.splice(at * a.size, 0, ...new Array(a.size).fill(a.type === 'string' ? '' : 0));
    }
    g.prims[prim].pts.push(pt);
  }
  primPoints(prim: number): number[] { return this.g.prims[prim].pts.slice(); }
  /** Flat vertex number of vertex `k` of `prim` (indexes vertex attributes). */
  vertexIndex(prim: number, k: number): number { return this.g.vertexOffsets()[prim] + k; }
}

export const HOU_HELP = `hou (JavaScript, Houdini-like names). Every edit is undoable. Python mode has the Python hou module.
  hou.node(path) hou.pwd() hou.cd(path) hou.root() hou.selectedNodes()
  hou.frame() hou.setFrame(f) hou.time() hou.fps() hou.frameRange()
  hou.hipFile.save()  hou.ui.setStatusMessage(msg, 'info'|'warn'|'error')
Node: name() setName(s) path() type().name() parent() children() node(rel)
  createNode(type, name?) destroy() setInput(i, node|null, out?) inputs() outputs()
  setDisplayFlag(b) isDisplayFlagSet() setBypassFlag(b) isBypassed() setSelected(b) position() setPosition(x, y)
  parm('tx') parmTuple('t') parms() setParms({tx: 1, t: [0, 1, 0]}) expressionLanguage() setExpressionLanguage('python')
  geometry() cook(force?) errors() warnings() layoutChildren()
Parm: name() eval() evalAtFrame(f) evalAsFloat() evalAsInt() evalAsString() set(v)
  rawValue() expression() setExpression(s) setKeyframe(frame, value?) keyframes() deleteAllKeyframes()
ParmTuple: name() eval() set([..]) parms() setKeyframe(frame, values?)
Geometry: points() prims() pointAttribs() primAttribs() vertexAttribs() globalAttribs() attribValue(name)
  findAttrib(cls, name) attribValues(cls, name) pointGroups() primGroups() boundingBox().minvec()/maxvec()/sizevec()/center()
Point: number() position() attribValue(name)   Prim: number() points() numVertices() attribValue(name)
  Geometry here is read-only: a Python SOP edits its own (createPoint() createPolygon() addAttrib() setPosition() …).
Shell: help(obj) lists an object's methods, print(...) writes to the log, app is the application.`;

/** Builds the 'hou' object for an app. */
export function makeHou(app: App) {
  const sc = () => app.scene;
  return {
    node: (path: string) => wrap(app, sc().node(path, app.cwd.owner)),
    pwd: () => new HouNode(app, app.cwd.owner),
    cd: (path: string) => {
      const n = sc().node(path, app.cwd.owner);
      if (!n?.net) throw new Error(`"${path}" is not a network`);
      app.setCwd(n.net);
    },
    root: () => new HouNode(app, sc().root),
    selectedNodes: () => app.selection.map((n) => new HouNode(app, n)),
    frame: () => sc().frame,
    setFrame: (f: number) => app.setFrame(f),
    time: () => (sc().frame - 1) / sc().fps,
    fps: () => sc().fps,
    frameRange: () => [...sc().range],
    hipFile: { save: () => app.run('file.save') },
    ui: { setStatusMessage: (msg: string, severity: 'info' | 'warn' | 'error' = 'info') => app.status(msg, severity) },
    toString: () => '<module hou>',
  };
}
export type Hou = ReturnType<typeof makeHou>;
