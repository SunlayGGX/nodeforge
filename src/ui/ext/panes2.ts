// UI of the panes2 pack: the Parameter Spreadsheet and Light Linker panes (the Data Tree is in panes/treeview.ts).
// Imported from src/ui/panes/extra.ts.
import type { App } from '../../app.ts';
import { channelNames, parmSize, type Node, type ParmDef, type ParmValue } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';
import { nodeIcon } from '../panes/network.ts';
import { isLinked, lightLinks, setLinked, type LightLinks } from '../panes/ui_logic.ts';
import './panes2.css';

// ===================================================================================== Parameter Spreadsheet

const SKIP = new Set(['ramp', 'button', 'separator', 'label', 'code']);
const comp = (d: ParmDef, k: number) => (parmSize(d.type) < 2 ? '' : (d.type === 'color' ? 'rgb' : 'xyzw')[k]);
const isExpr = (v: unknown) => typeof v === 'string' && v.trim() !== '' && !Number.isFinite(Number(v));
const fmt = (v: unknown) => (typeof v === 'number' ? String(+v.toFixed(5)) : String(v ?? ''));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
type Col = { name: string; k: number; label: string };

/**
 * Parameter Spreadsheet: the nodes of the current network × their parameters, one column per vector component.
 * Cells edit through scene.setParm; keyframed and locked parameters are read-only here.
 */
