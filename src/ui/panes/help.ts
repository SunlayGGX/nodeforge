import type { App } from '../../app.ts';
import { CONTEXT_INFO, registry, type Context, type NodeDef, type ParmDef } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { iconSvg } from '../icons.ts';
import { registerPane } from '../panes.ts';
import { fuzzyScore } from './ui_logic.ts';

const TYPE_LABEL: Record<string, string> = { vec2: 'vector2', vec3: 'vector3', vec4: 'vector4', multi: 'multiparm', code: 'code (VEX)' };
const defaultText = (p: ParmDef): string => {
  const v = p.default;
  if (p.type === 'ramp' || p.type === 'button') return '';
  if (p.type === 'menu') return String(p.menuLabels?.[p.menu?.indexOf(String(v)) ?? -1] ?? v);
  if (p.type === 'toggle') return v ? 'on' : 'off';
  return Array.isArray(v) ? v.join(', ') : String(v);
};
/** Lower-case searchable text of a node type: help, category and every parameter's label, name and help. */
const texts = new WeakMap<NodeDef, string>();
function fullText(d: NodeDef): string {
  let s = texts.get(d);
  if (s === undefined) {
    const ps = d.parms.flatMap((p) => [p, ...(p.template ?? [])]);
    texts.set(d, (s = [d.help ?? '', d.category ?? '', ...ps.flatMap((p) => [p.label, p.name, p.help ?? ''])].join('\n').toLowerCase()));
  }
  return s;
}
/** Where a full-text hit is: the first parameter mentioning it, else an excerpt of the help. */
function snippet(d: NodeDef, q: string): string {
  const p = d.parms.flatMap((x) => [x, ...(x.template ?? [])]).find((x) => [x.label, x.name, x.help ?? ''].some((t) => t.toLowerCase().includes(q)));
  if (p) return `parameter: ${p.label}`;
  const help = d.help ?? '', i = help.toLowerCase().indexOf(q);
  return i < 0 ? '' : (i > 30 ? '…' : '') + help.slice(Math.max(0, i - 30), i + q.length + 40) + '…';
}

