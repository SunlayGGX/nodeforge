import type { App } from '../../app.ts';
import { Geometry, GROUP_PREFIX, type Attrib } from '../../core/geometry.ts';
import { esc, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const MAX_ROWS = 2000;
const fmt = (v: unknown) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : esc(String(v)));
const SUFFIX = ['x', 'y', 'z', 'w'];

/** Geometry Spreadsheet: one row per point / primitive, one column per attribute component. */
export class SpreadsheetPane {
  private app: App;
  private table: HTMLElement;
  private title: HTMLElement;
  private cls: 'point' | 'vertex' | 'prim' | 'detail' | 'volume' = 'point';
  private filter = '';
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
    this.table = h('div', { className: 'ss-table' });
    host.append(h('div', { className: 'ss-bar' }, this.title, tabs, filter), this.table);
    for (const evt of ['changed', 'frame', 'selection', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private render(): void {
    const sc = this.app.scene;
    let node = this.app.current;
    if (!node && this.app.cwd.context === 'sop') node = this.app.cwd.displayNode();
    let geo: Geometry | null = null;
    if (node?.context === 'sop') geo = sc.cook(node);
    else if (node?.context === 'obj') geo = sc.objectGeometry(node);
    this.title.textContent = node ? node.path() : 'No node';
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
    const cls = this.cls;
    const attrs = (Object.entries(geo.attribs(cls)) as [string, Attrib][]).filter(([k]) => !this.filter || k.toLowerCase().includes(this.filter));
    const n = geo.count(cls);
    let head = `<th>${cls === 'point' ? 'ptnum' : cls === 'vertex' ? 'prim:vtx' : 'primnum'}</th>`;
    if (cls === 'prim') head += '<th>Type / Points</th>';
    if (cls === 'vertex') head += '<th>Point</th>';
    const vo = cls === 'vertex' ? geo.vertexOffsets() : null;
    let vp = 0;
    for (const [k, a] of attrs) {
      const label = k.startsWith(GROUP_PREFIX) ? `<span class="grp">${esc(k.slice(GROUP_PREFIX.length))}</span>` : esc(k);
      for (let t = 0; t < a.size; t++) head += `<th>${a.size > 1 ? `${label}[${SUFFIX[t] ?? t}]` : label}</th>`;
    }
    const body: string[] = [];
    for (let i = 0; i < Math.min(n, MAX_ROWS); i++) {
      let r = `<td class="idx">${i}</td>`;
      if (vo) {
        while (vo[vp + 1] <= i) vp++;
        r = `<td class="idx">${vp}:${i - vo[vp]}</td><td>${geo.prims[vp].pts[i - vo[vp]]}</td>`;
      }
      if (cls === 'prim') {
        const p = geo.prims[i];
        const kind = p.packed ? `Packed (${p.packed.geo.numPoints} pts, ${p.packed.geo.prims.length} prims)` : p.closed ? 'Poly' : 'Polyline';
        r += `<td class="l">${kind} ${p.pts.length > 8 ? p.pts.slice(0, 8).join(' ') + ' …' : p.pts.join(' ')}</td>`;
      }
      for (const [, a] of attrs) for (let t = 0; t < a.size; t++) r += `<td>${fmt(a.data[i * a.size + t])}</td>`;
      body.push(`<tr>${r}</tr>`);
    }
    const more = n > MAX_ROWS ? `<div class="empty">Showing ${MAX_ROWS} of ${n.toLocaleString()} rows</div>` : '';
    this.table.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table>${more}`;
  }
}

registerPane({
  id: 'spreadsheet', label: 'Geometry Spreadsheet',
  create(host, app) {
    const p = new SpreadsheetPane(host, app);
    return { dispose: () => p.dispose() };
  },
});
