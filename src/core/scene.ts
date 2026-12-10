import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { Geometry, Volume, type Attrib } from './geometry.ts';
import { evalExpr } from './expr.ts';
import { channelNames, clampParm, evalChannel, evalRamp, expandParms, instanceParms, instKey, isRamp, multiCount, parmSize, resizeMulti, type Key, type ParmDef, type ParmValue, type Ramp } from './parms.ts';

export * from './parms.ts';

/** Network types, as in Houdini. */
export type Context = 'root' | 'obj' | 'sop' | 'vop' | 'dop' | 'mat' | 'cop' | 'chop' | 'top' | 'rop' | 'lop';

export const CONTEXT_INFO: Record<Context, { label: string; manager?: string }> = {
  root: { label: 'Root' },
  obj: { label: 'Objects', manager: 'obj' },
  sop: { label: 'Geometry' },
  vop: { label: 'VOP' },
  dop: { label: 'Dynamics' },
  mat: { label: 'Materials', manager: 'mat' },
  cop: { label: 'Compositing', manager: 'img' },
  chop: { label: 'Motion FX', manager: 'ch' },
  top: { label: 'Tasks', manager: 'tasks' },
  rop: { label: 'Outputs', manager: 'out' },
  lop: { label: 'Stage', manager: 'stage' },
};

// ===================================================================================== node types

export interface CookContext {
  scene: Scene;
  node: Node;
  frame: number;
  time: number;
  fps: number;
  /** Cooks input `i` (optionally at another frame). Null when unconnected. */
  input(i: number, frame?: number): any;
  /** Evaluates one of this node's parms (optionally at another frame). */
  parm(name: string, frame?: number): any;
  /** Cooks the output of this node's child network (Output node `idx`, else the display node). */
  child(idx?: number, frame?: number): any;
  /** Sets a warning (yellow badge) on the node. */
  warn(msg: string): void;
}

export interface NodeDef {
  context: Context;
  /** Internal name, unique within the context (Houdini's operator type name). */
  type: string;
  label: string;
  /** Tab-menu submenu. */
  category?: string;
  /** Max inputs; Infinity = variadic (unconnected slots dropped). */
  inputs: number;
  minInputs?: number;
  inputLabels?: string[];
  /** Number of outputs (default 1). With more than one, cook returns an array. */
  outputs?: number;
  outputLabels?: string[];
  parms: ParmDef[];
  /** Context of the child network, for nodes you can dive into. */
  childContext?: Context;
  /** Populates a new node's child network. */
  initChildren?(node: Node, scene: Scene): void;
  /** True when output changes with the frame even if parameters don't. */
  timeDependent?(p: Record<string, any>): boolean;
  /** Must not mutate its inputs (clone first). Missing SOP inputs arrive as empty Geometry. */
  cook?(inputs: any[], p: Record<string, any>, ctx: CookContext): any;
  /** Callbacks for 'button' parms, keyed by parm name. */
  buttons?: Record<string, (node: Node, scene: Scene) => void | Promise<void>>;
  /** Short name of an icon in ui/icons.ts (optional). */
  icon?: string;
  /** Default node color in the network editor. */
  color?: string;
  /** Help text (markdown-ish) shown in the help browser. */
  help?: string;
  /** Not listed in the Tab menu. */
  hidden?: boolean;
  /** Always run cook (no signature cache): child networks, external state. */
  noCache?: boolean;
  /** Set for digital-asset types. */
  asset?: AssetDef;
}

export const registry = new Map<string, NodeDef>();
export const defKey = (context: Context, type: string) => `${context}/${type}`;
export function defineNode(d: NodeDef): NodeDef {
  registry.set(defKey(d.context, d.type), d);
  return d;
}

/** SOP cook: typed Geometry inputs (missing inputs arrive as empty Geometry). Multi-output SOPs return an array. */
export type SopCook = (inputs: Geometry[], p: Record<string, any>, ctx: CookContext) => Geometry | Geometry[];
/** defineNode for SOPs (context 'sop', typed inputs). */
export function defineSop(d: Omit<NodeDef, 'context' | 'cook'> & { cook?: SopCook }): NodeDef {
  return defineNode({ ...d, context: 'sop' } as NodeDef);
}
export function nodeDefs(context: Context): NodeDef[] {
  return [...registry.values()].filter((d) => d.context === context && !d.hidden);
}

/**
 * Extra functions for parameter expressions, contributed by feature packs (e.g. chop("/ch/..")).
 * Each factory gets the evaluating scene/node/frame and returns the function exposed to expressions.
 */
export const exprExtensions: Record<string, (scene: Scene, node: Node, frame: number) => (...args: any[]) => unknown> = {};
/**
 * Extra parameter expression languages (Houdini sets the language per node: HScript or Python).
 * `node.exprLang` picks one; unset means the built-in HScript-style evaluator.
 */
export const exprLanguages: Record<string, (src: string, ctx: { scene: Scene; node: Node; frame: number }) => unknown> = {};

/** Digital asset (HDA): a saved subnet turned into a node type. */
export interface AssetDef {
  context: Context;
  type: string;
  label: string;
  category?: string;
  inputs: number;
  parms: ParmDef[];
  contents: NetworkJSON;
  help?: string;
  version: number;
}

// ===================================================================================== nodes

export type Flags = { display?: boolean; render?: boolean; bypass?: boolean; template?: boolean; lock?: boolean };

const uids = new WeakMap<object, number>();
let nextUid = 1;
/** Stable identity of a cooked value (for cache signatures). */
export function uidOf(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v !== 'object') return -1;
  if (v instanceof Geometry) return v.uid;
  let u = uids.get(v);
  if (!u) uids.set(v, (u = nextUid++ + 1e9));
  return u;
}

