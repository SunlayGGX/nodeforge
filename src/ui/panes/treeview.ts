import type { App } from '../../app.ts';
import { CONTEXT_INFO, defKey, type Node } from '../../core/scene.ts';
import { nameOf, Stage } from '../../lop/stage.ts';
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

// ===================================================================================== Data Tree

/** A Data Tree row; children are built only when the row is expanded. `act` runs on click (go to a network …). */
type Item = { key: string; label: string; info?: string; icon?: string; on?: boolean; kids?: () => Item[]; act?: () => void };

const short = (v: unknown) => { const s = JSON.stringify(v) ?? String(v); return s.length > 80 ? s.slice(0, 77) + '…' : s; };
/** Plain JSON as rows: objects and arrays expand, leaves show their value. */
function jsonItems(key: string, v: unknown): Item[] {
  if (!v || typeof v !== 'object') return [];
  const entries = Object.entries(v as Record<string, unknown>), max = 200;
  const items = entries.slice(0, max).map(([k, x]): Item => {
    const nested = !!x && typeof x === 'object' && Object.keys(x).length > 0;
    return { key: `${key}/${k}`, label: k, info: nested ? (Array.isArray(x) ? `[${x.length}]` : `{${Object.keys(x).length}}`) : short(x), kids: nested ? () => jsonItems(`${key}/${k}`, x) : undefined };
  });
  if (entries.length > max) items.push({ key: `${key}/…`, label: `… ${entries.length - max} more` });
  return items;
}

/** Data Tree: the scene as data — networks, digital assets, takes, scene.extras and the USD stage on display in /stage. */
class DataTree {
  private app: App;
  private list: HTMLElement;
  private open = new Set<string>(['net']);
  private acts = new Map<string, () => void>();
  private queued = false;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.list = h('div', { className: 'sp-scroll', role: 'tree' });
    host.append(h('div', { className: 'sp-bar' },
      h('button', { title: 'Collapse all', 'aria-label': 'Collapse all', onclick: () => { this.open.clear(); this.render(); } }, '−'),
      h('span', { className: 'muted' }, 'Click a network or asset to go to it')), this.list);
    this.list.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, key = t.closest<HTMLElement>('.tv-row')?.dataset.key;
      if (key === undefined) return;
      const act = this.acts.get(key);
      if (act && !t.classList.contains('tv-tog')) return act();
      if (!this.open.delete(key)) this.open.add(key);
      this.render();
    });
    for (const evt of ['changed', 'loaded', 'cwd'] as const) this.off.push(app.on(evt, () => this.schedule()));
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

  private roots(): Item[] {
    const app = this.app, sc = app.scene;
    const netItem = (n: Node, key: string): Item => {
      const net = n.net!, subs = net.list().filter((c) => c.net);
      return {
        key, label: n.name, icon: iconSvg(nodeIcon(n), n.def.label), on: net === app.cwd, act: () => app.setCwd(net),
        info: `${CONTEXT_INFO[net.context].label} · ${net.nodes.size} node${net.nodes.size === 1 ? '' : 's'}`,
        kids: subs.length ? () => subs.map((c) => netItem(c, `${key}/${c.name}`)) : undefined,
      };
    };
    const takes = sc.extras.takes as { takes?: { name: string; overrides?: Record<string, unknown> }[]; active?: number } | undefined;
    const tl = takes?.takes ?? [], stageNode = sc.mgr('stage').displayNode();
    return [
      { key: 'scene', label: 'Scene', info: `${sc.nodesById.size - 1} nodes · ${sc.fps} fps · frames ${sc.range[0]}–${sc.range[1]} · frame ${sc.frame}` },
      { key: 'net', label: 'Networks', kids: () => sc.root.net!.list().map((m) => netItem(m, `net/${m.name}`)) },
      {
        key: 'assets', label: 'Digital Assets', info: String(sc.assets.size),
        kids: sc.assets.size ? () => [...sc.assets.values()].map((a) => {
          const k = defKey(a.context, a.type), inst = [...sc.walk()].filter((n) => n.type === k);
          return {
            key: `assets/${k}`, label: a.label, info: `${k} · v${a.version} · ${inst.length} instance${inst.length === 1 ? '' : 's'}`,
            act: inst[0]?.parent ? () => { app.setCwd(inst[0].parent!); app.select([inst[0]]); } : undefined,
          };
        }) : undefined,
      },
      {
        key: 'takes', label: 'Takes', info: tl.length ? `${tl.length} · active: ${tl[takes?.active ?? -1]?.name ?? 'Main'}` : 'none',
        kids: tl.length ? () => tl.map((t, i) => ({ key: `takes/${i}`, label: t.name, on: takes?.active === i, info: `${Object.keys(t.overrides ?? {}).length} nodes overridden`, kids: () => jsonItems(`takes/${i}`, t.overrides) })) : undefined,
      },
      { key: 'extras', label: 'Scene Data', info: `scene.extras · ${Object.keys(sc.extras).length} keys`, kids: Object.keys(sc.extras).length ? () => jsonItems('extras', sc.extras) : undefined },
      {
        key: 'stage', label: 'USD Stage', info: stageNode ? stageNode.path() : 'no LOP node with the display flag in /stage',
        // cooked only when expanded
        kids: stageNode ? () => {
          const s = sc.cook(stageNode);
          if (!(s instanceof Stage)) return [{ key: 'stage/none', label: stageNode.error ?? 'No stage' }];
          const f = s.flat(), ch = f.children();
          const prims = (path: string): Item[] => (ch.get(path) ?? []).map((p) => ({ key: 'stage' + p, label: nameOf(p), info: f.get(p)?.type || f.get(p)?.spec, kids: ch.has(p) ? () => prims(p) : undefined }));
          return prims('/');
        } : undefined,
      },
    ];
  }

  render(): void {
    if (!this.list.isConnected) return;
    this.acts.clear();
    let html = '';
    const walk = (items: Item[], depth: number) => {
      for (const it of items) {
        const open = !!it.kids && this.open.has(it.key);
        if (it.act) this.acts.set(it.key, it.act);
        html += `<div class="tv-row${it.on ? ' sel' : ''}${it.act ? ' dt-act' : ''}" role="treeitem"${it.kids ? ` aria-expanded="${open}"` : ''} data-key="${esc(it.key)}" style="padding-left:${4 + depth * 14}px">` +
          `<span class="tv-tog">${it.kids ? (open ? '▾' : '▸') : ''}</span>${it.icon ? `<span class="sp-ico">${it.icon}</span>` : ''}` +
          `<span class="tv-name">${esc(it.label)}</span>${it.info ? `<span class="tv-type">${esc(it.info)}</span>` : ''}</div>`;
        if (open) walk(it.kids!(), depth + 1);
      }
    };
    walk(this.roots(), 0);
    this.list.innerHTML = html;
  }
}

registerPane({
  id: 'datatree', label: 'Data Tree',
  create(host, app) {
    const p = new DataTree(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
