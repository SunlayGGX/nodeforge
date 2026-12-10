// TOP pack (/tasks, PDG-style): each node cooks to a list of work items. scene.cook() runs a TOP node and everything
// upstream in one go; cookTop() runs the graph asynchronously through the Local Scheduler (parallel slots, live work
// item states, cancel), which is what the Task Graph Table's Cook button does.
import { buildObject, examples } from '../core/examples.ts';
import { evalExpr } from '../core/expr.ts';
import { fileBytes, writeGeometryFile } from '../core/fileio.ts';
import type { Geometry } from '../core/geometry.ts';
import { groupMask } from '../core/groups.ts';
import { channelNames, defineNode, exprExtensions, P, parmSize, type CookContext, type Key, type Network, type Node, type NodeDef, type ParmValue, type Scene } from '../core/scene.ts';
import { registerIcon } from '../ui/icons.ts';
import type { Image } from './cop.ts';

export type WorkItem = {
  index: number;
  /** Vector attributes (Geometry Import) are number arrays. */
  attribs: Record<string, number | string | number[]>;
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

const names = (s: string) => s.split(/[\s,]+/).filter(Boolean);
/** Space-separated glob patterns (* and ?) → name test. */
function matcher(patterns: string): (s: string) => boolean {
  const res = names(patterns).map((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
  return (s) => res.some((r) => r.test(s));
}
/** "@attr" in text → the item's value ("@index" too). */
const subst = (text: string, w: WorkItem) => text.replace(/@([A-Za-z_]\w*)/g, (m, n) => String(n === 'index' ? w.index : w.attribs[n] ?? m));
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

const ROOT: WorkItem[] = [{ index: 0, attribs: {} }];
const renumber = (items: WorkItem[]) => (items.forEach((w, i) => (w.index = i)), items);
/** Copies of the upstream items (one per item, or one without input) waiting for a processor's work. */
const waiting = (up: WorkItem[] | null): WorkItem[] => (up ?? ROOT).map((w, i) => ({ index: i, attribs: { ...w.attribs }, outputs: [...(w.outputs ?? [])], state: 'waiting' }));
const itemsOf = (n: Node): WorkItem[] | null => (Array.isArray(n.out?.[0]) ? n.out![0] : null);

/** Per-item work of a processor: run by the scheduler, or inline when the node is cooked with scene.cook(). */
type Work = (w: WorkItem, p: Record<string, any>, ctx: CookContext) => void;
const staged = new Map<string, { generate: NonNullable<NodeDef['cook']>; work: Work }>();

function top(d: Omit<NodeDef, 'context'> & { work?: Work }): void {
  const { work, ...def } = d, generate = def.cook!;
  if (work) staged.set(`top/${d.type}`, { generate, work });
  defineNode({
    icon: 'top', inputLabels: ['Upstream items'], ...def, context: 'top',
    cook: work ? (inputs, p, ctx) => {
      const items: WorkItem[] = generate(inputs, p, ctx);
      for (const w of items) runItem(w, () => work(w, p, ctx));
      return items;
    } : generate,
  });
}

/** Runs one item's work and records its state; a failure keeps its message in the error attribute. */
function runItem(w: WorkItem, fn: () => void): void {
  w.state = 'cooking';
  try {
    fn();
    w.state = 'cooked';
  } catch (e) {
    w.state = 'failed';
    w.attribs.error = e instanceof Error ? e.message : String(e);
  }
}

registerIcon('wedge', '<path d="M4 19L19 5M4 19l15-7M4 19h15"/>', '#7fd1c7');
registerIcon('partition', '<rect x="3" y="5" width="8" height="14" rx="2"/><rect x="13" y="5" width="8" height="14" rx="2"/><circle cx="7" cy="10" r="1.3"/><circle cx="7" cy="14" r="1.3"/><circle cx="17" cy="12" r="1.3"/>', '#7fd1c7');
registerIcon('csv', '<path d="M6 3h8l4 4v14H6z"/><path d="M9 11h6M9 14h6M9 17h6M12 11v6"/>', '#7fd1c7');
registerIcon('scheduler', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h4M7 13h7M7 17h3M16.5 8v4l2 1.5"/>', '#7fd1c7');

// ------------------------------------------------------------------------------- scheduler

/** Parallel work item slots of a TOP network: its first Local Scheduler's Max Parallel Items (4 without one). */
export function schedulerSlots(scene: Scene, net: Network): number {
  const s = net.list().find((n) => n.type === 'top/localscheduler' && !n.flags.bypass);
  return s ? Math.max(1, scene.parm(s, 'maxitems')) : 4;
}

let painted = 0;
/** Yields to the event loop through a message (setTimeout would be throttled to 4 ms); every ~30 ms it lets the page paint first. */
async function tick(): Promise<void> {
  const raf = (globalThis as { requestAnimationFrame?: (f: () => void) => number }).requestAnimationFrame;
  if (raf && performance.now() - painted > 30) {
    await new Promise<void>((resolve) => (raf(() => resolve()), setTimeout(resolve, 50))); // the timeout keeps hidden tabs cooking
    painted = performance.now();
  }
  await new Promise<void>((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => (c.port1.close(), resolve());
    c.port2.postMessage(0);
  });
}

export type TopCookOptions = { signal?: AbortSignal; slots?: number; onUpdate?: () => void };

/** Runs `work` over the waiting items with up to `slots` items in flight, yielding between items. */
async function runPool(items: WorkItem[], slots: number, work: (w: WorkItem) => void, o: TopCookOptions): Promise<void> {
  let next = 0;
  const slot = async () => {
    while (next < items.length && !o.signal?.aborted) {
      const w = items[next++];
      w.state = 'cooking';
      o.onUpdate?.();
      await tick();
      if (o.signal?.aborted) w.state = 'waiting';
      else runItem(w, () => work(w));
      o.onUpdate?.();
    }
  };
  await Promise.all(Array.from({ length: Math.min(slots, items.length) }, slot));
}

/**
 * Cooks `out` and everything upstream asynchronously: nodes in dependency order (a node starts when all its inputs
 * are done), each node's work items through `slots` parallel slots (default: the network's Local Scheduler). The UI
 * stays live between items and `signal` cancels. Results land in each node's output like a normal cook. Resolves to
 * `out`'s work items, or null when it failed or was canceled.
 */
// shortcut: slots interleave on the app's single thread, so only the waiting parts of items overlap; run self-contained items in Web Workers when heavy cooks need real parallelism.
export async function cookTop(scene: Scene, out: Node, o: TopCookOptions = {}): Promise<WorkItem[] | null> {
  const slots = Math.max(1, o.slots ?? (out.parent ? schedulerSlots(scene, out.parent) : 4)), started = new Map<Node, Promise<WorkItem[] | null>>();
  const visit = (n: Node): Promise<WorkItem[] | null> => {
    if (!started.has(n)) started.set(n, cookNode(n));
    return started.get(n)!;
  };
  const cookNode = async (n: Node): Promise<WorkItem[] | null> => {
    const def = n.def, conns = n.inputs.map((_, i) => n.inputConn(i)), ups = await Promise.all(conns.map((c) => (c ? visit(c.node) : null)));
    if (o.signal?.aborted) return null;
    if (n.flags.lock && n.locked !== undefined) return n.locked;
    try {
      conns.forEach((c, i) => { if (c && !ups[i]) throw new Error(`Upstream node ${c.node.name} did not cook`); });
      if (n.flags.bypass) return (n.out = [ups[0] ?? []])[0];
      for (let i = 0; i < (def.minInputs ?? 0); i++) if (!ups[i]) throw new Error(`Input ${i + 1} (${def.inputLabels?.[i] ?? 'input'}) is not connected`);
      const p = scene.evalParms(n), ctx = scene.cookContext(n, scene.frame), st = staged.get(n.type);
      n.warning = undefined;
      const items: WorkItem[] = (st?.generate ?? def.cook)?.(ups, p, ctx) ?? [];
      [n.out, n.sig, n.error] = [[items], undefined, undefined];
      o.onUpdate?.();
      if (st) await runPool(items, slots, (w) => st.work(w, p, ctx), o);
      if (o.signal?.aborted) {
        n.warning = 'Cook canceled';
        return null;
      }
      n.cookCount++;
      return items;
    } catch (e) {
      [n.error, n.out, n.sig] = [e instanceof Error ? e.message : String(e), [null], undefined];
      return null;
    } finally {
      o.onUpdate?.();
    }
  };
  return visit(out);
}

top({
  type: 'localscheduler', label: 'Local Scheduler', category: 'Schedulers', icon: 'scheduler', inputs: 0,
  parms: [P.int('maxitems', 'Max Parallel Items', 4, { min: 1, max: 64, help: 'Work items in flight at once' })],
  help: "Runs work items on this machine. When the Task Graph Table cooks the network, up to Max Parallel Items work items are in flight at once and the app yields between items, so the UI stays responsive and the cook can be canceled. Items share the app's thread: parallel slots overlap the waiting parts of work (loading, encoding), not the computation itself. The first Local Scheduler in the network is used (4 slots without one); it has no work items itself.",
  cook: () => [],
});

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

top({
  type: 'rangegenerate', label: 'Range Generate', category: 'Generators', inputs: 1,
  parms: [P.vec3('range', 'Start/End/Increment', [1, 10, 1])],
  help: 'Creates one work item per value from Start to End (inclusive) in steps of Increment, stored in the frame attribute, so ROP nodes downstream cook at that frame. Per upstream item when connected.',
  cook([up]: (WorkItem[] | null)[], p) {
    const [a, b, inc] = p.range, out: WorkItem[] = [];
    if (!(inc > 0)) throw new Error('Increment must be greater than 0');
    if ((b - a) / inc > 1e5) throw new Error('The range is too long (over 100000 items)');
    for (const w of up ?? ROOT) for (let k = 0; a + k * inc <= b + 1e-9; k++) out.push({ index: out.length, attribs: { ...w.attribs, frame: +(a + k * inc).toFixed(6) }, outputs: w.outputs, state: 'cooked' });
    return out;
  },
});

/** A SOP node, or an object (its display SOP). */
function sopOf(ctx: CookContext, path: string): Node {
  const sop = ctx.scene.node(path, ctx.node);
  if (!sop || (sop.context !== 'sop' && sop.context !== 'obj')) throw new Error(`No SOP or object at "${path}"`);
  return sop;
}
/** Geometry of a SOP or object at a frame; throws the SOP's error. */
function sopGeometry(scene: Scene, sop: Node, frame: number): Geometry {
  const geo = (sop.context === 'obj' ? scene.objectGeometry(sop, frame) : scene.cook(sop, frame)) as Geometry | null;
  const shown = sop.context === 'obj' ? sop.net?.displayNode() : sop;
  if (!geo || shown?.error) throw new Error(shown?.error ?? `${sop.path()} has no geometry`);
  return geo;
}

top({
  type: 'geometryimport', label: 'Geometry Import', category: 'Generators', icon: 'file', inputs: 1, noCache: true,
  parms: [
    P.path('soppath', 'SOP Path', '/obj/geo1', { help: 'A SOP node, or an object (its display SOP)' }),
    P.menu('class', 'Class', ['point', 'prim'], { menuLabels: ['Points', 'Primitives'] }), P.group(),
    P.string('attribs', 'Attributes', '*', { help: 'Names or patterns, e.g. P Cd name*' }),
  ],
  help: 'Creates one work item per point or primitive of a SOP (per upstream item when connected) and copies the chosen attributes onto it; vectors become number arrays (@P[1] in expressions). The element number is in elemnum.',
  cook([up]: (WorkItem[] | null)[], p, ctx) {
    const geo = sopGeometry(ctx.scene, sopOf(ctx, p.soppath), ctx.frame), cls = p.class === 'prim' ? 'prim' : 'point', set = geo.attribs(cls), want = matcher(p.attribs);
    const keys = Object.keys(set).filter((k) => !k.startsWith('group:') && want(k)), mask = groupMask(geo, cls, p.group, ctx.frame, ctx.time), out: WorkItem[] = [];
    if (mask.filter(Boolean).length * (up?.length ?? 1) > 1e5) throw new Error('Too many work items (over 100000): use a group');
    for (const w of up ?? ROOT)
      mask.forEach((on, i) => {
        if (!on) return;
        const attribs: WorkItem['attribs'] = { ...w.attribs, elemnum: i };
        for (const k of keys) attribs[k] = set[k].size === 1 ? set[k].data[i] : set[k].data.slice(i * set[k].size, (i + 1) * set[k].size);
        out.push({ index: out.length, attribs, outputs: w.outputs, state: 'cooked' });
      });
    return out;
  },
});

/** Files written by work items (geometry, pictures) or embedded in File Pattern nodes, by name; Download buttons save them. */
// shortcut: kept in memory for this session only (not saved with the scene); write real files once the desktop app exposes file access.
export const taskFiles = new Map<string, string | Uint8Array | Image>();

type EmbeddedFile = { name: string; data: string; size: number };
function parseFiles(s: string): EmbeddedFile[] {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.filter((f) => typeof f?.name === 'string' && typeof f.data === 'string') : [];
  } catch {
    throw new Error('The embedded file list is damaged');
  }
}

/** Browser file picker for several files (buttons run in the parameter pane). */
function pickFiles(): Promise<File[]> {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) throw new Error('Adding files needs the browser');
  return new Promise((resolve) => {
    const input = Object.assign(doc.createElement('input'), { type: 'file', multiple: true });
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}
const readDataURL = (f: File) => new Promise<string>((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result));
  r.onerror = () => rej(r.error);
  r.readAsDataURL(f);
});

top({
  type: 'filepattern', label: 'File Pattern', category: 'Generators', icon: 'file', inputs: 1,
  parms: [
    P.string('pattern', 'Pattern', '*', { help: 'Globs over the embedded file names, e.g. *.csv or shot_??.png' }),
    P.button('addfiles', 'Add Files…'), P.button('clearfiles', 'Clear Files'),
    P.code('files', 'Files', '[]', { hideWhen: () => true }),
  ],
  help: 'Creates one work item per embedded file whose name matches the Pattern (per upstream item when connected). Browsers cannot list folders, so Add Files… stores the files in the node, saved with the scene. Items get filename, extension and filesize attributes and the file as their output, so CSV Input and other nodes can read it.',
  cook([up]: (WorkItem[] | null)[], p) {
    const want = matcher(p.pattern || '*'), files = parseFiles(p.files).filter((f) => want(f.name)), out: WorkItem[] = [];
    for (const f of files) taskFiles.set(f.name, f.data);
    for (const w of up ?? ROOT)
      for (const f of files) out.push({ index: out.length, attribs: { ...w.attribs, filename: f.name, extension: /\.([^.]*)$/.exec(f.name)?.[1] ?? '', filesize: f.size }, outputs: [...(w.outputs ?? []), f.name], state: 'cooked' });
    return out;
  },
  buttons: {
    async addfiles(node, scene) {
      const list = parseFiles(String(node.parms.files ?? '[]'));
      for (const f of await pickFiles()) {
        const e = { name: f.name, data: await readDataURL(f), size: f.size }, i = list.findIndex((x) => x.name === f.name);
        if (i >= 0) list[i] = e;
        else list.push(e);
      }
      scene.setParm(node, 'files', JSON.stringify(list));
    },
    clearfiles: (node, scene) => scene.setParm(node, 'files', '[]'),
  },
});

/** CSV text → rows of cells (quoted cells, doubled quotes, CRLF); blank lines are skipped. */
export function parseCSV(s: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    (row = []), (cell = '');
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      endRow();
    } else cell += c;
  }
  if (cell || row.length) endRow();
  return rows;
}

