// JavaScript 'hou' API (Houdini-like names) for the Python Shell pane and scripts. DOM-free: runs in Node tests.
import type { App } from '../app.ts';
import { Geometry, GROUP_PREFIX, type Attrib } from '../core/geometry.ts';
import { channelNames, parmSize, type Node, type ParmDef, type ParmValue } from '../core/scene.ts';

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
    this.app.changed();
    return r;
  }
  toString(): string { return `<hou.Node ${this.n.type} at ${this.n.path()}>`; }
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
  /** Cooked geometry: the SOP's output, or an object's displayed SOP. Null for non-geometry nodes. */
  geometry(): HouGeometry | null {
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
    this.app.changed();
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
    this.app.changed();
    return this;
  }
  setKeyframe(frame: number, value: number = this.evalAtFrame(frame)): HouParm {
    this.app.scene.setKey(this.n, this.needChan(), frame, value);
    this.app.changed();
    return this;
  }
  keyframes(): { frame: number; value: number; interp: string }[] {
    return (this.n.channels[this.chan ?? ''] ?? []).map((k) => ({ frame: k.f, value: k.v, interp: k.interp ?? 'bezier' }));
  }
  deleteAllKeyframes(): HouParm {
    delete this.n.channels[this.needChan()];
    this.app.scene.touch();
    this.app.changed();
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
    this.app.changed();
    return this;
  }
  setKeyframe(frame: number, values?: number[]): HouParmTuple {
    this.parms().forEach((p, k) => this.app.scene.setKey(this.n, channelNames(this.d)[k] ?? this.d.name, frame, values?.[k] ?? p.evalAtFrame(frame)));
    this.app.changed();
    return this;
  }
}

const attribValue = (a: Attrib | undefined, i: number, name: string) => {
  if (!a) throw new Error(`No attribute "${name}"`);
  const v = a.data.slice(i * a.size, (i + 1) * a.size);
  return a.size === 1 ? v[0] : v;
};

export class HouPoint {
  g: Geometry;
  i: number;
  constructor(g: Geometry, i: number) {
    this.g = g;
    this.i = i;
  }
  toString(): string { return `<hou.Point #${this.i}>`; }
  number(): number { return this.i; }
  position(): number[] { return this.g.P.slice(this.i * 3, this.i * 3 + 3); }
  attribValue(name: string): any { return attribValue(this.g.points[name], this.i, name); }
}

export class HouPrim {
  g: Geometry;
  i: number;
  constructor(g: Geometry, i: number) {
    this.g = g;
    this.i = i;
  }
  toString(): string { return `<hou.Prim #${this.i} of ${this.g.prims[this.i].pts.length} vertices>`; }
  number(): number { return this.i; }
  numVertices(): number { return this.g.prims[this.i].pts.length; }
  points(): HouPoint[] { return this.g.prims[this.i].pts.map((p) => new HouPoint(this.g, p)); }
  isClosed(): boolean { return this.g.prims[this.i].closed; }
  attribValue(name: string): any { return attribValue(this.g.primAttribs[name], this.i, name); }
}

export class HouGeometry {
  g: Geometry;
  constructor(g: Geometry) { this.g = g; }
  toString(): string { return `<hou.Geometry ${this.g.numPoints} points, ${this.g.prims.length} prims>`; }
  points(): HouPoint[] { return Array.from({ length: this.g.numPoints }, (_, i) => new HouPoint(this.g, i)); }
  prims(): HouPrim[] { return this.g.prims.map((_, i) => new HouPrim(this.g, i)); }
  pointAttribs(): string[] { return Object.keys(this.g.points).filter((k) => !k.startsWith(GROUP_PREFIX)); }
  primAttribs(): string[] { return Object.keys(this.g.primAttribs).filter((k) => !k.startsWith(GROUP_PREFIX)); }
  globalAttribs(): string[] { return Object.keys(this.g.detail); }
  attribValue(name: string): unknown { return this.g.detail[name]; }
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
}

export const HOU_HELP = `hou (JavaScript, Houdini-like names). Every edit is undoable.
  hou.node(path) hou.pwd() hou.cd(path) hou.root() hou.selectedNodes()
  hou.frame() hou.setFrame(f) hou.time() hou.fps() hou.frameRange()
  hou.hipFile.save()  hou.ui.setStatusMessage(msg, 'info'|'warn'|'error')
Node: name() setName(s) path() type().name() parent() children() node(rel)
  createNode(type, name?) destroy() setInput(i, node|null, out?) inputs() outputs()
  setDisplayFlag(b) isDisplayFlagSet() setBypassFlag(b) isBypassed() setSelected(b)
  parm('tx') parmTuple('t') parms() setParms({tx: 1, t: [0, 1, 0]})
  geometry() cook(force?) errors() warnings() layoutChildren()
Parm: name() eval() evalAtFrame(f) evalAsFloat() evalAsInt() evalAsString() set(v)
  rawValue() expression() setExpression(s) setKeyframe(frame, value?) keyframes() deleteAllKeyframes()
ParmTuple: name() eval() set([..]) parms() setKeyframe(frame, values?)
Geometry: points() prims() pointAttribs() primAttribs() globalAttribs() attribValue(name)
  pointGroups() primGroups() boundingBox().minvec()/maxvec()/sizevec()/center()
Point: number() position() attribValue(name)   Prim: number() points() numVertices() attribValue(name)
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
