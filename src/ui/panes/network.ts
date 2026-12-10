import type { App } from '../../app.ts';
import { CONTEXT_INFO, defKey, nodeDefs, registry, type Flags, type Network, type Node, type NodeDef, type NetworkJSON, type NodeJSON } from '../../core/scene.ts';
import { Geometry, type AttribClass } from '../../core/geometry.ts';
import { Stage } from '../../lop/stage.ts';
import { drag, esc, h, isTyping } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { showMenu, type MenuItem } from '../menu.ts';
import { registerPane } from '../panes.ts';
import { formDialog } from '../dialog.ts';
import {
  addDot, fuzzyRank, layoutPositions, NODE_SHAPES, nodeShape, pruneDots, quickMark, removeDots, setNodeShape, setQuickMark, wireDots, type Dot,
} from './ui_logic.ts';
import './network.css';

/** dataTransfer type used to drag node types into the network editor (Asset Browser). */
export const NODE_DRAG_TYPE = 'application/x-nodeforge-type';

const W = 110, H = 28; // SOP-style node body (ports top/bottom)
const VHDR = 24, VROW = 16, VMINW = 150; // VOP node header and port rows (ports left/right)
const BOXHDR = 22;

type Pt = { x: number; y: number };
type View = { x: number; y: number; z: number };
export type NetBox = { id: string; x: number; y: number; w: number; h: number; title: string; color: string; nodes: string[]; collapsed?: boolean };
export type NetNote = { id: string; x: number; y: number; w: number; h: number; text: string; color: string };
/** A drawn wire: from output `out` of `src` (at `a`) through its dots to input `idx` of `dst` (at `b`); `ah`/`bh` = horizontal ends. */
type Wire = { src: Node; out: number; dst: Node; idx: number; a: Pt; ah: boolean; b: Pt; bh: boolean; dots: Dot[] };

/** Node / box / note colour palette (Z menu, right-click > Set Color). */
export const PALETTE: [string, string][] = [
  ['Default', ''], ['White', '#d8d8d8'], ['Light Gray', '#a8a8a8'], ['Dark Gray', '#5c5c5c'], ['Black', '#262626'],
  ['Red', '#c84b4b'], ['Orange', '#d9843c'], ['Yellow', '#d8c040'], ['Lime', '#9cc84b'], ['Green', '#4ba05c'], ['Teal', '#3fa59c'],
  ['Cyan', '#4bb4d8'], ['Blue', '#4b74c8'], ['Indigo', '#6a5ccc'], ['Purple', '#9b5cc8'], ['Pink', '#d064a8'], ['Brown', '#8c6440'],
];
const MGR_ICON: Record<string, string> = { obj: 'geo', mat: 'mat', out: 'rop', img: 'cop', ch: 'chop', stage: 'lop', tasks: 'top' };
/** Icon name for a node (manager nodes at / get their context's glyph). */
export const nodeIcon = (n: Node): string | undefined => n.def.icon ?? (n.context === 'root' ? MGR_ICON[n.name] : n.context === 'obj' ? 'geo' : undefined);

let clipboard: NetworkJSON | null = null;
const uid = () => Math.random().toString(36).slice(2, 9);

// Tab menu favorites and recent node types are user preferences (like Houdini's), so they live in localStorage, not the scene.
const FAV = 'nodeforge.tab.favorites', RECENT = 'nodeforge.tab.recent';
const prefs = (key: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
};
const savePrefs = (key: string, v: string[]) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* full storage: a lost pin is harmless */ } };
/** Pinned node type keys ('sop/box'), shared by the Tab menu and the Asset Browser. */
export const favorites = (): string[] => prefs(FAV);
export function toggleFavorite(key: string): void {
  const f = favorites();
  savePrefs(FAV, f.includes(key) ? f.filter((k) => k !== key) : [...f, key]);
}
const pushRecent = (key: string) => savePrefs(RECENT, [key, ...prefs(RECENT).filter((k) => k !== key)].slice(0, 20));

const LOCK_BADGE = '<svg viewBox="0 0 16 16" width="100%" height="100%"><circle cx="8" cy="8" r="7" fill="#c8423c" stroke="#000" stroke-width=".8"/><rect x="4.8" y="7.2" width="6.4" height="4.8" rx=".8" fill="#fff"/><path d="M6.2 7.4V6a1.8 1.8 0 0 1 3.6 0v1.4" stroke="#fff" stroke-width="1.3" fill="none"/></svg>';
const BYPASS_BADGE = '<svg viewBox="0 0 16 16" width="100%" height="100%"><circle cx="8" cy="8" r="7" fill="#e6c63a" stroke="#000" stroke-width=".8"/><path d="M4.6 11.4l6.8-6.8" stroke="#000" stroke-width="2" stroke-linecap="round"/></svg>';

// ------------------------------------------------------------------------------------ node geometry

const isVop = (n: Node) => n.context === 'vop';
const slotCount = (n: Node) => (n.def.inputs === Infinity ? n.inputs.length + 1 : n.def.inputs);
const outCount = (n: Node) => n.def.outputs ?? 1;
const inLabel = (n: Node, i: number) => n.def.inputLabels?.[i] ?? (n.def.inputs === Infinity ? `input${i + 1}` : `Input ${i + 1}`);
const outLabel = (n: Node, o: number) => n.def.outputLabels?.[o] ?? (outCount(n) > 1 ? `Output ${o + 1}` : 'Output');
const vopWidth = new WeakMap<NodeDef, number>();

/** Node body size in canvas units. */
export function nodeSize(n: Node): { w: number; h: number } {
  if (!isVop(n)) return { w: W, h: H };
  let w = vopWidth.get(n.def);
  if (!w) {
    const len = (a: string[] | undefined, d: string) => Math.max(d.length, ...(a ?? []).map((s) => s.length));
    w = Math.max(VMINW, (len(n.def.inputLabels, 'input10') + len(n.def.outputLabels, 'Output')) * 6.3 + 44);
    vopWidth.set(n.def, w);
  }
  return { w: Math.max(w, n.name.length * 7.4 + 64), h: VHDR + Math.max(slotCount(n), outCount(n), 1) * VROW + 6 };
}
/** Canvas position of input port `i` (wires end here). */
export function inPos(n: Node, i: number): Pt {
  if (isVop(n)) return { x: n.x, y: n.y + VHDR + VROW * i + VROW / 2 };
  return { x: n.x + (W * (i + 1)) / (slotCount(n) + 1), y: n.y };
}
/** Canvas position of output port `o` (wires start here). */
export function outPos(n: Node, o = 0): Pt {
  if (isVop(n)) return { x: n.x + nodeSize(n).w, y: n.y + VHDR + VROW * o + VROW / 2 };
  return { x: n.x + (W * (o + 1)) / (outCount(n) + 1), y: n.y + H };
}

/** Bezier control points: leaves `a` downwards (or rightwards when `ah`), enters `b` from above (or the left). */
function ctrl(a: Pt, ah: boolean, b: Pt, bh: boolean): [Pt, Pt] {
  const d = Math.max(28, (ah || bh ? Math.abs(b.x - a.x) : Math.abs(b.y - a.y)) / 2);
  return [ah ? { x: a.x + d, y: a.y } : { x: a.x, y: a.y + d }, bh ? { x: b.x - d, y: b.y } : { x: b.x, y: b.y - d }];
}
function pathD(a: Pt, ah: boolean, b: Pt, bh: boolean): string {
  const [c, d] = ctrl(a, ah, b, bh);
  return `M${a.x},${a.y} C${c.x},${c.y} ${d.x},${d.y} ${b.x},${b.y}`;
}
type Seg = { a: Pt; ah: boolean; b: Pt; bh: boolean };
/** Bezier segments of a wire; dots keep the flow direction of the destination (down, or right in VOPs). */
function segs(w: Wire): Seg[] {
  const pts = [w.a, ...w.dots, w.b];
  return pts.slice(1).map((b, i) => ({ a: pts[i], ah: i ? w.bh : w.ah, b, bh: w.bh }));
}
const wireD = (w: Wire) => segs(w).map((s, i) => { const [c, d] = ctrl(s.a, s.ah, s.b, s.bh); return `${i ? '' : `M${s.a.x},${s.a.y} `}C${c.x},${c.y} ${d.x},${d.y} ${s.b.x},${s.b.y}`; }).join(' ');
function segPts(s: Seg, steps = 16): Pt[] {
  const { a, b } = s, [c, d] = ctrl(a, s.ah, b, s.bh), out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t, k0 = u * u * u, k1 = 3 * u * u * t, k2 = 3 * u * t * t, k3 = t * t * t;
    out.push({ x: k0 * a.x + k1 * c.x + k2 * d.x + k3 * b.x, y: k0 * a.y + k1 * c.y + k2 * d.y + k3 * b.y });
  }
  return out;
}
const wirePts = (w: Wire): Pt[] => segs(w).flatMap((s) => segPts(s));
/** Distance from `p` to the wire and the index of the closest segment (= where a new dot goes in `w.dots`). */
function wireHit(w: Wire, p: Pt): { d: number; seg: number } {
  let best = { d: Infinity, seg: 0 };
  segs(w).forEach((s, k) => {
    const pts = segPts(s);
    for (let i = 1; i < pts.length; i++) { const d = segDist(p, pts[i - 1], pts[i]); if (d < best.d) best = { d, seg: k }; }
  });
  return best;
}
function segDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
function segsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
}

