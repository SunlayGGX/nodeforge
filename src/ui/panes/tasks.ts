// Task Graph Table: one row of work item dots per TOP node, colored by state. Cook runs the network's output node
// through the scheduler (asynchronous, with live states, a progress bar and Cancel); click a dot to inspect its item.
import type { App } from '../../app.ts';
import type { Network, Node } from '../../core/scene.ts';
import { cookTop, schedulerSlots, type WorkItem } from '../../nodes/top.ts';
import { esc, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const STATE_COLOR: Record<string, string> = { cooked: '#4caf50', failed: '#e5534b', cooking: '#e8a33d', waiting: '#8c8c8c' };
const MAX_DOTS = 400;
const MAX_ROWS = 2000;
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);
const itemsOf = (n: Node): WorkItem[] | null => (Array.isArray(n.out?.[0]) ? n.out![0] : null);
const stateOf = (w: WorkItem) => w.state ?? 'waiting';
const fmtVal = (v: unknown): string => (Array.isArray(v) ? v.map(fmtVal).join(', ') : typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(4) : String(v ?? ''));

class TasksPane {
  private app: App;
  private title = h('span', { className: 'ss-node' });
  private cookBtn = h('button', { className: 'primary', title: 'Cook the output (display) node and everything upstream through the scheduler' }, 'Cook');
  private cancelBtn = h('button', { title: 'Stop starting new work items' }, 'Cancel');
  private fill = st(h('div'), { height: '100%', width: '0', background: '#4caf50' });
  private info = st(h('span', { className: 'muted' }), { fontSize: '11px', whiteSpace: 'nowrap' });
  private graph = st(h('div'), { flex: 'none', maxHeight: '45%', overflow: 'auto', borderBottom: '1px solid var(--line)', padding: '4px 0' });
  private table = h('div', { className: 'ss-table' });
  private ctl: AbortController | null = null;
  private pick: { node: Node; index: number } | null = null;
  private raf = 0;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.cookBtn.addEventListener('click', () => void this.cook());
    this.cancelBtn.addEventListener('click', () => this.ctl?.abort());
    const dirty = h('button', { title: 'Mark every work item in this network as waiting; the next cook recomputes them' }, 'Dirty All');
    dirty.addEventListener('click', () => this.dirty());
    const bar = st(h('div', { title: 'Work items done' }), { width: '120px', height: '8px', background: 'var(--field)', borderRadius: '4px', overflow: 'hidden', flex: 'none' });
    bar.append(this.fill);
    host.append(h('div', { className: 'ss-bar' }, this.title, this.cookBtn, this.cancelBtn, dirty, bar, this.info), this.graph, this.table);
    for (const evt of ['changed', 'cwd'] as const) this.off.push(app.on(evt, () => this.schedule()));
    this.off.push(app.on('selection', () => {
      if (this.pick && this.app.current !== this.pick.node) this.pick = null;
      this.schedule();
    }));
    this.off.push(app.on('loaded', () => {
      this.ctl?.abort(); // the nodes being cooked are gone
      this.pick = null;
      this.schedule();
    }));
    this.render();
  }

  dispose(): void {
    this.ctl?.abort();
    cancelAnimationFrame(this.raf);
    this.off.forEach((f) => f());
  }

  private net(): Network {
    return this.app.cwd.context === 'top' ? this.app.cwd : this.app.scene.mgr('tasks');
  }

  /** Re-renders on the next animation frame (cooks report many state changes per frame). */
  private schedule(): void {
    this.raf ||= requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private async cook(): Promise<void> {
    const out = this.net().displayNode();
    if (!out) return this.app.status('No output node: create TOP nodes in /tasks', 'warn');
    const ctl = (this.ctl = new AbortController()), t0 = performance.now();
    this.render();
    let items: WorkItem[] | null = null;
    try {
      items = await cookTop(this.app.scene, out, { signal: ctl.signal, onUpdate: () => this.schedule() });
    } finally {
      this.ctl = null;
      this.app.progress(null);
    }
    const ms = Math.round(performance.now() - t0), failed = items?.filter((w) => w.state === 'failed').length ?? 0;
    if (ctl.signal.aborted) this.app.status(`Canceled cooking ${out.name} after ${ms} ms`, 'warn');
    else if (!items) this.app.status(`${out.name}: ${out.error ?? this.net().list().find((n) => n.error)?.error ?? 'did not cook'}`, 'error');
    else this.app.status(`Cooked ${out.name}: ${items.length} work items${failed ? `, ${failed} failed` : ''} (${ms} ms)`, failed ? 'warn' : 'info');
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
    const net = this.net(), nodes = net.list(), cur = this.app.current?.parent === net ? this.app.current : net.displayNode();
    let total = 0, done = 0, cooking = 0, slots = 4;
    for (const n of nodes)
      for (const w of itemsOf(n) ?? []) {
        total++;
        if (w.state === 'cooking') cooking++;
        else if (w.state === 'cooked' || w.state === 'failed') done++;
      }
    try {
      slots = schedulerSlots(this.app.scene, net);
    } catch { /* a bad Max Parallel Items expression: the node shows the error when cooked */ }
    const sched = nodes.find((n) => n.type === 'top/localscheduler' && !n.flags.bypass);
    this.title.textContent = net.path();
    this.fill.style.width = `${total ? (100 * done) / total : 0}%`;
    this.info.textContent = `${done}/${total} items${cooking ? `, ${cooking} cooking` : ''} · ${sched ? sched.name : 'default scheduler'}: ${slots} slot${slots === 1 ? '' : 's'}`;
    if (this.ctl) this.app.progress(`Cooking ${net.path()}`, total ? done / total : undefined);
    this.cookBtn.disabled = !!this.ctl;
    this.cancelBtn.disabled = !this.ctl;
    this.graph.replaceChildren(...nodes.map((n) => this.row(n, n === cur)));
    if (!nodes.length) this.graph.replaceChildren(h('div', { className: 'empty' }, 'No TOP nodes: try Wedge → ROP Geometry Output → CSV Output in /tasks'));
    this.inspect(cur);
  }

  private row(n: Node, current: boolean): HTMLElement {
    const items = itemsOf(n), dots = st(h('span'), { display: 'flex', flexWrap: 'wrap', gap: '3px', flex: '1', alignItems: 'center' });
    for (const w of (items ?? []).slice(0, MAX_DOTS)) {
      const picked = this.pick?.node === n && this.pick.index === w.index;
      const dot = st(h('span', { title: `#${w.index} ${stateOf(w)}` }), { width: '9px', height: '9px', borderRadius: '50%', background: STATE_COLOR[stateOf(w)], outline: picked ? '2px solid #fff' : '', cursor: 'pointer' });
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pick = { node: n, index: w.index };
        this.app.select([n]);
        this.render();
      });
      dots.append(dot);
    }
    const note = items ? `${items.length}${items.length > MAX_DOTS ? ` (first ${MAX_DOTS} shown)` : ''}${n.warning ? ` · ${n.warning}` : ''}` : n.type === 'top/localscheduler' ? 'scheduler' : 'not cooked';
    const info = n.error ? st(h('span', {}, n.error), { color: '#ff8080' }) : h('span', { className: 'muted' }, note);
    const row = st(h('div', { title: n.def.label }, st(h('span', {}, n.name + (n.flags.display ? '  ◉' : '')), { width: '170px', flex: 'none', fontWeight: current ? '700' : '400' }), dots, info), {
      display: 'flex', gap: '10px', alignItems: 'center', padding: '3px 8px', cursor: 'pointer', background: current ? '#3a4552' : '',
    });
    row.addEventListener('click', () => {
      this.pick = null;
      this.app.select([n]);
      this.render();
    });
    return row;
  }

  /** The picked work item's attributes; otherwise the current node's items as a table (click a row to pick it). */
  private inspect(cur: Node | null): void {
    const pick = this.pick, w = pick && itemsOf(pick.node)?.find((x) => x.index === pick.index);
    if (pick && w) {
      const rows = [
        ['state', `<span style="color:${STATE_COLOR[stateOf(w)]}">${stateOf(w)}</span>`],
        ...Object.entries(w.attribs).map(([k, v]) => [esc(k), esc(fmtVal(v))]),
        ['outputs', esc((w.outputs ?? []).join('\n'))],
      ];
      this.table.innerHTML = `<table><thead><tr><th class="l">${esc(pick.node.name)} #${w.index}</th><th class="l">Value</th></tr></thead><tbody>${rows.map(([k, v]) => `<tr><td class="l">${k}</td><td class="l" style="white-space:pre">${v}</td></tr>`).join('')}</tbody></table>`;
      return;
    }
    this.pick = null; // nothing picked, or the item went away (recook, dirty)
    const items = cur ? itemsOf(cur) : null;
    if (!cur || !items) {
      this.table.innerHTML = `<div class="empty">${cur ? `${esc(cur.name)} has not cooked yet: press Cook` : ''}</div>`;
      return;
    }
    const cols = [...new Set(items.flatMap((w) => Object.keys(w.attribs)))];
    const rows = items.slice(0, MAX_ROWS).map((w) =>
      `<tr style="cursor:pointer"><td class="idx">${w.index}</td><td class="l" style="color:${STATE_COLOR[stateOf(w)]}">${stateOf(w)}</td>${cols.map((c) => `<td>${esc(fmtVal(w.attribs[c]))}</td>`).join('')}<td class="l">${esc((w.outputs ?? []).join(' | '))}</td></tr>`);
    this.table.innerHTML = `<table><thead><tr><th>#</th><th>State</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}<th>Outputs</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
    this.table.querySelectorAll('tbody tr').forEach((tr, i) => tr.addEventListener('click', () => {
      this.pick = { node: cur, index: items[i].index };
      this.render();
    }));
  }
}

registerPane({
  id: 'tasks', label: 'Task Graph Table',
  create(host, app) {
    const p = new TasksPane(host, app);
    return { dispose: () => p.dispose() };
  },
});
