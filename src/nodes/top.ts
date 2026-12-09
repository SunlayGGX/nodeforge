// TOP pack (/tasks, PDG-style): each node cooks to a list of work items. Cooking is synchronous.
import { evalExpr } from '../core/expr.ts';
import { channelNames, defineNode, exprExtensions, P, parmSize, type Key, type NodeDef, type ParmValue, type Scene } from '../core/scene.ts';
import type { Node } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';

export type WorkItem = {
  index: number;
  attribs: Record<string, number | string>;
  state?: 'waiting' | 'cooking' | 'cooked' | 'failed';
  outputs?: string[];
};

/** The work item being processed by a TOP right now; parameter expressions read it with wedge("name"). */
let active: WorkItem | null = null;
export const activeWorkItem = (): WorkItem | null => active;
exprExtensions.wedge = () => (name: string, def: number | string = 0) => active?.attribs[name] ?? def;

/** Evaluates an expression where @name reads the item's attributes (@index is the item index). */
export function evalItemExpr(src: string, w: WorkItem): number | string {
  const js = src.replace(/@([A-Za-z_]\w*)/g, (_, n) => `__w[${JSON.stringify(n)}]`);
  const v = evalExpr(js, { __w: { ...w.attribs, index: w.index, pdg_index: w.index } });
  if (typeof v !== 'number' && typeof v !== 'string') throw new Error(`"${src}" gave ${typeof v}, not a number or string`);
  return v;
}

/** "a = expr; b = expr" (or one per line) → [name, expr] pairs. */
const assignments = (s: string): [string, string][] =>
  s.split(/[;\n]+/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.indexOf('=');
    if (i < 1) throw new Error(`Expected name=value in "${x}"`);
    return [x.slice(0, i).trim(), x.slice(i + 1).trim()];
  });

const ROOT: WorkItem[] = [{ index: 0, attribs: {} }];
const renumber = (items: WorkItem[]) => (items.forEach((w, i) => (w.index = i)), items);

function top(d: Omit<NodeDef, 'context'>): void {
  defineNode({ icon: 'top', inputLabels: ['Upstream items'], ...d, context: 'top' });
}

registerIcon('wedge', '<path d="M4 19L19 5M4 19l15-7M4 19h15"/>', '#7fd1c7');
registerIcon('partition', '<rect x="3" y="5" width="8" height="14" rx="2"/><rect x="13" y="5" width="8" height="14" rx="2"/><circle cx="7" cy="10" r="1.3"/><circle cx="7" cy="14" r="1.3"/><circle cx="17" cy="12" r="1.3"/>', '#7fd1c7');
registerIcon('csv', '<path d="M6 3h8l4 4v14H6z"/><path d="M9 11h6M9 14h6M9 17h6M12 11v6"/>', '#7fd1c7');

// ------------------------------------------------------------------------------- generators

top({
  type: 'wedge', label: 'Wedge', category: 'Generators', icon: 'wedge', inputs: 1,
  parms: [
    P.int('count', 'Wedge Count', 3), P.string('attrib', 'Attribute Name', 'wedge'),
    P.menu('type', 'Type', ['float', 'int', 'string'], { menuLabels: ['Float', 'Integer', 'String'] }),
    P.float('start', 'Start', 0), P.float('end', 'End', 1),
    P.string('values', 'Values', '', { help: 'Explicit list ("1 2 5" or "red,green"); overrides Count/Start/End' }),
  ],
  help: 'Creates work items that vary one attribute: Count values spread evenly from Start to End, or an explicit Values list. With an upstream input, every upstream item is copied once per value (keeping its attributes). Also sets wedgeindex.',
  cook([up]: (WorkItem[] | null)[], p) {
    const list: string[] = p.values.split(/[\s,]+/).filter(Boolean);
    const n = list.length || Math.max(0, p.count);
    const vals = Array.from({ length: n }, (_, i) => {
      if (p.type === 'string') return list.length ? list[i] : String(p.start + (p.end - p.start) * (n > 1 ? i / (n - 1) : 0));
      const v = list.length ? Number(list[i]) : p.start + (p.end - p.start) * (n > 1 ? i / (n - 1) : 0);
      if (!Number.isFinite(v)) throw new Error(`Wedge value "${list[i]}" is not a number`);
      return p.type === 'int' ? Math.round(v) : v;
    });
    return renumber((up ?? ROOT).flatMap((w) => vals.map((v, i): WorkItem => ({ index: 0, attribs: { ...w.attribs, [p.attrib]: v, wedgeindex: i }, outputs: w.outputs, state: 'cooked' }))));
  },
});

