// Task Graph Table: work-item dots per TOP node, cook/dirty buttons and the selected node's work items.
import type { App } from '../../app.ts';
import type { Network, Node } from '../../core/scene.ts';
import type { WorkItem } from '../../nodes/top.ts';
import { esc, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const STATE_COLOR: Record<string, string> = { cooked: '#4caf50', failed: '#e5534b', cooking: '#e8a33d', waiting: '#8c8c8c' };
const MAX_DOTS = 300;
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);
const itemsOf = (n: Node): WorkItem[] | null => (Array.isArray(n.out?.[0]) ? n.out![0] : null);

class TasksPane {
  private app: App;
  private title = h('span', { className: 'ss-node' });
  private graph = st(h('div'), { flex: 'none', maxHeight: '45%', overflow: 'auto', borderBottom: '1px solid var(--line)', padding: '4px 0' });
  private table = h('div', { className: 'ss-table' });
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const cook = h('button', { className: 'primary', title: 'Cook the node with the display (output) flag and everything upstream' }, 'Cook Output Node');
    cook.addEventListener('click', () => this.cook());
    const dirty = h('button', { title: 'Mark every work item in this network as waiting; the next cook recomputes them' }, 'Dirty All');
    dirty.addEventListener('click', () => this.dirty());
    host.append(h('div', { className: 'ss-bar' }, this.title, cook, dirty), this.graph, this.table);
    for (const evt of ['changed', 'selection', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private net(): Network {
    return this.app.cwd.context === 'top' ? this.app.cwd : this.app.scene.mgr('tasks');
  }

  private cook(): void {
    const out = this.net().displayNode();
    if (!out) return this.app.status('No output node: create TOP nodes in /tasks', 'warn');
    const t0 = performance.now(), items = this.app.scene.cook(out) as WorkItem[] | null;
    const failed = items?.filter((w) => w.state === 'failed').length ?? 0;
    if (out.error) this.app.status(`${out.name}: ${out.error}`, 'error');
    else this.app.status(`Cooked ${out.name}: ${items?.length ?? 0} work items${failed ? `, ${failed} failed` : ''} (${Math.round(performance.now() - t0)} ms)`, failed ? 'warn' : 'info');
    this.app.changed(false); // refreshes node badges; nothing to undo
  }

  private dirty(): void {
    for (const n of this.net().list()) {
      n.sig = undefined;
      itemsOf(n)?.forEach((w) => (w.state = 'waiting'));
    }
    this.render();
  }

  private render(): void {
    const net = this.net(), cur = this.app.current?.parent === net ? this.app.current : net.displayNode();
    this.title.textContent = net.path();
    this.graph.replaceChildren(...net.list().map((n) => {
      const items = itemsOf(n);
      const dots = st(h('span'), { display: 'flex', flexWrap: 'wrap', gap: '3px', flex: '1', alignItems: 'center' });
      for (const w of (items ?? []).slice(0, MAX_DOTS))
        dots.append(st(h('span', { title: `#${w.index} ${w.state ?? 'waiting'}` }), { width: '9px', height: '9px', borderRadius: '50%', background: STATE_COLOR[w.state ?? 'waiting'] ?? '#8c8c8c' }));
      const info = n.error ? st(h('span', {}, n.error), { color: '#ff8080' }) : h('span', { className: 'muted' }, items ? `${items.length}${items.length > MAX_DOTS ? ' (first ' + MAX_DOTS + ' shown)' : ''}` : 'not cooked');
      const row = st(h('div', { title: n.def.label }, st(h('span', {}, n.name + (n.flags.display ? '  ◉' : '')), { width: '170px', flex: 'none', fontWeight: n === cur ? '700' : '400' }), dots, info), {
        display: 'flex', gap: '10px', alignItems: 'center', padding: '3px 8px', cursor: 'pointer', background: n === cur ? '#3a4552' : '',
      });
      row.addEventListener('click', () => this.app.select([n]));
      return row;
    }));
    if (!net.list().length) this.graph.replaceChildren(h('div', { className: 'empty' }, 'No TOP nodes: try Wedge → ROP Geometry Output → CSV Output in /tasks'));
    const items = cur ? itemsOf(cur) : null;
    if (!cur || !items) {
      this.table.innerHTML = `<div class="empty">${cur ? `${esc(cur.name)} has not cooked yet: press Cook Output Node` : ''}</div>`;
      return;
    }
    const cols = [...new Set(items.flatMap((w) => Object.keys(w.attribs)))];
    const cell = (v: unknown) => `<td>${esc(typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(4) : String(v ?? ''))}</td>`;
    const rows = items.slice(0, 2000).map((w) =>
      `<tr><td class="idx">${w.index}</td><td class="l" style="color:${STATE_COLOR[w.state ?? 'waiting']}">${w.state ?? 'waiting'}</td>${cols.map((c) => cell(w.attribs[c])).join('')}<td class="l">${esc((w.outputs ?? []).join(' | '))}</td></tr>`);
    this.table.innerHTML = `<table><thead><tr><th>#</th><th>State</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}<th>Outputs</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }
}

registerPane({
  id: 'tasks', label: 'Task Graph Table',
  create(host, app) {
    const p = new TasksPane(host, app);
    return { dispose: () => p.dispose() };
  },
});
