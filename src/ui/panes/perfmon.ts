import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';
import { nodeIcon } from './network.ts';

type Row = { node: Node; ms: number; cooks: number };
type Col = 'path' | 'type' | 'ms' | 'cooks' | 'timeDep';

/**
 * Performance Monitor: nodes sorted by cook time. Live mode shows each node's last cook;
 * recording accumulates cook time per node while you play or edit.
 */
class PerfMon {
  private app: App;
  private body: HTMLElement;
  private recBtn: HTMLButtonElement;
  private total: HTMLElement;
  private scope: HTMLSelectElement;
  private recording = false;
  private acc = new Map<Node, { ms: number; cooks: number }>();
  private seen = new WeakMap<Node, number>(); // cookCount at the last sample
  private frames = 0;
  private sort: { col: Col; desc: boolean } = { col: 'ms', desc: true };
  private timer = 0;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.recBtn = h('button', { onclick: () => this.toggle() }, '● Start Recording');
    this.scope = h('select', { 'aria-label': 'Scope', onchange: () => this.render() }, h('option', { value: 'all' }, 'Whole scene'), h('option', { value: 'net' }, 'Current network'));
    this.total = h('span', { className: 'pm-total' });
    this.body = h('div', { className: 'sp-scroll' });
    host.append(h('div', { className: 'sp-bar' }, this.recBtn, h('button', { onclick: () => { this.acc.clear(); this.frames = 0; this.render(); } }, 'Clear'), this.scope, this.total), this.body);
    this.body.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, col = t.closest<HTMLElement>('th')?.dataset.col as Col | undefined;
      if (col) {
        this.sort = { col, desc: this.sort.col === col ? !this.sort.desc : col === 'ms' || col === 'cooks' };
        return this.render();
      }
      const n = app.scene.nodesById.get(t.closest<HTMLElement>('tr')?.dataset.id ?? '');
      if (n?.parent) { app.setCwd(n.parent); app.select([n]); }
    });
    // sample after the viewport has cooked the new frame / edit
    const sample = () => requestAnimationFrame(() => setTimeout(() => { if (this.recording) this.sample(); this.schedule(); }, 0));
    this.off.push(app.on('frame', () => { if (this.recording) this.frames++; sample(); }), app.on('changed', sample), app.on('cwd', () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
    clearTimeout(this.timer);
  }

  private toggle(): void {
    this.recording = !this.recording;
    if (this.recording) for (const n of this.app.scene.walk()) this.seen.set(n, n.cookCount);
    this.recBtn.textContent = this.recording ? '■ Stop Recording' : '● Start Recording';
    this.recBtn.classList.toggle('pm-rec', this.recording);
    this.app.status(this.recording ? 'Performance recording started — play or edit the scene' : 'Performance recording stopped');
    this.render();
  }

  /** Adds the cooks that happened since the last sample to the recording. */
  private sample(): void {
    for (const n of this.app.scene.walk()) {
      const d = n.cookCount - (this.seen.get(n) ?? n.cookCount);
      this.seen.set(n, n.cookCount);
      if (d <= 0) continue;
      const a = this.acc.get(n) ?? { ms: 0, cooks: 0 };
      a.ms += n.cookMs;
      a.cooks += d;
      this.acc.set(n, a);
    }
  }

  private schedule(): void {
    if (!this.timer) this.timer = window.setTimeout(() => { this.timer = 0; this.render(); }, 250);
  }

  render(): void {
    if (!this.body.isConnected) return;
    const app = this.app, local = this.scope.value === 'net';
    const inScope = (n: Node) => n.context !== 'root' && (!local || n.parent === app.cwd);
    const rows: Row[] = this.recording || this.acc.size
      ? [...this.acc].filter(([n]) => inScope(n) && app.scene.nodesById.get(n.id) === n).map(([node, a]) => ({ node, ...a }))
      : [...app.scene.walk()].filter((n) => inScope(n) && n.cookCount > 0).map((node) => ({ node, ms: node.cookMs, cooks: node.cookCount }));
    const key = (r: Row): string | number => {
      const c = this.sort.col;
      return c === 'path' ? r.node.path() : c === 'type' ? r.node.def.label : c === 'timeDep' ? +r.node.timeDep : r[c];
    };
    const dir = this.sort.desc ? -1 : 1;
    rows.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * dir; });
    const max = Math.max(1e-6, ...rows.map((r) => r.ms)), sum = rows.reduce((s, r) => s + r.ms, 0);
    const mode = this.recording ? 'Recording' : this.acc.size ? 'Recorded' : 'Last cook';
    this.total.textContent = `${mode} · ${rows.length} nodes · ${sum.toFixed(1)} ms${this.frames ? ` · ${this.frames} frames` : ''}`;
    const th = (c: Col, label: string) => `<th data-col="${c}">${label}${this.sort.col === c ? (this.sort.desc ? ' ▾' : ' ▴') : ''}</th>`;
    this.body.innerHTML = rows.length
      ? `<table class="pm-table"><thead><tr>${th('path', 'Node')}${th('type', 'Type')}${th('ms', this.recording || this.acc.size ? 'Total ms' : 'Cook ms')}<th>%</th>${th('cooks', 'Cooks')}${th('timeDep', 'Time dep.')}</tr></thead><tbody>` +
        rows.map((r) => `<tr data-id="${r.node.id}"><td><span class="sp-ico" style="vertical-align:-3px">${iconSvg(nodeIcon(r.node), r.node.def.label)}</span> ${esc(r.node.path())}${r.node.error ? ' <span class="tv-err">!</span>' : ''}</td>` +
          `<td>${esc(r.node.def.label)}</td><td class="n">${r.ms.toFixed(2)}</td><td class="pm-bar"><i style="width:${((r.ms / max) * 100).toFixed(1)}%"></i></td>` +
          `<td class="n">${r.cooks}</td><td>${r.node.timeDep ? '◷ yes' : ''}</td></tr>`).join('') + '</tbody></table>'
      : `<div class="empty">${this.recording ? 'Recording… play the timeline or edit parameters.' : 'No cooked nodes yet.'}</div>`;
  }
}

registerPane({
  id: 'perfmon', label: 'Performance Monitor',
  create(host, app) {
    const p = new PerfMon(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
