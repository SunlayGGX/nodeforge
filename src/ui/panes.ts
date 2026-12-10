import type { App } from '../app.ts';
import { drag, h } from './dom.ts';
import { showMenu, type MenuItem } from './menu.ts';

/** A live pane tab. Panes subscribe to app events in create() and unsubscribe in dispose(). */
export interface PaneInstance {
  dispose?(): void;
  /** Hotkeys while the pointer is over this pane. Return true when handled. */
  onKey?(e: KeyboardEvent): boolean;
  /** Called when the tab becomes visible. */
  onShow?(): void;
}
export interface PaneType {
  id: string;
  label: string;
  create(host: HTMLElement, app: App): PaneInstance;
}

export const paneTypes = new Map<string, PaneType>();
/** Opens (or focuses) a pane tab by type id; set by the live PaneLayout. */
export let openPane: (id: string) => void = () => {};
export function registerPane(t: PaneType): void {
  paneTypes.set(t.id, t);
}

export type Tab = { id: string; type: string };
export type Leaf = { tabs: Tab[]; active: number };
export type Split = { split: 'h' | 'v'; ratio: number; a: Layout; b: Layout };
export type Layout = Leaf | Split;

let tabSeq = 0;
const tab = (type: string): Tab => ({ id: `t${++tabSeq}_${Math.random().toString(36).slice(2, 6)}`, type });
const leaf = (...types: string[]): Leaf => ({ tabs: types.map(tab), active: 0 });

/** Houdini-like desktops. Pane types that aren't registered are skipped. */
export const DESKTOPS: Record<string, () => Layout> = {
  Build: () => ({
    split: 'h', ratio: 0.58,
    a: leaf('sceneview', 'animeditor', 'renderview', 'compview', 'motionfx', 'spreadsheet'),
    b: { split: 'v', ratio: 0.46, a: leaf('parms', 'takes', 'perfmon'), b: leaf('network', 'treeview', 'matpalette', 'assetbrowser') },
  }),
  Animate: () => ({
    split: 'h', ratio: 0.6,
    a: { split: 'v', ratio: 0.62, a: leaf('sceneview'), b: leaf('animeditor', 'spreadsheet') },
    b: { split: 'v', ratio: 0.5, a: leaf('parms'), b: leaf('network', 'treeview') },
  }),
  'Technical Director': () => ({
    split: 'h', ratio: 0.55,
    a: { split: 'v', ratio: 0.6, a: leaf('sceneview', 'renderview'), b: leaf('spreadsheet', 'pythonshell') },
    b: { split: 'v', ratio: 0.45, a: leaf('parms', 'perfmon'), b: leaf('network', 'treeview', 'help') },
  }),
  Composite: () => ({
    split: 'h', ratio: 0.6,
    a: leaf('compview', 'sceneview'),
    b: { split: 'v', ratio: 0.45, a: leaf('parms'), b: leaf('network') },
  }),
  Lookdev: () => ({
    split: 'h', ratio: 0.6,
    a: { split: 'h', ratio: 0.5, a: leaf('sceneview'), b: leaf('renderview') },
    b: { split: 'v', ratio: 0.45, a: leaf('parms'), b: leaf('network', 'matpalette') },
  }),
  Solaris: () => ({
    split: 'h', ratio: 0.58,
    a: { split: 'v', ratio: 0.68, a: leaf('sceneview', 'renderview'), b: leaf('scenegraphdetails', 'spreadsheet') },
    b: { split: 'v', ratio: 0.42, a: { split: 'h', ratio: 0.5, a: leaf('scenegraph'), b: leaf('parms') }, b: leaf('network', 'matpalette') },
  }),
};

// ----------------------------------------------------------------------------- custom desktops (saved layouts)

const CUSTOM = 'nodeforge.desktops';
const readCustom = (): Record<string, Layout> => {
  try {
    return JSON.parse(localStorage.getItem(CUSTOM) ?? '{}') ?? {};
  } catch {
    return {};
  }
};
/** A copy of a saved layout with new tab ids, so it never shares pane instances with the live layout. */
const fresh = (n: Layout): Layout => ('split' in n ? { ...n, a: fresh(n.a), b: fresh(n.b) } : { tabs: n.tabs.map((t) => tab(t.type)), active: n.active });
for (const [name, l] of Object.entries(readCustom())) DESKTOPS[name] = () => fresh(l);
export const isCustomDesktop = (name: string): boolean => name in readCustom();

type Live = { host: HTMLElement; inst: PaneInstance; type: string };
/** A pane in a floating in-app window (position and size in px). */
type Float = { tab: Tab; x: number; y: number; w: number; h: number };