top({
  type: 'genericgenerator', label: 'Generic Generator', category: 'Generators', inputs: 1,
  parms: [P.int('count', 'Item Count', 4), P.string('attribs', 'Attributes', 'seed = @index * 7; scale = fit01(rand(@index), 0.5, 2)', { help: 'name = expression pairs separated by ; (@index and upstream @attribs are available)' })],
  help: 'Creates Item Count work items (per upstream item, if connected) and sets attributes from expressions, where @index is the new item index and @name reads earlier attributes.',
  cook([up]: (WorkItem[] | null)[], p) {
    const defs = assignments(p.attribs), out: WorkItem[] = [];
    for (const w of up ?? ROOT)
      for (let i = 0; i < Math.max(0, p.count); i++) {
        const item: WorkItem = { index: out.length, attribs: { ...w.attribs }, outputs: w.outputs, state: 'cooked' };
        for (const [k, e] of defs) item.attribs[k] = evalItemExpr(e, item);
        out.push(item);
      }
    return out;
  },
});

// ------------------------------------------------------------------------------- processors

top({
  type: 'attributecreate', label: 'Attribute Create', category: 'Processors', inputs: 1, minInputs: 1,
  parms: [
    P.string('name', 'Name', 'attrib'), P.menu('type', 'Type', ['float', 'int', 'string'], { menuLabels: ['Float', 'Integer', 'String'] }),
    P.string('value', 'Value', '@index', { help: 'Expression for numbers (@attr reads attributes); text with @attr substitution for strings' }),
  ],
  help: 'Adds an attribute to every upstream work item. Numeric values are expressions that can read other attributes (@index, @wedge …); string values substitute @attr references into the text.',
  cook([up]: WorkItem[][], p) {
    return up.map((w) => {
      const item: WorkItem = { ...w, attribs: { ...w.attribs } };
      const v = p.type === 'string' ? String(p.value).replace(/@([A-Za-z_]\w*)/g, (m, n) => String(n === 'index' ? w.index : w.attribs[n] ?? m)) : Number(evalItemExpr(p.value, w));
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`"${p.value}" is not a number for item ${w.index}`);
      item.attribs[p.name] = p.type === 'int' ? Math.round(v as number) : v;
      return item;
    });
  },
});

type Override = { node: Node; parm: string; comp: number; value: string };
type Saved = { node: Node; parm: string; had: boolean; raw: ParmValue | undefined; chans: Record<string, Key[] | undefined> };

/** Parses "/obj/geo1/mountain1/height=@height" lines (parm or channel names like sizex). */
function parseOverrides(scene: Scene, from: Node, text: string): Override[] {
  return assignments(text).map(([path, value]) => {
    const i = path.lastIndexOf('/'), node = i > 0 ? scene.node(path.slice(0, i), from) : null, name = path.slice(i + 1);
    if (!node) throw new Error(`Override: no node for "${path}"`);
    const d = node.parmDef(name) ?? node.allParms().find((pd) => channelNames(pd).includes(name));
    if (!d) throw new Error(`Override: ${node.path()} has no parameter "${name}"`);
    return { node, parm: d.name, comp: d.name === name ? -1 : channelNames(d).indexOf(name), value };
  });
}

/** Writes the overrides for one item (keyframes on the parm are lifted off), recording what to restore in `saved` first. */
function applyOverrides(ovs: Override[], w: WorkItem, saved: Saved[]): void {
  for (const { node, parm, comp, value } of ovs) {
    const d = node.parmDef(parm)!, chans = channelNames(d);
    saved.push({ node, parm, had: parm in node.parms, raw: structuredClone(node.parms[parm]), chans: Object.fromEntries(chans.map((c) => [c, node.channels[c]])) });
    const v = value.includes('@') ? evalItemExpr(value, w) : Number.isFinite(Number(value)) && value !== '' ? Number(value) : value;
    const n = parmSize(d.type);
    if (n > 1) {
      const cur = node.parms[parm] ?? d.default, arr = Array.isArray(cur) ? [...cur] : Array(n).fill(cur);
      if (comp >= 0) arr[comp] = v;
      else arr.fill(v);
      node.parms[parm] = arr as (number | string)[];
    } else node.parms[parm] = v;
    for (const c of chans) if (comp < 0 || c === chans[comp]) delete node.channels[c];
  }
}

function restore(saved: Saved[]): void {
  for (const s of saved.reverse()) {
    if (s.had) s.node.parms[s.parm] = s.raw!;
    else delete s.node.parms[s.parm];
    for (const [c, keys] of Object.entries(s.chans)) if (keys) s.node.channels[c] = keys;
  }
}

