import type { App } from '../../app.ts';
import { CONTEXT_INFO, defKey, registry, type AssetDef, type Context, type Node, type NodeDef } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';
import { favorites, NODE_DRAG_TYPE, nodeSize, toggleFavorite } from './network.ts';
import { fuzzyScore } from './ui_logic.ts';

/**
 * Asset Browser: pinned favorites (shared with the Tab menu), digital assets (with definition actions) and every node
 * type, grouped by context and category; the filter ranks matches by name, then by help text.
 */
class AssetBrowser {
  private app: App;
  private list: HTMLElement;
  private filter: HTMLInputElement;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.filter = h('input', { type: 'text', placeholder: 'Filter node types…', 'aria-label': 'Filter node types' });
    this.filter.addEventListener('input', () => this.render());
    this.list = h('div', { className: 'sp-scroll' });
    host.append(h('div', { className: 'sp-bar' }, this.filter,
      h('button', { title: 'Install an asset library file', onclick: () => app.run('asset.install') }, 'Install…'),
      h('button', { title: 'Export all digital assets', onclick: () => app.run('asset.export') }, 'Export')), this.list);
    this.list.addEventListener('dragstart', (e) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key;
      if (key && e.dataTransfer) { e.dataTransfer.setData(NODE_DRAG_TYPE, key); e.dataTransfer.effectAllowed = 'copy'; }
    });
    this.list.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const act = t.dataset.act, key = t.closest<HTMLElement>('[data-key]')?.dataset.key;
      if (!key) return;
      if (act === 'pin') return toggleFavorite(key), this.render();
      if (act === 'save' || act === 'match') return this.onInstance(key, act === 'save' ? 'asset.save' : 'asset.match');
      if (act === 'export') return void app.run('asset.export');
      this.create(key);
    });
    for (const evt of ['cwd', 'loaded', 'changed'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private instances(key: string): Node[] {
    return [...this.app.scene.walk()].filter((n) => n.type === key);
  }
  /** Runs an asset command on the current node if it is an instance, else on the first instance in the scene. */
  private onInstance(key: string, cmd: string): void {
    const app = this.app, inst = app.current?.type === key ? app.current : this.instances(key)[0];
    if (!inst) return app.status(`No instance of ${registry.get(key)?.label ?? key} in the scene`, 'warn');
    if (app.current !== inst) {
      if (inst.parent) app.setCwd(inst.parent);
      app.select([inst]);
    }
    void app.run(cmd);
  }

  /** Creates the node in the current network, below the current node (or under the lowest node). */
  private create(key: string): void {
    const app = this.app, net = app.cwd, def = registry.get(key);
    if (!def) return;
    if (def.context !== net.context) return app.status(`${def.label} is a ${CONTEXT_INFO[def.context].label} node — open a ${CONTEXT_INFO[def.context].label} network first`, 'warn');
    const cur = app.current?.parent === net ? app.current : null, nodes = net.list();
    const x = cur?.x ?? (nodes.length ? Math.min(...nodes.map((n) => n.x)) : 0);
    const y = cur ? cur.y + nodeSize(cur).h + 42 : nodes.length ? Math.max(...nodes.map((n) => n.y + nodeSize(n).h)) + 42 : 0;
    try {
      app.select([net.add(def.type, { x, y })]);
      app.changed();
    } catch (e) {
      app.status((e as Error).message, 'error');
    }
  }

  render(): void {
    if (!this.list.isConnected) return;
    const q = this.filter.value.trim(), lq = q.toLowerCase(), cwdCtx = this.app.cwd.context, favs = new Set(favorites());
    // name matches by fuzzy score first, then category / help text matches, then loose letters-in-order names
    const score = (d: NodeDef) => {
      const s = Math.max(fuzzyScore(q, d.label), fuzzyScore(q, d.type) - 1);
      return s >= 600 ? 2000 + s : (d.category ?? '').toLowerCase().includes(lq) || (d.help ?? '').toLowerCase().includes(lq) ? 1000 + Math.max(0, s) : s;
    };
    const match = (d: NodeDef) => !q || score(d) >= 0;
    const item = (d: NodeDef) => {
      const key = defKey(d.context, d.type), fav = favs.has(key);
      return `<div class="ab-item${d.context === cwdCtx ? '' : ' off'}" draggable="true" data-key="${esc(key)}" title="Click or drag into the Network View to create">` +
        `<span class="ab-ico">${iconSvg(d.icon, d.label)}</span><span>${esc(d.label)}</span><span class="ab-type">${esc(d.type)}</span>` +
        `<span class="ab-pin${fav ? ' on' : ''}" data-act="pin" title="${fav ? 'Unpin from' : 'Pin to'} the favorites (also in the Tab menu)">${fav ? '★' : '☆'}</span>` +
        `<span class="ab-help">${esc((d.help ?? '').split(/(?<=\.)\s/)[0])}</span></div>`;
    };
    let html = '';
    const fav = [...favs].map((k) => registry.get(k)).filter((d): d is NodeDef => !!d && !d.hidden);
    if (fav.length && !q) html += `<div class="ab-sec">★ Favorites <span class="muted">(${fav.length})</span></div>` + fav.map(item).join('');
    const assets = [...this.app.scene.assets.values()].filter((a: AssetDef) => { const d = registry.get(defKey(a.context, a.type)); return d && match(d); });
    html += `<div class="ab-sec">Digital Assets <span class="muted">(${assets.length})</span></div>`;
    if (!assets.length) html += `<div class="empty">${q ? 'No matching assets' : 'No digital assets yet — right-click a subnet › Create Digital Asset…'}</div>`;
    for (const a of assets) {
      const key = defKey(a.context, a.type), d = registry.get(key)!, n = this.instances(key).length;
      html += `<div class="ab-asset" data-key="${esc(key)}"><div class="row"><span class="sp-ico">${iconSvg(d.icon ?? 'subnet', d.label)}</span>` +
        `<b>${esc(a.label)}</b><span class="muted">${esc(key)} · v${a.version} · ${n} instance${n === 1 ? '' : 's'}</span><span class="sp-tag">HDA</span></div>` +
        `<div class="btns"><button data-act="create">Create</button><button data-act="save" title="Save the instance's contents as the definition">Save Node Type</button>` +
        `<button data-act="match" title="Reset the instance to the saved definition">Match Definition</button><button data-act="export">Export…</button></div></div>`;
    }
    if (q) {
      const hits = [...registry.values()].filter((d) => !d.hidden && !d.asset).map((d) => ({ d, s: score(d) })).filter((x) => x.s >= 0)
        .sort((a, b) => b.s - a.s || +(b.d.context === cwdCtx) - +(a.d.context === cwdCtx) || a.d.label.localeCompare(b.d.label));
      this.list.innerHTML = html + `<div class="ab-sec">Node types <span class="muted">(${hits.length} matches)</span></div>` + hits.map((x) => item(x.d)).join('');
      return;
    }
    // node types: current context first
    const ctxs = (Object.keys(CONTEXT_INFO) as Context[]).filter((c) => c !== 'root').sort((a, b) => +(b === cwdCtx) - +(a === cwdCtx));
    for (const c of ctxs) {
      const defs = [...registry.values()].filter((d) => d.context === c && !d.hidden && !d.asset && match(d));
      if (!defs.length) continue;
      html += `<div class="ab-sec">${esc(CONTEXT_INFO[c].label)} <span class="muted">${c}</span></div>`;
      const cats = new Map<string, NodeDef[]>();
      for (const d of defs) cats.set(d.category ?? 'Other', [...(cats.get(d.category ?? 'Other') ?? []), d]);
      for (const [cat, ds] of [...cats].sort(([a], [b]) => a.localeCompare(b))) {
        html += `<div class="ab-sec" style="color:#aaa;padding-left:14px">${esc(cat)}</div>`;
        html += ds.sort((a, b) => a.label.localeCompare(b.label)).map(item).join('');
      }
    }
    this.list.innerHTML = html;
  }
}

registerPane({
  id: 'assetbrowser', label: 'Asset Browser',
  create(host, app) {
    const p = new AssetBrowser(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
