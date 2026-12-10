import type { App } from '../../app.ts';
import type { ParmValue, Scene } from '../../core/scene.ts';
import { esc, h } from '../dom.ts';
import { formDialog } from '../dialog.ts';
import { registerPane } from '../panes.ts';
import './network.css';

type Parms = Record<string, Record<string, ParmValue>>; // node path -> parm -> value
type Take = { name: string; overrides: Parms };
type TakeState = { takes: Take[]; active: number; base: Parms | null }; // active -1 = Main (no overrides)

// takes are saved with the scene (scene.extras.takes), so they must stay plain JSON
const takesOf = (scene: Scene): TakeState => ((scene.extras.takes as TakeState | undefined) ??= { takes: [], active: -1, base: null });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Take List (experimental). While a take is active, every parameter edit is recorded as an override
 * (diff against the values captured when the take was entered). Switching back to Main restores those values.
 */
class TakeList {
  private app: App;
  private list: HTMLElement;
  private detail: HTMLElement;
  private queued = false;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.list = h('div', { className: 'sp-scroll', role: 'listbox' });
    this.detail = h('div', { className: 'tk-detail' });
    host.append(h('div', { className: 'sp-bar' },
      h('button', { onclick: () => this.newTake() }, 'New Take'),
      h('button', { onclick: () => this.rename() }, 'Rename…'),
      h('button', { onclick: () => this.remove() }, 'Delete'),
      h('span', { className: 'grow' }),
      h('span', { className: 'sp-exp', title: 'Simplified takes: parameter overrides only, saved with the scene' }, 'experimental')), this.list, this.detail);
    this.list.addEventListener('click', (e) => {
      const i = (e.target as HTMLElement).closest<HTMLElement>('.tk-row')?.dataset.i;
      if (i !== undefined) this.switchTo(+i);
    });
    this.off.push(app.on('changed', () => this.schedule()), app.on('loaded', () => this.schedule()));
    this.render();
  }

  dispose(): void {
    this.off.forEach((f) => f());
  }

  private get st(): TakeState {
    return takesOf(this.app.scene);
  }

  private snapshot(): Parms {
    const out: Parms = {};
    for (const n of this.app.scene.walk()) out[n.path()] = structuredClone(n.parms);
    return out;
  }

  /** Records the active take's overrides: parms that differ from the values captured on entering it. */
  private capture(): void {
    const st = this.st;
    if (st.active < 0 || !st.base) return;
    const ov: Parms = {};
    for (const n of this.app.scene.walk()) {
      const p = n.path(), b = st.base[p];
      if (!b) continue; // nodes created inside a take are not tracked
      for (const [k, v] of Object.entries(n.parms)) if (!same(v, b[k])) (ov[p] ??= {})[k] = structuredClone(v);
    }
    st.takes[st.active].overrides = ov;
  }

  /** setParm that skips locked parameters (they throw) so a take switch never stops halfway. */
  private skipped = 0;
  private setSafe(n: Parameters<Scene['setParm']>[0], k: string, v: unknown): void {
    try {
      this.app.scene.setParm(n, k, v as never);
    } catch {
      this.skipped++;
    }
  }

  /** Puts back the captured values of everything the active take overrides. */
  private restoreBase(): void {
    const st = this.st, sc = this.app.scene;
    if (st.active < 0 || !st.base) return;
    for (const [path, parms] of Object.entries(st.takes[st.active].overrides)) {
      const n = sc.node(path);
      if (!n) continue;
      for (const k of Object.keys(parms)) {
        const b = st.base[path] ?? {};
        if (k in b) this.setSafe(n, k, structuredClone(b[k]));
        else delete n.parms[k];
      }
    }
    sc.touch();
  }

  switchTo(i: number): void {
    const st = this.st, sc = this.app.scene;
    if (i === st.active) return;
    this.skipped = 0;
    this.capture();
    this.restoreBase();
    st.active = i;
    st.base = i >= 0 ? this.snapshot() : null;
    if (i >= 0)
      for (const [path, parms] of Object.entries(st.takes[i].overrides)) {
        const n = sc.node(path);
        if (n) for (const [k, v] of Object.entries(parms)) this.setSafe(n, k, structuredClone(v));
      }
    this.app.changed();
    this.app.status(i >= 0 ? `Take "${st.takes[i].name}" active — parameter edits are recorded in this take` : 'Main take active');
    if (this.skipped) this.app.status(`${this.skipped} locked parameter(s) kept their values`, 'warn');
  }

  private newTake(): void {
    const st = this.st;
    let k = st.takes.length + 1;
    while (st.takes.some((t) => t.name === `take${k}`)) k++;
    st.takes.push({ name: `take${k}`, overrides: {} });
    this.switchTo(st.takes.length - 1);
  }

  private async rename(): Promise<void> {
    const t = this.st.takes[this.st.active];
    if (!t) return this.app.status('Select a take (Main cannot be renamed)', 'warn');
    const r = await formDialog('Rename Take', [{ name: 'n', label: 'Name', value: t.name }]);
    if (r?.n.trim()) { t.name = r.n.trim(); this.render(); }
  }

  private remove(): void {
    const st = this.st, i = st.active;
    if (i < 0) return this.app.status('Main cannot be deleted', 'warn');
    this.switchTo(-1);
    st.takes.splice(i, 1);
    this.render();
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.capture(); this.render(); });
  }

  render(): void {
    const st = this.st;
    const count = (t: Take) => Object.values(t.overrides).reduce((s, p) => s + Object.keys(p).length, 0);
    const row = (i: number, name: string, info: string) =>
      `<div class="tk-row${st.active === i ? ' on' : ''}" role="option" aria-selected="${st.active === i}" data-i="${i}" style="padding-left:${i < 0 ? 10 : 26}px"><span class="tk-dot"></span>${esc(name)}<span class="tk-cnt">${info}</span></div>`;
    this.list.innerHTML = row(-1, 'Main', 'base') + st.takes.map((t, i) => row(i, t.name, `${count(t)} override${count(t) === 1 ? '' : 's'}`)).join('');
    const t = st.takes[st.active];
    const lines = t ? Object.entries(t.overrides).flatMap(([p, parms]) => Object.entries(parms).map(([k, v]) => `<code>${esc(p)} : ${esc(k)} = ${esc(JSON.stringify(v).slice(0, 60))}</code>`)) : [];
    this.detail.innerHTML = t
      ? `<b>${esc(t.name)}</b> — edits made now are recorded here.${lines.length ? lines.join('') : '<div class="muted">No overrides yet: change a parameter.</div>'}`
      : '<span class="muted">Main take: no overrides. Create a take, then change parameters; switch back to Main to restore them. Switch to Main before saving the scene.</span>';
  }
}

registerPane({
  id: 'takes', label: 'Take List',
  create(host, app) {
    const p = new TakeList(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});
