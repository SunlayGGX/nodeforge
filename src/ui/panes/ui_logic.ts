// DOM-free helpers of the Network View and the utility panes: fuzzy search, node layout, and the
// scene.extras stores (network dots, quick marks, node shapes, light links). Tested in tests/ui_logic.test.ts.
import type { Node, Scene } from '../../core/scene.ts';

// ------------------------------------------------------------------------------------ fuzzy search

const WORD = /[\s_\-/.:]/;

/** How well `q` matches `text`, case-insensitive: higher is better, -1 when its letters don't appear in order. */
export function fuzzyScore(q: string, text: string): number {
  q = q.trim().toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  if (t === q) return 1000;
  const at = t.indexOf(q);
  if (at >= 0) return (at === 0 ? 900 : WORD.test(t[at - 1]) ? 800 : 600) - at - t.length;
  // letters in order: word starts and runs score, gaps cost
  let s = 300, j = 0, prev = -2;
  for (let i = 0; i < t.length && j < q.length; i++) {
    if (t[i] !== q[j]) continue;
    s += i === 0 || WORD.test(t[i - 1]) ? 10 : i === prev + 1 ? 8 : -Math.min(10, i - prev);
    prev = i;
    j++;
  }
  return j < q.length ? -1 : Math.min(599, s - t.length);
}

/** Items whose fields match `q`, best first. Earlier fields weigh slightly more; ties sort by the first field. */
export function fuzzyRank<T>(q: string, items: T[], fields: (t: T) => string[]): T[] {
  const hits: [T, number, string][] = [];
  for (const it of items) {
    const fs = fields(it);
    let best = -1;
    fs.forEach((f, i) => { const s = fuzzyScore(q, f); if (s >= 0) best = Math.max(best, s - i); });
    if (best >= 0) hits.push([it, best, fs[0] ?? '']);
  }
  return hits.sort((a, b) => b[1] - a[1] || a[2].localeCompare(b[2])).map((x) => x[0]);
}

// ------------------------------------------------------------------------------------ layout (L)

export type LayoutItem = { id: string; x: number; y: number; w: number; h: number; ins: string[] };

/**
 * Houdini "L": rows by the longest path down to an output (so a side branch sits just above the node it feeds),
 * each row ordered by the mean position of its inputs and packed without overlap. Top-to-bottom rows, or
 * left-to-right columns with `horizontal` (VOP). Deterministic and independent of item order. Returns top-left corners.
 */
export function layoutPositions(items: LayoutItem[], horizontal = false): Map<string, { x: number; y: number }> {
  const byId = new Map(items.map((it) => [it.id, it]));
  const outs = new Map<string, string[]>(items.map((it) => [it.id, []]));
  for (const it of items) for (const s of new Set(it.ins)) if (s !== it.id && byId.has(s)) outs.get(s)!.push(it.id);
  const height = new Map<string, number>(), onStack = new Set<string>();
  const hOf = (id: string): number => {
    if (height.has(id)) return height.get(id)!;
    if (onStack.has(id)) return 0; // cycles in loaded files
    onStack.add(id);
    const v = Math.max(-1, ...outs.get(id)!.map(hOf)) + 1;
    onStack.delete(id);
    height.set(id, v);
    return v;
  };
  items.forEach((it) => hOf(it.id));
  const top = Math.max(0, ...height.values());
  const rows: LayoutItem[][] = [];
  for (const it of items) (rows[top - height.get(it.id)!] ??= []).push(it);
  // u: along the flow (row position), v: across it (order within a row)
  const u0 = Math.min(...items.map((it) => (horizontal ? it.x : it.y)));
  const step = horizontal ? Math.max(...items.map((it) => it.w)) + 70 : 70;
  const across = (it: LayoutItem) => (horizontal ? it.y : it.x);
  const placed = new Map<string, { x: number; y: number }>();
  rows.forEach((row, r) => {
    const key = (it: LayoutItem) => {
      const vs = it.ins.filter((s) => placed.has(s)).map((s) => (horizontal ? placed.get(s)!.y : placed.get(s)!.x));
      return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : across(it);
    };
    const keyed = row.map((it) => ({ it, k: key(it) })).sort((a, b) => a.k - b.k || across(a.it) - across(b.it) || (a.it.id < b.it.id ? -1 : 1));
    let end = -Infinity;
    for (const { it, k } of keyed) {
      const v = Math.max(k, end);
      end = v + (horizontal ? it.h + 30 : it.w + 100); // SOP names sit right of the node
      placed.set(it.id, horizontal ? { x: u0 + r * step, y: v } : { x: v, y: u0 + r * step });
    }
  });
  return placed;
}

// ------------------------------------------------------------------------------------ network dots (scene.extras.netdots)

export type Dot = { id: string; x: number; y: number };
/**
 * Dots per wire, keyed `<dst node id>#<input index>`. `src` is the input string (`id` or `id:out`) they were placed on:
 * dots are purely visual, so rewiring that input just orphans them.
 */
export type DotStore = Record<string, { src: string; dots: Dot[] }>;