/** Help Browser: searchable node reference generated from the node definitions. */
export class HelpPane {
  private app: App;
  private body: HTMLElement;
  private list: HTMLElement;
  private search: HTMLInputElement;
  private off: (() => void)[] = [];
  private shown: string | null = null;

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.search = h('input', { type: 'text', placeholder: 'Search node help…', 'aria-label': 'Search help' });
    this.search.addEventListener('input', () => this.renderList());
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const k = this.list.querySelector<HTMLElement>('[data-key]')?.dataset.key; if (k) this.showType(k); }
    });
    this.list = h('div', { className: 'help-list' });
    this.list.addEventListener('click', (e) => { const k = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key; if (k) this.showType(k); });
    this.body = h('div', { className: 'help-body' });
    this.body.addEventListener('click', (e) => {
      const path = (e.target as HTMLElement).closest<HTMLElement>('[data-path]')?.dataset.path, n = path ? app.scene.node(path) : null;
      if (n?.parent) { app.setCwd(n.parent); app.select([n]); }
    });
    host.append(h('div', { className: 'help' }, h('div', { className: 'help-side' }, this.search, this.list), this.body));
    this.off.push(app.on('selection', () => { if (app.current) this.showType(app.current.type); }));
    this.renderList();
    this.showType(app.current?.type ?? null);
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private renderList(): void {
    const q = this.search.value.trim(), lq = q.toLowerCase();
    const defs = [...registry.values()].filter((d) => !d.hidden);
    const item = (d: NodeDef, extra = '') => `<div class="item${this.shown === `${d.context}/${d.type}` ? ' active' : ''}" data-key="${esc(`${d.context}/${d.type}`)}">${esc(d.label)}${extra}</div>`;
    if (!q) {
      const byCtx = new Map<Context, NodeDef[]>();
      for (const d of defs) byCtx.set(d.context, [...(byCtx.get(d.context) ?? []), d]);
      this.list.innerHTML = [...byCtx].map(([ctx, ds]) => `<div class="cat">${esc(CONTEXT_INFO[ctx].label)}</div>` + ds.sort((a, b) => a.label.localeCompare(b.label)).map((d) => item(d)).join('')).join('');
      return;
    }
    // strong name matches first, then help / parameter text, then loose letters-in-order name matches
    const hits = defs.map((d) => {
      const name = Math.max(fuzzyScore(q, d.label), fuzzyScore(q, d.type) - 1), text = fullText(d).includes(lq);
      return { d, text, s: name >= 600 ? 2000 + name : text ? 1000 + Math.max(0, name) : name };
    }).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s || a.d.label.localeCompare(b.d.label));
    this.list.innerHTML = `<div class="cat">${hits.length} result${hits.length === 1 ? '' : 's'}</div>` + hits.map(({ d, text, s }) =>
      item(d, ` <span class="help-ctx">${esc(d.context)}</span>${text && s < 2000 ? `<div class="help-snip">${esc(snippet(d, lq))}</div>` : ''}`)).join('');
  }

  showType(key: string | null): void {
    this.shown = key;
    const d = key ? registry.get(key) : null;
    if (!d) {
      this.body.innerHTML = `<h1>Nodeforge Help</h1><p>Select a node, or search and pick a node type on the left.</p>
        <h2>Basics</h2><ul><li><b>Tab</b> in a network: add a node (★ pins a type to the favorites). Drag ports to wire, drag an input to unwire.</li>
        <li><b>Enter</b>/<b>I</b>: dive into a node, <b>U</b>: go up. Middle-click a node for info.</li>
        <li>Flags: left side bypass (yellow) and lock (red); right side template (pink) and display (blue).</li>
        <li>Number fields take expressions: <code>$F</code>, <code>$T</code>, <code>ch("../box1/sizex")</code>, <code>point("../grid1", 0, "P", 1)</code>. Alt+click a label to set a keyframe.</li>
        <li>Wrangles run VEX: <code>@attribute</code> bindings, typed variables, vectors and matrices. Help › VEX Functions lists the built-ins.</li></ul>
        <h2>Network View keys</h2><ul><li><b>Alt+click</b> a wire: add a dot to route it (drag to move, Delete removes). <b>Y</b>+drag cuts wires.</li>
        <li><b>Ctrl+1…5</b> store the current network and view as a quick mark, <b>1…5</b> jump back.</li>
        <li><b>C</b> color palette, <b>Z</b> shape palette, <b>L</b> lay out, <b>Shift+A</b> align the selection, <b>Shift+O</b> network box, <b>Shift+P</b> sticky note.</li>
        <li>The ⏱ button shows a cook-time bar per node; ⓘ shows point counts. Click a › in the path bar to jump to a network inside.</li></ul>`;
      this.renderList();
      return;
    }
    const row = (p: ParmDef, sub = false): string => {
      const extra = [p.menu ? `<span class="muted">${esc((p.menuLabels ?? p.menu).join(' · '))}</span>` : '',
        p.min !== undefined || p.max !== undefined ? `<span class="muted">range ${p.min ?? '…'} – ${p.max ?? '…'}${p.hard ? ' (clamped)' : ''}</span>` : ''].filter(Boolean).join('<br>');
      return `<tr${sub ? ' class="sub"' : ''}><td><b>${esc(p.label)}</b><br><code>${esc(p.name)}</code></td><td>${esc(TYPE_LABEL[p.type] ?? p.type)}</td>` +
        `<td><code>${esc(defaultText(p))}</code></td><td>${esc(p.help ?? '')}${p.help && extra ? '<br>' : ''}${extra}</td></tr>` + (p.template ?? []).map((t) => row(t, true)).join('');
    };
    const folders = new Map<string, ParmDef[]>();
    for (const p of d.parms) if (p.type !== 'separator' && p.type !== 'label') folders.set(p.folder ?? '', [...(folders.get(p.folder ?? '') ?? []), p]);
    const parms = [...folders].map(([f, ps]) => (f ? `<tr class="fold"><td colspan="4">${esc(f)}</td></tr>` : '') + ps.map((p) => row(p)).join('')).join('');
    const ins = d.inputs === Infinity ? '<p>Any number of inputs.</p>' : d.inputs
      ? `<table class="help-io">${Array.from({ length: d.inputs }, (_, i) => `<tr><td>${i + 1}</td><td>${esc(d.inputLabels?.[i] ?? `Input ${i + 1}`)}</td><td class="muted">${i < (d.minInputs ?? 0) ? 'required' : 'optional'}</td></tr>`).join('')}</table>`
      : '<p>No inputs.</p>';
    const outs = (d.outputs ?? 1) > 1 ? `<h2>Outputs</h2><table class="help-io">${Array.from({ length: d.outputs! }, (_, i) => `<tr><td>${i + 1}</td><td>${esc(d.outputLabels?.[i] ?? `Output ${i + 1}`)}</td></tr>`).join('')}</table>` : '';
    const inst = [...this.app.scene.walk()].filter((n) => n.type === key);
    const facts = [`${esc(CONTEXT_INFO[d.context].label)} node`, `<code>${esc(d.context)}/${esc(d.type)}</code>`, d.category ? esc(d.category) : '', d.asset ? `Digital Asset v${d.asset.version}` : '',
      d.childContext ? `contains a ${esc(CONTEXT_INFO[d.childContext].label)} network` : ''].filter(Boolean).join(' · ');
    this.body.innerHTML = `<div class="help-head"><span class="help-ico">${iconSvg(d.icon, d.label)}</span><div><h1>${esc(d.label)}</h1><div class="muted">${facts}</div></div></div>
      <p>${esc(d.help ?? 'No description.').replace(/\n/g, '<br>')}</p>
      <h2>Inputs</h2>${ins}${outs}
      <h2>Parameters</h2>${parms ? `<table class="help-parms"><thead><tr><th>Parameter</th><th>Type</th><th>Default</th><th>Description</th></tr></thead><tbody>${parms}</tbody></table>` : '<p>None.</p>'}
      <h2>In this scene</h2><p>${inst.length ? inst.map((n) => `<a class="help-link" data-path="${esc(n.path())}">${esc(n.path())}</a>`).join(' · ') : '<span class="muted">No instances.</span>'}</p>`;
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