top({
  type: 'ropfetch', label: 'ROP Geometry Output', category: 'Processors', icon: 'rop', inputs: 1, noCache: true,
  parms: [
    P.path('soppath', 'SOP Path', '/obj/geo1', { help: 'A SOP node, or an object (its display SOP)' }),
    P.string('overrides', 'Parm Overrides', '', { help: 'path/parm=value per line or ;-separated, e.g. /obj/geo1/mountain1/height=@height' }),
    P.int('frame', 'Frame', 1),
  ],
  help: 'For each upstream work item, temporarily applies the Parm Overrides (values may use @attribs) and makes the item active for wedge("name") expressions, cooks the SOP at Frame, and records npoints/nprims plus an output line. Parameters are restored afterwards; an item fails if the SOP errors.',
  cook([up]: (WorkItem[] | null)[], p, ctx) {
    const scene = ctx.scene, sop = scene.node(p.soppath, ctx.node);
    if (!sop || (sop.context !== 'sop' && sop.context !== 'obj')) throw new Error(`No SOP or object at "${p.soppath}"`);
    const ovs = parseOverrides(scene, ctx.node, p.overrides);
    return (up ?? ROOT).map((w, i) => {
      const item: WorkItem = { index: i, attribs: { ...w.attribs }, outputs: [...(w.outputs ?? [])], state: 'cooked' };
      const saved: Saved[] = [];
      active = item;
      try {
        applyOverrides(ovs, item, saved);
        const geo = sop.context === 'obj' ? scene.objectGeometry(sop, p.frame) : scene.cook(sop, p.frame);
        const shown = sop.context === 'obj' ? sop.net?.displayNode() : sop;
        if (!geo || shown?.error) throw new Error(shown?.error ?? 'no geometry');
        item.attribs.npoints = geo.numPoints;
        item.attribs.nprims = geo.prims.length;
        item.outputs!.push(`${sop.path()} @${p.frame}: ${geo.numPoints} points, ${geo.prims.length} prims`);
      } catch (e) {
        item.state = 'failed';
        item.attribs.error = e instanceof Error ? e.message : String(e);
      } finally {
        restore(saved);
        active = null;
      }
      return item;
    });
  },
});

// ------------------------------------------------------------------------------- partitioners

/** Groups items by key; each partition keeps the attributes all members agree on, plus partitionsize. */
function partition(items: WorkItem[], key: (w: WorkItem) => string): WorkItem[] {
  const groups = new Map<string, WorkItem[]>();
  for (const w of items) groups.set(key(w), [...(groups.get(key(w)) ?? []), w]);
  return [...groups.values()].map((g, i) => {
    const attribs = { ...g[0].attribs };
    for (const w of g) for (const k of Object.keys(attribs)) if (w.attribs[k] !== attribs[k]) delete attribs[k];
    return { index: i, attribs: { ...attribs, partitionsize: g.length }, outputs: g.flatMap((w) => w.outputs ?? []), state: g.every((w) => w.state !== 'failed') ? 'cooked' : 'failed' };
  });
}

top({
  type: 'partitionbyattribute', label: 'Partition by Attribute', category: 'Partitioners', icon: 'partition', inputs: 1, minInputs: 1,
  parms: [P.string('attrib', 'Attribute Names', 'wedge', { help: 'Space-separated; items with equal values share a partition' })],
  help: 'Groups upstream work items that have equal values for the given attributes into one partition item each. A partition keeps the attributes its members agree on, collects their outputs and adds partitionsize.',
  cook: ([up]: WorkItem[][], p) => partition(up, (w) => JSON.stringify(String(p.attrib).split(/\s+/).filter(Boolean).map((a) => w.attribs[a] ?? null))),
});

top({
  type: 'waitforall', label: 'Wait for All', category: 'Partitioners', icon: 'partition', inputs: 1, minInputs: 1, parms: [],
  help: 'Collects all upstream work items into a single partition item, so downstream work runs once after everything upstream has cooked.',
  cook: ([up]: WorkItem[][]) => (up.length ? partition(up, () => '') : []),
});

// ------------------------------------------------------------------------------- output

/** CSV with one row per item: index, every attribute, outputs. */
export function toCSV(items: WorkItem[]): string {
  const cols = [...new Set(items.flatMap((w) => Object.keys(w.attribs)))];
  const q = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [['index', ...cols, 'outputs'].map(q).join(','), ...items.map((w) => [w.index, ...cols.map((c) => w.attribs[c]), (w.outputs ?? []).join(' | ')].map(q).join(','))].join('\n') + '\n';
}

top({
  type: 'csvoutput', label: 'CSV Output', category: 'Output', icon: 'csv', inputs: 1, minInputs: 1,
  parms: [P.string('filename', 'File Name', 'tasks.csv'), P.button('download', 'Download')],
  help: 'Passes work items through and writes their attributes as CSV (one row per item, one column per attribute). Download cooks the node and saves the file from the browser.',
  cook: ([up]: WorkItem[][]) => up,
  buttons: {
    download(node, scene) {
      const items = scene.cook(node) as WorkItem[] | null;
      if (!items) throw new Error(node.error ?? 'Nothing to write');
      const doc = (globalThis as any).document; // runs only from the parameter pane (browser)
      const a = doc.createElement('a');
      a.href = URL.createObjectURL(new Blob([toCSV(items)], { type: 'text/csv' }));
      a.download = scene.parm(node, 'filename') || 'tasks.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    },
  },
});