/** Info-window lines for one cooked output (geometry, USD stage, or anything else). */
function outputSummary(v: unknown): string[] {
  if (v instanceof Geometry) {
    const g = v, packed = g.prims.filter((p) => p.packed).length, open = g.prims.filter((p) => !p.packed && !p.closed).length;
    const L = [`<b>${g.numPoints.toLocaleString()}</b> points · <b>${g.prims.length.toLocaleString()}</b> primitives · <b>${g.numVertices.toLocaleString()}</b> vertices` +
      (packed || open ? ` <span class="muted">(${(g.prims.length - packed - open).toLocaleString()} polygons, ${open.toLocaleString()} polylines, ${packed.toLocaleString()} packed)</span>` : '')];
    const attrs = (set: Record<string, { size: number; type?: string }>) =>
      Object.entries(set).filter(([k]) => !k.startsWith('group:')).map(([k, a]) => `${esc(k)}<span class="muted">${a.type === 'string' ? ' (s)' : a.size > 1 ? `[${a.size}]` : ''}</span>`).join(', ');
    for (const [label, set] of [['Point', g.points], ['Vertex', g.vertexAttribs], ['Primitive', g.primAttribs]] as const) {
      const s = attrs(set);
      if (s) L.push(`${label} attributes: ${s}`);
    }
    if (Object.keys(g.detail).length) L.push(`Detail attributes: ${esc(Object.keys(g.detail).join(', '))}`);
    const groups = (['point', 'vertex', 'prim'] as AttribClass[]).flatMap((c) => g.groupNames(c).map((name) => `${esc(name)} <span class="muted">(${c} · ${(g.group(c, name) ?? []).filter(Boolean).length})</span>`));
    if (groups.length) L.push(`Groups: ${groups.join(', ')}`);
    if (g.volumes.length) L.push(`Volumes: ${g.volumes.map((vol) => `${esc(vol.name || 'volume')} <span class="muted">${vol.res.join('×')}</span>`).join(', ')}`);
    if (g.numPoints) {
      const b = g.bbox(), f = (a: number[]) => a.map((x) => x.toFixed(2)).join(', ');
      L.push(`Bounds: ${f(b.min.toArray())} → ${f(b.max.toArray())} <span class="muted">size ${f(b.max.clone().sub(b.min).toArray())}</span>`);
    }
    return L;
  }
  if (v instanceof Stage) {
    const types = new Map<string, number>();
    for (const p of v.flat().prims.values()) if (p.type) types.set(p.type, (types.get(p.type) ?? 0) + 1);
    return [`USD stage: <b>${v.prims.size}</b> prims${types.size ? ` <span class="muted">(${[...types].map(([t, c]) => `${c} ${esc(t)}`).join(', ')})</span>` : ''}`];
  }
  if (v === null || v === undefined) return ['<span class="muted">No output cooked yet</span>'];
  const o = v as Record<string, unknown>;
  if (typeof o.width === 'number' && typeof o.height === 'number') return [`Image: ${o.width}×${o.height}`];
  if (Array.isArray(v)) return [`${v.length} items`];
  return [`Output: ${esc(Object.keys(o).slice(0, 8).join(', ') || typeof v)}`];
}

// ------------------------------------------------------------------------------------ pane