top({
  type: 'csvinput', label: 'CSV Input', category: 'Generators', icon: 'csv', inputs: 1,
  parms: [
    P.file('file', 'CSV File', '', { help: 'Stored in the scene; when empty, the CSV output file of each upstream item is read (e.g. from File Pattern)' }),
    P.toggle('header', 'First Row Is Header', true),
  ],
  help: 'Creates one work item per CSV row, with one attribute per column named by the header row (else col0, col1 …); numeric fields become numbers. Reads the embedded CSV File, or else the .csv output file of each upstream work item (such as File Pattern items).',
  cook([up]: (WorkItem[] | null)[], p) {
    const out: WorkItem[] = [], text = (v: string) => (v.startsWith('data:') ? new TextDecoder().decode(fileBytes(v)) : v);
    const read = (csv: string, base: WorkItem) => {
      const rows = parseCSV(csv), head = p.header ? rows.shift() ?? [] : [];
      for (const r of rows) {
        const attribs = { ...base.attribs };
        r.forEach((v, i) => (attribs[head[i] || `col${i}`] = v.trim() !== '' && Number.isFinite(+v) ? +v : v));
        out.push({ index: out.length, attribs, outputs: base.outputs, state: 'cooked' });
      }
    };
    if (p.file) for (const w of up ?? ROOT) read(text(p.file), w);
    else if (!up) throw new Error('Load a CSV file, or connect work items whose outputs are CSV files');
    else
      for (const w of up) {
        const f = (w.outputs ?? []).findLast((o) => /\.csv$/i.test(o) && typeof taskFiles.get(o) === 'string');
        if (!f) throw new Error(`Work item ${w.index} has no CSV output file`);
        read(text(taskFiles.get(f) as string), w);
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
      const v = p.type === 'string' ? subst(String(p.value), w) : Number(evalItemExpr(p.value, w));
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`"${p.value}" is not a number for item ${w.index}`);
      item.attribs[p.name] = p.type === 'int' ? Math.round(v as number) : v;
      return item;
    });
  },
});