export class Node {
  id: string;
  name: string;
  /** Full type key, e.g. 'sop/box'. */
  type: string;
  parent: Network | null;
  net: Network | null = null;
  x = 0;
  y = 0;
  parms: Record<string, ParmValue> = {};
  /** Input connections: source node id, or "id:outputIndex". */
  inputs: (string | null)[] = [];
  flags: Flags = {};
  color?: string;
  comment?: string;
  /** Parameter expression language (a key of `exprLanguages`); unset = HScript-style. */
  exprLang?: string;
  /** Keyframes per channel name (tx, sizey, colorr …). */
  channels: Record<string, Key[]> = {};
  /** Spare / promoted parameters (subnets, digital assets, wrangles). */
  spare: ParmDef[] = [];
  /** Locked parameters (Lock Parameter): `scene.setParm` and `scene.setKey` refuse to change them. */
  lockedParms?: string[];
  /** Frozen output while the lock flag is on. */
  locked?: any;
  // ------- runtime only (not saved)
  sig?: string;
  out?: any[];
  error?: string;
  warning?: string;
  cookMs = 0;
  cookCount = 0;
  timeDep = false;
  state?: any;

  constructor(id: string, name: string, type: string, parent: Network | null) {
    this.id = id;
    this.name = name;
    this.type = type;
    this.parent = parent;
  }

  get def(): NodeDef {
    const d = registry.get(this.type);
    if (!d) throw new Error(`Unknown node type ${this.type}`);
    return d;
  }
  get context(): Context {
    return this.def.context;
  }
  get scene(): Scene {
    return this.parent!.scene;
  }
  path(): string {
    if (!this.parent) return '/';
    const up = this.parent.owner.path();
    return (up === '/' ? '' : up) + '/' + this.name;
  }
  /** Parm definitions, spare parms included; multiparms are followed by their instance parms (joint1, r1 …). */
  allParms(): ParmDef[] {
    return expandParms(this.spare.length ? [...this.def.parms, ...this.spare] : this.def.parms, this);
  }
  parmDef(name: string): ParmDef | undefined {
    return this.allParms().find((p) => p.name === name);
  }
  /** Source node + output index of input `i`. */
  inputConn(i: number): { node: Node; out: number } | null {
    const s = this.inputs[i];
    if (!s) return null;
    const [id, out] = s.split(':');
    const node = this.scene.nodesById.get(id);
    return node ? { node, out: +(out ?? 0) } : null;
  }
  /** Nodes that read from this node. */
  outputs(): Node[] {
    return this.parent ? [...this.parent.nodes.values()].filter((n) => n.inputs.some((s) => s?.split(':')[0] === this.id)) : [];
  }
  isDisplayed(): boolean {
    return !!this.flags.display;
  }
}

// ===================================================================================== networks

export class Network {
  owner: Node;
  context: Context;
  nodes = new Map<string, Node>();
  /** Network boxes and sticky notes (opaque to the core; drawn by the network editor). */
  boxes: any[] = [];
  notes: any[] = [];

  constructor(owner: Node, context: Context) {
    this.owner = owner;
    this.context = context;
  }
  get scene(): Scene {
    return (this.owner as any)._scene ?? this.owner.scene;
  }
  path(): string {
    return this.owner.path();
  }
  list(): Node[] {
    return [...this.nodes.values()];
  }
  byName(name: string): Node | undefined {
    for (const n of this.nodes.values()) if (n.name === name) return n;
  }
  uniqueName(want: string): string {
    want = want.replace(/[^\w.-]/g, '_') || 'node';
    if (!this.byName(want)) return want;
    const stem = want.replace(/\d+$/, '');
    for (let i = 1; ; i++) if (!this.byName(stem + i)) return stem + i;
  }

  /** Creates a node; `type` may be short ('box') or full ('sop/box'). */
  add(type: string, opts: { name?: string; x?: number; y?: number; parms?: Record<string, ParmValue> } = {}): Node {
    const key = type.includes('/') ? type : defKey(this.context, type);
    const def = registry.get(key);
    if (!def) throw new Error(`Unknown node type: ${key}`);
    if (def.context !== this.context) throw new Error(`${def.label} can't be created in a ${CONTEXT_INFO[this.context].label} network`);
    const scene = this.scene;
    const n = new Node(scene.newId(), this.uniqueName(opts.name ?? def.type + '1'), key, this);
    n.x = opts.x ?? 0;
    n.y = opts.y ?? 0;
    // no position given: step down from the origin to the first free slot (like Houdini's auto-placement)
    if (opts.x === undefined && opts.y === undefined)
      while (this.list().some((o) => Math.abs(o.x - n.x) < 100 && Math.abs(o.y - n.y) < 40)) n.y += 70;
    if (opts.parms) Object.assign(n.parms, structuredClone(opts.parms));
    this.nodes.set(n.id, n);
    scene.nodesById.set(n.id, n);
    if (def.childContext) {
      n.net = new Network(n, def.childContext);
      def.initChildren?.(n, scene);
    }
    // first node in a single-display network gets the display flag
    if (this.context !== 'obj' && this.context !== 'root' && !this.displayNode()) n.flags.display = n.flags.render = true;
    if (this.context === 'obj') n.flags.display = true;
    scene.touch();
    return n;
  }

  remove(node: Node): void {
    if (this.context === 'root') throw new Error(`/${node.name} can't be deleted`);
    const scene = this.scene;
    const drop = (n: Node) => { scene.nodesById.delete(n.id); n.net?.nodes.forEach(drop); };
    drop(node);
    this.nodes.delete(node.id);
    for (const n of this.nodes.values()) {
      n.inputs = n.inputs.map((s) => (s?.split(':')[0] === node.id ? null : s));
      trimInputs(n);
    }
    if (node.flags.display && this.context !== 'obj') {
      const next = this.list().at(-1);
      if (next) next.flags.display = next.flags.render = true;
    }
    scene.touch();
  }

