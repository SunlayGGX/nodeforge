import type { App } from '../../app.ts';
import { Geometry, GROUP_PREFIX, type Attrib, type AttribClass } from '../../core/geometry.ts';
import { esc, h, isTyping } from '../dom.ts';
import { registerPane } from '../panes.ts';

const MAX_ROWS = 2000;
const fmt = (v: unknown) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : String(v));
const SUFFIX = ['x', 'y', 'z', 'w'];
const csvCell = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** A column: raw value per element (sorting, CSV) and optional display text. */
type Col = { key: string; label: string; cls?: string; get: (i: number) => number | string; show?: (i: number) => string };

/**
 * Geometry Spreadsheet: one row per point / vertex / primitive, one column per attribute component, plus group
 * membership and packed payload columns. Click a header to sort; click / Ctrl / Shift rows to select; Ctrl+C copies CSV.
 */
export class SpreadsheetPane {
  private app: App;
  private table: HTMLElement;
  private title: HTMLElement;
  private groups: HTMLInputElement;
  private cls: 'point' | 'vertex' | 'prim' | 'detail' | 'volume' = 'point';
  private filter = '';
  private sort: { key: string; desc: boolean } | null = null;
  private picked = new Set<number>(); // selected element numbers
  private anchor = -1;
  private cols: Col[] = [];
  private shown: number[] = []; // element numbers in display order
  private lastKey = '';
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.title = h('span', { className: 'ss-node' });
    const tabs = h('div', { className: 'ss-classes', role: 'tablist' });
    for (const [c, label] of [['point', 'Points'], ['vertex', 'Vertices'], ['prim', 'Primitives'], ['detail', 'Detail'], ['volume', 'Volumes']] as const) {
      const b = h('button', { className: 'ss-cls' + (c === this.cls ? ' active' : ''), role: 'tab' }, label);
      b.addEventListener('click', () => { this.cls = c; tabs.querySelectorAll('.ss-cls').forEach((x) => x.classList.toggle('active', x === b)); this.render(); });
      tabs.append(b);
    }
    const filter = h('input', { type: 'text', placeholder: 'Filter attributes…', className: 'ss-filter', 'aria-label': 'Filter attributes' });
    filter.addEventListener('input', () => { this.filter = filter.value.trim().toLowerCase(); this.render(); });
    this.groups = h('input', { type: 'checkbox', checked: true, onchange: () => this.render() });
    this.table = h('div', { className: 'ss-table' });
    host.append(h('div', { className: 'ss-bar' }, this.title, tabs, filter,
      h('label', { className: 'ss-chk', title: 'Show group membership columns' }, this.groups, 'Groups'),
      h('button', { title: 'Copy the selected rows (or all shown rows) as CSV  (Ctrl+C)', onclick: () => this.copy() }, 'Copy CSV')), this.table);
    this.table.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, col = t.closest<HTMLElement>('th[data-col]')?.dataset.col;
      if (col !== undefined) {
        this.sort = col === '#' ? null : { key: col, desc: this.sort?.key === col ? !this.sort.desc : false };
        return this.render();
      }
      const i = t.closest<HTMLElement>('tr[data-i]')?.dataset.i;
      if (i !== undefined) this.pick(+i, e);
    });
    for (const evt of ['changed', 'frame', 'selection', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  onKey(e: KeyboardEvent): boolean {
    if (isTyping(e) || !(e.ctrlKey || e.metaKey)) return false;
    const k = e.key.toLowerCase();
    if (k === 'c') return this.copy(), true;
    if (k === 'a') return (this.picked = new Set(this.shown)), this.markRows(), true;
    return false;
  }

  private pick(i: number, e: MouseEvent): void {
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.shiftKey && this.anchor >= 0) {
      const a = this.shown.indexOf(this.anchor), b = this.shown.indexOf(i);
      if (!ctrl) this.picked.clear();
      for (let k = Math.min(a, b); k <= Math.max(a, b); k++) if (k >= 0) this.picked.add(this.shown[k]);
    } else {
      if (!ctrl) this.picked.clear();
      if (!this.picked.delete(i) || !ctrl) this.picked.add(i);
      this.anchor = i;
    }
    this.markRows();
  }
  private markRows(): void {
    for (const tr of this.table.querySelectorAll<HTMLElement>('tr[data-i]')) tr.classList.toggle('sel', this.picked.has(+tr.dataset.i!));
  }

  /** Copies the selected rows (or every shown row) with a header line. */
  private copy(): void {
    const rows = this.picked.size ? this.shown.filter((i) => this.picked.has(i)) : this.shown;
    if (!rows.length || !this.cols.length) return this.app.status('Nothing to copy', 'warn');
    const val = (c: Col, i: number) => (c.show && c.cls !== 'grp' ? c.show(i) : c.get(i));
    const csv = [this.cols.map((c) => csvCell(c.label)).join(','), ...rows.map((i) => this.cols.map((c) => csvCell(val(c, i))).join(','))].join('\n');
    const fail = () => this.app.status('Clipboard not available', 'warn');
    if (!navigator.clipboard) return fail();
    navigator.clipboard.writeText(csv).then(() => this.app.status(`Copied ${rows.length} row${rows.length === 1 ? '' : 's'} as CSV`), fail);
  }

  private columns(geo: Geometry, cls: AttribClass): Col[] {
    const cols: Col[] = [], groups: Col[] = [];
    if (cls === 'vertex') {
      const vo = geo.vertexOffsets(), primOf = new Int32Array(geo.numVertices);
      for (let p = 0; p < geo.prims.length; p++) primOf.fill(p, vo[p], vo[p + 1]);
      cols.push({ key: '#', label: 'prim:vtx', cls: 'idx', get: (i) => i, show: (i) => `${primOf[i]}:${i - vo[primOf[i]]}` });
      cols.push({ key: '#pt', label: 'Point', get: (i) => geo.prims[primOf[i]].pts[i - vo[primOf[i]]] });
    } else cols.push({ key: '#', label: cls === 'point' ? 'ptnum' : 'primnum', cls: 'idx', get: (i) => i });
    if (cls === 'prim') {
      cols.push({ key: '#type', label: 'Type / Points', cls: 'l', get: (i) => { const p = geo.prims[i]; return `${p.packed ? 'Packed' : p.closed ? 'Poly' : 'Polyline'} ${p.pts.length > 8 ? p.pts.slice(0, 8).join(' ') + ' …' : p.pts.join(' ')}`; } });
      if (geo.hasPacked())
        cols.push({ key: '#packed', label: 'Packed payload', cls: 'l', get: (i) => { const pk = geo.prims[i].packed; return pk ? `geo#${pk.geo.uid} · ${pk.geo.numPoints} pts · ${pk.geo.prims.length} prims` : ''; } });
    }
    for (const [k, a] of Object.entries(geo.attribs(cls)) as [string, Attrib][]) {
      if (this.filter && !k.toLowerCase().includes(this.filter)) continue;
      if (k.startsWith(GROUP_PREFIX)) {
        if (this.groups.checked) groups.push({ key: k, label: k.slice(GROUP_PREFIX.length), cls: 'grp', get: (i) => +!!a.data[i], show: (i) => (a.data[i] ? '●' : '') });
        continue;
      }
      for (let t = 0; t < a.size; t++) cols.push({ key: `${k}:${t}`, label: a.size > 1 ? `${k}[${SUFFIX[t] ?? t}]` : k, cls: a.type === 'string' ? 'l' : '', get: (i) => a.data[i * a.size + t] });
    }
    return [...cols, ...groups];
  }

  private render(): void {
    const sc = this.app.scene;
    let node = this.app.current;
    if (!node && this.app.cwd.context === 'sop') node = this.app.cwd.displayNode();
    let geo: Geometry | null = null;
    if (node?.context === 'sop') geo = sc.cook(node);
    else if (node?.context === 'obj') geo = sc.objectGeometry(node);
    this.title.textContent = node ? node.path() : 'No node';
    const key = `${node?.id}|${this.cls}`;
    if (key !== this.lastKey) {
      if (this.lastKey.split('|')[1] !== this.cls) this.sort = null;
      this.picked.clear();
      this.anchor = -1;
      this.lastKey = key;
    }
    this.cols = [];
    this.shown = [];
    if (!geo) {
      this.table.innerHTML = '<div class="empty">Select a geometry node.</div>';
      return;
    }
    if (this.cls === 'detail') {
      const rows = Object.entries(geo.detail).map(([k, v]) => `<tr><th>${esc(k)}</th><td class="l">${esc(JSON.stringify(v))}</td></tr>`);
      this.table.innerHTML = `<table><thead><tr><th>Attribute</th><th>Value</th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="2">No detail attributes</td></tr>'}</tbody></table>`;
      return;
    }
    if (this.cls === 'volume') {
      const rows = geo.volumes.map((v, i) => `<tr><td>${i}</td><td class="l">${esc(v.name)}</td><td>${v.res.join(' × ')}</td><td class="l">${v.min.map(fmt).join(', ')} → ${v.max.map(fmt).join(', ')}</td><td>${fmt(v.data.reduce((a, b) => Math.min(a, b), Infinity))}</td><td>${fmt(v.data.reduce((a, b) => Math.max(a, b), -Infinity))}</td></tr>`);
      this.table.innerHTML = `<table><thead><tr><th>#</th><th>Name</th><th>Resolution</th><th>Bounds</th><th>Min</th><th>Max</th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="6">No volumes</td></tr>'}</tbody></table>`;
      return;
    }
    const cls = this.cls, n = geo.count(cls), cols = this.columns(geo, cls);
    const by = this.sort && cols.find((c) => c.key === this.sort!.key);
    if (by) {
      // shortcut: sorts every element on each redraw (fine up to ~1M rows); cache the order per geometry uid if that gets slow
      const keys = Array.from({ length: n }, (_, i) => by.get(i)), dir = this.sort!.desc ? -1 : 1;
      this.shown = Array.from({ length: n }, (_, i) => i).sort((a, b) => (keys[a] < keys[b] ? -dir : keys[a] > keys[b] ? dir : a - b)).slice(0, MAX_ROWS);
    } else this.shown = Array.from({ length: Math.min(n, MAX_ROWS) }, (_, i) => i);
    this.cols = cols;
    const arrow = (c: Col) => (this.sort?.key === c.key ? (this.sort.desc ? ' ▾' : ' ▴') : '');
    const head = cols.map((c) => `<th data-col="${esc(c.key)}" class="${c.cls ?? ''}" title="Sort by ${esc(c.label)}">${c.cls === 'grp' ? `<span class="grp">${esc(c.label)}</span>` : esc(c.label)}${arrow(c)}</th>`).join('');
    const body = this.shown.map((i) => `<tr data-i="${i}"${this.picked.has(i) ? ' class="sel"' : ''}>` + cols.map((c) => `<td${c.cls ? ` class="${c.cls}"` : ''}>${esc(c.show ? c.show(i) : fmt(c.get(i)))}</td>`).join('') + '</tr>');
    const more = n > MAX_ROWS ? `<div class="empty">Showing ${MAX_ROWS} of ${n.toLocaleString()} rows${by ? ' (sorted)' : ''}</div>` : '';
    this.table.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table>${more}`;
  }
}

registerPane({
  id: 'spreadsheet', label: 'Geometry Spreadsheet',
  create(host, app) {
    const p = new SpreadsheetPane(host, app);
    return { dispose: () => p.dispose(), onKey: (e) => p.onKey(e) };
  },
});