export class NetworkPane {
  private app: App;
  private el: HTMLElement;
  private canvas: HTMLDivElement;
  private back: HTMLDivElement; // network boxes and sticky notes
  private svg: SVGSVGElement; // wires
  private dotLayer: HTMLDivElement; // network dots
  private layer: HTMLDivElement; // nodes
  private over: SVGSVGElement; // temp wire, selection band, cut line
  private crumbs: HTMLDivElement;
  private search: HTMLInputElement;
  private mini: HTMLCanvasElement;
  private ctxLabel: HTMLDivElement;
  private toggles: Record<'info' | 'cook' | 'mini', HTMLButtonElement>;
  private views = new Map<string, View>();
  private els = new Map<string, { el: HTMLDivElement; sig: string; x: number; y: number }>();
  private extras = new Map<string, HTMLElement>();
  private shownNet: Network | null = null;
  private crumbKey = '';
  private wires: Wire[] = [];
  private mouse = { x: 100, y: 100 };
  private wire: { from?: { node: Node; out: number }; to?: { node: Node; idx: number }; x: number; y: number } | null = null;
  private band: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private cut: Pt[] | null = null;
  private insert: Wire | null = null;
  private picked = new Set<string>(); // selected box / note / dot ids
  private found = new Set<Node>();
  private yHeld = false;
  private showInfo = false;
  private showCook = false;
  private cookMax = 1;
  private showMini = false;
  private pendingFrame = false;
  private miniMap = { s: 1, ox: 0, oy: 0 };
  private menu: HTMLElement | null = null;
  private info: HTMLElement | null = null;
  private pendingWire: { node: Node; out: number } | null = null;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const svg = (cls: string) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.classList.add(cls); return s; };
    this.svg = svg('nw-wires');
    this.over = svg('nw-over');
    this.back = h('div', { className: 'nw-back' });
    this.dotLayer = h('div', { className: 'nw-dots' });
    this.layer = h('div', { className: 'nw-layer' });
    this.canvas = h('div', { className: 'nw-canvas' }, this.back, this.svg, this.dotLayer, this.layer, this.over);
    this.ctxLabel = h('div', { className: 'nw-ctx' });
    this.mini = h('canvas', { className: 'nw-mini', width: 200, height: 130, hidden: true, title: 'Network overview (click to pan)' });
    this.el = h('div', { className: 'nw-area', tabIndex: 0 }, this.canvas, this.ctxLabel, this.mini);
    this.crumbs = h('div', { className: 'nw-crumbs' });
    this.search = h('input', { type: 'text', className: 'nw-search', placeholder: 'Find node  ( ` )', 'aria-label': 'Find node by name' });
    const tog = (label: string, title: string, fn: () => void) => h('button', { className: 'nw-tb', title, 'aria-label': title, onclick: fn }, label);
    this.toggles = {
      info: tog('ⓘ', 'Show node info (point counts, cook time)', () => { this.showInfo = !this.showInfo; this.render(); }),
      cook: tog('⏱', 'Cook time overlay (bar per node, relative to the slowest)', () => { this.showCook = !this.showCook; this.render(); }),
      mini: tog('▣', 'Show network overview', () => { this.showMini = !this.showMini; this.render(); }),
    };
    host.append(h('div', { className: 'nw-bar' }, this.crumbs, h('span', { className: 'grow' }), this.search, this.toggles.info, this.toggles.cook, this.toggles.mini), this.el);

    this.el.addEventListener('pointerdown', (e) => this.onDown(e));
    this.el.addEventListener('pointermove', (e) => {
      const r = this.el.getBoundingClientRect();
      this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    this.el.addEventListener('pointerover', (e) => {
      const t = e.target as HTMLElement, n = this.nodeAt(t);
      if (n && !t.dataset.flag && !t.classList.contains('nw-port')) (t.closest('.nw-node') as HTMLElement).title = this.tip(n);
    });
    this.el.addEventListener('dblclick', (e) => this.onDblClick(e));
    this.el.addEventListener('contextmenu', (e) => this.onContext(e));
    this.el.addEventListener('wheel', (e) => {
      if ((e.target as HTMLElement).closest('.nw-tab, textarea')) return;
      e.preventDefault();
      const v = this.view, r = this.el.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const z = Math.min(3, Math.max(0.1, v.z * Math.exp(-e.deltaY * 0.0015)));
      v.x = mx - ((mx - v.x) * z) / v.z;
      v.y = my - ((my - v.y) * z) / v.z;
      v.z = z;
      this.applyView();
    }, { passive: false });
    this.el.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes(NODE_DRAG_TYPE)) e.preventDefault(); });
    this.el.addEventListener('drop', (e) => {
      const def = registry.get(e.dataTransfer?.getData(NODE_DRAG_TYPE) ?? '');
      if (!def) return;
      e.preventDefault();
      const r = this.el.getBoundingClientRect();
      this.createNode(def, { x: e.clientX - r.left, y: e.clientY - r.top }, false);
    });
    this.mini.addEventListener('pointerdown', (e) => this.onMiniDown(e));
    this.search.addEventListener('input', () => this.find(this.search.value));
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && this.found.size) { const ns = [...this.found]; this.app.select(ns); this.frame(ns); }
      if (e.key === 'Escape') { this.search.value = ''; this.find(''); this.el.focus(); }
    });
    const keyup = (e: KeyboardEvent) => { if (e.key.toLowerCase() === 'y') this.setCutMode(false); };
    const blur = () => this.setCutMode(false);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    this.off.push(() => window.removeEventListener('keyup', keyup), () => window.removeEventListener('blur', blur));
    for (const evt of ['changed', 'selection', 'loaded', 'frame'] as const) this.off.push(app.on(evt, () => this.render()));
    this.off.push(app.on('cwd', () => {
      const fresh = !this.views.has(this.net.path());
      this.found.clear();
      this.search.value = '';
      this.render();
      if (fresh) this.frameAll();
    }));
    new ResizeObserver(() => this.render()).observe(this.el);
    this.render();
    queueMicrotask(() => this.frameAll());
  }

  get net(): Network {
    return this.app.cwd;
  }
  private get view(): View {
    const key = this.net.path();
    let v = this.views.get(key);
    if (!v) this.views.set(key, (v = { x: 60, y: 60, z: 1 }));
    return v;
  }
  private get boxes(): NetBox[] {
    return this.net.boxes as NetBox[];
  }
  private get notes(): NetNote[] {
    return this.net.notes as NetNote[];
  }

  dispose(): void {
    this.off.forEach((f) => f());
    this.info?.remove();
  }
  show(): void {
    this.render();
    if (this.pendingFrame) this.frameAll();
  }

  private nodeAt(t: EventTarget | null): Node | null {
    const id = (t as HTMLElement | null)?.closest?.<HTMLElement>('.nw-node')?.dataset.id;
    return id ? this.app.scene.nodesById.get(id) ?? null : null;
  }
  private toCanvas(cx: number, cy: number): Pt {
    const r = this.el.getBoundingClientRect(), v = this.view;
    return { x: (cx - r.left - v.x) / v.z, y: (cy - r.top - v.y) / v.z };
  }
  private mouseCanvas(): Pt {
    const v = this.view;
    return { x: (this.mouse.x - v.x) / v.z, y: (this.mouse.y - v.y) / v.z };
  }
  private center(n: Node): Pt {
    const s = nodeSize(n);
    return { x: n.x + s.w / 2, y: n.y + s.h / 2 };
  }
  /** Ids of nodes hidden inside collapsed network boxes. */
  private hiddenMap(): Map<string, NetBox> {
    const m = new Map<string, NetBox>();
    for (const b of this.boxes) if (b.collapsed) for (const id of b.nodes) m.set(id, b);
    return m;
  }
  private visibleNodes(): Node[] {
    const hid = this.hiddenMap();
    return this.net.list().filter((n) => !hid.has(n.id));
  }
  private selected(): Node[] {
    return this.app.selection.filter((n) => n.parent === this.net);
  }

  // ------------------------------------------------------------------------------------ actions

  setDisplay(n: Node): void {
    this.net.setDisplay(n, this.net.context === 'obj' ? !n.flags.display : true);
    this.app.changed();
  }
  toggleFlag(n: Node, flag: 'bypass' | 'lock' | 'template'): void {
    const on = !n.flags[flag];
    // like Houdini, flag hotkeys and menu entries apply to the whole selection when the node is part of it
    for (const m of this.app.selection.includes(n) ? this.selected() : [n]) {
      m.flags[flag] = on;
      if (flag === 'lock') m.locked = on ? this.app.scene.cook(m) : undefined;
    }
    this.app.scene.touch();
    this.app.changed();
  }

  deleteSelected(): void {
    const sel = this.selected();
    const before = this.boxes.length + this.notes.length;
    this.net.boxes = this.boxes.filter((b) => !this.picked.has(b.id));
    this.net.notes = this.notes.filter((n) => !this.picked.has(n.id));
    const dots = removeDots(this.app.scene, this.picked);
    this.picked.clear();
    if (!sel.length && !dots && before === this.boxes.length + this.notes.length) return;
    for (const node of sel) {
      // splice out: reconnect first input to whatever this node fed (Houdini behavior)
      const src = node.inputs[0] ?? null;
      for (const n of this.net.list()) if (!sel.includes(n)) n.inputs = n.inputs.map((i) => (i?.split(':')[0] === node.id ? src : i));
      const wasDisplay = node.flags.display;
      try {
        this.net.remove(node);
      } catch (e) {
        this.app.status((e as Error).message, 'error');
        continue;
      }
      const srcNode = src ? this.app.scene.nodesById.get(src.split(':')[0]) : null;
      if (wasDisplay && srcNode && this.net.context !== 'obj') this.net.setDisplay(srcNode);
    }
    for (const b of this.boxes) b.nodes = b.nodes.filter((id) => this.net.nodes.has(id));
    pruneDots(this.app.scene);
    this.app.select([]);
    this.app.changed();
  }

  /** Adds node JSON as fresh nodes offset by (dx, dy). Display flags are dropped except in /obj. */
  private addCopies(nodes: NodeJSON[], dx: number, dy: number): Node[] {
    const obj = this.net.context === 'obj';
    const json = nodes.map((n) => ({ ...n, x: n.x + dx, y: n.y + dy, flags: obj ? n.flags : { ...n.flags, display: false, render: false } }));
    const sc = this.app.scene, created = sc.loadNetwork(this.net, { nodes: json }, true);
    if (!obj && this.net.context !== 'root' && !this.net.displayNode() && created.length) this.net.setDisplay(created.at(-1)!);
    created.forEach((n, i) => { const s = nodeShape(sc, nodes[i]); if (s !== 'rect') setNodeShape(sc, n, s); }); // shapes are keyed by id
    return created;
  }
  copy(): void {
    const sel = this.selected();
    if (!sel.length) return;
    clipboard = { nodes: sel.map((n) => this.app.scene.nodeToJSON(n)) };
    this.app.status(`Copied ${sel.length} node(s)`);
  }
  paste(): void {
    if (!clipboard?.nodes.length) return;
    try {
      const c = this.mouseCanvas();
      const x0 = Math.min(...clipboard.nodes.map((n) => n.x)), y0 = Math.min(...clipboard.nodes.map((n) => n.y));
      this.app.select(this.addCopies(clipboard.nodes, c.x - x0, c.y - y0));
      this.app.changed();
    } catch (e) {
      this.app.status((e as Error).message, 'error');
    }
  }

  /** Houdini "L": lays out the selection (or everything) by dependency, rows top→bottom (columns left→right in VOPs). */
  layout(): void {
    const sel = this.selected();
    const list = sel.length > 1 ? sel : this.visibleNodes();
    if (!list.length) return;
    const items = list.map((n) => ({ id: n.id, x: n.x, y: n.y, ...nodeSize(n), ins: n.inputs.map((_, i) => n.inputConn(i)?.node.id ?? '') }));
    const pos = layoutPositions(items, this.net.context === 'vop');
    for (const n of list) Object.assign(n, pos.get(n.id));
    this.fitBoxes(list);
    this.app.changed();
  }

  /**
   * Shift+A: lines the selection up with the current node, as a row or a column (whichever it already is closer to),
   * keeping the order along the line and pushing apart nodes that would overlap.
   */
  align(): void {
    const sel = this.selected(), cur = this.app.current;
    if (sel.length < 2 || !cur || !sel.includes(cur)) return this.app.status('Select two or more nodes to align (the last one selected stays put)', 'warn');
    const span = (k: 'x' | 'y') => Math.max(...sel.map((n) => n[k])) - Math.min(...sel.map((n) => n[k]));
    const row = span('x') >= span('y'), k = row ? 'x' : 'y';
    const order = [...sel].sort((a, b) => a[k] - b[k] || a.id.localeCompare(b.id)), c = order.indexOf(cur);
    const gap = (n: Node) => (row ? nodeSize(n).w + (isVop(n) ? 30 : 100) : nodeSize(n).h + 20); // SOP names sit right of the node
    for (const n of order) if (row) n.y = cur.y; else n.x = cur.x;
    // push overlapping nodes away from the current one, which stays put
    for (let i = c + 1; i < order.length; i++) order[i][k] = Math.max(order[i][k], order[i - 1][k] + gap(order[i - 1]));
    for (let i = c - 1; i >= 0; i--) order[i][k] = Math.min(order[i][k], order[i + 1][k] - gap(order[i]));
    this.fitBoxes(sel);
    this.app.changed();
  }

  /** Ctrl+1–5: remembers the current network and view. */
  setMark(slot: number): void {
    const v = this.view;
    setQuickMark(this.app.scene, slot, { path: this.net.path(), ...v });
    this.app.commit(); // saved with the scene, without a full 'changed' redraw
    this.app.status(`Quick mark ${slot} set: ${this.net.path()}`);
  }
  /** 1–5: jumps to a quick mark. */
  jumpMark(slot: number): void {
    const m = quickMark(this.app.scene, slot), net = m && this.app.scene.node(m.path)?.net;
    if (!m || !net) return this.app.status(m ? `Quick mark ${slot}: ${m.path} no longer exists` : `Quick mark ${slot} is not set (Ctrl+${slot} sets it)`, 'warn');
    this.views.set(m.path, { x: m.x, y: m.y, z: m.z });
    if (net === this.net) this.render();
    else this.app.setCwd(net);
    this.app.status(`Quick mark ${slot}: ${m.path}`);
  }

  /** Frames the given nodes (default: everything) in the view. */
  frame(nodes: Node[] = this.visibleNodes(), extra: { x: number; y: number; w: number; h: number }[] = []): void {
    const r = this.el.getBoundingClientRect();
    if (!r.width) return void (this.pendingFrame = true);
    this.pendingFrame = false;
    const rects = [...nodes.map((n) => { const s = nodeSize(n); return { x: n.x - 24, y: n.y, w: s.w + (isVop(n) ? 24 : 120), h: s.h + 12 }; }), ...extra];
    if (!rects.length) return;
    const x0 = Math.min(...rects.map((q) => q.x)), y0 = Math.min(...rects.map((q) => q.y));
    const x1 = Math.max(...rects.map((q) => q.x + q.w)), y1 = Math.max(...rects.map((q) => q.y + q.h));
    const v = this.view;
    v.z = Math.min(1.4, Math.max(0.12, Math.min((r.width - 60) / (x1 - x0), (r.height - 60) / (y1 - y0))));
    v.x = (r.width - (x1 - x0) * v.z) / 2 - x0 * v.z;
    v.y = (r.height - (y1 - y0) * v.z) / 2 - y0 * v.z;
    this.render();
  }
  frameAll(): void {
    this.frame(this.visibleNodes(), [...this.boxes.map((b) => ({ ...b, h: b.collapsed ? BOXHDR : b.h })), ...this.notes]);
  }

  private find(q: string): void {
    q = q.trim().toLowerCase();
    this.found = new Set(q ? this.net.list().filter((n) => n.name.toLowerCase().includes(q) || n.def.label.toLowerCase().includes(q)) : []);
    this.render();
  }

  private setCutMode(on: boolean): void {
    this.yHeld = on;
    this.el.classList.toggle('cutting', on);
  }

  /** Network box around the selection (Shift+O), or an empty one at the mouse. */
  addBox(): void {
    const sel = this.selected();
    let x: number, y: number, w = 320, hgt = 220;
    if (sel.length) {
      const rs = sel.map((n) => ({ n, s: nodeSize(n) }));
      x = Math.min(...rs.map(({ n }) => n.x)) - 30;
      y = Math.min(...rs.map(({ n }) => n.y)) - 20 - BOXHDR;
      w = Math.max(...rs.map(({ n, s }) => n.x + s.w + (isVop(n) ? 0 : 100))) + 20 - x;
      hgt = Math.max(...rs.map(({ n, s }) => n.y + s.h + (isVop(n) ? 18 : 0))) + 20 - y;
    } else ({ x, y } = this.mouseCanvas());
    for (const b of this.boxes) b.nodes = b.nodes.filter((id) => !sel.some((n) => n.id === id));
    const b: NetBox = { id: 'box_' + uid(), x, y, w, h: hgt, title: `Network Box ${this.boxes.length + 1}`, color: '#56687a', nodes: sel.map((n) => n.id) };
    this.boxes.push(b);
    this.picked = new Set([b.id]);
    this.app.changed();
  }
  /** Sticky note at the mouse (Shift+P). */
  addNote(): void {
    const c = this.mouseCanvas();
    const n: NetNote = { id: 'note_' + uid(), x: c.x, y: c.y, w: 210, h: 120, text: '', color: '#d9cc7a' };
    this.notes.push(n);
    this.picked = new Set([n.id]);
    this.app.changed();
    queueMicrotask(() => this.extras.get(n.id)?.querySelector('textarea')?.focus());
  }

  /** Grows boxes so they keep containing their member nodes (Houdini auto-fit). */
  private fitBoxes(moved: Node[]): void {
    const ids = new Set(moved.map((n) => n.id));
    for (const b of this.boxes) {
      if (b.collapsed || !b.nodes.some((id) => ids.has(id))) continue;
      for (const id of b.nodes) {
        const n = this.net.nodes.get(id);
        if (!n) continue;
        const s = nodeSize(n), x0 = n.x - 16, y0 = n.y - 16 - BOXHDR, x1 = n.x + s.w + (isVop(n) ? 16 : 70), y1 = n.y + s.h + 16;
        if (x0 < b.x) { b.w += b.x - x0; b.x = x0; }
        if (y0 < b.y) { b.h += b.y - y0; b.y = y0; }
        b.w = Math.max(b.w, x1 - b.x);
        b.h = Math.max(b.h, y1 - b.y);
      }
    }
  }
  /** Nodes dropped inside another (expanded) box join it; others keep their box. */
  private updateMembership(nodes: Node[]): void {
    for (const n of nodes) {
      const c = this.center(n);
      const into = this.boxes.findLast((b) => !b.collapsed && c.x > b.x && c.x < b.x + b.w && c.y > b.y + BOXHDR && c.y < b.y + b.h);
      if (!into || into.nodes.includes(n.id)) continue;
      for (const b of this.boxes) b.nodes = b.nodes.filter((id) => id !== n.id);
      into.nodes.push(n.id);
    }
  }

  private setColor(c: string): void {
    for (const n of this.selected()) n.color = c || undefined;
    for (const b of this.boxes) if (this.picked.has(b.id)) b.color = c || '#56687a';
    for (const n of this.notes) if (this.picked.has(n.id)) n.color = c || '#d9cc7a';
    this.app.changed();
  }
  private setShape(s: string): void {
    for (const n of this.selected()) setNodeShape(this.app.scene, n, s);
    this.app.changed();
  }
  /** Houdini "C" (colour swatches) and "Z" (node shapes) palettes at the mouse. */
  private openPalette(kind: 'color' | 'shape'): void {
    const r = this.el.getBoundingClientRect();
    const pal = h('div', { className: 'nw-palette' + (kind === 'shape' ? ' shapes' : ''), role: 'menu', 'aria-label': kind === 'shape' ? 'Node shape' : 'Node color' });
    if (kind === 'shape')
      for (const [s, label] of NODE_SHAPES)
        pal.append(h('button', { title: label, 'aria-label': label, onclick: () => { close(); this.setShape(s); } }, h('i', { className: `nw-shape sh-${s}` })));
    else for (const [label, c] of PALETTE) {
      const b = pal.appendChild(h('button', { className: c ? '' : 'none', title: label, 'aria-label': label, onclick: () => { close(); this.setColor(c); } }));
      if (c) b.style.background = c;
    }
    const close = () => { pal.remove(); window.removeEventListener('pointerdown', outside, true); };
    const outside = (e: PointerEvent) => { if (!pal.contains(e.target as globalThis.Node)) close(); };
    document.body.append(pal);
    pal.style.left = Math.min(r.left + this.mouse.x, innerWidth - pal.offsetWidth - 4) + 'px';
    pal.style.top = Math.min(r.top + this.mouse.y, innerHeight - pal.offsetHeight - 4) + 'px';
    window.addEventListener('pointerdown', outside, true);
  }

  onKey(e: KeyboardEvent): boolean {
    if (isTyping(e)) return false;
    const k = e.key, lk = k.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
    const slot = e.shiftKey || e.altKey ? 0 : +(/^Digit([1-5])$/.exec(e.code)?.[1] ?? 0); // quick marks
    if (k === 'Tab') return this.openTabMenu(), true;
    if (k === 'Delete' || k === 'Backspace') return this.deleteSelected(), true;
    if (ctrl) {
      if (slot) return this.setMark(slot), true;
      if (lk === 'c') return this.copy(), true;
      if (lk === 'x') return this.copy(), this.deleteSelected(), true;
      if (lk === 'v') return this.paste(), true;
      if (lk === 'a') return this.app.select(this.visibleNodes()), true;
      return false;
    }
    if (e.altKey) return false;
    if (e.shiftKey) {
      if (lk === 'o') return this.addBox(), true;
      if (lk === 'p') return this.addNote(), true;
      if (lk === 'a') return this.align(), true;
      if (lk === 'c') return void this.app.run('node.collapse'), true;
      return false;
    }
    if (slot) return this.jumpMark(slot), true;
    const cur = this.app.current?.parent === this.net ? this.app.current : null;
    switch (lk) {
      case 'enter': case 'i': if (cur?.net) this.app.dive(cur); return true;
      case 'u': this.app.up(); return true;
      case 'f': { const s = this.selected(); if (s.length) this.frame(s); else this.frameAll(); return true; }
      case 'h': this.frameAll(); return true;
      case 'l': this.layout(); return true;
      case 'r': if (cur) this.setDisplay(cur); return true;
      case 'q': if (cur) this.toggleFlag(cur, 'bypass'); return true;
      case 'z': this.openPalette('shape'); return true;
      case 'c': this.openPalette('color'); return true;
      case 'y': this.setCutMode(true); return true;
      case '`': this.search.focus(); this.search.select(); return true;
      case 'escape': this.picked.clear(); this.closeTabMenu(); this.render(); return true;
    }
    return false;
  }

  // ------------------------------------------------------------------------------------ pointer

  private onDown(e: PointerEvent): void {
    const t = e.target as HTMLElement;
    if (this.menu && !this.menu.contains(t)) this.closeTabMenu();
    if (this.menu?.contains(t) || t.tagName === 'TEXTAREA') return;
    this.el.focus({ preventScroll: true });
    const x0 = e.clientX, y0 = e.clientY, start = this.toCanvas(x0, y0);

    if (e.button === 0 && this.yHeld) return this.cutDrag(start);
    if (e.button === 0 && t.dataset.dot) return this.dotDown(t.dataset.dot, e);
    const part = t.dataset.part;
    const boxEl = t.closest<HTMLElement>('[data-box]'), noteEl = t.closest<HTMLElement>('[data-note]');
    if (e.button === 0 && (boxEl || noteEl) && part) {
      const item = boxEl ? this.boxes.find((b) => b.id === boxEl.dataset.box) : this.notes.find((n) => n.id === noteEl!.dataset.note);
      if (!item) return;
      if (part === 'tog') { (item as NetBox).collapsed = !(item as NetBox).collapsed; return this.app.changed(); }
      this.picked = e.shiftKey ? new Set([...this.picked, item.id]) : new Set([item.id]);
      if (part === 'resize') {
        const s = { w: item.w, h: item.h };
        return drag((m) => { item.w = Math.max(80, s.w + (m.clientX - x0) / this.view.z); item.h = Math.max(50, s.h + (m.clientY - y0) / this.view.z); this.render(); }, () => this.app.changed());
      }
      // clicking a box title selects its contents, so dragging moves them and Delete removes them (Houdini)
      const members = boxEl ? this.net.list().filter((n) => (item as NetBox).nodes.includes(n.id)) : [];
      this.app.select(members, e.shiftKey);
      this.render();
      const starts = [item, ...members].map((o) => ({ o, x: o.x, y: o.y }));
      let moved = false;
      return drag((m) => {
        moved = true;
        for (const s of starts) { s.o.x = s.x + (m.clientX - x0) / this.view.z; s.o.y = s.y + (m.clientY - y0) / this.view.z; }
        this.render();
      }, () => moved && this.app.changed());
    }

    const node = this.nodeAt(t);
    if (e.button === 1 && node) return this.showInfo_(node, e);
    if (e.button === 2) return;
    if (!node) {
      if (e.button === 0 && !e.altKey) return this.bandSelect(start, e);
      if (e.button === 0) {
        // Alt+click a wire: drop a dot there (purely visual routing), then drag it
        const hit = this.wires.map((w) => ({ w, ...wireHit(w, start) })).sort((a, b) => a.d - b.d)[0];
        if (hit && hit.d < 8 / this.view.z) return this.addDotAt(hit.w, hit.seg, start, e);
      }
      const v = this.view, p0 = { x: v.x, y: v.y };
      return drag((m) => { v.x = p0.x + m.clientX - x0; v.y = p0.y + m.clientY - y0; this.applyView(); });
    }
    if (e.button !== 0) return;
    if (t.classList.contains('nw-port')) return this.portDrag(node, t, e);
    const flag = t.dataset.flag as 'display' | 'bypass' | 'lock' | 'template' | undefined;
    if (flag) return flag === 'display' ? this.setDisplay(node) : this.toggleFlag(node, flag);

    // clicking into the selection keeps picked dots so they move with it
    if (!e.shiftKey && !e.ctrlKey) this.picked = new Set(this.app.selection.includes(node) ? [...this.picked].filter((id) => id.startsWith('dot_')) : []);
    if (e.ctrlKey) this.app.select(this.app.selection.includes(node) ? this.app.selection.filter((n) => n !== node) : [...this.app.selection, node]);
    else if (e.shiftKey) this.app.select([node], true);
    else if (!this.app.selection.includes(node)) this.app.select([node]);
    else this.app.select([...this.app.selection.filter((n) => n !== node), node]);
    let moving = this.selected();
    if (!moving.includes(node)) return;
    if (e.altKey) {
      // Alt-drag duplicates the selection and drags the copies
      try {
        moving = this.addCopies(moving.map((n) => this.app.scene.nodeToJSON(n)), 0, 0);
        this.app.select(moving);
        this.app.changed(false);
      } catch (err) {
        return this.app.status((err as Error).message, 'error');
      }
    }
    this.dragNodes(moving, x0, y0, e.altKey);
  }

  /** Drags nodes plus the picked dots; a single unwired node dropped on a wire is spliced in. */
  private dragNodes(moving: Node[], x0: number, y0: number, created: boolean): void {
    const starts = [...moving, ...this.pickedDots()].map((o) => ({ o, x: o.x, y: o.y }));
    const n0 = moving[0];
    const canInsert = moving.length === 1 && n0.def.inputs > 0 && !n0.inputs.some(Boolean) && !n0.outputs().length;
    let moved = false;
    drag((m) => {
      moved = true;
      const z = this.view.z;
      for (const s of starts) { s.o.x = s.x + (m.clientX - x0) / z; s.o.y = s.y + (m.clientY - y0) / z; }
      if (canInsert) this.insert = this.wireNear(this.center(n0), nodeSize(n0).h / 2 + 8, n0);
      this.fitBoxes(moving);
      this.render();
    }, () => {
      const ins = this.insert;
      this.insert = null;
      if (ins) {
        // drop onto a wire: splice the node in (Houdini wire insertion)
        try {
          this.net.connect(ins.src, n0, 0, ins.out);
          this.net.connect(n0, ins.dst, ins.idx);
        } catch (err) {
          this.app.status((err as Error).message, 'error');
        }
      }
      if (moved) this.updateMembership(moving);
      if (moved || created) this.app.changed();
    });
  }

  private pickedDots(): Dot[] {
    return this.wires.flatMap((w) => w.dots).filter((d) => this.picked.has(d.id));
  }
  private addDotAt(w: Wire, seg: number, p: Pt, e: PointerEvent): void {
    const d = addDot(this.app.scene, w.dst, w.idx, seg, p.x, p.y, 'dot_' + uid());
    this.picked = new Set([d.id]);
    this.app.select([]);
    this.render();
    this.dragNodes([], e.clientX, e.clientY, true);
  }
  private dotDown(id: string, e: PointerEvent): void {
    if (e.shiftKey || e.ctrlKey) { if (!this.picked.delete(id)) this.picked.add(id); }
    else if (!this.picked.has(id)) { this.picked = new Set([id]); this.app.select([]); }
    this.render();
    this.dragNodes(this.selected(), e.clientX, e.clientY, false);
  }

  private wireNear(p: Pt, maxD: number, exclude: Node): Wire | null {
    let best: Wire | null = null, bd = maxD;
    for (const w of this.wires) {
      if (w.src === exclude || w.dst === exclude) continue;
      const pts = wirePts(w);
      for (let i = 1; i < pts.length; i++) {
        const d = segDist(p, pts[i - 1], pts[i]);
        if (d < bd) { bd = d; best = w; }
      }
    }
    return best;
  }

  private bandSelect(start: Pt, e: PointerEvent): void {
    const x0 = e.clientX, y0 = e.clientY, add = e.shiftKey, toggle = e.ctrlKey;
    this.band = { x0: start.x, y0: start.y, x1: start.x, y1: start.y };
    drag((m) => { const p = this.toCanvas(m.clientX, m.clientY); this.band!.x1 = p.x; this.band!.y1 = p.y; this.renderOverlay(); }, (u) => {
      const b = this.band!;
      this.band = null;
      this.renderOverlay();
      const [ax, bx] = [Math.min(b.x0, b.x1), Math.max(b.x0, b.x1)], [ay, by] = [Math.min(b.y0, b.y1), Math.max(b.y0, b.y1)];
      const click = Math.abs(u.clientX - x0) + Math.abs(u.clientY - y0) < 4;
      const hit = click ? [] : this.visibleNodes().filter((n) => { const s = nodeSize(n); return n.x + s.w > ax && n.x < bx && n.y + s.h > ay && n.y < by; });
      const dots = click ? [] : this.wires.flatMap((w) => w.dots).filter((d) => d.x > ax && d.x < bx && d.y > ay && d.y < by);
      if (!add && !toggle) this.picked.clear();
      for (const d of dots) if (!(toggle && this.picked.delete(d.id))) this.picked.add(d.id);
      if (toggle) this.app.select([...this.app.selection.filter((n) => !hit.includes(n)), ...hit.filter((n) => !this.app.selection.includes(n))]);
      else this.app.select(hit, add);
      this.render();
    });
  }

  /** Y + drag: cuts every wire the stroke crosses. */
  private cutDrag(start: Pt): void {
    const pts = [start];
    this.cut = pts;
    drag((m) => { pts.push(this.toCanvas(m.clientX, m.clientY)); this.renderOverlay(); }, () => {
      this.cut = null;
      const hits = this.wires.filter((w) => {
        const wp = wirePts(w);
        for (let i = 1; i < wp.length; i++) for (let j = 1; j < pts.length; j++) if (segsCross(wp[i - 1], wp[i], pts[j - 1], pts[j])) return true;
        return false;
      });
      // highest input index first so trimming trailing inputs can't shift the ones still to cut
      hits.sort((a, b) => b.idx - a.idx).forEach((w) => this.net.disconnect(w.dst, w.idx));
      if (hits.length) this.app.status(`Cut ${hits.length} wire(s)`);
      this.app.changed();
    });
  }

  private portDrag(node: Node, t: HTMLElement, e: PointerEvent): void {
    e.preventDefault();
    const idx = +(t.dataset.idx ?? 0), pos = this.toCanvas(e.clientX, e.clientY);
    if (t.classList.contains('out')) this.wire = { from: { node, out: idx }, ...pos };
    else {
      const c = node.inputConn(idx);
      if (c) {
        this.net.disconnect(node, idx);
        this.wire = { from: { node: c.node, out: c.out }, ...pos };
        this.app.changed(false);
      } else this.wire = { to: { node, idx }, ...pos };
    }
    this.renderOverlay();
    drag((m) => { Object.assign(this.wire!, this.toCanvas(m.clientX, m.clientY)); this.renderOverlay(); }, (u) => this.dropWire(u));
  }

  private dropWire(e: PointerEvent): void {
    const w = this.wire!;
    this.wire = null;
    this.renderOverlay();
    const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const port = hit?.closest<HTMLElement>('.nw-port');
    const target = this.nodeAt(hit);
    try {
      if (w.from && target && target !== w.from.node) {
        let idx = port?.classList.contains('in') ? +(port.dataset.idx ?? 0) : -1;
        if (idx < 0 && isVop(target)) {
          const row = Math.floor((this.toCanvas(e.clientX, e.clientY).y - target.y - VHDR) / VROW);
          if (row >= 0 && row < slotCount(target)) idx = row;
        }
        const def = target.def;
        if (idx < 0) idx = def.inputs === Infinity ? target.inputs.length : [...Array(def.inputs).keys()].find((i) => !target.inputs[i]) ?? 0;
        if (def.inputs > 0) this.net.connect(w.from.node, target, idx, w.from.out);
      } else if (w.to && target && target !== w.to.node) {
        const out = port?.classList.contains('out') ? +(port.dataset.idx ?? 0) : 0;
        this.net.connect(target, w.to.node, w.to.idx, out);
      } else if (w.from && !target) {
        // released on empty space: offer the Tab menu, wiring the new node to this output
        this.pendingWire = w.from;
        this.openTabMenu();
      }
    } catch (err) {
      this.app.status((err as Error).message, 'error');
    }
    this.app.changed();
  }

  private onMiniDown(e: PointerEvent): void {
    e.stopPropagation();
    const go = (m: PointerEvent) => {
      const r = this.mini.getBoundingClientRect(), er = this.el.getBoundingClientRect(), v = this.view, mm = this.miniMap;
      const cx = (m.clientX - r.left - mm.ox) / mm.s, cy = (m.clientY - r.top - mm.oy) / mm.s;
      v.x = er.width / 2 - cx * v.z;
      v.y = er.height / 2 - cy * v.z;
      this.applyView();
    };
    go(e);
    drag(go);
  }

  private onDblClick(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    const boxId = t.closest('.nw-box-title') && t.closest<HTMLElement>('[data-box]')?.dataset.box;
    if (boxId) return void this.renameBox(this.boxes.find((b) => b.id === boxId)!);
    const n = this.nodeAt(t);
    if (!n || t.dataset.flag || t.classList.contains('nw-port')) return;
    if (n.net) this.app.dive(n);
    else this.setDisplay(n);
  }

  private onContext(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    if (t.tagName === 'TEXTAREA') return;
    e.preventDefault();
    if (t.dataset.dot) {
      this.picked = new Set([t.dataset.dot]);
      this.app.select([]);
      this.render();
      return void showMenu([{ label: 'Delete Dot', key: 'Del', action: () => this.deleteSelected() }], e.clientX, e.clientY);
    }
    const boxEl = t.closest<HTMLElement>('[data-box]'), noteEl = t.closest<HTMLElement>('[data-note]');
    const box = boxEl && t.dataset.part ? this.boxes.find((b) => b.id === boxEl.dataset.box) : null;
    const note = noteEl ? this.notes.find((n) => n.id === noteEl.dataset.note) : null;
    if (box || note) {
      this.picked = new Set([(box ?? note)!.id]);
      this.render();
      return void showMenu(box ? this.boxMenu(box) : this.noteMenu(note!), e.clientX, e.clientY);
    }
    const n = this.nodeAt(t);
    if (n) {
      if (!this.app.selection.includes(n)) this.app.select([n]);
      showMenu(this.nodeMenu(n), e.clientX, e.clientY);
    } else this.openTabMenu();
  }

  /** Middle-click info window: flags, cook stats, inputs and a summary of every output. */
  private showInfo_(n: Node, e: PointerEvent): void {
    this.info?.remove();
    const lines = [`<b>${esc(n.name)}</b> <span class="muted">${esc(n.def.label)} (${esc(n.type)})</span>`, `<span class="muted">${esc(n.path())}</span>`];
    if (n.comment) lines.push(`<i>${esc(n.comment)}</i>`);
    if (n.error) lines.push(`<span class="err">Error: ${esc(n.error)}</span>`);
    if (n.warning) lines.push(`<span class="warn">Warning: ${esc(n.warning)}</span>`);
    const flags = (['display', 'bypass', 'lock', 'template'] as const).filter((f) => n.flags[f]);
    lines.push(`Cook: <b>${n.cookMs.toFixed(2)} ms</b> · ${n.cookCount} cook${n.cookCount === 1 ? '' : 's'}${n.timeDep ? ' · time dependent' : ''}${flags.length ? ` · <span class="muted">flags:</span> ${flags.join(', ')}` : ''}`);
    const ins = n.inputs.map((_, i) => { const c = n.inputConn(i); return c ? `${esc(inLabel(n, i))} ← ${esc(c.node.name)}` : ''; }).filter(Boolean);
    if (ins.length) lines.push(`Inputs: ${ins.join(' · ')}`);
    // objects summarize their displayed SOP; other nodes their outputs
    const outs: unknown[] = n.context === 'obj' ? (n.net?.context === 'sop' ? [n.net.displayNode()?.out?.[0]] : []) : n.out ?? [];
    outs.forEach((v, i) => {
      if (outs.length > 1) lines.push(`<b>${esc(outLabel(n, i))}</b>`);
      lines.push(...outputSummary(v));
    });
    this.info = h('div', { className: 'nw-info', innerHTML: lines.join('<br>') });
    document.body.append(this.info);
    this.info.style.left = Math.min(e.clientX + 12, innerWidth - 440) + 'px';
    this.info.style.top = Math.max(4, Math.min(e.clientY + 12, innerHeight - this.info.offsetHeight - 8)) + 'px';
    drag(() => {}, () => { this.info?.remove(); this.info = null; });
  }

  private tip(n: Node): string {
    return `${n.name}  (${n.def.label})${n.error ? `\nError: ${n.error}` : ''}${n.warning ? `\nWarning: ${n.warning}` : ''}` +
      `\nCook ${n.cookMs.toFixed(2)} ms · ${n.cookCount} cooks${n.timeDep ? ' · time dependent' : ''}\nMiddle-click for details`;
  }

  // ------------------------------------------------------------------------------------ menus

  private colorItems(apply: (c: string) => void): MenuItem[] {
    return PALETTE.map(([label, c]) => ({ label, action: () => apply(c) }));
  }

  private nodeMenu(n: Node): MenuItem[] {
    const app = this.app, sc = app.scene, ctx = this.net.context;
    if (ctx === 'root') return [{ label: 'Dive Into Network', key: 'I', action: () => app.dive(n) }, { label: 'Copy Path', action: () => void navigator.clipboard?.writeText(n.path()) }];
    const items: MenuItem[] = [{ label: 'Display', checked: !!n.flags.display, action: () => this.setDisplay(n), key: 'R' }];
    if (ctx !== 'obj')
      items.push(
        { label: 'Bypass', checked: !!n.flags.bypass, action: () => this.toggleFlag(n, 'bypass'), key: 'Q' },
        { label: 'Template', checked: !!n.flags.template, action: () => this.toggleFlag(n, 'template') },
        { label: n.flags.lock ? 'Unlock' : 'Lock', checked: !!n.flags.lock, action: () => this.toggleFlag(n, 'lock') },
      );
    items.push(
      '-',
      { label: 'Rename…', action: async () => { const r = await formDialog('Rename Node', [{ name: 'name', label: 'Name', value: n.name }]); if (r) { n.name = this.net.uniqueName(r.name.trim() || n.name); sc.touch(); app.changed(); } } },
      { label: 'Comment…', action: async () => { const r = await formDialog('Node Comment', [{ name: 'c', label: 'Comment', value: n.comment ?? '', type: 'textarea' }]); if (r) { n.comment = r.c || undefined; app.changed(); } } },
      { label: 'Set Color', key: 'C', submenu: () => this.colorItems((c) => this.setColor(c)) },
      { label: 'Set Shape', key: 'Z', submenu: () => NODE_SHAPES.map(([s, label]) => ({ label, checked: nodeShape(sc, n) === s, action: () => this.setShape(s) })) },
      { label: 'Copy Path', action: () => { void navigator.clipboard?.writeText(n.path()); app.status(`Copied ${n.path()}`); } },
      '-',
      { label: 'Copy', key: 'Ctrl+C', action: () => this.copy() },
      { label: 'Paste', key: 'Ctrl+V', action: () => this.paste(), disabled: !clipboard },
      { label: 'Delete', key: 'Del', action: () => this.deleteSelected() },
      { label: 'Network Box from Selection', key: 'Shift+O', action: () => this.addBox() },
    );
    if (this.boxes.some((b) => b.nodes.includes(n.id)))
      items.push({ label: 'Remove from Network Box', action: () => { const ids = new Set(this.selected().map((m) => m.id)); for (const b of this.boxes) b.nodes = b.nodes.filter((id) => !ids.has(id)); app.changed(); } });
    items.push('-');
    if (n.net) items.push({ label: 'Dive Into Network', key: 'I', action: () => app.dive(n) });
    if (n.net && !n.def.asset) items.push({ label: 'Create Digital Asset…', action: () => app.run('asset.create') });
    if (n.def.asset) {
      items.push({ label: 'Save Node Type', action: () => app.run('asset.save') });
      items.push({ label: 'Match Current Definition', action: () => app.run('asset.match') });
    }
    if (n.context === 'sop' && n.parent) items.push({ label: 'Collapse into Subnet', key: 'Shift+C', action: () => app.run('node.collapse') });
    items.push({ label: 'Show in Help', action: () => app.run('help.node') });
    return items;
  }

  private async renameBox(b: NetBox): Promise<void> {
    const r = await formDialog('Network Box', [{ name: 't', label: 'Title', value: b.title }]);
    if (r) { b.title = r.t; this.app.changed(); }
  }
  private boxMenu(b: NetBox): MenuItem[] {
    return [
      { label: 'Rename…', action: () => void this.renameBox(b) },
      { label: 'Set Color', submenu: () => this.colorItems((c) => { b.color = c || '#56687a'; this.app.changed(); }) },
      { label: b.collapsed ? 'Expand' : 'Collapse', action: () => { b.collapsed = !b.collapsed; this.app.changed(); } },
      { label: 'Fit to Contents', action: () => { const ns = this.net.list().filter((n) => b.nodes.includes(n.id)); if (ns.length) { b.w = b.h = 0; b.x = Math.min(...ns.map((n) => n.x)); b.y = Math.min(...ns.map((n) => n.y)); this.fitBoxes(ns); this.app.changed(); } } },
      '-',
      { label: 'Delete Box (keep nodes)', action: () => { this.net.boxes = this.boxes.filter((x) => x !== b); this.app.changed(); } },
      { label: 'Delete Box and Contents', action: () => { this.app.select(this.net.list().filter((n) => b.nodes.includes(n.id))); this.picked = new Set([b.id]); this.deleteSelected(); } },
    ];
  }
  private noteMenu(n: NetNote): MenuItem[] {
    return [
      { label: 'Set Color', submenu: () => this.colorItems((c) => { n.color = c || '#d9cc7a'; this.app.changed(); }) },
      { label: 'Delete Note', action: () => { this.net.notes = this.notes.filter((x) => x !== n); this.app.changed(); } },
    ];
  }

  /**
   * Houdini-style Tab menu: pinned favorites and recent nodes, then the categories as submenus. Typing fuzzy-searches
   * labels and type names; Enter creates; the star pins a type to the favorites.
   */
  openTabMenu(): void {
    this.closeTabMenu();
    const ctx = this.net.context, at = { ...this.mouse }, r = this.el.getBoundingClientRect();
    const defs = nodeDefs(ctx);
    const catOf = (d: NodeDef) => (d.asset ? 'Digital Assets' : d.category ?? 'Other');
    const cats = new Map<string, NodeDef[]>();
    for (const d of defs) cats.set(catOf(d), [...(cats.get(catOf(d)) ?? []), d]);
    for (const l of cats.values()) l.sort((a, b) => a.label.localeCompare(b.label));
    const catNames = [...cats.keys()].sort((a, b) => +(b === 'Digital Assets') - +(a === 'Digital Assets') || a.localeCompare(b));
    const input = h('input', { type: 'text', placeholder: `${CONTEXT_INFO[ctx].label} nodes — type to search`, 'aria-label': 'Search node types' });
    const list = h('div', { className: 'nw-tab-list', role: 'listbox' });
    const sub = h('div', { className: 'nw-tab-sub', role: 'listbox' });
    const menu = h('div', { className: 'nw-tab' }, h('div', { className: 'nw-tab-head' }, `${CONTEXT_INFO[ctx].label}`), input, list, sub);
    menu.style.left = Math.max(4, Math.min(at.x, r.width - 470)) + 'px';
    menu.style.top = Math.max(4, Math.min(at.y, r.height - 400)) + 'px';
    this.el.append(menu);
    this.menu = menu;
    type Row = { d?: NodeDef; cat?: string; group: string };
    let rows: Row[] = [], active = -1, inSub = false, subIdx = 0;
    const keyOf = (d: NodeDef) => defKey(d.context, d.type);
    const here = (keys: string[]) => keys.map((k) => registry.get(k)).filter((d): d is NodeDef => !!d && d.context === ctx && !d.hidden);
    const build = (): Row[] => {
      const q = input.value.trim();
      if (q) return fuzzyRank(q, defs, (d) => [d.label, d.type]).map((d) => ({ d, group: '' }));
      const fav = here(favorites()), rec = here(prefs(RECENT)).filter((d) => !fav.includes(d)).slice(0, 5);
      const all = fav.length + rec.length ? 'All' : '';
      return [...fav.map((d) => ({ d, group: '★ Favorites' })), ...rec.map((d) => ({ d, group: 'Recent' })), ...catNames.map((cat) => ({ cat, group: all }))];
    };
    const row = (d: NodeDef, i: number, on: boolean, hint: string, favs: Set<string>) => {
      const k = keyOf(d), pinned = favs.has(k);
      return `<div class="it${on ? ' on' : ''}" role="option" data-i="${i}"><span class="ico">${iconSvg(d.icon, d.label)}</span><span class="lb">${esc(d.label)}</span>` +
        `${hint ? `<span class="k">${esc(hint)}</span>` : ''}<span class="pin${pinned ? ' on' : ''}" data-pin="${esc(k)}" title="${pinned ? 'Unpin' : 'Pin to favorites'}">${pinned ? '★' : '☆'}</span></div>`;
    };
    const draw = () => {
      rows = build();
      const q = !!input.value.trim(), favs = new Set(favorites());
      active = Math.min(active, rows.length - 1);
      let html = '', group = '';
      rows.forEach((rw, i) => {
        if (rw.group && rw.group !== group) html += `<div class="hd">${esc(rw.group)}</div>`;
        group = rw.group;
        html += rw.d ? row(rw.d, i, i === active, q ? catOf(rw.d) : '', favs)
          : `<div class="it cat${i === active ? ' on' : ''}" role="option" data-i="${i}"><span class="lb">${esc(rw.cat!)}</span><span class="k">▸</span></div>`;
      });
      list.innerHTML = html || '<div class="none">No matching nodes</div>';
      const rowEl = list.querySelector<HTMLElement>(`.it[data-i="${active}"]`);
      rowEl?.scrollIntoView({ block: 'nearest' });
      const cat = rows[active]?.cat;
      if (!cat || !rowEl) return void (sub.style.display = 'none');
      sub.innerHTML = cats.get(cat)!.map((d, i) => row(d, i, inSub && i === subIdx, '', favs)).join('');
      sub.style.display = 'block';
      sub.style.top = Math.max(0, rowEl.offsetTop - list.scrollTop - 4) + 'px';
      sub.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    };
    const create = (d?: NodeDef) => d && this.createNode(d, at);
    const pin = (t: HTMLElement) => {
      const k = t.closest<HTMLElement>('[data-pin]')?.dataset.pin;
      if (k) { toggleFavorite(k); draw(); input.focus(); }
      return !!k;
    };
    input.addEventListener('input', () => { active = input.value.trim() ? 0 : -1; inSub = false; draw(); });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const n = rows.length, cat = rows[active]?.cat;
      if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); this.closeTabMenu(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const dl = e.key === 'ArrowDown' ? 1 : -1;
        if (inSub && cat) { const len = cats.get(cat)!.length; subIdx = (subIdx + dl + len) % len; }
        else if (n) active = active < 0 ? (dl > 0 ? 0 : n - 1) : (active + dl + n) % n;
        draw();
      } else if (e.key === 'ArrowRight' && cat) { e.preventDefault(); inSub = true; subIdx = 0; draw(); }
      else if (e.key === 'ArrowLeft' && inSub) { e.preventDefault(); inSub = false; draw(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (inSub && cat) create(cats.get(cat)![subIdx]);
        else if (cat) { inSub = true; subIdx = 0; draw(); }
        else create(rows[active]?.d);
      }
    });
    list.addEventListener('pointermove', (e) => {
      const i = (e.target as HTMLElement).closest<HTMLElement>('.it')?.dataset.i;
      if (i === undefined || (+i === active && !inSub)) return;
      active = +i;
      inSub = false;
      draw();
    });
    list.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, d = rows[+(t.closest<HTMLElement>('.it')?.dataset.i ?? -1)]?.d;
      if (!pin(t) && d) return void create(d);
      input.focus();
    });
    sub.addEventListener('pointermove', (e) => {
      const i = (e.target as HTMLElement).closest<HTMLElement>('.it')?.dataset.i;
      if (i !== undefined && (!inSub || +i !== subIdx)) { inSub = true; subIdx = +i; draw(); }
    });
    sub.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, i = t.closest<HTMLElement>('.it')?.dataset.i, cat = rows[active]?.cat;
      if (!pin(t) && i !== undefined && cat) create(cats.get(cat)![+i]);
    });
    draw();
    input.focus();
  }

  private closeTabMenu(): void {
    this.menu?.remove();
    this.menu = null;
  }

  /** Creates a node at pane position `at`; with `wire`, connects it below the pending wire or current node. */
  private createNode(def: NodeDef, at: Pt, wire = true): void {
    this.closeTabMenu();
    const v = this.view;
    try {
      const w = def.context === 'vop' ? VMINW : W, hh = def.context === 'vop' ? VHDR : H;
      const n = this.net.add(def.type, { x: (at.x - v.x) / v.z - w / 2, y: (at.y - v.y) / v.z - hh / 2 });
      const cur = this.app.current;
      const src = wire ? this.pendingWire ?? (cur?.parent === this.net && cur !== n ? { node: cur, out: 0 } : null) : null;
      this.pendingWire = null;
      // like Houdini: a node added with another selected is wired to it and gets the display flag
      if (src && def.inputs > 0) {
        this.net.connect(src.node, n, 0, src.out);
        if (this.net.context !== 'obj') this.net.setDisplay(n);
      }
      this.updateMembership([n]);
      pushRecent(defKey(def.context, def.type));
      this.app.select([n]);
      this.app.changed();
    } catch (e) {
      this.app.status((e as Error).message, 'error');
    }
  }

  // ------------------------------------------------------------------------------------ drawing

  /** Pan/zoom only: canvas transform, grid, level of detail, overview. */
  private applyView(): void {
    const v = this.view;
    this.canvas.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
    let step = 20 * v.z;
    while (step < 10) step *= 5;
    this.el.style.backgroundSize = `${step * 5}px ${step * 5}px, ${step * 5}px ${step * 5}px, ${step}px ${step}px, ${step}px ${step}px`;
    this.el.style.backgroundPosition = `${v.x}px ${v.y}px`;
    this.el.classList.toggle('lod-lo', v.z < 0.4);
    this.el.classList.toggle('lod-mid', v.z < 1);
    this.renderMini();
  }

  render(): void {
    if (!this.el.isConnected) return; // hidden tab: redrawn by onShow
    const net = this.net;
    if (this.shownNet !== net) {
      this.layer.replaceChildren();
      this.back.replaceChildren();
      this.els.clear();
      this.extras.clear();
      this.picked.clear();
      this.shownNet = net;
    }
    this.renderCrumbs();
    this.applyView();
    this.ctxLabel.textContent = CONTEXT_INFO[net.context].label.toUpperCase();
    this.toggles.info.classList.toggle('on', this.showInfo);
    this.toggles.cook.classList.toggle('on', this.showCook);
    this.toggles.mini.classList.toggle('on', this.showMini);
    if (this.showCook) this.cookMax = Math.max(1e-3, ...net.list().map((n) => n.cookMs));
    const hidden = this.hiddenMap();
    this.renderExtras(hidden);
    const sel = new Set(this.app.selection), seen = new Set<string>();
    for (const n of net.nodes.values()) {
      seen.add(n.id);
      let rec = this.els.get(n.id);
      if (!rec) {
        rec = { el: h('div', { dataset: { id: n.id } }), sig: '', x: NaN, y: NaN };
        this.layer.append(rec.el);
        this.els.set(n.id, rec);
      }
      const [cls, color, html] = this.nodeView(n, sel, hidden.has(n.id));
      const sig = cls + '|' + color + '|' + html;
      if (rec.sig !== sig) {
        rec.el.className = cls;
        rec.el.style.setProperty('--nc', color || null);
        rec.el.innerHTML = html;
        rec.sig = sig;
      }
      if (rec.x !== n.x || rec.y !== n.y) {
        rec.el.style.transform = `translate(${n.x}px, ${n.y}px)`;
        rec.x = n.x;
        rec.y = n.y;
      }
    }
    for (const [id, rec] of this.els) if (!seen.has(id)) { rec.el.remove(); this.els.delete(id); }
    this.renderWires(hidden, sel);
    this.renderOverlay();
  }

  /** [className, color, innerHTML] of a node; the element is rebuilt only when this changes. */
  private nodeView(n: Node, sel: Set<Node>, hidden: boolean): [string, string, string] {
    const def = n.def, ctx = this.net.context, vop = isVop(n);
    const cls = ['nw-node'];
    if (vop) cls.push('vop');
    if (sel.has(n)) cls.push('sel');
    if (n === this.app.current) cls.push('cur');
    if (n.flags.bypass) cls.push('byp');
    if (n.error) cls.push('err');
    if (this.found.has(n)) cls.push('found');
    if (hidden) cls.push('nw-hidden');
    const shape = vop ? 'rect' : nodeShape(this.app.scene, n);
    if (shape !== 'rect') cls.push('shaped', 'sh-' + shape);
    const flag = (f: keyof Flags, title: string) => `<i class="nw-flag f-${f}${n.flags[f] ? ' on' : ''}" data-flag="${f}" title="${title}"></i>`;
    const left = ctx === 'root' || ctx === 'obj' ? '<i class="nw-pad"></i>' : flag('bypass', 'Bypass (Q)') + (vop ? '' : flag('lock', 'Lock'));
    const right = ctx === 'root' ? '<i class="nw-pad"></i>' : (ctx === 'obj' || vop ? '' : flag('template', 'Template')) + flag('display', ctx === 'obj' ? 'Display' : 'Display / Render (R)');
    const ico = `<span class="nw-ico">${iconSvg(nodeIcon(n), def.label)}</span>`;
    const subs: string[] = [];
    if (n.comment) subs.push(esc(n.comment));
    if (this.showInfo) {
      const g = ctx === 'obj' ? n.net?.displayNode()?.out?.[0] : n.out?.[0];
      if (g instanceof Geometry) subs.push(`${g.numPoints.toLocaleString()} pts · ${g.prims.length.toLocaleString()} prims`);
      if (ctx !== 'obj' && ctx !== 'root' && !this.showCook) subs.push(`${n.cookMs.toFixed(1)} ms`);
    }
    if (this.showCook && ctx !== 'root') {
      // cook time overlay: green → red relative to the slowest node in this network
      const f = Math.min(1, n.cookMs / this.cookMax);
      subs.push(`<span class="nw-cook" style="--f:${f.toFixed(3)};--hue:${Math.round(120 * (1 - f))}"><i></i>${n.cookMs.toFixed(n.cookMs < 10 ? 2 : 1)} ms</span>`);
    }
    const sub = subs.length ? `<span class="nw-sub">${subs.join('<br>')}</span>` : '';
    let html: string;
    if (vop) {
      const s = nodeSize(n), ins = slotCount(n), outs = outCount(n);
      html = `<div class="nw-body" style="width:${s.w}px;height:${s.h}px"><div class="nw-vhead">${left}${ico}<span class="nw-vname">${esc(n.name)}</span>${right}</div>`;
      for (let r = 0; r < Math.max(ins, outs); r++)
        html += `<div class="nw-vrow"><span>${r < ins ? esc(inLabel(n, r)) : ''}</span><span>${r < outs ? esc(outLabel(n, r)) : ''}</span></div>`;
      html += `</div>${sub ? `<div class="nw-label below">${sub}</div>` : ''}`;
    } else {
      const body = `<div class="nw-body">${left}<span class="nw-mid">${ico}<span class="nw-type">${esc(def.label)}</span></span>${right}</div>`;
      // shaped bodies are clipped, so their outline is a drop-shadow on this wrapper
      html = (shape === 'rect' ? body : `<div class="nw-sw">${body}</div>`) + `<div class="nw-label"><span class="nw-name">${esc(n.name)}</span>${sub}</div>`;
    }
    const badge = (svg: string, title: string) => `<span class="nw-badge" title="${esc(title)}">${svg}</span>`;
    let badges = n.error ? badge(iconSvg('badge-error'), n.error) : n.warning ? badge(iconSvg('badge-warn'), n.warning) : '';
    if (n.timeDep) badges += badge(iconSvg('badge-time'), 'Time dependent');
    if (n.flags.lock) badges += badge(LOCK_BADGE, 'Locked: output frozen and saved with the scene');
    if (n.flags.bypass) badges += badge(BYPASS_BADGE, 'Bypassed: passes its first input through');
    if (badges) html += `<div class="nw-badges">${badges}</div>`;
    for (let i = 0; i < slotCount(n); i++) {
      const p = inPos(n, i), c = n.inputs[i] ? ' on' : '';
      html += `<i class="nw-port in${c}" data-idx="${i}" title="${esc(inLabel(n, i))}" style="left:${p.x - n.x}px;top:${p.y - n.y}px"></i>`;
    }
    for (let o = 0; o < outCount(n); o++) {
      const p = outPos(n, o);
      html += `<i class="nw-port out" data-idx="${o}" title="${esc(outLabel(n, o))}" style="left:${p.x - n.x}px;top:${p.y - n.y}px"></i>`;
    }
    return [cls.join(' '), n.color ?? def.color ?? '', html];
  }

  private renderWires(hidden: Map<string, NetBox>, sel: Set<Node>): void {
    const net = this.net, wires: Wire[] = [];
    let html = '';
    const boxPt = (b: NetBox, top: boolean): Pt => ({ x: b.x + b.w / 2, y: top ? b.y : b.y + BOXHDR });
    for (const n of net.nodes.values())
      for (let i = 0; i < n.inputs.length; i++) {
        const c = n.inputConn(i);
        if (!c || c.node.parent !== net) continue;
        const hb = hidden.get(n.id), hs = hidden.get(c.node.id);
        if (hb && hb === hs) continue;
        const w: Wire = {
          src: c.node, out: c.out, dst: n, idx: i, a: hs ? boxPt(hs, false) : outPos(c.node, c.out), ah: !hs && isVop(c.node), b: hb ? boxPt(hb, true) : inPos(n, i), bh: !hb && isVop(n),
          dots: hb || hs ? [] : wireDots(this.app.scene, n, i),
        };
        const cls = (sel.has(n) || sel.has(c.node) ? 'hl ' : '') + (n.flags.bypass || c.node.flags.bypass ? 'byp ' : '') + (this.insert && this.insert.dst === n && this.insert.idx === i ? 'ins' : '');
        html += `<path class="${cls}" d="${wireD(w)}"/>`;
        wires.push(w);
      }
    this.svg.innerHTML = html;
    this.wires = wires;
    this.dotLayer.innerHTML = wires.flatMap((w) => w.dots.map((d) =>
      `<i class="nw-dot${this.picked.has(d.id) ? ' picked' : ''}" data-dot="${esc(d.id)}" title="Dot: drag to route the wire, Delete removes it" style="left:${d.x}px;top:${d.y}px"></i>`)).join('');
  }

  private renderOverlay(): void {
    let s = '';
    const w = this.wire;
    if (w?.from) { const h = isVop(w.from.node); s += `<path class="temp" d="${pathD(outPos(w.from.node, w.from.out), h, w, h)}"/>`; }
    if (w?.to) { const h = isVop(w.to.node); s += `<path class="temp" d="${pathD(w, h, inPos(w.to.node, w.to.idx), h)}"/>`; }
    const b = this.band;
    if (b) s += `<rect class="band" x="${Math.min(b.x0, b.x1)}" y="${Math.min(b.y0, b.y1)}" width="${Math.abs(b.x1 - b.x0)}" height="${Math.abs(b.y1 - b.y0)}"/>`;
    if (this.cut) s += `<polyline class="cut" points="${this.cut.map((p) => `${p.x},${p.y}`).join(' ')}"/>`;
    this.over.innerHTML = s;
  }

  private renderExtras(hidden: Map<string, NetBox>): void {
    const seen = new Set<string>();
    const count = new Map<NetBox, number>();
    for (const b of hidden.values()) count.set(b, (count.get(b) ?? 0) + 1);
    for (const b of this.boxes) {
      seen.add(b.id);
      let el = this.extras.get(b.id);
      if (!el) {
        el = h('div', { dataset: { box: b.id } },
          h('div', { className: 'nw-box-head', dataset: { part: 'head' } }, h('span', { className: 'nw-box-tog', dataset: { part: 'tog' }, title: 'Collapse / expand' }), h('span', { className: 'nw-box-title', dataset: { part: 'head' } })),
          h('i', { className: 'nw-rs', dataset: { part: 'resize' } }));
        this.back.append(el);
        this.extras.set(b.id, el);
      }
      el.className = 'nw-box' + (b.collapsed ? ' collapsed' : '') + (this.picked.has(b.id) ? ' picked' : '');
      Object.assign(el.style, { transform: `translate(${b.x}px, ${b.y}px)`, width: b.w + 'px', height: (b.collapsed ? BOXHDR : b.h) + 'px' });
      el.style.setProperty('--bc', b.color);
      el.querySelector('.nw-box-tog')!.textContent = b.collapsed ? '▸' : '▾';
      el.querySelector('.nw-box-title')!.textContent = b.title + (b.collapsed ? `  (${count.get(b) ?? 0} nodes)` : '');
    }
    for (const n of this.notes) {
      seen.add(n.id);
      let el = this.extras.get(n.id);
      if (!el) {
        const ta = h('textarea', { className: 'nw-note-text', placeholder: 'Sticky note', 'aria-label': 'Sticky note text', spellcheck: false });
        ta.addEventListener('input', () => { const m = this.notes.find((x) => x.id === n.id); if (m) m.text = ta.value; });
        ta.addEventListener('change', () => this.app.changed());
        ta.addEventListener('keydown', (e) => { if (e.key === 'Escape') ta.blur(); });
        el = h('div', { dataset: { note: n.id } }, h('div', { className: 'nw-note-head', dataset: { part: 'head' } }), ta, h('i', { className: 'nw-rs', dataset: { part: 'resize' } }));
        this.back.append(el);
        this.extras.set(n.id, el);
      }
      el.className = 'nw-note' + (this.picked.has(n.id) ? ' picked' : '');
      Object.assign(el.style, { transform: `translate(${n.x}px, ${n.y}px)`, width: n.w + 'px', height: n.h + 'px' });
      el.style.setProperty('--note', n.color);
      const ta = el.querySelector('textarea')!;
      if (document.activeElement !== ta && ta.value !== n.text) ta.value = n.text;
    }
    for (const [id, el] of this.extras) if (!seen.has(id)) { el.remove(); this.extras.delete(id); }
  }

  private renderMini(): void {
    this.mini.hidden = !this.showMini;
    if (!this.showMini) return;
    const r = this.el.getBoundingClientRect(), v = this.view, g = this.mini.getContext('2d');
    if (!g || !r.width) return;
    const nodes = this.visibleNodes();
    const vr = { x: -v.x / v.z, y: -v.y / v.z, w: r.width / v.z, h: r.height / v.z };
    const rects = [vr, ...nodes.map((n) => ({ x: n.x, y: n.y, ...nodeSize(n) })), ...this.boxes.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.collapsed ? BOXHDR : b.h })), ...this.notes];
    const x0 = Math.min(...rects.map((q) => q.x)) - 40, y0 = Math.min(...rects.map((q) => q.y)) - 40;
    const x1 = Math.max(...rects.map((q) => q.x + q.w)) + 40, y1 = Math.max(...rects.map((q) => q.y + q.h)) + 40;
    const cw = this.mini.width, ch = this.mini.height, s = Math.min(cw / (x1 - x0), ch / (y1 - y0));
    const ox = (cw - (x1 - x0) * s) / 2 - x0 * s, oy = (ch - (y1 - y0) * s) / 2 - y0 * s;
    this.miniMap = { s, ox, oy };
    g.clearRect(0, 0, cw, ch);
    for (const b of this.boxes) { g.fillStyle = b.color + '55'; g.fillRect(ox + b.x * s, oy + b.y * s, b.w * s, (b.collapsed ? BOXHDR : b.h) * s); }
    for (const n of this.notes) { g.fillStyle = n.color; g.fillRect(ox + n.x * s, oy + n.y * s, n.w * s, n.h * s); }
    const sel = new Set(this.app.selection);
    for (const n of nodes) {
      const z = nodeSize(n);
      g.fillStyle = sel.has(n) ? '#ffcc33' : n.error ? '#d94545' : n.color ?? n.def.color ?? '#9a9a9a';
      g.fillRect(ox + n.x * s, oy + n.y * s, Math.max(2, z.w * s), Math.max(1.5, z.h * s));
    }
    g.strokeStyle = '#ffffffaa';
    g.lineWidth = 1;
    g.strokeRect(ox + vr.x * s + 0.5, oy + vr.y * s + 0.5, vr.w * s, vr.h * s);
  }

  /** Resolves by path at click time: crumbs can outlive the node objects after undo. */
  private goTo(path: string): void {
    const n = this.app.scene.node(path);
    if (n?.net) this.app.setCwd(n.net);
  }

  private renderCrumbs(): void {
    const parts: Node[] = [];
    for (let n: Node | null = this.net.owner; n && n.parent; n = n.parent.owner) parts.unshift(n);
    const key = parts.map((n) => n.id + n.name).join('/');
    if (key === this.crumbKey) return;
    this.crumbKey = key;
    // each › opens the networks inside the level to its left (Houdini's path bar jump menus)
    const sep = (path: string) => h('span', { className: 'nw-sep', title: 'Jump to a network inside', onclick: (e: MouseEvent) => this.jumpMenu(path, e) }, '›');
    this.crumbs.replaceChildren(
      h('button', { className: 'nw-up', title: 'Up (U)', 'aria-label': 'Up one level', onclick: () => this.app.up() }, '⮤'),
      h('span', { className: 'nw-crumb', onclick: () => this.goTo('/') }, '/'),
      ...parts.flatMap((n, i) => [
        sep(i ? parts[i - 1].path() : '/'),
        h('span', { className: 'nw-crumb' + (i === parts.length - 1 ? ' last' : ''), onclick: () => this.goTo(n.path()) },
          h('span', { className: 'ico', innerHTML: iconSvg(nodeIcon(n), n.name) }), n.name),
      ]),
      sep(parts.at(-1)?.path() ?? '/'),
    );
  }

  private jumpMenu(path: string, e: MouseEvent): void {
    const kids = this.app.scene.node(path)?.net?.list().filter((c) => c.net) ?? [];
    showMenu(kids.length ? kids.map((c) => ({ label: c.name, checked: c.net === this.net, action: () => this.goTo(c.path()) })) : [{ label: 'No networks inside', disabled: true }], e.clientX - 6, e.clientY + 10);
  }
}

registerPane({
  id: 'network', label: 'Network View',
  create(host, app) {
    const p = new NetworkPane(host, app);
    return { dispose: () => p.dispose(), onKey: (e) => p.onKey(e), onShow: () => p.show() };
  },
});

export { registry };