export class PaneLayout {
  root: Layout;
  desktop = 'Build';
  hovered: PaneInstance | null = null;
  floats: Float[] = [];
  private el: HTMLElement;
  private app: App;
  private live = new Map<string, Live>();
  private maximized: Leaf | null = null;
  private floatEls = new Map<Float, { win: HTMLElement; ro: ResizeObserver }>();

  constructor(el: HTMLElement, app: App) {
    this.el = el;
    this.app = app;
    this.root = this.restore() ?? DESKTOPS.Build();
    openPane = (id) => this.openTab(id);
  }

  private restore(): Layout | null {
    try {
      const j = JSON.parse(localStorage.getItem('nodeforge.layout') ?? 'null');
      if (j?.layout) {
        this.desktop = j.desktop ?? 'Build';
        this.floats = (Array.isArray(j.floats) ? j.floats as Float[] : []).filter((f) => typeof f?.tab?.type === 'string')
          .map((f) => ({ tab: f.tab, x: +f.x || 160, y: +f.y || 140, w: +f.w || 620, h: +f.h || 440 }));
        return j.layout;
      }
    } catch { /* ignore */ }
    return null;
  }
  private save(): void {
    localStorage.setItem('nodeforge.layout', JSON.stringify({ desktop: this.desktop, layout: this.root, floats: this.floats }));
  }

  /** Saves the current layout as a named desktop (kept in localStorage). Built-in names are refused. */
  saveDesktop(name: string): void {
    if (DESKTOPS[name] && !isCustomDesktop(name)) throw new Error(`"${name}" is a built-in desktop; choose another name`);
    const all = readCustom();
    all[name] = JSON.parse(JSON.stringify(this.root));
    localStorage.setItem(CUSTOM, JSON.stringify(all));
    DESKTOPS[name] = () => fresh(all[name]);
    this.desktop = name;
    this.onDesktop?.(name);
    this.save();
  }
  deleteDesktop(name: string): void {
    const all = readCustom();
    if (!(name in all)) return;
    delete all[name];
    localStorage.setItem(CUSTOM, JSON.stringify(all));
    delete DESKTOPS[name];
    if (this.desktop === name) this.desktop = '';
    this.onDesktop?.(this.desktop);
    this.save();
  }

  /** Called after the desktop changes (the menubar selector listens). */
  onDesktop: ((name: string) => void) | null = null;

  setDesktop(name: string): void {
    if (!DESKTOPS[name]) return;
    this.desktop = name;
    this.onDesktop?.(name);
    this.root = DESKTOPS[name]();
    this.maximized = null;
    this.render();
  }

  /** Opens a pane type as a new tab next to the largest leaf (or focuses an existing one). */
  openTab(type: string): void {
    const f = this.floats.find((x) => x.tab.type === type);
    if (f) {
      this.floats = [...this.floats.filter((x) => x !== f), f]; // bring the floating pane to front
      return this.renderFloats();
    }
    for (const l of this.leaves()) {
      const i = l.tabs.findIndex((t) => t.type === type);
      if (i >= 0) {
        l.active = i;
        return this.render();
      }
    }
    const target = this.leaves()[0];
    target.tabs.push(tab(type));
    target.active = target.tabs.length - 1;
    this.render();
  }

  leaves(node: Layout = this.root): Leaf[] {
    return 'split' in node ? [...this.leaves(node.a), ...this.leaves(node.b)] : [node];
  }

  toggleMaximize(l?: Leaf): void {
    this.maximized = this.maximized ? null : l ?? this.hoveredLeaf ?? null;
    this.render();
  }
  private hoveredLeaf: Leaf | null = null;

  render(): void {
    this.el.replaceChildren(this.build(this.maximized ?? this.root));
    this.renderFloats();
    const keep = new Set([...this.leaves().flatMap((l) => l.tabs.map((t) => t.id)), ...this.floats.map((f) => f.tab.id)]);
    for (const [id, l] of this.live)
      if (!keep.has(id)) {
        l.inst.dispose?.();
        this.live.delete(id);
      }
    this.save();
  }

  /** The pane instance of a tab, created on first use. */
  private liveFor(t: Tab): Live {
    let lv = this.live.get(t.id);
    if (!lv) {
      const host = h('div', { className: `pane-host pane-${t.type}` });
      lv = { host, inst: paneTypes.get(t.type)!.create(host, this.app), type: t.type };
      this.live.set(t.id, lv);
    }
    return lv;
  }

  // ----------------------------------------------------------------------------- floating panes