top({
  type: 'attributecopy', label: 'Attribute Copy', category: 'Processors', inputs: 2, minInputs: 2, inputLabels: ['Work items', 'Source items'],
  parms: [P.string('attribs', 'Attributes', '*', { help: 'Names or patterns to copy' }), P.string('matchby', 'Match by Attribute', '', { help: 'Empty: item N gets the attributes of source item N' })],
  help: "Copies attributes from the second input's work items onto the first input's: each item gets them from the source item with the same index, or with the same value of the Match by Attribute attribute. Items without a match pass through unchanged.",
  cook([a, b]: WorkItem[][], p) {
    const want = matcher(p.attribs), key = (w: WorkItem) => (p.matchby ? JSON.stringify(w.attribs[p.matchby] ?? null) : String(w.index));
    const src = new Map(b.map((w) => [key(w), w]));
    return a.map((w) => {
      const s = src.get(key(w)), attribs = { ...w.attribs };
      if (s) for (const [k, v] of Object.entries(s.attribs)) if (want(k)) attribs[k] = v;
      return { ...w, attribs };
    });
  },
});

top({
  type: 'attributerename', label: 'Attribute Rename', category: 'Processors', inputs: 1, minInputs: 1,
  parms: [P.string('from', 'From', 'wedge', { help: 'Space-separated names' }), P.string('to', 'To', 'value', { help: 'New names, in the same order' })],
  help: 'Renames attributes on every work item: the Nth name in From becomes the Nth name in To (swapping two names works).',
  cook([up]: WorkItem[][], p) {
    const from = names(p.from), to = names(p.to);
    if (from.length !== to.length) throw new Error('From and To need the same number of names');
    return up.map((w) => {
      const attribs = { ...w.attribs }, vals = from.map((f) => attribs[f]);
      from.forEach((f) => delete attribs[f]);
      vals.forEach((v, i) => v !== undefined && (attribs[to[i]] = v));
      return { ...w, attribs };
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

/** Runs `fn` with the item's parm overrides applied and the item active for wedge(); everything is restored afterwards. */
function withItem<T>(ctx: CookContext, overrides: string, w: WorkItem, fn: () => T): T {
  const saved: Saved[] = [];
  active = w;
  try {
    applyOverrides(parseOverrides(ctx.scene, ctx.node, overrides), w, saved);
    return fn();
  } finally {
    restore(saved);
    active = null;
  }
}
const itemFrame = (w: WorkItem, p: Record<string, any>): number => (typeof w.attribs.frame === 'number' ? w.attribs.frame : p.frame);

/** The node's work items from its last cook (a Task Graph Table cook included), else a fresh cook. */
function cookedItems(node: Node, scene: Scene): WorkItem[] {
  const items = itemsOf(node) ?? (scene.cook(node) as WorkItem[] | null);
  if (!items) throw new Error(node.error ?? 'Nothing to write');
  return items;
}

/** Browser download (buttons run in the parameter pane). */
function save(name: string, data: string | Uint8Array | Blob, type = 'application/octet-stream'): void {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) throw new Error('Downloading needs the browser');
  const a = doc.createElement('a');
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data as string | Uint8Array<ArrayBuffer>], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Linear, premultiplied float RGBA → 8-bit sRGB PNG (browser canvas). */
async function pngBlob(img: Image): Promise<Blob> {
  const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d')!, id = g.createImageData(img.width, img.height), d = img.data;
  const srgb = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  for (let k = 0; k < d.length; k += 4) {
    const a = Math.min(1, Math.max(0, d[k + 3]));
    for (let j = 0; j < 3; j++) id.data[k + j] = srgb(Math.min(1, Math.max(0, a > 0 ? d[k + j] / a : 0)));
    id.data[k + 3] = a * 255;
  }
  g.putImageData(id, 0, 0);
  return c.convertToBlob({ type: 'image/png' });
}

/** Saves the files named in the node's work item outputs. */
async function downloadOutputs(node: Node, scene: Scene): Promise<void> {
  const files = [...new Set(cookedItems(node, scene).flatMap((w) => w.outputs ?? []))].filter((f) => taskFiles.has(f));
  if (!files.length) throw new Error('No output files yet: cook the node first');
  for (const f of files) {
    const v = taskFiles.get(f)!;
    save(f, typeof v === 'string' ? (v.startsWith('data:') ? fileBytes(v) : v) : v instanceof Uint8Array ? v : await pngBlob(v));
  }
}

top({
  type: 'ropfetch', label: 'ROP Geometry Output', category: 'Processors', icon: 'rop', inputs: 1, noCache: true,
  parms: [
    P.path('soppath', 'SOP Path', '/obj/geo1', { help: 'A SOP node, or an object (its display SOP)' }),
    P.string('overrides', 'Parm Overrides', '', { help: 'path/parm=value per line or ;-separated, e.g. /obj/geo1/mountain1/height=@height' }),
    P.int('frame', 'Frame', 1, { help: 'Used when the work item has no frame attribute' }),
    P.toggle('writefile', 'Write Geometry Files', false),
    P.string('sopoutput', 'Output File', '$OS.@index.obj', { hideWhen: (p) => !p.writefile, help: '@attr is replaced per item; the extension picks the format' }),
    P.button('download', 'Download Files', { hideWhen: (p) => !p.writefile }),
  ],
  help: "For each upstream work item: temporarily applies the Parm Overrides (values may use @attribs) and makes the item active for wedge(\"name\") expressions, cooks the SOP at the item's frame attribute (or Frame) and records npoints and nprims plus an output line, or with Write Geometry Files an output file (OBJ by default) that Download Files saves. Parameters are restored afterwards; an item fails if the SOP errors.",
  cook([up]: (WorkItem[] | null)[], p, ctx) {
    sopOf(ctx, p.soppath);
    parseOverrides(ctx.scene, ctx.node, p.overrides); // bad overrides are a node error, not one per item
    return waiting(up);
  },
  work(item, p, ctx) {
    const sop = sopOf(ctx, p.soppath), f = itemFrame(item, p);
    withItem(ctx, p.overrides, item, () => {
      const geo = sopGeometry(ctx.scene, sop, f);
      item.attribs.npoints = geo.numPoints;
      item.attribs.nprims = geo.prims.length;
      if (!p.writefile) return void item.outputs!.push(`${sop.path()} @${f}: ${geo.numPoints} points, ${geo.prims.length} prims`);
      const name = subst(p.sopoutput, item);
      taskFiles.set(name, writeGeometryFile(name, geo));
      item.outputs!.push(name);
    });
  },
  buttons: { download: downloadOutputs },
});

/** The COP to render: the COP Path, or /img's display node when it is empty. */
function copOf(ctx: CookContext, path: string): Node {
  const cop = path ? ctx.scene.node(path, ctx.node) : ctx.scene.mgr('img').displayNode();
  if (cop?.context !== 'cop') throw new Error(path ? `No COP node at "${path}"` : 'Set the COP Path (/img has no display node)');
  return cop;
}

top({
  type: 'ropcomposite', label: 'ROP Composite Output', category: 'Processors', icon: 'rop', inputs: 1, noCache: true,
  parms: [
    P.path('coppath', 'COP Path', '', { help: 'The COP node to render; empty = the display node of /img' }),
    P.string('overrides', 'Parm Overrides', '', { help: 'path/parm=value per line or ;-separated; values may use @attribs' }),
    P.int('frame', 'Frame', 1, { help: 'Used when the work item has no frame attribute' }),
    P.string('picture', 'Output Picture', '$OS.@index.png', { help: '@attr is replaced per item' }),
    P.button('download', 'Download PNGs'),
  ],
  help: "Renders a COP network per work item: applies the Parm Overrides (values may use @attribs), makes the item active for wedge(\"name\") expressions and cooks the COP node at the item's frame attribute (or Frame). The picture becomes the item's output, with width and height attributes; Download PNGs saves the pictures as 8-bit sRGB PNG files.",
  cook([up]: (WorkItem[] | null)[], p, ctx) {
    copOf(ctx, p.coppath);
    parseOverrides(ctx.scene, ctx.node, p.overrides);
    return waiting(up);
  },
  work(item, p, ctx) {
    const cop = copOf(ctx, p.coppath), name = subst(p.picture, item);
    withItem(ctx, p.overrides, item, () => {
      const img = ctx.scene.cook(cop, itemFrame(item, p)) as Image | null;
      if (cop.error || !img?.data) throw new Error(cop.error ?? `${cop.path()} produced no image`);
      taskFiles.set(name, img);
      [item.attribs.width, item.attribs.height] = [img.width, img.height];
      item.outputs!.push(name);
    });
  },
  buttons: { download: downloadOutputs },
});

// ------------------------------------------------------------------------------- partitioners and mappers

/** Groups items by key; each partition keeps the attributes all members agree on, plus partitionsize. */
function partition(items: WorkItem[], key: (w: WorkItem) => string): WorkItem[] {
  const groups = new Map<string, WorkItem[]>();
  for (const w of items) groups.set(key(w), [...(groups.get(key(w)) ?? []), w]);
  return [...groups.values()].map((g, i) => {
    const attribs = { ...g[0].attribs };
    for (const w of g) for (const k of Object.keys(attribs)) if (!same(w.attribs[k], attribs[k])) delete attribs[k];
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
  type: 'partitionbyframe', label: 'Partition by Frame', category: 'Partitioners', icon: 'partition', inputs: 1, minInputs: 1, parms: [],
  help: 'Groups upstream work items with the same frame attribute (from Range Generate, say) into one partition item per frame; items without a frame share one partition. Partitions keep the attributes their members agree on and add partitionsize.',
  cook: ([up]: WorkItem[][]) => partition(up, (w) => JSON.stringify(w.attribs.frame ?? null)),
});

top({
  type: 'waitforall', label: 'Wait for All', category: 'Partitioners', icon: 'partition', inputs: 1, minInputs: 1, parms: [],
  help: 'Collects all upstream work items into a single partition item, so downstream work runs once after everything upstream has cooked.',
  cook: ([up]: WorkItem[][]) => (up.length ? partition(up, () => '') : []),
});

top({
  type: 'mapbyindex', label: 'Map by Index', category: 'Mappers', icon: 'partition', inputs: 2, minInputs: 2, inputLabels: ['Upstream items', 'Downstream items'], parms: [],
  help: "Pairs the work items of the two inputs that have the same index. Each output item carries the attributes of both (the second input wins on conflicts) and both items' outputs; items without a partner are dropped.",
  cook([a, b]: WorkItem[][]) {
    const byIndex = new Map(a.map((w) => [w.index, w]));
    return renumber(b.filter((w) => byIndex.has(w.index)).map((w): WorkItem => {
      const u = byIndex.get(w.index)!;
      return { index: 0, attribs: { ...u.attribs, ...w.attribs }, outputs: [...(u.outputs ?? []), ...(w.outputs ?? [])], state: u.state === 'failed' || w.state === 'failed' ? 'failed' : 'cooked' };
    }));
  },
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
  help: 'Passes work items through and writes their attributes as CSV (one row per item, one column per attribute). Download saves the file with the items of the last cook (cooking first if needed).',
  cook: ([up]: WorkItem[][]) => up,
  buttons: { download: (node, scene) => save(scene.parm(node, 'filename') || 'tasks.csv', toCSV(cookedItems(node, scene)), 'text/csv') },
});

top({
  type: 'jsonoutput', label: 'JSON Output', category: 'Output', icon: 'csv', inputs: 1, minInputs: 1,
  parms: [P.string('filename', 'File Name', 'tasks.json'), P.button('download', 'Download')],
  help: 'Passes work items through; Download saves them as a JSON array with index, state, attributes and outputs per item, from the last cook (cooking first if needed).',
  cook: ([up]: WorkItem[][]) => up,
  buttons: {
    download: (node, scene) => save(scene.parm(node, 'filename') || 'tasks.json', JSON.stringify(cookedItems(node, scene).map(({ index, state, attribs, outputs }) => ({ index, state, attribs, outputs: outputs ?? [] })), null, 1), 'application/json'),
  },
});

// ------------------------------------------------------------------------------- example

examples['TOP wedge'] = (s) => {
  buildObject(s, 'wedge_geo', {
    sphere1: { type: 'sphere', x: 0, y: 0, parms: { rows: 180, cols: 360 } }, // dense enough that each item takes a moment
    mountain1: { type: 'mountain', x: 0, y: 70, parms: { height: 0.3, elementsize: 0.6, offset: [0, 0, 'wedge("seed", 0) * 1.7'] }, inputs: ['sphere1'] },
    OUT: { type: 'null', x: 0, y: 140, inputs: ['mountain1'] },
  });
  const t = s.mgr('tasks');
  t.add('localscheduler', { name: 'localscheduler', x: 240, y: 0, parms: { maxitems: 3 } });
  const chain = [
    t.add('wedge', { name: 'wedge_height', x: 0, y: 0, parms: { attrib: 'height', count: 8, start: 0.1, end: 0.8 } }),
    t.add('wedge', { name: 'wedge_seed', x: 0, y: 70, parms: { attrib: 'seed', type: 'int', values: '0 1' } }),
    t.add('ropfetch', { name: 'ropgeometry', x: 0, y: 140, parms: { soppath: '/obj/wedge_geo/OUT', overrides: '/obj/wedge_geo/mountain1/height=@height' } }),
    t.add('partitionbyattribute', { name: 'by_seed', x: 0, y: 210, parms: { attrib: 'seed' } }),
    t.add('csvoutput', { name: 'csvoutput1', x: 0, y: 280, parms: { filename: 'wedges.csv' } }),
  ];
  chain.forEach((n, i) => i && t.connect(chain[i - 1], n, 0));
  t.setDisplay(chain.at(-1)!);
};