class ParmSpreadsheet {
  private app: App;
  private table: HTMLElement;
  private nodeQ: HTMLInputElement;
  private parmQ: HTMLInputElement;
  private type: HTMLSelectElement;
  private changedOnly: HTMLInputElement;
  private stale = false;
  private queued = false;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.nodeQ = h('input', { type: 'text', placeholder: 'Filter nodes…', 'aria-label': 'Filter nodes' });
    this.parmQ = h('input', { type: 'text', placeholder: 'Filter parameters…', 'aria-label': 'Filter parameters' });
    this.type = h('select', { 'aria-label': 'Node type' });
    this.changedOnly = h('input', { type: 'checkbox' });
    for (const el of [this.nodeQ, this.parmQ]) el.addEventListener('input', () => this.render());
    for (const el of [this.type, this.changedOnly]) el.addEventListener('change', () => this.render());
    this.table = h('div', { className: 'ps-table' });
    host.append(h('div', { className: 'sp-bar' }, this.nodeQ, this.type, this.parmQ,
      h('label', { className: 'ps-chk', title: 'Only parameters that differ from their defaults on some node' }, this.changedOnly, 'Changed only')), this.table);
    this.table.addEventListener('change', (e) => this.edit(e.target as HTMLInputElement | HTMLSelectElement));
    this.table.addEventListener('keydown', (e) => { if (e.key === 'Escape') (e.target as HTMLElement).blur(); });
    this.table.addEventListener('focusout', (e) => { if (this.stale && !this.table.contains(e.relatedTarget as globalThis.Node | null)) this.schedule(); });
    this.table.addEventListener('click', (e) => {
      const n = app.scene.nodesById.get((e.target as HTMLElement).closest<HTMLElement>('th[data-n]')?.dataset.n ?? '');
      if (n) app.select([n], e.shiftKey || e.ctrlKey);
    });
    for (const evt of ['changed', 'cwd', 'loaded', 'selection'] as const) this.off.push(app.on(evt, () => this.schedule()));
    this.off.push(app.on('frame', () => { if (!app.playing) this.schedule(); }));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.render(); });
  }

  /** Writes one cell: numbers where they parse, otherwise an expression; vectors change one component. */
  private edit(t: HTMLInputElement | HTMLSelectElement): void {
    const app = this.app, n = app.scene.nodesById.get(t.dataset.n ?? ''), d = n?.parmDef(t.dataset.p ?? '');
    if (!n || !d) return;
    const k = +(t.dataset.k ?? 0), def = Array.isArray(d.default) ? d.default[k] : d.default;
    let v: ParmValue = t instanceof HTMLInputElement && t.type === 'checkbox' ? t.checked : t.value;
    if (typeof v === 'string' && (d.type === 'float' || d.type === 'int' || d.type === 'multi' || parmSize(d.type) > 1))
      v = v.trim() === '' ? (def as number | string) : Number.isFinite(Number(v)) ? Number(v) : v;
    if (parmSize(d.type) > 1) {
      const cur = n.parms[d.name] ?? d.default, arr = [...(Array.isArray(cur) ? cur : [cur])] as (number | string)[];
      arr[k] = v as number | string;
      v = arr;
    }
    try {
      app.scene.setParm(n, d.name, v);
      app.changed();
    } catch (e) {
      app.status((e as Error).message, 'error');
      this.stale = true;
    }
  }

  render(): void {
    if (!this.table.isConnected) return;
    // don't rebuild under the user's caret: redraw once focus leaves the table
    const a = document.activeElement;
    if (a instanceof HTMLInputElement && a.type === 'text' && this.table.contains(a)) return void (this.stale = true);
    this.stale = false;
    const app = this.app, sc = app.scene, nq = this.nodeQ.value.trim().toLowerCase(), pq = this.parmQ.value.trim().toLowerCase();
    const all = app.cwd.list().sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
    const want = this.type.value, types = [...new Map(all.map((n) => [n.type, n.def.label]))].sort((x, y) => x[1].localeCompare(y[1]));
    this.type.replaceChildren(h('option', { value: '' }, 'All types'), ...types.map(([t, l]) => h('option', { value: t, selected: t === want }, l)));
    const nodes = all.filter((n) => (!want || n.type === want) && (!nq || n.name.toLowerCase().includes(nq) || n.def.label.toLowerCase().includes(nq)));
    const changed = (n: Node, d: ParmDef) => (n.parms[d.name] !== undefined && !same(n.parms[d.name], d.default)) || channelNames(d).some((c) => n.channels[c]?.length);
    const cols: Col[] = [], seen = new Set<string>();
    for (const n of nodes)
      for (const d of n.allParms()) {
        if (SKIP.has(d.type) || seen.has(d.name) || (pq && !d.name.toLowerCase().includes(pq) && !d.label.toLowerCase().includes(pq))) continue;
        if (this.changedOnly.checked && !nodes.some((m) => { const md = m.parmDef(d.name); return !!md && changed(m, md); })) continue;
        seen.add(d.name);
        for (let k = 0; k < parmSize(d.type); k++) cols.push({ name: d.name, k, label: d.label + (comp(d, k) ? ' ' + comp(d, k) : '') });
      }
    if (!nodes.length || !cols.length) return void (this.table.innerHTML = `<div class="empty">${all.length ? 'No matching nodes or parameters' : `No nodes in ${esc(app.cwd.path())}`}</div>`);
    const sel = new Set(app.selection);
    const cell = (n: Node, c: Col): string => {
      const d = n.parmDef(c.name);
      if (!d || SKIP.has(d.type) || c.k >= parmSize(d.type)) return '<td class="na"></td>';
      const raw = n.parms[d.name] ?? d.default, v = Array.isArray(raw) ? raw[c.k] : raw;
      const chan = channelNames(d)[c.k], keyed = !!(chan && n.channels[chan]?.length), locked = !!n.lockedParms?.includes(d.name);
      const attrs = `data-n="${n.id}" data-p="${esc(d.name)}" data-k="${c.k}"${keyed || locked ? ' disabled' : ''} title="${esc(`${n.name} · ${d.label} (${d.name}${comp(d, c.k)})${keyed ? '\nKeyframed: edit the keys in the Parameter Editor' : ''}${locked ? '\nLocked parameter' : ''}`)}"`;
      if (d.type === 'toggle' && !isExpr(v)) return `<td class="c"><input type="checkbox" ${attrs}${v ? ' checked' : ''}></td>`;
      if (d.type === 'menu') {
        const opts = (d.menu ?? []).map((m, i) => `<option value="${esc(m)}"${String(m) === String(v) ? ' selected' : ''}>${esc(d.menuLabels?.[i] ?? m)}</option>`).join('');
        return `<td><select ${attrs}>${opts}</select></td>`;
      }
      let shown: unknown = v;
      if (keyed) try { const ev = sc.parm(n, d.name); shown = Array.isArray(ev) ? ev[c.k] : ev; } catch { /* show the raw value */ }
      const cls = keyed ? 'keyed' : locked ? 'locked' : isExpr(v) && d.type !== 'string' && d.type !== 'path' && d.type !== 'file' ? 'expr' : '';
      return `<td><input type="text" class="${cls}" value="${esc(fmt(shown))}" ${attrs}></td>`;
    };
    this.table.innerHTML = `<table><thead><tr><th class="corner">Node <span class="muted">(${nodes.length})</span></th>${cols.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>` +
      nodes.map((n) => `<tr><th data-n="${n.id}" class="${sel.has(n) ? 'sel' : ''}" title="${esc(n.path())} (${esc(n.def.label)}) — click to select"><span class="sp-ico">${iconSvg(nodeIcon(n), n.def.label)}</span>${esc(n.name)}</th>` +
        cols.map((c) => cell(n, c)).join('') + '</tr>').join('') + '</tbody></table>';
  }
}

