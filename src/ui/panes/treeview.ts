import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';
import { nodeIcon } from './network.ts';

/** Tree View: the whole node hierarchy from "/", with flags, filter, click to select, double-click to dive. */
class TreeView {
  private app: App;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  private open = new Set<string>(); // expanded node ids
  private queued = false;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.filter = h('input', { type: 'text', placeholder: 'Filter nodes…', 'aria-label': 'Filter nodes' });
    this.filter.addEventListener('input', () => this.render());
    this.list = h('div', { className: 'sp-scroll', role: 'tree' });
    const all = (on: boolean) => () => {
      this.open.clear();
      if (on) for (const n of app.scene.walk()) if (n.net) this.open.add(n.id);
      this.render();
    };
    host.append(h('div', { className: 'sp-bar' }, this.filter,
      h('button', { title: 'Expand all', 'aria-label': 'Expand all', onclick: all(true) }, '+'),
      h('button', { title: 'Collapse all', 'aria-label': 'Collapse all', onclick: all(false) }, '−')), this.list);
    this.list.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, n = this.nodeOf(t);
      if (!n) return;
      if (t.classList.contains('tv-tog')) {
        if (!this.open.delete(n.id)) this.open.add(n.id);
        return this.render();
      }
      if (n.parent) app.setCwd(n.parent);
      app.select([n]);
    });
    this.list.addEventListener('dblclick', (e) => {
      const n = this.nodeOf(e.target as HTMLElement);
      if (n?.net) app.dive(n);
    });
    for (const evt of ['changed', 'selection', 'loaded'] as const) this.off.push(app.on(evt, () => this.schedule()));
    this.off.push(app.on('cwd', () => { this.revealCwd(); this.schedule(); }));
    this.open.add(app.scene.obj.owner.id);
    this.revealCwd();
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private nodeOf(t: HTMLElement): Node | null {
    const id = t.closest<HTMLElement>('.tv-row')?.dataset.id;
    return id ? this.app.scene.nodesById.get(id) ?? null : null;
  }
  private revealCwd(): void {
    for (let n: Node | null = this.app.cwd.owner; n; n = n.parent?.owner ?? null) this.open.add(n.id);
  }
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.render(); });
  }

  render(): void {
    if (!this.list.isConnected) return;
    const q = this.filter.value.trim().toLowerCase(), app = this.app;
    // with a filter: matching nodes plus their ancestors
    const keep = new Set<Node>();
    if (q) for (const n of app.scene.walk()) if (n.name.toLowerCase().includes(q) || n.def.label.toLowerCase().includes(q)) for (let m: Node | null = n; m && !keep.has(m); m = m.parent?.owner ?? null) keep.add(m);
    const sel = new Set(app.selection), cwdOwner = app.cwd.owner;
    let html = '';
    const walk = (n: Node, depth: number) => {
      for (const c of n.net?.list() ?? []) {
        if (q && !keep.has(c)) continue;
        const kids = !!c.net?.nodes.size, open = kids && (!!q || this.open.has(c.id));
        const f = c.flags;
        const flags = c.context === 'root' ? '' :
          (f.bypass ? '<i class="tv-flag byp" title="Bypassed"></i>' : '') + (f.lock ? '<i class="tv-flag lock" title="Locked"></i>' : '') +
          (f.template ? '<i class="tv-flag tmpl" title="Template"></i>' : '') + (f.display ? '<i class="tv-flag disp" title="Display"></i>' : '');
        html += `<div class="tv-row${sel.has(c) ? ' sel' : ''}${c === cwdOwner ? ' cwd' : ''}" role="treeitem"${kids ? ` aria-expanded="${open}"` : ''} data-id="${c.id}" style="padding-left:${4 + depth * 14}px">` +
          `<span class="tv-tog">${kids ? (open ? '▾' : '▸') : ''}</span><span class="sp-ico">${iconSvg(nodeIcon(c), c.def.label)}</span>` +
          `<span class="tv-name">${esc(c.name)}</span>${c.error ? '<span class="tv-err" title="Error">!</span>' : ''}<span class="tv-type">${esc(c.def.label)}</span><span class="tv-flags">${flags}</span></div>`;
        if (open) walk(c, depth + 1);
      }
    };
    walk(app.scene.root, 0);
    this.list.innerHTML = html || '<div class="empty">No matching nodes</div>';
    this.list.querySelector('.tv-row.sel')?.scrollIntoView({ block: 'nearest' });
  }
}

registerPane({
  id: 'treeview', label: 'Tree View',
  create(host, app) {
    const p = new TreeView(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
