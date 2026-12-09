import type { App } from '../../app.ts';
import { CONTEXT_INFO, registry, type Context, type NodeDef } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';

/** Help Browser: node reference generated from node definitions. */
export class HelpPane {
  private app: App;
  private body: HTMLElement;
  private list: HTMLElement;
  private search: HTMLInputElement;
  private off: (() => void)[] = [];
  private shown: string | null = null;

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.search = h('input', { type: 'text', placeholder: 'Search help…', 'aria-label': 'Search help' });
    this.search.addEventListener('input', () => this.renderList());
    this.list = h('div', { className: 'help-list' });
    this.body = h('div', { className: 'help-body' });
    host.append(h('div', { className: 'help' }, h('div', { className: 'help-side' }, this.search, this.list), this.body));
    this.off.push(app.on('selection', () => { if (app.current) this.showType(app.current.type); }));
    this.renderList();
    this.showType(app.current?.type ?? null);
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private renderList(): void {
    const q = this.search.value.trim().toLowerCase();
    const defs = [...registry.values()].filter((d) => !d.hidden && (!q || d.label.toLowerCase().includes(q) || d.type.includes(q) || (d.help ?? '').toLowerCase().includes(q)));
    const byCtx = new Map<Context, NodeDef[]>();
    for (const d of defs) byCtx.set(d.context, [...(byCtx.get(d.context) ?? []), d]);
    this.list.replaceChildren(...[...byCtx].flatMap(([ctx, ds]) => [
      h('div', { className: 'cat' }, CONTEXT_INFO[ctx].label),
      ...ds.sort((a, b) => a.label.localeCompare(b.label)).map((d) => {
        const it = h('div', { className: 'item' + (this.shown === `${d.context}/${d.type}` ? ' active' : '') }, d.label);
        it.addEventListener('click', () => this.showType(`${d.context}/${d.type}`));
        return it;
      }),
    ]));
  }

  showType(key: string | null): void {
    this.shown = key;
    const d = key ? registry.get(key) : null;
    if (!d) {
      this.body.innerHTML = `<h1>Nodeforge Help</h1><p>Select a node, or pick a node type on the left.</p>
        <h2>Basics</h2><ul><li><b>Tab</b> in a network: add a node. Drag ports to wire, drag an input to unwire.</li>
        <li><b>Enter</b>/<b>I</b>: dive into a node, <b>U</b>: go up. Middle-click a node for info.</li>
        <li>Flags: left side bypass (yellow) and lock (red); right side template (pink) and display (blue).</li>
        <li>Number fields take expressions: <code>$F</code>, <code>$T</code>, <code>ch("../box1/sizex")</code>, <code>point("../grid1", 0, "P", 1)</code>. Alt+click a label to set a keyframe.</li>
        <li>Wrangles run VEX: <code>@attribute</code> bindings, typed variables, vectors and matrices. Help › VEX Functions lists the built-ins.</li></ul>`;
      this.renderList();
      return;
    }
    const parms = d.parms.filter((p) => p.type !== 'separator').map((p) => `<tr><td><b>${esc(p.label)}</b><br><code>${esc(p.name)}</code></td><td>${esc(p.type)}</td><td>${esc(p.help ?? '')}${p.menu ? `<br><span class="muted">${esc((p.menuLabels ?? p.menu).join(' · '))}</span>` : ''}</td></tr>`).join('');
    const inputs = d.inputs === Infinity ? 'Any number of inputs' : d.inputs ? Array.from({ length: d.inputs }, (_, i) => esc(d.inputLabels?.[i] ?? `Input ${i + 1}`)).join(', ') : 'No inputs';
    this.body.innerHTML = `<div class="help-head"><span class="help-ico">${iconSvg(d.icon, d.label)}</span><div><h1>${esc(d.label)}</h1><div class="muted">${esc(CONTEXT_INFO[d.context].label)} node · <code>${esc(d.context)}/${esc(d.type)}</code>${d.asset ? ' · Digital Asset' : ''}</div></div></div>
      <p>${esc(d.help ?? 'No description.').replace(/\n/g, '<br>')}</p>
      <h2>Inputs</h2><p>${inputs}</p>
      ${d.outputs && d.outputs > 1 ? `<h2>Outputs</h2><p>${(d.outputLabels ?? []).map(esc).join(', ')}</p>` : ''}
      <h2>Parameters</h2>${parms ? `<table class="help-parms">${parms}</table>` : '<p>None.</p>'}`;
    this.renderList();
  }
}

registerPane({
  id: 'help', label: 'Help Browser',
  create(host, app) {
    const p = new HelpPane(host, app);
    return { dispose: () => p.dispose() };
  },
});