registerPane({
  id: 'parmspreadsheet', label: 'Parameter Spreadsheet',
  create(host, app) {
    const p = new ParmSpreadsheet(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});

// ===================================================================================== Light Linker

/** Light Linker: lights × geometry objects; saved as scene.extras.lightlink, which the renderer reads. */
class LightLinker {
  private app: App;
  private body: HTMLElement;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.body = h('div', { className: 'sp-scroll ll' });
    host.append(h('div', { className: 'sp-bar' }, h('span', { className: 'muted' }, 'Unchecked: the light does not light that object when rendering. Saved with the scene.')), this.body);
    this.body.addEventListener('change', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.dataset.l && t.dataset.o) this.edit((links, objs) => setLinked(links, t.dataset.l!, t.dataset.o!, t.checked, objs));
    });
    this.body.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, l = t.dataset.light;
      if (l) this.edit((links) => { if (t.dataset.all) delete links[l]; else links[l] = []; });
    });
    for (const evt of ['changed', 'loaded'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }
  private lists(): { lights: Node[]; objs: Node[] } {
    const all = this.app.scene.objects();
    return { lights: all.filter((n) => /light/i.test(n.def.type)), objs: all.filter((n) => n.net?.context === 'sop') };
  }
  private edit(fn: (links: LightLinks, objs: string[]) => void): void {
    const sc = this.app.scene;
    fn(lightLinks(sc), this.lists().objs.map((n) => n.path()));
    if (!Object.keys(lightLinks(sc)).length) delete sc.extras.lightlink; // "all linked" is the default: keep scenes clean
    this.app.changed();
  }

  render(): void {
    if (!this.body.isConnected) return;
    const { lights, objs } = this.lists(), links = (this.app.scene.extras.lightlink ?? {}) as LightLinks;
    if (!lights.length || !objs.length) return void (this.body.innerHTML = `<div class="empty">${lights.length ? 'No geometry objects' : 'No lights in /obj'} — the Light Linker lists object-level lights and geometry objects.</div>`);
    // shortcut: links are stored by path, so renaming a light or object drops its links; re-key on rename if that bites.
    const head = `<tr><th class="corner">Light \\ Object</th>${objs.map((o) => `<th class="ll-obj" title="${esc(o.path())}"><span>${esc(o.name)}</span></th>`).join('')}<th></th></tr>`;
    const rows = lights.map((l) => {
      const lp = l.path(), on = objs.filter((o) => isLinked(links, lp, o.path())).length;
      return `<tr><th title="${esc(lp)}"><span class="sp-ico">${iconSvg(nodeIcon(l), l.def.label)}</span>${esc(l.name)} <span class="muted">${on}/${objs.length}</span></th>` +
        objs.map((o) => `<td><input type="checkbox" aria-label="${esc(`${l.name} lights ${o.name}`)}" data-l="${esc(lp)}" data-o="${esc(o.path())}"${isLinked(links, lp, o.path()) ? ' checked' : ''}></td>`).join('') +
        `<td class="ll-btns"><button data-light="${esc(lp)}" data-all="1">All</button><button data-light="${esc(lp)}">None</button></td></tr>`;
    });
    this.body.innerHTML = `<table class="ll-table"><thead>${head}</thead><tbody>${rows.join('')}</tbody></table>`;
  }
}

registerPane({
  id: 'lightlinker', label: 'Light Linker',
  create(host, app) {
    const p = new LightLinker(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