  /** Opens a new pane of `type` in a floating window. */
  openFloating(type: string): void {
    const n = this.floats.length % 8;
    this.floats.push({ tab: tab(type), x: 160 + n * 28, y: 140 + n * 28, w: 620, h: 440 });
    this.render();
  }
  /** Moves tab `i` of `l` out of the layout into a floating window, keeping the pane alive. */
  private tearOff(l: Leaf, i: number): void {
    const n = this.floats.length % 8;
    this.floats.push({ tab: l.tabs[i], x: 160 + n * 28, y: 140 + n * 28, w: 620, h: 440 });
    this.closeTab(l, i);
  }
  /** Puts a floating pane back into the layout as a tab of the first pane. */
  private dock(f: Float): void {
    this.floats = this.floats.filter((x) => x !== f);
    const l = this.leaves()[0];
    l.tabs.push(f.tab);
    l.active = l.tabs.length - 1;
    this.render();
  }
  private closeFloat(f: Float): void {
    this.floats = this.floats.filter((x) => x !== f);
    this.render();
  }

  private renderFloats(): void {
    this.floats = this.floats.filter((f) => paneTypes.has(f.tab.type));
    for (const [f, { win, ro }] of this.floatEls)
      if (!this.floats.includes(f)) {
        ro.disconnect();
        win.remove();
        this.floatEls.delete(f);
      }
    this.floats.forEach((f, i) => {
      if (!this.floatEls.has(f)) this.floatWindow(f);
      this.floatEls.get(f)!.win.style.zIndex = String(500 + i); // later = on top, below menus (1000) and dialogs (2000)
    });
  }

