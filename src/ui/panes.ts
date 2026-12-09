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

type Live = { host: HTMLElement; inst: PaneInstance; type: string };

export class PaneLayout {
  root: Layout;
  desktop = 'Build';
  hovered: PaneInstance | null = null;
  private el: HTMLElement;
  private app: App;
  private live = new Map<string, Live>();
  private maximized: Leaf | null = null;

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
        return j.layout;
      }
    } catch { /* ignore */ }
    return null;
  }
  private save(): void {
    localStorage.setItem('nodeforge.layout', JSON.stringify({ desktop: this.desktop, layout: this.root }));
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
    const keep = new Set(this.leaves().flatMap((l) => l.tabs.map((t) => t.id)));
    for (const [id, l] of this.live)
      if (!keep.has(id)) {
        l.inst.dispose?.();
        this.live.delete(id);
      }
    this.save();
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

    const active = l.tabs[l.active];
    let lv = this.live.get(active.id);
    if (!lv) {
      const host = h('div', { className: `pane-host pane-${active.type}` });
      const inst = paneTypes.get(active.type)!.create(host, this.app);
      lv = { host, inst, type: active.type };
      this.live.set(active.id, lv);
    }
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