  /** Nodes with the display flag (one per network except /obj). */
  displayNode(): Node | null {
    for (const n of this.nodes.values()) if (n.flags.display) return n;
    return null;
  }
  renderNode(): Node | null {
    for (const n of this.nodes.values()) if (n.flags.render) return n;
    return this.displayNode();
  }
  setDisplay(node: Node, on = true): void {
    if (this.context === 'obj') node.flags.display = on;
    else for (const n of this.nodes.values()) n.flags.display = n.flags.render = n === node;
    this.scene.touch();
  }
  /** Output node `idx` of a subnet (Output SOP), else the display node. */
  outputNode(idx = 0): Node | null {
    for (const n of this.nodes.values()) if (n.def.type === 'output' && +(n.parms.outputidx ?? 0) === idx) return n;
    return idx === 0 ? this.displayNode() : null;
  }

  /** True if `a` is `b` or (transitively) reads from `b`. */
  dependsOn(a: Node, b: Node, seen = new Set<Node>()): boolean {
    if (a === b) return true;
    if (seen.has(a)) return false; // also guards cycles already present in loaded files
    seen.add(a);
    return a.inputs.some((_, i) => { const c = a.inputConn(i); return !!c && this.dependsOn(c.node, b, seen); });
  }
  connect(src: Node, dst: Node, idx: number, out = 0): void {
    if (src.parent !== this || dst.parent !== this) throw new Error('Nodes are in different networks');
    if (this.dependsOn(src, dst)) throw new Error('Connection would create a cycle');
    while (dst.inputs.length < idx) dst.inputs.push(null);
    dst.inputs[idx] = out ? `${src.id}:${out}` : src.id;
    this.scene.touch();
  }
  disconnect(dst: Node, idx: number): void {
    dst.inputs[idx] = null;
    trimInputs(dst);
    this.scene.touch();
  }
}

function trimInputs(n: Node) {
  while (n.inputs.length && n.inputs[n.inputs.length - 1] === null) n.inputs.pop();
}

// ===================================================================================== serialization types

export type NodeJSON = {
  id: string; name: string; type: string; x: number; y: number;
  parms?: Record<string, ParmValue>; inputs?: (string | null)[]; flags?: Flags;
  color?: string; comment?: string; exprLang?: string; channels?: Record<string, Key[]>; spare?: ParmDef[];
  lockedParms?: string[]; locked?: GeometryJSON; children?: NetworkJSON;
};
export type NetworkJSON = { nodes: NodeJSON[]; boxes?: any[]; notes?: any[] };
export type SceneJSON = {
  format: 'nodeforge'; version: 2; frame: number; fps: number; range: [number, number];
  assets?: AssetDef[]; root: NetworkJSON;
  /** Plain-JSON scene data owned by UI features (e.g. takes). */
  extras?: Record<string, unknown>;
};
export type GeometryJSON = {
  /** Packed prims are `[pts, closed, packedIndex, m]`, indexing `packed`. */
  points: Record<string, Attrib>; prims: ([number[], boolean] | [number[], boolean, number, number[]])[]; primAttribs: Record<string, Attrib>;
  vertexAttribs?: Record<string, Attrib>; packed?: GeometryJSON[];
  /** Dense volumes, or `{ kind, … }` entries written by a registered `volumeCodecs` entry (e.g. sparse grids). */
  detail: Record<string, unknown>; volumes?: (DenseVolumeJSON | ({ kind: string } & Record<string, unknown>))[];
};
type DenseVolumeJSON = { kind?: undefined; name: string; res: number[]; min: number[]; max: number[]; data: number[]; background?: number };

/**
 * Custom volume serializers, tried in order before the dense fallback. `encode` returns null for volumes it doesn't
 * handle. Feature packs register theirs at import time (src/vol/sparse.ts keeps VDBs sparse in scene files).
 */
export const volumeCodecs: { kind: string; encode: (v: Volume) => Record<string, unknown> | null; decode: (j: Record<string, unknown>) => Volume }[] = [];

function volumeToJSON(v: Volume): NonNullable<GeometryJSON['volumes']>[number] {
  for (const c of volumeCodecs) {
    const j = c.encode(v);
    if (j) return { ...j, kind: c.kind };
  }
  return { name: v.name, res: v.res, min: v.min, max: v.max, data: Array.from(v.data), background: v.background };
}
function volumeFromJSON(v: NonNullable<GeometryJSON['volumes']>[number]): Volume {
  if (v.kind) {
    const c = volumeCodecs.find((x) => x.kind === v.kind);
    if (!c) throw new Error(`Unknown volume format "${v.kind}" in file`);
    return c.decode(v);
  }
  const d = v as DenseVolumeJSON;
  const vol = new Volume(d.name, d.res as any, d.min as any, d.max as any, Float32Array.from(d.data));
  vol.background = d.background ?? 0;
  return vol;
}

export function geoToJSON(g: Geometry): GeometryJSON {
  const shared = new Map<Geometry, number>(), packed: GeometryJSON[] = [];
  const prims = g.prims.map((p): GeometryJSON['prims'][number] => {
    if (!p.packed) return [p.pts, p.closed];
    let i = shared.get(p.packed.geo);
    if (i === undefined) shared.set(p.packed.geo, (i = packed.push(geoToJSON(p.packed.geo)) - 1));
    return [p.pts, p.closed, i, p.packed.m];
  });
  return {
    points: g.points, prims, primAttribs: g.primAttribs, detail: g.detail,
    ...(Object.keys(g.vertexAttribs).length ? { vertexAttribs: g.vertexAttribs } : {}),
    ...(packed.length ? { packed } : {}),
    volumes: g.volumes.map(volumeToJSON),
  };
}
export function geoFromJSON(j: GeometryJSON): Geometry {
  const g = new Geometry();
  const packed = (j.packed ?? []).map(geoFromJSON);
  g.points = structuredClone(j.points);
  g.primAttribs = structuredClone(j.primAttribs ?? {});
  g.vertexAttribs = structuredClone(j.vertexAttribs ?? {});
  g.prims = (j.prims ?? []).map(([pts, closed, pk, m]) => (pk !== undefined && packed[pk] ? { pts: [...pts], closed, packed: { geo: packed[pk], m: [...m!] } } : { pts: [...pts], closed }));
  g.validateVertexAttribs();
  g.detail = structuredClone(j.detail ?? {});
  g.volumes = (j.volumes ?? []).map(volumeFromJSON);
  return g;
}