  private floatWindow(f: Float): void {
    const lv = this.liveFor(f.tab), label = paneTypes.get(f.tab.type)!.label;
    f.x = Math.max(0, Math.min(f.x, innerWidth - 80));
    f.y = Math.max(0, Math.min(f.y, innerHeight - 40));
    const dock = h('button', { className: 'tab-add', title: 'Dock into the layout', 'aria-label': 'Dock pane' }, '⇲');
    const close = h('button', { className: 'tab-add', title: 'Close', 'aria-label': 'Close floating pane' }, '×');
    const bar = h('div', { className: 'pane-tabs float-bar' }, h('div', { className: 'pane-tab active' }, h('span', {}, label)), h('span', { className: 'grow' }), dock, close);
    const win = h('div', { className: 'pane float-pane', role: 'dialog', 'aria-label': label, style: { left: f.x + 'px', top: f.y + 'px', width: f.w + 'px', height: f.h + 'px' } },
      bar, h('div', { className: 'pane-body' }, lv.host));
    dock.addEventListener('click', () => this.dock(f));
    close.addEventListener('click', () => this.closeFloat(f));
    win.addEventListener('pointerdown', () => {
      if (this.floats.at(-1) === f) return;
      this.floats = [...this.floats.filter((x) => x !== f), f]; // bring to front
      this.renderFloats();
    }, true);
    win.addEventListener('pointerenter', () => { this.hovered = lv.inst; this.hoveredLeaf = null; });
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      const dx = e.clientX - f.x, dy = e.clientY - f.y;
      drag((m) => {
        f.x = Math.max(0, Math.min(m.clientX - dx, innerWidth - 80));
        f.y = Math.max(0, Math.min(m.clientY - dy, innerHeight - 40));
        win.style.left = f.x + 'px';
        win.style.top = f.y + 'px';
      }, () => this.save());
    });
    // the native resize grip (CSS resize: both) changes the size; keep it for the next session
    const ro = new ResizeObserver(() => {
      if (!win.isConnected) return;
      f.w = win.offsetWidth;
      f.h = win.offsetHeight;
      this.save();
    });
    ro.observe(win);
    this.floatEls.set(f, { win, ro });
    document.body.append(win);
    queueMicrotask(() => lv.inst.onShow?.());
  }

  private build(node: Layout): HTMLElement {
    if ('split' in node) {
      const a = this.build(node.a), b = this.build(node.b);
      const horiz = node.split === 'h';
      const box = h('div', { className: `split ${horiz ? 'split-h' : 'split-v'}` });
      const apply = () => {
        a.style.flex = `${node.ratio} 1 0`;
        b.style.flex = `${1 - node.ratio} 1 0`;
      };
      apply();
      const bar = h('div', { className: 'splitter', role: 'separator' });
      bar.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const r = box.getBoundingClientRect();
        drag((m) => {
          node.ratio = Math.min(0.92, Math.max(0.08, horiz ? (m.clientX - r.left) / r.width : (m.clientY - r.top) / r.height));
          apply();
        }, () => this.save());
      });
      box.append(a, bar, b);
      return box;
    }
    const l = node;
    l.tabs = l.tabs.filter((t) => paneTypes.has(t.type));
    if (!l.tabs.length) l.tabs.push(tab('sceneview'));
    l.active = Math.min(Math.max(0, l.active), l.tabs.length - 1);
    const pane = h('div', { className: 'pane' });
    const tabs = h('div', { className: 'pane-tabs', role: 'tablist' });
    const body = h('div', { className: 'pane-body' });
    l.tabs.forEach((t, i) => {
      const type = paneTypes.get(t.type)!;
      const close = h('span', { className: 'tab-close', title: 'Close tab' }, '×');
      const el = h('div', { className: 'pane-tab' + (i === l.active ? ' active' : ''), role: 'tab', 'aria-selected': i === l.active }, h('span', {}, type.label), close);
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target === close) return;
        l.active = i;
        this.render();
      });
      close.addEventListener('click', () => this.closeTab(l, i));
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu(this.tabMenu(l, i), e.clientX, e.clientY);
      });
      el.addEventListener('dblclick', () => this.toggleMaximize(l));
      tabs.append(el);
    });
    const plus = h('button', { className: 'tab-add', title: 'New pane tab', 'aria-label': 'New pane tab' }, '+');
    plus.addEventListener('click', (e) => showMenu(this.newTabItems(l), e.clientX, e.clientY));
    const more = h('button', { className: 'tab-add', title: 'Pane menu', 'aria-label': 'Pane menu' }, '▾');
    more.addEventListener('click', (e) => showMenu(this.tabMenu(l, l.active), e.clientX, e.clientY));
    tabs.append(plus, h('span', { className: 'grow' }), more);

    const lv = this.liveFor(l.tabs[l.active]);
    body.append(lv.host);
    const inst = lv.inst;
    pane.addEventListener('pointerenter', () => { this.hovered = inst; this.hoveredLeaf = l; });
    pane.append(tabs, body);
    queueMicrotask(() => inst.onShow?.());
    return pane;
  }

  private newTabItems(l: Leaf): MenuItem[] {
    return [...paneTypes.values()].map((t) => ({
      label: t.label,
      action: () => {
        l.tabs.push(tab(t.id));
        l.active = l.tabs.length - 1;
        this.render();
      },
    }));
  }

  private tabMenu(l: Leaf, i: number): MenuItem[] {
    return [
      { label: 'New Pane Tab', submenu: () => this.newTabItems(l) },
      { label: 'Close Tab', action: () => this.closeTab(l, i), disabled: l.tabs.length < 2 && this.leaves().length < 2 },
      { label: 'Tear Off Tab', action: () => this.tearOff(l, i), disabled: l.tabs.length < 2 && this.leaves().length < 2 },
      '-',
      { label: 'Split Pane Left/Right', action: () => this.splitLeaf(l, 'h') },
      { label: 'Split Pane Top/Bottom', action: () => this.splitLeaf(l, 'v') },
      { label: 'Close Pane', action: () => this.removeLeaf(l), disabled: this.leaves().length < 2 },
      '-',
      { label: this.maximized ? 'Restore Pane' : 'Maximize Pane', key: 'Ctrl+B', action: () => this.toggleMaximize(l) },
      { label: 'Desktop', submenu: Object.keys(DESKTOPS).map((d) => ({ label: d, checked: d === this.desktop, action: () => this.setDesktop(d) })) },
    ];
  }

  private closeTab(l: Leaf, i: number): void {
    if (l.tabs.length < 2) return this.removeLeaf(l);
    l.tabs.splice(i, 1);
    l.active = Math.min(l.active, l.tabs.length - 1);
    this.render();
  }

  private replace(target: Layout, by: Layout, node: Layout = this.root): boolean {
    if (!('split' in node)) return false;
    if (node.a === target) return (node.a = by), true;
    if (node.b === target) return (node.b = by), true;
    return this.replace(target, by, node.a) || this.replace(target, by, node.b);
  }

  private splitLeaf(l: Leaf, dir: 'h' | 'v'): void {
    const copy: Leaf = { tabs: [tab(l.tabs[l.active].type)], active: 0 };
    const s: Split = { split: dir, ratio: 0.5, a: { tabs: l.tabs, active: l.active }, b: copy };
    if (this.root === l) this.root = s;
    else this.replace(l, s);
    this.maximized = null;
    this.render();
  }

  private removeLeaf(l: Leaf): void {
    if (this.leaves().length < 2) return;
    const parentOf = (node: Layout): Split | null => {
      if (!('split' in node)) return null;
      if (node.a === l || node.b === l) return node;
      return parentOf(node.a) ?? parentOf(node.b);
    };
    const p = parentOf(this.root)!;
    const other = p.a === l ? p.b : p.a;
    if (this.root === p) this.root = other;
    else this.replace(p, other);
    this.maximized = null;
    this.render();
  }
}