export const dotKey = (dst: Node, idx: number) => `${dst.id}#${idx}`;
const dotStore = (scene: Scene) => ((scene.extras.netdots ??= {}) as DotStore);

/** Dots routing the wire into input `idx` of `dst`, from source to destination; empty when that wire changed. */
export function wireDots(scene: Scene, dst: Node, idx: number): Dot[] {
  const w = (scene.extras.netdots as DotStore | undefined)?.[dotKey(dst, idx)];
  return w && w.src === dst.inputs[idx] ? w.dots : [];
}

/** Inserts a dot into the wire feeding input `idx` of `dst`, before dot number `at`. The connection is not touched. */
export function addDot(scene: Scene, dst: Node, idx: number, at: number, x: number, y: number, id: string): Dot {
  const src = dst.inputs[idx];
  if (!src) throw new Error(`${dst.name} has no wire on input ${idx + 1}`);
  const store = dotStore(scene), k = dotKey(dst, idx);
  if (store[k]?.src !== src) store[k] = { src, dots: [] };
  const d = { id, x, y };
  store[k].dots.splice(Math.max(0, Math.min(at, store[k].dots.length)), 0, d);
  return d;
}

/** Removes dots by id; returns how many were removed. */
export function removeDots(scene: Scene, ids: Set<string>): number {
  let n = 0;
  for (const w of Object.values((scene.extras.netdots as DotStore | undefined) ?? {})) {
    const keep = w.dots.filter((d) => !ids.has(d.id));
    n += w.dots.length - keep.length;
    w.dots = keep;
  }
  pruneDots(scene);
  return n;
}

/** Drops dot lists whose wire is gone or now comes from another output. */
export function pruneDots(scene: Scene): void {
  const store = scene.extras.netdots as DotStore | undefined;
  if (!store) return;
  for (const [k, w] of Object.entries(store)) {
    const [id, idx] = k.split('#');
    if (!w.dots.length || scene.nodesById.get(id)?.inputs[+idx] !== w.src) delete store[k];
  }
  if (!Object.keys(store).length) delete scene.extras.netdots;
}

// ------------------------------------------------------------------------------------ quick marks (scene.extras.quickmarks)

/** A saved network location: the network path plus the pane's pan/zoom. */
export type QuickMark = { path: string; x: number; y: number; z: number };

export function setQuickMark(scene: Scene, slot: number, m: QuickMark): void {
  if (!Number.isInteger(slot) || slot < 1 || slot > 5) throw new Error('Quick marks are numbered 1 to 5');
  ((scene.extras.quickmarks ??= {}) as Record<string, QuickMark>)[slot] = { path: m.path, x: m.x, y: m.y, z: m.z };
}
export function quickMark(scene: Scene, slot: number): QuickMark | null {
  const m = (scene.extras.quickmarks as Record<string, QuickMark> | undefined)?.[slot];
  return m && typeof m.path === 'string' && [m.x, m.y, m.z].every(Number.isFinite) ? m : null;
}

// ------------------------------------------------------------------------------------ node shapes (scene.extras.nodeshape)

/** Network View node shapes (Z palette); drawn by network.css `sh-<name>` classes. */
export const NODE_SHAPES: [string, string][] = [
  ['rect', 'Rounded'], ['squared', 'Squared'], ['oval', 'Oval'], ['pointy', 'Pointy'], ['tilted', 'Tilted'],
  ['chevron_down', 'Chevron Down'], ['chevron_up', 'Chevron Up'], ['trapezoid_down', 'Trapezoid Down'], ['trapezoid_up', 'Trapezoid Up'],
  ['clipped_left', 'Clipped Left'], ['clipped_right', 'Clipped Right'], ['tabbed_left', 'Tabbed Left'],
];
export const nodeShape = (scene: Scene, n: { id: string }): string => (scene.extras.nodeshape as Record<string, string> | undefined)?.[n.id] ?? 'rect';
export function setNodeShape(scene: Scene, n: { id: string }, shape: string): void {
  const m = (scene.extras.nodeshape ??= {}) as Record<string, string>;
  if (shape === 'rect' || !NODE_SHAPES.some(([s]) => s === shape)) delete m[n.id];
  else m[n.id] = shape;
}

// ------------------------------------------------------------------------------------ light linking (scene.extras.lightlink)

/** Light path → linked object paths. A light without an entry lights every object (read by the renderer). */
export type LightLinks = Record<string, string[]>;

export const lightLinks = (scene: Scene): LightLinks => (scene.extras.lightlink ??= {}) as LightLinks;
export const isLinked = (links: LightLinks, light: string, obj: string): boolean => !links[light] || links[light].includes(obj);

/** Links or unlinks one light/object pair. A light linked to all of `objects` drops its entry again. */
export function setLinked(links: LightLinks, light: string, obj: string, on: boolean, objects: string[]): void {
  const cur = new Set(links[light] ?? objects);
  if (on) cur.add(obj);
  else cur.delete(obj);
  if (objects.every((o) => cur.has(o))) delete links[light];
  else links[light] = objects.filter((o) => cur.has(o));
}