// ===================================================================================== scene

const MANAGERS: [string, Context][] = [['obj', 'obj'], ['ch', 'chop'], ['img', 'cop'], ['mat', 'mat'], ['out', 'rop'], ['stage', 'lop'], ['tasks', 'top']];

for (const [name, ctx] of MANAGERS)
  defineNode({ context: 'root', type: name, label: `/${name}`, inputs: 0, parms: [], childContext: ctx, hidden: true, noCache: true });
defineNode({ context: 'root', type: 'root', label: 'Root', inputs: 0, parms: [], hidden: true });

const TIME_RE = /\$(F|FF|T)\b|\b(ch[a-z]*|point|prim|detail|bbox|centroid|npoints|nprims)\s*\(/;
/** Empty geometry handed to unconnected SOP inputs, per node and input slot. */
const emptyInputs = new WeakMap<Node, Geometry[]>();

export class Scene {
  root: Node;
  frame = 1;
  fps = 24;
  range: [number, number] = [1, 240];
  /** Bumped on every edit; simulations reset when it changes. */
  version = 0;
  assets = new Map<string, AssetDef>();
  /** Plain-JSON data saved with the scene for features outside the core (keyed by feature, e.g. `takes`). */
  extras: Record<string, unknown> = {};
  nodesById = new Map<string, Node>();
  private idc = 0;
  private cooking = new Set<Node>();

  constructor() {
    this.root = new Node('root', '', 'root/root', null);
    (this.root as any)._scene = this;
    this.root.net = new Network(this.root, 'root');
    this.nodesById.set('root', this.root);
    MANAGERS.forEach(([name], i) => this.root.net!.add(name, { name, x: i * 160 }));
  }

  newId(): string {
    let id: string;
    do id = 'n' + ++this.idc; while (this.nodesById.has(id));
    return id;
  }
  touch(): void {
    this.version++;
  }
  /** A manager network: obj, mat, out, img, ch, stage, tasks. */
  mgr(name: string): Network {
    return this.root.net!.byName(name)!.net!;
  }
  get obj(): Network {
    return this.mgr('obj');
  }

  // ------------------------------------------------------------------------------- paths

  /** Resolves an absolute path, or a path relative to `from` ('../box1'; a bare name also finds a sibling). */
  node(path: string, from?: Node): Node | null {
    path = path.trim();
    if (!path) return null;
    const walk = (start: Node, parts: string[]) => {
      let cur: Node | null = start;
      for (const s of parts) {
        if (!cur) return null;
        if (s === '' || s === '.') continue;
        if (s === '..') cur = cur.parent?.owner ?? null;
        else cur = cur.net?.byName(s) ?? null;
      }
      return cur;
    };
    if (path.startsWith('/')) return walk(this.root, path.split('/'));
    if (!from) return null;
    const parts = path.split('/');
    return walk(from, parts) ?? (from.parent ? walk(from.parent.owner, parts) : null);
  }

  /** All nodes below a network, depth first. */
  *walk(net: Network = this.root.net!): Generator<Node> {
    for (const n of net.nodes.values()) {
      yield n;
      if (n.net) yield* this.walk(n.net);
    }
  }

  // ------------------------------------------------------------------------------- parameters

  /** Sets a raw value (number, expression string …). A multiparm's value is its instance count. Locked parms throw. */
  setParm(node: Node, name: string, value: ParmValue): void {
    if (node.lockedParms?.includes(name)) throw new Error(`${node.path()}: parameter "${name}" is locked`);
    const d = node.parmDef(name);
    if (d?.type === 'multi') {
      // a typo must not wipe every instance: the count has to be a plain number
      if (value === '' || !Number.isFinite(Number(value))) throw new Error(`${node.path()}: "${name}" needs a number of instances, not "${value}"`);
      resizeMulti(node, d, Number(value));
    } else node.parms[name] = value;
    this.touch();
  }

  /** Evaluated parms for cooking. Multiparms give one object per instance (p.joints[0].joint); instance parms have no own key. */
  evalParms(node: Node, frame = this.frame): Record<string, any> {
    const out: Record<string, any> = {};
    let timeDep = false;
    // other languages (Python) are matched loosely: anything mentioning frame/time or a channel reference counts
    const re = node.exprLang && node.exprLang !== 'hscript' ? /frame|time|\bch\w*\s*\(|eval/ : TIME_RE;
    const timeRef = (r: unknown) => typeof r === 'string' && re.test(r);
    for (const d of node.allParms()) {
      if (!d.multi) out[d.name] = this.evalParm(node, d, frame, 0);
      const raw = node.parms[d.name];
      if (!timeDep && (timeRef(raw) || (Array.isArray(raw) && raw.some(timeRef)))) timeDep = true;
      if (!timeDep) for (const c of channelNames(d)) if ((node.channels[c]?.length ?? 0) > 1) timeDep = true;
    }
    node.timeDep = timeDep;
    return out;
  }

  parm(node: Node, name: string, frame = this.frame): any {
    const d = node.parmDef(name);
    if (!d) throw new Error(`${node.path()}: no parameter "${name}"`);
    return this.evalParm(node, d, frame, 0);
  }

  evalParm(node: Node, d: ParmDef, frame: number, depth: number): any {
    const raw = node.parms[d.name] ?? d.default;
    const chans = channelNames(d);
    switch (d.type) {
      case 'float': return clampParm(d, this.comp(node, chans[0], raw, frame, depth));
      case 'int': return clampParm(d, Math.round(this.comp(node, chans[0], raw, frame, depth)));
      case 'multi': return Array.from({ length: multiCount(d, node) }, (_, i) =>
        Object.fromEntries(instanceParms(d, i + 1).map((x, k) => [instKey(d.template![k]), this.evalParm(node, x, frame, depth)])));
      case 'toggle': return !!this.comp(node, chans[0], raw, frame, depth);
      case 'vec2': case 'vec3': case 'vec4': case 'color': {
        const arr = Array.isArray(raw) ? raw : [raw];
        return chans.map((c, k) => this.comp(node, c, arr[k] ?? 0, frame, depth));
      }
      case 'string': case 'path': return this.expandString(String(raw ?? ''), node, frame, depth);
      case 'ramp': return isRamp(raw) ? raw : d.default;
      case 'button': case 'separator': case 'label': return 0;
      default: return raw;
    }
  }

  private comp(node: Node, chan: string, raw: unknown, frame: number, depth: number): number {
    const keys = node.channels[chan];
    if (keys?.length) return evalChannel(keys, frame);
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'boolean') return +raw;
    const s = String(raw ?? '').trim();
    if (s === '') return 0;
    if (!Number.isNaN(Number(s))) return Number(s);
    if (depth > 32) throw new Error('Expression references are too deep (cycle?)');
    const r = Number(this.evalExpression(s, node, frame, depth));
    if (!Number.isFinite(r)) throw new Error(`Expression "${s}" did not give a number`);
    return r;
  }

  private exprVars(node: Node, frame: number): Record<string, unknown> {
    return {
      $F: frame, $FF: frame, $T: (frame - 1) / this.fps, $FPS: this.fps, $FSTART: this.range[0], $FEND: this.range[1],
      $RFSTART: this.range[0], $RFEND: this.range[1], $OS: node.name, $HIP: '', $JOB: '', $PI: Math.PI,
      D_XMIN: 'xmin', D_XMAX: 'xmax', D_YMIN: 'ymin', D_YMAX: 'ymax', D_ZMIN: 'zmin', D_ZMAX: 'zmax',
      D_XSIZE: 'xsize', D_YSIZE: 'ysize', D_ZSIZE: 'zsize',
    };
  }

  /** HScript-style functions available in parameter expressions. */
  private exprFns(node: Node, frame: number, depth: number): Record<string, unknown> {
    const geo = (path: string): Geometry => {
      const n = this.node(path, node);
      if (!n) throw new Error(`No node "${path}"`);
      if (depth > 16) throw new Error('Expression references are too deep (cycle?)');
      const g = n.context === 'obj' ? this.objectGeometry(n, frame) : this.cook(n, frame);
      if (!(g instanceof Geometry)) throw new Error(`"${path}" has no geometry`);
      return g;
    };
    const attr = (g: Geometry, cls: 'point' | 'prim', name: string, i: number, k: number) => {
      const a = g.attribs(cls)[name];
      if (!a) return 0;
      return a.data[i * a.size + k] ?? 0;
    };
    const bbox = (path: string, which: string) => {
      const { min, max } = geo(path).bbox();
      const ax = which[0] as 'x' | 'y' | 'z', kind = which.slice(1);
      return kind === 'min' ? min[ax] : kind === 'max' ? max[ax] : max[ax] - min[ax];
    };
    const ext = Object.fromEntries(Object.entries(exprExtensions).map(([k, f]) => [k, f(this, node, frame)]));
    return {
      ...ext,
      ch: (p: string) => this.ch(node, p, frame, depth + 1),
      chf: (p: string) => this.ch(node, p, frame, depth + 1),
      chi: (p: string) => Math.round(this.ch(node, p, frame, depth + 1)),
      chs: (p: string) => String(this.chAny(node, p, frame, depth + 1)),
      chramp: (p: string, t: number) => { const r = this.chAny(node, p, frame, depth + 1); return isRamp(r) ? evalRamp(r, t) : 0; },
      point: (path: string, pt: number, name: string, k = 0) => attr(geo(path), 'point', name, pt, k),
      prim: (path: string, pr: number, name: string, k = 0) => attr(geo(path), 'prim', name, pr, k),
      detail: (path: string, name: string, k = 0) => { const v = geo(path).detail[name]; return Array.isArray(v) ? v[k] : v ?? 0; },
      npoints: (path: string) => geo(path).numPoints,
      nprims: (path: string) => geo(path).prims.length,
      bbox,
      centroid: (path: string, axis: string | number) => {
        const ax = typeof axis === 'number' ? 'xyz'[axis] : String(axis).replace('D_', '').toLowerCase()[0];
        return (bbox(path, ax + 'min') + bbox(path, ax + 'max')) / 2;
      },
      opname: (path: string) => this.node(path, node)?.name ?? '',
      opfullpath: (path: string) => this.node(path, node)?.path() ?? '',
    };
  }

  /** Evaluates one parameter expression in the node's expression language. */
  evalExpression(src: string, node: Node, frame: number, depth = 0): unknown {
    if (node.exprLang && node.exprLang !== 'hscript') {
      const lang = exprLanguages[node.exprLang];
      if (!lang) throw new Error(`Expression language "${node.exprLang}" is not available`);
      return lang(src, { scene: this, node, frame });
    }
    return evalExpr(src, this.exprVars(node, frame), this.exprFns(node, frame, depth));
  }

  /** Expands backtick expressions and $F/$F4/$OS/$T variables in a string parm. */
  expandString(raw: string, node: Node, frame: number, depth = 0): string {
    if (!raw.includes('`') && !raw.includes('$')) return raw;
    let s = raw.replace(/`([^`]*)`/g, (_, e) => String(this.evalExpression(e, node, frame, depth + 1)));
    s = s.replace(/\$F(\d)/g, (_, d) => String(Math.round(frame)).padStart(+d, '0'));
    s = s.replace(/\$(OS|FF|F|T|FPS|HIP|JOB)\b/g, (_, v) => {
      const vars = this.exprVars(node, frame);
      return String(vars['$' + v]);
    });
    return s;
  }

  /** ch("path/parm"): number. Vector components by channel name (tx, sizey, colorr). */
  ch(node: Node, path: string, frame: number, depth: number): number {
    const v = this.chAny(node, path, frame, depth);
    if (typeof v === 'boolean') return +v;
    if (typeof v !== 'number') throw new Error(`ch("${path}") is not numeric`);
    return v;
  }

  chAny(node: Node, path: string, frame: number, depth: number): any {
    const i = path.lastIndexOf('/');
    const target = i < 0 ? node : this.node(path.slice(0, i), node);
    if (!target) throw new Error(`ch(): no node in "${path}"`);
    const pname = path.slice(i + 1);
    const defs = target.allParms();
    const d = defs.find((p) => p.name === pname);
    if (d?.type === 'multi') return multiCount(d, target);
    if (d) {
      const v = this.evalParm(target, d, frame, depth);
      return Array.isArray(v) ? v[0] : v;
    }
    for (const pd of defs) {
      const k = channelNames(pd).indexOf(pname);
      if (k >= 0) return this.evalParm(target, pd, frame, depth)[k];
    }
    throw new Error(`ch(): no parameter "${path}"`);
  }

  /** Sets (or replaces) a keyframe on a channel. */
  setKey(node: Node, chan: string, f: number, v: number): void {
    const locked = node.lockedParms?.length ? node.allParms().find((d) => node.lockedParms!.includes(d.name) && channelNames(d).includes(chan)) : undefined;
    if (locked) throw new Error(`${node.path()}: parameter "${locked.name}" is locked`);
    const old = node.channels[chan]?.find((k) => k.f === f); // re-keying keeps interpolation and slope
    const keys = (node.channels[chan] ?? []).filter((k) => k.f !== f);
    keys.push({ ...old, f, v });
    node.channels[chan] = keys.sort((a, b) => a.f - b.f);
    this.touch();
  }
  deleteChannels(node: Node, parm: ParmDef): void {
    for (const c of channelNames(parm)) delete node.channels[c];
    this.touch();
  }

  // ------------------------------------------------------------------------------- cooking

  /** Empty value for a context's outputs. */
  emptyFor(context: Context): any {
    return context === 'sop' ? new Geometry() : null;
  }

  /** Cooks a node and returns output `out` (Geometry for SOPs). Errors are stored on the node. */
  cook(node: Node, frame = this.frame, out = 0): any {
    return this.cookOutputs(node, frame)[out] ?? this.emptyFor(node.context);
  }

  cookOutputs(node: Node, frame = this.frame): any[] {
    const def = node.def;
    if (node.flags.lock && node.locked !== undefined) return [node.locked];
    if (this.cooking.has(node)) {
      node.error = 'Cook dependency loop';
      return [this.emptyFor(def.context)];
    }
    this.cooking.add(node);
    const t0 = performance.now();
    try {
      if (node.flags.bypass && def.inputs > 0) {
        const c = node.inputConn(0);
        node.error = undefined;
        node.sig = undefined; // the cached output is now the pass-through, not this node's result
        return (node.out = [c ? this.cook(c.node, frame, c.out) : this.emptyFor(def.context)]);
      }
      // every declared input gets a slot (null when unconnected; SOPs then get empty geometry), as ARCHITECTURE.md promises
      const n = def.inputs === Infinity ? node.inputs.length : def.inputs;
      let inputs: any[] = [];
      for (let i = 0; i < n; i++) {
        const c = node.inputConn(i);
        inputs.push(c ? this.cook(c.node, frame, c.out) : null);
      }
      if (def.inputs === Infinity) inputs = inputs.filter((v) => v !== null && v !== undefined);
      const p = this.evalParms(node, frame);
      const timeDep = !!def.timeDependent?.(p);
      node.timeDep ||= timeDep || inputs.some((_, i) => node.inputConn(i)?.node.timeDep);
      const cacheable = !def.noCache && !def.childContext;
      const sig = cacheable ? JSON.stringify(p) + '|' + inputs.map(uidOf).join(',') + (timeDep ? '|f' + frame : '') : undefined;
      if (sig !== undefined && sig === node.sig && node.out) return node.out;
      const min = def.minInputs ?? 0;
      for (let i = 0; i < min; i++) if (inputs[i] === null || inputs[i] === undefined) throw new Error(`Input ${i + 1} (${def.inputLabels?.[i] ?? 'input'}) is not connected`);
      if (def.context === 'sop') {
        // one empty geometry per node slot: a stable uid keeps nodes that cache by input uid (attribvop …) cached
        let empties = emptyInputs.get(node);
        if (!empties) emptyInputs.set(node, (empties = []));
        inputs = inputs.map((v, i) => v ?? (empties![i] ??= new Geometry()));
      }
      node.warning = undefined;
      const res = def.cook ? def.cook(inputs, p, this.cookContext(node, frame)) : null;
      node.out = (def.outputs ?? 1) > 1 ? res : [res];
      // nodes that rebuild prims without knowing about vertex attributes leave them stale; drop those instead of misindexing
      for (const o of node.out!) if (o instanceof Geometry) o.validateVertexAttribs();
      node.sig = sig;
      node.error = undefined;
      node.cookCount++;
      return node.out!;
    } catch (e) {
      node.error = e instanceof Error ? e.message : String(e);
      node.sig = undefined;
      return (node.out = Array.from({ length: def.outputs ?? 1 }, () => this.emptyFor(def.context)));
    } finally {
      node.cookMs = performance.now() - t0;
      this.cooking.delete(node);
    }
  }

  cookContext(node: Node, frame: number): CookContext {
    return {
      scene: this, node, frame, time: (frame - 1) / this.fps, fps: this.fps,
      input: (i, f = frame) => { const c = node.inputConn(i); return c ? this.cook(c.node, f, c.out) : null; },
      parm: (name, f = frame) => this.parm(node, name, f),
      child: (idx = 0, f = frame) => {
        const out = node.net?.outputNode(idx);
        return out ? this.cook(out, f) : this.emptyFor(node.net?.context ?? 'sop');
      },
      warn: (msg) => { node.warning = msg; },
    };
  }

  /** Cooks input `idx` of the node that owns `net` (used by Subnet Input nodes). */
  cookOwnerInput(net: Network, idx: number, frame: number): any {
    const c = net.owner.inputConn(idx);
    return c ? this.cook(c.node, frame, c.out) : this.emptyFor(net.context);
  }

  // ------------------------------------------------------------------------------- objects

  /** All object-level nodes (inside /obj, including object subnets). */
  objects(net: Network = this.obj): Node[] {
    const out: Node[] = [];
    for (const n of net.nodes.values()) {
      out.push(n);
      if (n.net?.context === 'obj') out.push(...this.objects(n.net));
    }
    return out;
  }

  localTransform(obj: Node, frame = this.frame): Matrix4 {
    const has = (n: string) => !!obj.parmDef(n);
    if (!has('t')) return new Matrix4();
    const t = this.parm(obj, 't', frame), r = this.parm(obj, 'r', frame);
    const s = has('s') ? this.parm(obj, 's', frame) : [1, 1, 1], us = has('scale') ? this.parm(obj, 'scale', frame) : 1;
    const pv = has('p') ? this.parm(obj, 'p', frame) : [0, 0, 0];
    return composeSRT(t, r, s.map((v: number) => v * us), pv);
  }

  /** Object transform including parent objects (input 0) and containing object subnets. */
  worldTransform(obj: Node, frame = this.frame, depth = 0): Matrix4 {
    const m = this.localTransform(obj, frame);
    if (depth > 64) return m;
    const parent = obj.inputConn(0)?.node ?? (obj.parent?.owner.context === 'obj' ? obj.parent.owner : null);
    return parent ? this.worldTransform(parent, frame, depth + 1).multiply(m) : m;
  }

  /** Displayed SOP geometry of a geometry object (null for cameras, lights …). */
  objectGeometry(obj: Node, frame = this.frame): Geometry | null {
    if (obj.net?.context !== 'sop') return null;
    const d = obj.net.displayNode();
    return d ? this.cook(d, frame) : new Geometry();
  }

  // ------------------------------------------------------------------------------- serialization

  nodeToJSON(n: Node): NodeJSON {
    const j: NodeJSON = { id: n.id, name: n.name, type: n.type, x: Math.round(n.x), y: Math.round(n.y) };
    if (Object.keys(n.parms).length) j.parms = structuredClone(n.parms);
    if (n.inputs.length) j.inputs = [...n.inputs];
    if (Object.values(n.flags).some(Boolean)) j.flags = { ...n.flags };
    if (n.color) j.color = n.color;
    if (n.exprLang) j.exprLang = n.exprLang;
    if (n.comment) j.comment = n.comment;
    if (Object.keys(n.channels).length) j.channels = structuredClone(n.channels);
    if (n.spare.length) j.spare = n.spare.map((p) => ({ ...p, hideWhen: undefined }));
    if (n.lockedParms?.length) j.lockedParms = [...n.lockedParms];
    if (n.flags.lock && n.locked instanceof Geometry) j.locked = geoToJSON(n.locked);
    if (n.net) j.children = this.netToJSON(n.net); // asset instances keep their (possibly edited) contents
    return j;
  }

  netToJSON(net: Network): NetworkJSON {
    return { nodes: net.list().map((n) => this.nodeToJSON(n)), boxes: structuredClone(net.boxes), notes: structuredClone(net.notes) };
  }

  /**
   * Adds nodes from JSON into `net`. With `fresh`, ids are regenerated (paste, asset instances) and only
   * connections inside the pasted set survive. Returns the created nodes.
   */
  loadNetwork(net: Network, j: NetworkJSON, fresh = false): Node[] {
    if (!j || !Array.isArray(j.nodes)) throw new Error('Bad network data');
    const idMap = new Map<string, string>();
    const created: [Node, NodeJSON][] = [];
    for (const nj of j.nodes) {
      if (typeof nj.type !== 'string' || !registry.has(nj.type)) throw new Error(`Unknown node type in file: ${nj.type}`);
      const id = fresh || this.nodesById.has(nj.id) || typeof nj.id !== 'string' ? this.newId() : nj.id;
      idMap.set(String(nj.id), id);
      const n = new Node(id, net.uniqueName(String(nj.name ?? 'node')), nj.type, net);
      n.x = +nj.x || 0;
      n.y = +nj.y || 0;
      n.parms = nj.parms && typeof nj.parms === 'object' ? structuredClone(nj.parms) : {};
      n.flags = { ...(nj.flags ?? {}) };
      n.color = nj.color;
      if (typeof nj.exprLang === 'string' && nj.exprLang) n.exprLang = nj.exprLang;
      n.comment = nj.comment;
      n.channels = nj.channels ? structuredClone(nj.channels) : {};
      n.spare = Array.isArray(nj.spare) ? nj.spare : [];
      if (Array.isArray(nj.lockedParms)) n.lockedParms = nj.lockedParms.filter((s) => typeof s === 'string');
      if (nj.locked) n.locked = geoFromJSON(nj.locked);
      net.nodes.set(id, n);
      this.nodesById.set(id, n);
      const def = n.def;
      if (def.childContext) {
        n.net = new Network(n, def.childContext);
        if (nj.children) this.loadNetwork(n.net, nj.children, fresh);
        else if (def.asset) this.loadNetwork(n.net, def.asset.contents, true);
        else def.initChildren?.(n, this);
      }
      created.push([n, nj]);
    }
    for (const [n, nj] of created)
      n.inputs = (nj.inputs ?? []).map((s) => {
        if (typeof s !== 'string') return null;
        const [id, out] = s.split(':');
        const mapped = idMap.get(id) ?? (fresh ? undefined : this.nodesById.has(id) ? id : undefined);
        return mapped ? (out ? `${mapped}:${out}` : mapped) : null;
      });
    if (!fresh) {
      net.boxes = Array.isArray(j.boxes) ? structuredClone(j.boxes) : [];
      net.notes = Array.isArray(j.notes) ? structuredClone(j.notes) : [];
    }
    this.touch();
    return created.map(([n]) => n);
  }

  toJSON(): SceneJSON {
    return {
      format: 'nodeforge', version: 2, frame: this.frame, fps: this.fps, range: [...this.range],
      assets: [...this.assets.values()], root: this.netToJSON(this.root.net!),
      ...(Object.keys(this.extras).length ? { extras: structuredClone(this.extras) } : {}),
    };
  }

  /** Replaces the whole scene. Validates before discarding the current state. */
  load(data: unknown): void {
    let d = data as SceneJSON;
    if (!d || (d as any).format !== 'nodeforge') throw new Error('Not a Nodeforge scene file');
    if ((d as any).version === 1) d = upgradeV1(d as any);
    if (!d.root || !Array.isArray(d.root.nodes)) throw new Error('Scene file has no node data');
    // install embedded assets first so their types resolve
    for (const a of d.assets ?? []) this.installAsset(a);
    const fresh = new Scene();
    fresh.assets = this.assets;
    const rootNet = fresh.root.net!;
    rootNet.nodes.clear();
    fresh.nodesById = new Map([['root', fresh.root]]);
    fresh.loadNetwork(rootNet, d.root);
    MANAGERS.forEach(([name], i) => { if (!rootNet.byName(name)) rootNet.add(name, { name, x: i * 160 }); });
    this.root = fresh.root;
    (this.root as any)._scene = this;
    this.nodesById = fresh.nodesById;
    this.idc = Math.max(0, ...[...this.nodesById.keys()].map((k) => parseInt(k.slice(1)) || 0));
    this.frame = Number.isFinite(d.frame) ? d.frame : 1;
    this.fps = d.fps > 0 ? d.fps : 24;
    this.range = Array.isArray(d.range) && d.range.length === 2 ? [+d.range[0], +d.range[1]] : [1, 240];
    this.extras = d.extras && typeof d.extras === 'object' ? structuredClone(d.extras) : {};
    this.touch();
  }

  // ------------------------------------------------------------------------------- digital assets

  installAsset(a: AssetDef): NodeDef {
    if (!a || typeof a.type !== 'string' || !a.contents) throw new Error('Bad asset definition');
    this.assets.set(defKey(a.context, a.type), a);
    return defineNode({
      context: a.context, type: a.type, label: a.label, category: a.category ?? 'Digital Assets',
      inputs: a.inputs, minInputs: 0, parms: a.parms, childContext: a.context, asset: a, help: a.help,
      initChildren: (node, scene) => void scene.loadNetwork(node.net!, a.contents, true),
      cook: (_i, _p, ctx) => ctx.child(0),
    });
  }

  /** Turns a subnet into a digital asset type; the subnet becomes its first instance. */
  createAsset(subnet: Node, type: string, label: string): AssetDef {
    if (!subnet.net) throw new Error('Only subnetworks can become digital assets');
    type = type.trim().replace(/\W/g, '_').toLowerCase();
    if (!type) throw new Error('Asset needs an operator name');
    const a: AssetDef = {
      context: subnet.net.context, type, label: label || type, inputs: Math.max(1, subnet.def.inputs === Infinity ? 1 : subnet.def.inputs),
      parms: subnet.spare.map((p) => ({ ...p })), contents: this.netToJSON(subnet.net), version: 1,
    };
    if (registry.has(defKey(a.context, a.type)) && !registry.get(defKey(a.context, a.type))!.asset) throw new Error(`"${type}" is a built-in node type`);
    this.installAsset(a);
    subnet.type = defKey(a.context, a.type);
    subnet.spare = [];
    this.touch();
    return a;
  }

  /** Saves an instance's current contents as the asset definition ("Save Node Type"). */
  saveAssetFromNode(node: Node): void {
    const a = node.def.asset;
    if (!a || !node.net) throw new Error('Not a digital asset instance');
    a.contents = this.netToJSON(node.net);
    a.version++;
    this.touch();
  }

  /** Replaces an instance's contents with the definition ("Match Current Definition"). */
  matchAsset(node: Node): void {
    const a = node.def.asset;
    if (!a || !node.net) return;
    for (const n of node.net.list()) node.net.remove(n);
    this.loadNetwork(node.net, a.contents, true);
  }
}

// ===================================================================================== helpers

/** Houdini default SRT order with "Rx Ry Rz" rotation (X applied first), around a pivot. */
export function composeSRT(t: number[], rDeg: number[], s: number[], pivot: number[] = [0, 0, 0]): Matrix4 {
  const r = rDeg.map((d) => (d * Math.PI) / 180);
  const q = new Quaternion().setFromEuler(new Euler(r[0], r[1], r[2], 'ZYX'));
  const pv = new Vector3(pivot[0], pivot[1], pivot[2]);
  return new Matrix4()
    .compose(new Vector3(t[0], t[1], t[2]).add(pv), q, new Vector3(s[0], s[1], s[2]))
    .multiply(new Matrix4().makeTranslation(-pv.x, -pv.y, -pv.z));
}

/** v1 files were a single flat SOP network: wrap it in /obj/geo1. */
function upgradeV1(d: any): SceneJSON {
  const rename: Record<string, string> = { transform: 'xform', wrangle: 'attribwrangle' };
  const nodes = (d.nodes ?? []).map((n: any) => ({
    ...n,
    type: 'sop/' + (rename[n.type] ?? n.type),
    flags: n.id === d.display ? { display: true, render: true } : undefined,
  }));
  return {
    format: 'nodeforge', version: 2, frame: d.frame, fps: d.fps, range: d.range,
    root: {
      nodes: [
        { id: 'm_obj', name: 'obj', type: 'root/obj', x: 0, y: 0, children: { nodes: [{ id: 'g_geo1', name: 'geo1', type: 'obj/geo', x: 0, y: 0, flags: { display: true }, children: { nodes } }] } },
      ],
    },
  };
}

export type { Key, ParmDef, ParmValue, Ramp };
export { parmSize };
