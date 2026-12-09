/// <reference types="vite/client" />
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { App } from '../../app.ts';
import type { Geometry } from '../../core/geometry.ts';
import { composeSRT, defKey, registry, type Node, type ParmValue } from '../../core/scene.ts';
import { formDialog } from '../dialog.ts';
import { download, drag, h, isTyping } from '../dom.ts';
import { showMenu, type MenuItem } from '../menu.ts';
import { registerPane } from '../panes.ts';
import { appendToObject } from '../shelf_registry.ts';
import { edgePattern } from '../../geo2/topo.ts';
import { viewportHooks, type DrawContext } from '../viewport_hooks.ts';
import { buildObjects, disposeTree, EDGE_KEY, type DisplayOpts, type PickData, type Shading } from '../viewport/build.ts';
import { recordFlipbook } from '../viewport/flipbook.ts';
import { BACKGROUNDS, gradientTexture, makeGrid, type Plane } from '../viewport/look.ts';
import { drawLabels, drawTriad, type Rect } from '../viewport/overlay.ts';
import { buildHighlight, compactPattern, pickComponents, project, selectionPoints, type CompMode, type PickRegion } from '../viewport/select.ts';
import './sceneview.css';

type Kind = 'persp' | 'top' | 'front' | 'right';
type Tool = 'select' | 'move' | 'rotate' | 'scale' | 'handle' | 'view';
type SelMode = 'objects' | CompMode;
type Opts = DisplayOpts & { grid: boolean; gridSize: number; gridSpacing: number; ghost: boolean; showGuides: boolean; sceneLights: boolean; ptNums: boolean; primNums: boolean; bg: string };
type Drawn = { obj: Node; geo: Geometry; group: THREE.Group; pick: PickData; ghost: boolean };

const KINDS: Kind[] = ['persp', 'top', 'front', 'right'];
const PLANE: Record<Kind, Plane> = { persp: 'xz', top: 'xz', front: 'xy', right: 'yz' };
const SHADING_LABEL: Record<Shading, string> = { smoothwire: 'Smooth Wire Shaded', smooth: 'Smooth Shaded', wire: 'Wireframe', flat: 'Flat Shaded' };
const LABEL_BUDGET = 3000;
const SEL_COLOR = 0xffd23a;

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${body}</svg>`;
const ICON: Record<string, string> = {
  select: svg('<path d="M6 3l12 10-5.5.8 3 6.2-2.3 1-3-6.3L6 18z" fill="currentColor" fill-opacity=".25"/>'),
  move: svg('<path d="M12 3v18M3 12h18M12 3L9.5 5.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5"/>'),
  rotate: svg('<path d="M19.5 12A7.5 7.5 0 1 1 17 6.4"/><path d="M17.5 2.5v4.2h-4.2"/>'),
  scale: svg('<rect x="3.5" y="10.5" width="10" height="10"/><path d="M11 13l9-9M14 4h6v6"/>'),
  handle: svg('<circle cx="12" cy="12" r="3"/><path d="M12 3v5M12 16v5M3 12h5M16 12h5"/><circle cx="12" cy="12" r="8.5" stroke-dasharray="2 3"/>'),
  view: svg('<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  objects: svg('<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>'),
  points: svg('<circle cx="6" cy="17" r="1.8" fill="currentColor"/><circle cx="12" cy="7" r="1.8" fill="currentColor"/><circle cx="18" cy="15" r="1.8" fill="currentColor"/>'),
  edges: svg('<path d="M5 18L12 6l7 12z" stroke-width="2.2"/>'),
  prims: svg('<path d="M5 18L12 6l7 12z" fill="currentColor" fill-opacity=".5"/>'),
  smoothwire: svg('<circle cx="12" cy="12" r="8" fill="currentColor" fill-opacity=".35"/><ellipse cx="12" cy="12" rx="8" ry="3"/><path d="M12 4v16"/>'),
  smooth: svg('<circle cx="12" cy="12" r="8" fill="currentColor" fill-opacity=".6"/>'),
  wire: svg('<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="8" ry="3"/><ellipse cx="12" cy="12" rx="3" ry="8"/>'),
  flat: svg('<path d="M12 4l7 4v8l-7 4-7-4V8z" fill="currentColor" fill-opacity=".4"/><path d="M12 4v8l7 4M12 12l-7 4"/>'),
  ptnum: svg('<circle cx="5.5" cy="18" r="1.8" fill="currentColor"/><text x="8.5" y="14" font-size="10" font-family="sans-serif" fill="currentColor" stroke="none">12</text>'),
  primnum: svg('<path d="M2.5 20l5.5-9 5.5 9z" fill="currentColor" fill-opacity=".45"/><text x="13" y="11" font-size="10" font-family="sans-serif" fill="currentColor" stroke="none">7</text>'),
  normals: svg('<path d="M3 19h18M8 19V8M8 8l-2.5 2.5M8 8l2.5 2.5M16 19V8M16 8l-2.5 2.5M16 8l2.5 2.5"/>'),
  grid: svg('<path d="M2 18l5-10h10l5 10z"/><path d="M9.7 8L8.3 18M14.3 8l1.4 10M4.5 13h15"/>'),
  ghost: svg('<rect x="3" y="8" width="10" height="10" stroke-dasharray="2 2"/><rect x="10" y="5" width="10" height="10" fill="currentColor" fill-opacity=".3"/>'),
  guides: svg('<rect x="3" y="7" width="12" height="10" rx="1"/><path d="M15 10l6-3v10l-6-3z"/>'),
  lights: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>'),
  backface: svg('<path d="M4 6l8-3v15l-8 3z" fill="currentColor" fill-opacity=".3"/><path d="M12 3l8 3v15l-8-3" stroke-dasharray="2 2"/>'),
  home: svg('<path d="M3 11l9-7 9 7"/><path d="M6 9.5V20h12V9.5"/>'),
  frame: svg('<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><circle cx="12" cy="12" r="2.5"/>'),
  quad: svg('<rect x="3" y="3" width="8" height="8"/><rect x="13" y="3" width="8" height="8"/><rect x="3" y="13" width="8" height="8"/><rect x="13" y="13" width="8" height="8"/>'),
  flipbook: svg('<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M7 5v14M17 5v14M3 9h4M3 15h4M17 9h4M17 15h4"/><path d="M10.5 9.5l3.5 2.5-3.5 2.5z" fill="currentColor"/>'),
  options: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>'),
};

/** One viewport (single view, or a quarter in quad view) with its own cameras and navigation. */
class View {
  kind: Kind;
  el: HTMLElement;
  label: HTMLButtonElement;
  persp = new THREE.PerspectiveCamera(45, 1, 0.01, 5000);
  ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, -1000, 1000);
  controls: OrbitControls;
  lookThrough: Node | null = null;
  constructor(kind: Kind) {
    this.kind = kind;
    this.label = h('button', { className: 'vp-label', title: 'View and camera' });
    this.el = h('div', { className: 'vp-view' }, this.label);
    this.persp.position.set(8, 6, 10);
    this.controls = new OrbitControls(this.persp, this.el);
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.DOLLY };
  }
  get camera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this.kind === 'persp' || this.lookThrough ? this.persp : this.ortho;
  }
}

export class SceneView {
  private app: App;
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  views: View[];
  active: View;
  quad = false;
  tool: Tool = 'select';
  selMode: SelMode = 'prims';
  gizmo: TransformControls;
  opts: Opts = {
    shading: 'smoothwire', points: false, normals: false, grid: true, gridSize: 20, gridSpacing: 1, ghost: true, showGuides: true, sceneLights: false,
    ptNums: false, primNums: false, pointSize: 5, wireOpacity: 0.45, ghostOpacity: 0.25, backface: false, bg: 'Gradient dark',
  };
  private proxy = new THREE.Object3D();
  private content = new THREE.Group();
  private guides = new THREE.Group();
  private hilite = new THREE.Group();
  private sceneLights = new THREE.Group();
  private grids = new Map<Plane, THREE.LineSegments>();
  private hemi = new THREE.HemisphereLight(0xffffff, 0x2a2a2a, 1.2);
  private head = new THREE.DirectionalLight(0xffffff, 1.6);
  private vp: HTMLElement;
  private viewsEl: HTMLElement;
  private overlay: HTMLCanvasElement;
  private info: HTMLElement;
  private marquee: HTMLElement;
  private ro: ResizeObserver;
  private drawn: Drawn[] = [];
  /** Component selection on the current object's display geometry (edges as EDGE_KEY keys). */
  private comp = { obj: null as Node | null, ids: new Set<number>() };
  private stats = { pts: 0, prims: 0, ms: 0 };
  private gizmoNode: Node | null = null;
  private lastCurrent: Node | null = null;
  private syncs: (() => void)[] = [];
  private off: (() => void)[] = [];
  private raf = 0;
  private spaceHeld = false;
  private spaceUsed = false;
  private rmb: [number, number] | null = null;
  private busy: { cancel: boolean } | null = null;
  private bgKey = '';
  private gridKey = '';

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.lastCurrent = app.current;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(devicePixelRatio);
    this.views = KINDS.map((k) => new View(k));
    this.active = this.views[0];
    viewportHooks.camera = this.views[0].persp;
    viewportHooks.app = this.app;
    this.overlay =h('canvas', { className: 'vp-overlay' });
    this.viewsEl = h('div', { className: 'vp-views' }, ...this.views.map((v) => v.el));
    this.info = h('div', { className: 'vp-info' });
    this.marquee = h('div', { className: 'vp-marquee', hidden: true });
    this.vp = h('div', { className: 'vp' }, this.renderer.domElement, this.overlay, this.viewsEl, this.info, this.marquee);
    host.append(this.toolsBar(), h('div', { className: 'vp-main' }, this.header(), this.vp), this.toolbar());

    this.gizmo = new TransformControls(this.active.persp, this.active.el);
    this.gizmo.addEventListener('dragging-changed', (e) => {
      for (const v of this.views) v.controls.enabled = !e.value && !v.lookThrough;
      if (!e.value) this.app.changed();
    });
    this.gizmo.addEventListener('objectChange', () => this.applyGizmo());
    this.gizmo.addEventListener('change', () => this.requestRender());
    for (const v of this.views) {
      v.controls.addEventListener('change', () => this.requestRender());
      v.label.addEventListener('click', (e) => showMenu(this.cameraMenu(v), e.clientX, e.clientY));
      v.el.addEventListener('pointerenter', () => this.setActive(v));
      this.setKind(v, v.kind);
    }
    this.setQuad(false);
    this.scene.add(this.hemi, this.head, this.head.target, this.content, this.guides, this.hilite, this.sceneLights, this.proxy, this.gizmo.getHelper());
    this.vp.addEventListener('pointerdown', (e) => this.onPointerDown(e), true);
    this.vp.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    this.ro = new ResizeObserver(() => this.requestRender());
    this.ro.observe(this.vp);
    const keyup = (e: KeyboardEvent) => this.onKeyUp(e);
    window.addEventListener('keyup', keyup);
    this.off.push(() => window.removeEventListener('keyup', keyup));
    for (const evt of ['changed', 'frame', 'loaded', 'cwd'] as const) this.off.push(app.on(evt, () => this.rebuild()));
    this.off.push(app.on('selection', () => this.onSelection()));
    this.rebuild();
  }

  dispose(): void {
    if (this.busy) this.busy.cancel = true;
    if (viewportHooks.camera === this.views[0].persp) viewportHooks.camera = null;
    this.off.forEach((f) => f());
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    for (const v of this.views) v.controls.dispose();
    this.gizmo.detach();
    this.gizmo.dispose();
    for (const g of [this.content, this.guides, this.hilite]) disposeTree(g);
    for (const g of this.grids.values()) g.geometry.dispose(), (g.material as THREE.Material).dispose();
    (this.scene.background as THREE.Texture | null)?.dispose();
    this.renderer.dispose();
  }

  resize(): void {
    this.requestRender();
  }

  requestRender(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  // ------------------------------------------------------------------------------------ rendering

  /** Renders every visible view into its rectangle of the shared canvas, then the 2D overlay. */
  render(): void {
    const W = this.vp.clientWidth, H = this.vp.clientHeight;
    if (!W || !H) return;
    const r = this.renderer, size = r.getSize(new THREE.Vector2());
    if (size.x !== W || size.y !== H) r.setSize(W, H);
    this.updateBackdrop();
    r.setScissorTest(false);
    r.setClearColor(0x151515);
    r.clear();
    r.setScissorTest(true);
    const vr = this.vp.getBoundingClientRect(), rects: [View, Rect][] = [];
    for (const v of this.views) {
      if (v.el.hidden) continue;
      const b = v.el.getBoundingClientRect(), rc: Rect = { x: b.left - vr.left, y: b.top - vr.top, w: b.width, h: b.height };
      if (rc.w < 1 || rc.h < 1) continue;
      rects.push([v, rc]);
      v.persp.aspect = rc.w / rc.h;
      v.persp.updateProjectionMatrix();
      Object.assign(v.ortho, { left: (-5 * rc.w) / rc.h, right: (5 * rc.w) / rc.h, top: 5, bottom: -5 });
      v.ortho.updateProjectionMatrix();
      const cam = v.camera, y = H - rc.y - rc.h;
      r.setViewport(rc.x, y, rc.w, rc.h);
      r.setScissor(rc.x, y, rc.w, rc.h);
      const plane = v.lookThrough ? 'xz' : PLANE[v.kind];
      for (const [p, g] of this.grids) g.visible = this.opts.grid && p === plane;
      cam.updateMatrixWorld();
      this.head.position.set(0.5, 1, 0).applyMatrix4(cam.matrixWorld);
      this.head.target.position.set(0, 0, -1).applyMatrix4(cam.matrixWorld);
      this.gizmo.camera = cam; // sizes the handle for this view
      r.render(this.scene, cam);
    }
    r.setScissorTest(false);
    this.gizmo.camera = this.active.camera;
    this.drawOverlay(rects, W, H);
  }

  private updateBackdrop(): void {
    const o = this.opts, light = o.bg === 'Gradient light';
    if (this.bgKey !== o.bg) {
      (this.scene.background as THREE.Texture | null)?.dispose();
      this.scene.background = gradientTexture(BACKGROUNDS[o.bg] ?? BACKGROUNDS['Gradient dark']);
      this.bgKey = o.bg;
    }
    const key = `${o.gridSize}/${o.gridSpacing}/${light}`;
    if (this.gridKey === key) return;
    for (const g of this.grids.values()) this.scene.remove(g), g.geometry.dispose(), (g.material as THREE.Material).dispose();
    for (const p of ['xz', 'xy', 'yz'] as const) {
      const g = makeGrid(p, o.gridSize, o.gridSpacing, light);
      this.grids.set(p, g);
      this.scene.add(g);
    }
    this.gridKey = key;
  }

  private drawOverlay(rects: [View, Rect][], W: number, H: number): void {
    const c = this.overlay, dpr = devicePixelRatio;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
      Object.assign(c.style, { width: W + 'px', height: H + 'px' });
    }
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const cur = this.currentObject();
    for (const [v, rc] of rects) {
      drawTriad(g, v.camera, rc.x + 30, rc.y + rc.h - 30);
      if (!this.opts.ptNums && !this.opts.primNums) continue;
      g.save();
      g.beginPath();
      g.rect(rc.x, rc.y, rc.w, rc.h);
      g.clip();
      let budget = LABEL_BUDGET;
      for (const d of this.drawn)
        if (!d.ghost && (!cur || d.obj === cur) && budget > 0) budget -= drawLabels(g, d.pick, d.group.matrix, v.camera, rc, this.opts.ptNums, this.opts.primNums, budget);
      g.restore();
    }
  }

  // ------------------------------------------------------------------------------------ toolbars

  private button(icon: string, title: string, on: () => boolean, click: (e: MouseEvent) => void, text = ''): HTMLButtonElement {
    const b = h('button', { className: 'tb', title, 'aria-label': title });
    b.innerHTML = icon + (text ? `<span>${text}</span>` : '');
    b.addEventListener('click', (e) => {
      click(e);
      this.syncUI();
    });
    const sync = () => {
      const v = on();
      b.classList.toggle('on', v);
      b.setAttribute('aria-pressed', String(v));
    };
    this.syncs.push(sync);
    sync();
    return b;
  }

  /** Left toolbar: Houdini-style tools. */
  private toolsBar(): HTMLElement {
    const tool = (t: Tool, title: string) => this.button(ICON[t], title, () => this.tool === t, () => this.setTool(t));
    return h('div', { className: 'vp-toolbar vp-tools', role: 'toolbar', 'aria-label': 'Tools' },
      tool('select', 'Select (S)'), tool('move', 'Move (T)'), tool('rotate', 'Rotate (R)'), tool('scale', 'Scale (E)'),
      h('div', { className: 'tb-sep' }), tool('handle', 'Handle (Enter)'), tool('view', 'View (Esc)'));
  }

  /** Top bar: selection modes (inside SOP networks), quad view, flipbook and display options. */
  private header(): HTMLElement {
    const modes = h('div', { className: 'vp-selmodes', role: 'group', 'aria-label': 'Selection mode' });
    const names = { objects: 'Objects', points: 'Points', edges: 'Edges', prims: 'Primitives' };
    (['objects', 'points', 'edges', 'prims'] as const).forEach((m, i) =>
      modes.append(this.button(ICON[m], `Select ${names[m]} (${i + 1})`, () => this.selMode === m, () => this.setSelMode(m), names[m])));
    this.syncs.push(() => (modes.hidden = !this.currentObject()));
    return h('div', { className: 'vp-header' }, modes, h('div', { className: 'vp-spacer' }),
      this.button(ICON.quad, 'Quad view (B)', () => this.quad, () => this.setQuad(!this.quad)),
      this.button(ICON.flipbook, 'Flipbook', () => !!this.busy, (e) => this.flipbookMenu(e), 'Flipbook'),
      this.button(ICON.options, 'Display options (D)', () => false, () => void this.displayOptions()));
  }

  /** Right toolbar: display options. */
  private toolbar(): HTMLElement {
    const o = this.opts, re = (f: () => void) => () => (f(), this.rebuild());
    const shade = (s: Shading, title: string) => this.button(ICON[s], title, () => o.shading === s, re(() => (o.shading = s)));
    return h('div', { className: 'vp-toolbar', role: 'toolbar', 'aria-label': 'Display options' },
      shade('smoothwire', 'Smooth wire shaded'), shade('smooth', 'Smooth shaded'), shade('wire', 'Wireframe (W)'), shade('flat', 'Flat shaded'),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.points, 'Display points', () => o.points, re(() => (o.points = !o.points))),
      this.button(ICON.ptnum, 'Point numbers', () => o.ptNums, () => ((o.ptNums = !o.ptNums), this.requestRender())),
      this.button(ICON.primnum, 'Primitive numbers', () => o.primNums, () => ((o.primNums = !o.primNums), this.requestRender())),
      this.button(ICON.normals, 'Display normals', () => o.normals, re(() => (o.normals = !o.normals))),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.grid, 'Grid', () => o.grid, () => ((o.grid = !o.grid), this.requestRender())),
      this.button(ICON.ghost, 'Ghost other objects', () => o.ghost, re(() => (o.ghost = !o.ghost))),
      this.button(ICON.guides, 'Show lights and cameras', () => o.showGuides, re(() => (o.showGuides = !o.showGuides))),
      this.button(ICON.lights, 'Use scene lights', () => o.sceneLights, re(() => (o.sceneLights = !o.sceneLights))),
      this.button(ICON.backface, 'Tint back faces', () => o.backface, re(() => (o.backface = !o.backface))),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.home, 'Home all (H)', () => false, () => this.frame()),
      this.button(ICON.frame, 'Frame selected (F)', () => false, () => this.frame(true)));
  }

  private syncUI(): void {
    for (const f of this.syncs) f();
    this.vp.dataset.tool = this.tool;
    for (const v of this.views) v.label.replaceChildren(h('b', {}, (v.lookThrough ? v.lookThrough.name : v.kind + '1') + ' ▾'), h('span', {}, SHADING_LABEL[this.opts.shading]));
  }

  private cameraMenu(v: View): MenuItem[] {
    const cams = this.app.scene.objects().filter((n) => n.def.type === 'cam');
    return [
      ...KINDS.map((k, i) => ({ label: k[0].toUpperCase() + k.slice(1), key: `Space+${i + 1}`, checked: !v.lookThrough && v.kind === k, action: () => this.setKind(v, k) })),
      '-',
      ...(cams.length ? cams.map((c) => ({ label: c.path(), checked: v.lookThrough === c, action: () => ((v.lookThrough = c), this.rebuild()) })) : [{ label: 'No cameras', disabled: true }]),
      '-',
      { label: 'New Camera from View', action: () => this.cameraFromView(v) },
      { label: 'Quad View', key: 'B', checked: this.quad, action: () => this.setQuad(!this.quad) },
      { label: 'Display Options…', key: 'D', action: () => void this.displayOptions() },
    ];
  }

  // ------------------------------------------------------------------------------------ views

  setKind(v: View, kind: Kind): void {
    v.kind = kind;
    v.lookThrough = null;
    const t = v.controls.target;
    if (kind !== 'persp') {
      const d = kind === 'top' ? [0, 1, 0] : kind === 'front' ? [0, 0, 1] : [1, 0, 0];
      v.ortho.position.set(t.x + d[0] * 50, t.y + d[1] * 50, t.z + d[2] * 50);
      v.ortho.up.set(0, kind === 'top' ? 0 : 1, kind === 'top' ? -1 : 0);
      v.ortho.lookAt(t);
    }
    v.controls.object = v.camera;
    v.controls.enableRotate = kind === 'persp';
    v.controls.enabled = true;
    v.controls.update();
    if (v === this.active) this.gizmo.camera = v.camera;
    this.syncUI();
    this.requestRender();
  }

  setQuad(on: boolean): void {
    this.quad = on;
    this.viewsEl.classList.toggle('quad', on);
    this.views.forEach((v, i) => (v.el.hidden = !on && i > 0));
    if (!on) this.setActive(this.views[0]);
    this.syncUI();
    this.requestRender();
  }

  private setActive(v: View): void {
    if (this.active === v || this.gizmo.dragging) return;
    this.active = v;
    this.gizmo.connect(v.el);
    this.gizmo.camera = v.camera;
  }

  private cameraFromView(v: View): void {
    const cam = v.camera, e = new THREE.Euler().setFromQuaternion(cam.quaternion, 'ZYX');
    const deg = (r: number) => Math.round((r * 1800) / Math.PI) / 10;
    const n = this.app.scene.obj.add('cam', { parms: { t: cam.position.toArray().map((x) => Math.round(x * 1000) / 1000), r: [deg(e.x), deg(e.y), deg(e.z)] } });
    this.app.select([n].filter((x) => x.parent === this.app.cwd));
    this.app.changed();
  }

  private applyLookThrough(v: View): void {
    const cam = v.lookThrough;
    if (!cam) return;
    const sc = this.app.scene;
    if (!sc.nodesById.has(cam.id)) return this.setKind(v, v.kind);
    sc.worldTransform(cam).decompose(v.persp.position, v.persp.quaternion, new THREE.Vector3());
    const ap = sc.parm(cam, 'aperture'), fl = sc.parm(cam, 'focal'), asp = sc.parm(cam, 'resx') / Math.max(1, sc.parm(cam, 'resy'));
    v.persp.fov = (2 * Math.atan(ap / asp / 2 / fl) * 180) / Math.PI;
    v.persp.updateProjectionMatrix();
    v.controls.object = v.persp;
    v.controls.enabled = false;
    if (v === this.active) this.gizmo.camera = v.persp;
  }

  /** Frames everything (H) or the selection (F: components, else the current / selected objects) in the active view. */
  frame(selectedOnly = false): void {
    const v = this.active, box = new THREE.Box3(), p = new THREE.Vector3();
    this.scene.updateMatrixWorld();
    if (selectedOnly) {
      const d = this.curDrawn();
      if (d && this.comp.ids.size && this.selMode !== 'objects')
        for (const i of selectionPoints(d.geo.prims, this.selMode, this.comp.ids)) box.expandByPoint(p.fromArray(d.pick.P, i * 3).applyMatrix4(d.group.matrix));
      else for (const x of this.drawn) if (x.obj === this.currentObject() || this.app.selection.includes(x.obj)) box.expandByObject(x.group);
    }
    if (box.isEmpty()) box.expandByObject(this.content);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3()).length() || 1;
    if (v.lookThrough) this.setKind(v, v.kind);
    const ctl = v.controls, cam = v.camera;
    if (v.kind === 'persp') {
      const dir = cam.position.clone().sub(ctl.target).normalize();
      cam.position.copy(center).addScaledVector(dir, size * 1.2 + 0.5);
    } else {
      cam.position.add(center.clone().sub(ctl.target)); // keep the ortho view axis
      v.ortho.zoom = 10 / size;
      v.ortho.updateProjectionMatrix();
    }
    ctl.target.copy(center);
    ctl.update();
    this.requestRender();
  }

  // ------------------------------------------------------------------------------------ tools, keys, pointer

  setTool(t: Tool): void {
    this.tool = t;
    if (t === 'move' || t === 'rotate' || t === 'scale') this.gizmo.setMode(t === 'move' ? 'translate' : t);
    this.updateGizmo();
    this.syncUI();
    this.requestRender();
  }

  setSelMode(m: SelMode): void {
    if (m !== this.selMode) this.comp.ids.clear();
    this.selMode = m;
    this.afterCompChange();
  }

  onKey(e: KeyboardEvent): boolean {
    if (isTyping(e) || e.ctrlKey || e.metaKey) return false;
    const k = e.key.toLowerCase(), inSop = !!this.currentObject(), digit = /^[1-4]$/.test(k) ? +k - 1 : -1;
    if (this.busy) {
      if (k === 'escape') this.busy.cancel = true;
      return true;
    }
    if (k === ' ') {
      if (!e.repeat) (this.spaceHeld = true), (this.spaceUsed = false);
      return true;
    }
    if (this.spaceHeld) {
      this.spaceUsed = true;
      if (digit >= 0) return this.setKind(this.active, KINDS[digit]), true;
      if (k === 'b') return this.setQuad(!this.quad), true;
      if (k === 'h') return this.frame(), true;
      return false;
    }
    if (digit >= 0) {
      if (inSop) this.setSelMode((['objects', 'points', 'edges', 'prims'] as const)[digit]);
      else this.setKind(this.active, KINDS[digit]);
      return true;
    }
    switch (k) {
      case 'h': return this.frame(), true;
      case 'f': return this.frame(true), true;
      case 's': return this.setTool('select'), true;
      case 't': case 'r': case 'e': {
        const t = k === 't' ? 'move' : k === 'r' ? 'rotate' : 'scale';
        if (this.compGroup()) this.transformSelection(t);
        else this.setTool(t);
        return true;
      }
      case 'enter': return this.setTool('handle'), true;
      case 'escape': return this.setTool('view'), true;
      case 'w':
        this.opts.shading = this.opts.shading === 'wire' ? 'smoothwire' : 'wire';
        this.rebuild();
        return true;
      case 'd': return void this.displayOptions(), true;
      case 'b': return this.setQuad(!this.quad), true;
      case 'delete': case 'backspace':
        if (!this.compGroup()) return false;
        this.blastSelection();
        return true;
    }
    return false;
  }

  private onKeyUp(e: KeyboardEvent): void {
    if (e.key !== ' ' || !this.spaceHeld) return;
    this.spaceHeld = false;
    if (!this.spaceUsed) this.frame();
  }

  private onPointerDown(e: PointerEvent): void {
    const target = e.target as HTMLElement, v = this.views.find((x) => x.el.contains(target));
    if (!v || target.closest('button')) return;
    this.setActive(v);
    if (e.button === 2) this.rmb = [e.clientX, e.clientY];
    const nav = this.tool === 'view' || e.altKey || this.spaceHeld;
    if (this.spaceHeld) this.spaceUsed = true;
    v.controls.mouseButtons.LEFT = nav ? THREE.MOUSE.ROTATE : null; // LMB selects unless navigating (Houdini: Alt/Space + LMB tumbles)
    if (e.button !== 0 || nav || (this.gizmo.object && this.gizmo.axis)) return;
    const b = v.el.getBoundingClientRect(), vr = this.vp.getBoundingClientRect();
    if (viewportHooks.pointer.length) {
      const rc = new THREE.Raycaster();
      const rayAt = (m: PointerEvent) => (rc.setFromCamera(new THREE.Vector2(((m.clientX - b.left) / b.width) * 2 - 1, -((m.clientY - b.top) / b.height) * 2 + 1), v.camera), rc.ray.clone());
      const ctx = { app: this.app, scene: this.app.scene, frame: this.app.scene.frame, cwd: this.app.cwd, camera: v.camera };
      for (const hook of viewportHooks.pointer) {
        const st = hook(e, rayAt(e), ctx);
        if (!st) continue;
        e.stopPropagation();
        drag((m) => st.move?.(m, rayAt(m)), (u) => { st.up?.(u, rayAt(u)); this.requestRender(); });
        return;
      }
    }
    const reg: PickRegion = { x0: e.clientX - b.left, y0: e.clientY - b.top, x1: e.clientX - b.left, y1: e.clientY - b.top, click: true };
    drag((m) => {
      reg.x1 = m.clientX - b.left;
      reg.y1 = m.clientY - b.top;
      if (Math.hypot(reg.x1 - reg.x0, reg.y1 - reg.y0) > 4) reg.click = false;
      if (reg.click) return;
      const ox = b.left - vr.left, oy = b.top - vr.top;
      Object.assign(this.marquee.style, { left: ox + Math.min(reg.x0, reg.x1) + 'px', top: oy + Math.min(reg.y0, reg.y1) + 'px', width: Math.abs(reg.x1 - reg.x0) + 'px', height: Math.abs(reg.y1 - reg.y0) + 'px' });
      this.marquee.hidden = false;
    }, (u) => {
      this.marquee.hidden = true;
      this.pick(v, reg, u);
    });
  }

  private onContextMenu(e: MouseEvent): void {
    e.preventDefault();
    const still = this.rmb && Math.hypot(e.clientX - this.rmb[0], e.clientY - this.rmb[1]) < 5;
    this.rmb = null;
    if (!still) return; // right-drag dollies
    const has = !!this.compGroup(), items: MenuItem[] = [];
    if (this.currentObject())
      items.push(
        { label: 'Create Group from Selection…', disabled: !has, action: () => void this.createGroup() },
        { label: 'Blast Selection', key: 'Del', disabled: !has, action: () => this.blastSelection() },
        { label: 'Transform Selection', key: 'T', disabled: !has, action: () => this.transformSelection('move') },
        { label: 'Clear Selection', disabled: !has, action: () => (this.comp.ids.clear(), this.afterCompChange()) },
        '-');
    items.push(
      { label: 'Frame Selected', key: 'F', action: () => this.frame(true) },
      { label: 'Home All', key: 'H', action: () => this.frame() },
      { label: 'Quad View', key: 'B', checked: this.quad, action: () => this.setQuad(!this.quad) },
      { label: 'Display Options…', key: 'D', action: () => void this.displayOptions() },
      { label: 'Flipbook…', action: () => void this.flipbookDialog() });
    showMenu(items, e.clientX, e.clientY);
  }

  // ------------------------------------------------------------------------------------ selection

  private pick(v: View, reg: PickRegion, e: PointerEvent): void {
    const cam = v.camera, w = v.el.clientWidth, hh = v.el.clientHeight;
    cam.updateMatrixWorld();
    const op = e.shiftKey ? 'add' : e.ctrlKey || e.metaKey ? 'toggle' : 'replace';
    const cur = this.currentObject();
    if (cur && this.selMode !== 'objects') {
      const d = this.curDrawn(), ids = this.comp.ids;
      const hits = d ? pickComponents(d.pick, d.group.matrix, cam, w, hh, this.selMode, reg) : [];
      if (op === 'replace') ids.clear();
      for (const i of hits) {
        if (op === 'toggle' && ids.has(i)) ids.delete(i);
        else ids.add(i);
      }
      return this.afterCompChange();
    }
    const hits = this.pickObjects(cam, w, hh, reg);
    if (cur) {
      // object mode inside a SOP network: jump into the clicked object
      const o = hits.find((n) => n !== cur && n.net?.context === 'sop');
      if (o) this.app.setCwd(o.net!);
      return;
    }
    if (this.app.cwd.context !== 'obj') return;
    const got = hits.filter((n) => n.parent === this.app.cwd), sel = this.app.selection;
    const next = op === 'replace' ? got : op === 'add' ? [...sel, ...got.filter((n) => !sel.includes(n))] : [...sel.filter((n) => !got.includes(n)), ...got.filter((n) => !sel.includes(n))];
    this.app.select(next);
  }

  /** Objects under a click (mesh raycast, else nearest point / guide within a few pixels) or inside a box. */
  private pickObjects(cam: THREE.Camera, w: number, hh: number, reg: PickRegion): Node[] {
    const guides = this.guides.children.map((g) => ({ node: g.userData.node as Node, s: project(new Float32Array(3), g.matrix, cam, w, hh) }));
    if (!reg.click) {
      const lo = [Math.min(reg.x0, reg.x1), Math.min(reg.y0, reg.y1)], hi = [Math.max(reg.x0, reg.x1), Math.max(reg.y0, reg.y1)];
      const inBox = (s: Float32Array) => s[0] >= lo[0] && s[0] <= hi[0] && s[1] >= lo[1] && s[1] <= hi[1];
      const out = this.drawn.filter((d) => {
        const b = d.geo.bbox();
        return d.geo.numPoints > 0 && inBox(project(Float32Array.of((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2), d.group.matrix, cam, w, hh));
      }).map((d) => d.obj);
      return [...out, ...guides.filter((g) => inBox(g.s)).map((g) => g.node)];
    }
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((reg.x0 / w) * 2 - 1, 1 - (reg.y0 / hh) * 2), cam);
    const meshes = this.drawn.flatMap((d) => (d.pick.mesh ? [d.pick.mesh] : []));
    const hit = ray.intersectObjects(meshes, false)[0];
    if (hit) return [this.drawn.find((d) => d.pick.mesh === hit.object)!.obj];
    let best: Node | null = null, bd = 10;
    const near = (s: Float32Array, node: Node) => {
      for (let i = 0; i < s.length; i += 2) {
        const dd = Math.hypot(s[i] - reg.x0, s[i + 1] - reg.y0);
        if (dd < bd) (bd = dd), (best = node);
      }
    };
    for (const d of this.drawn) near(project(d.pick.P, d.group.matrix, cam, w, hh), d.obj);
    bd = Math.max(bd, 14);
    for (const g of guides) near(g.s, g.node);
    return best ? [best] : [];
  }

  private afterCompChange(): void {
    this.updateHighlight();
    this.updateInfo();
    this.syncUI();
    this.requestRender();
  }

  /** Group pattern + class of the component selection (edges become their points). */
  private compGroup(): { group: string; grouptype: 'point' | 'prim' } | null {
    const d = this.curDrawn(), ids = this.comp.ids;
    if (!d || !ids.size || this.selMode === 'objects') return null;
    if (this.selMode === 'prims') return { group: compactPattern(ids), grouptype: 'prim' };
    return { group: compactPattern(selectionPoints(d.geo.prims, this.selMode, ids)), grouptype: 'point' };
  }

  private act(f: () => void): void {
    try {
      f();
    } catch (err) {
      this.app.status((err as Error).message, 'error');
    }
  }

  /** Delete: appends a Blast SOP for the component selection. */
  private blastSelection(): void {
    if (this.selMode === 'edges') {
      // Houdini deletes edges by dissolving them (the faces on both sides merge)
      const group = edgePattern(this.comp.ids);
      if (!group) return;
      this.comp.ids.clear();
      return this.act(() => appendToObject(this.app, 'dissolve', { grouptype: 'edges', group }));
    }
    const g = this.compGroup();
    if (!g) return;
    this.comp.ids.clear();
    this.act(() => appendToObject(this.app, 'blast', g));
  }

  /** T/R/E with components: appends a Transform SOP on the selection, pivot at its centroid, and shows its handle. */
  private transformSelection(tool: 'move' | 'rotate' | 'scale'): void {
    const d = this.curDrawn(), g = this.compGroup();
    if (!d || !g || this.selMode === 'objects') return;
    const pts = selectionPoints(d.geo.prims, this.selMode, this.comp.ids), c = [0, 0, 0];
    for (const i of pts) for (let k = 0; k < 3; k++) c[k] += d.pick.P[i * 3 + k] / pts.length;
    this.comp.ids.clear();
    this.act(() => appendToObject(this.app, 'xform', { ...g, p: c.map((x) => Math.round(x * 1000) / 1000) }));
    this.setTool(tool);
  }

  private async createGroup(): Promise<void> {
    if (this.selMode === 'edges' && this.comp.ids.size) {
      const r = await formDialog('Create Edge Group', [{ name: 'name', label: 'Group Name', value: 'edges1' }]);
      if (r) this.act(() => appendToObject(this.app, 'groupedges', { groupname: String(r.name), basegroup: edgePattern(this.comp.ids) }));
      return;
    }
    const g = this.compGroup();
    if (!g) return this.app.status('Select points or primitives first', 'warn');
    const def = registry.get(defKey('sop', 'groupcreate'));
    if (!def) return this.app.status('The Group Create SOP (groupcreate) is not available', 'warn');
    const r = await formDialog('Create Group', [{ name: 'name', label: 'Group Name', value: 'group1' }]);
    if (!r) return;
    // the groupcreate parm names are not fixed: match common ones
    const find = (names: string[], type?: string) => def.parms.find((p) => names.includes(p.name) && (!type || p.type === type));
    const parms: Record<string, ParmValue> = {};
    const nameP = find(['groupname', 'name']), patP = find(['basegroup', 'pattern', 'group']), clsP = find(['grouptype', 'class', 'type'], 'menu');
    const enable = def.parms.find((p) => p.type === 'toggle' && /^(groupbase|usebase|enablebase)/.test(p.name));
    if (nameP) parms[nameP.name] = r.name.trim() || 'group1';
    if (patP) parms[patP.name] = g.group;
    if (clsP) parms[clsP.name] = clsP.menu?.find((m) => m.startsWith(g.grouptype)) ?? g.grouptype;
    if (enable) parms[enable.name] = true;
    this.comp.ids.clear();
    this.act(() => appendToObject(this.app, 'groupcreate', parms));
  }

  private updateHighlight(): void {
    disposeTree(this.hilite);
    const d = this.curDrawn();
    if (d && this.comp.ids.size && this.selMode !== 'objects') {
      const g = new THREE.Group();
      g.matrixAutoUpdate = false;
      g.matrix.copy(d.group.matrix);
      for (const o of buildHighlight(d.pick, d.geo.prims, this.selMode, this.comp.ids, this.opts.pointSize)) g.add(o);
      this.hilite.add(g);
    }
    if (this.app.cwd.context !== 'obj') return;
    for (const x of this.drawn) {
      if (!x.pick.wire || !this.app.selection.includes(x.obj)) continue;
      const l = new THREE.LineSegments(x.pick.wire.geometry, new THREE.LineBasicMaterial({ color: SEL_COLOR, transparent: true, opacity: 0.75, depthFunc: THREE.LessEqualDepth }));
      Object.assign(l, { matrixAutoUpdate: false, renderOrder: 5 });
      l.userData.shared = true; // geometry belongs to the drawn object
      l.matrix.copy(x.group.matrix);
      this.hilite.add(l);
    }
  }

  private onSelection(): void {
    const n = this.app.current;
    if (n !== this.lastCurrent && n?.type === 'sop/xform' && this.tool === 'select') this.tool = 'handle';
    this.lastCurrent = n;
    this.rebuildGuides();
    this.updateHighlight();
    this.updateGizmo();
    this.syncUI();
    this.requestRender();
  }

  // ------------------------------------------------------------------------------------ scene building

  /** Object the user is working inside (when the current network is a SOP network). */
  private currentObject(): Node | null {
    let n: Node | null = this.app.cwd.context === 'sop' ? this.app.cwd.owner : null;
    while (n && n.context !== 'obj') n = n.parent?.owner ?? null;
    return n;
  }

  private curDrawn(): Drawn | undefined {
    const cur = this.currentObject();
    return cur ? this.drawn.find((d) => d.obj === cur && !d.ghost) : undefined;
  }

  rebuild(): void {
    const sc = this.app.scene, frame = sc.frame;
    disposeTree(this.content);
    this.sceneLights.clear();
    this.drawn = [];
    const cur = this.currentObject();
    if (this.comp.obj !== cur) (this.comp.obj = cur), this.comp.ids.clear();
    let pts = 0, prims = 0;
    const t0 = performance.now();
    // inside a LOP network, or a SOP/MAT network nested in a LOP node, the viewport shows the stage only
    let lopOwner: Node | null = this.app.cwd.owner;
    while (lopOwner && lopOwner.context !== 'lop') lopOwner = lopOwner.parent?.owner ?? null;
    const stage = this.app.cwd.context === 'lop' || !!lopOwner;
    for (const hook of viewportHooks.world) for (const o of hook({ scene: sc, frame, cwd: this.app.cwd })) this.content.add(o);
    for (const obj of stage ? [] : sc.objects()) {
      const world = sc.worldTransform(obj, frame);
      if (this.opts.sceneLights && obj.def.type === 'hlight') this.addSceneLight(obj, world);
      if (obj.net?.context !== 'sop') continue;
      const visible = obj.flags.display && (sc.parm(obj, 'tdisplay') ?? true);
      if (!visible && obj !== cur) continue;
      const ghost = !!cur && obj !== cur && this.opts.ghost;
      const geo = sc.objectGeometry(obj, frame);
      if (!geo) continue;
      if (!ghost) (pts += geo.numPoints), (prims += geo.prims.length);
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      group.matrix.copy(world);
      const ctx: DrawContext = { scene: sc, obj, frame, ghost };
      let mat: THREE.Material | null = null;
      for (const hook of viewportHooks.material) mat ??= hook(obj, geo, ctx);
      const { objs, pick } = buildObjects(geo, this.opts, ghost, mat);
      for (const o of objs) group.add(o);
      for (const hook of viewportHooks.geometry) for (const o of hook(geo, ctx)) group.add(o);
      // templated SOPs inside the current object draw as wireframe
      if (obj === cur && obj.net)
        for (const n of obj.net.list())
          if (n.flags.template && !n.flags.display) for (const o of buildObjects(sc.cook(n, frame), { ...this.opts, shading: 'wire', points: false, normals: false }, true, null).objs) group.add(o);
      this.content.add(group);
      this.drawn.push({ obj, geo, group, pick, ghost });
    }
    this.stats = { pts, prims, ms: performance.now() - t0 };
    const lit = this.opts.sceneLights && this.sceneLights.children.length > 0;
    this.hemi.intensity = lit ? 0.25 : 1.2;
    this.head.intensity = lit ? 0 : 1.6;
    // drop selected components that no longer exist
    const d = this.curDrawn();
    if (d && this.selMode !== 'objects') {
      const n = this.selMode === 'prims' ? d.geo.prims.length : d.geo.numPoints;
      for (const id of this.comp.ids) if ((this.selMode === 'edges' ? id % EDGE_KEY : id) >= n) this.comp.ids.delete(id);
    }
    for (const v of this.views) this.applyLookThrough(v);
    this.rebuildGuides();
    this.updateHighlight();
    this.updateGizmo();
    this.updateInfo();
    this.syncUI();
    this.requestRender();
  }

  private updateInfo(): void {
    const cur = this.currentObject(), { pts, prims, ms } = this.stats;
    const errs = [...(cur?.net?.list() ?? [])].filter((n) => n.error).length, n = this.comp.ids.size;
    const unit = this.selMode === 'prims' ? 'primitive' : this.selMode === 'edges' ? 'edge' : 'point';
    this.info.textContent = `${cur ? cur.path() : this.app.cwd.path()} · ${pts.toLocaleString()} points · ${prims.toLocaleString()} prims · ${ms.toFixed(1)} ms` +
      (errs ? ` · ${errs} error(s)` : '') + (n && cur && this.selMode !== 'objects' ? ` · ${n.toLocaleString()} ${unit}${n > 1 ? 's' : ''} selected` : '');
  }

  private rebuildGuides(): void {
    disposeTree(this.guides);
    if (!this.opts.showGuides) return;
    const sc = this.app.scene;
    for (const obj of sc.objects()) if (obj.net?.context !== 'sop') this.addGuide(obj, sc.worldTransform(obj));
  }

  private addGuide(obj: Node, world: THREE.Matrix4): void {
    const sc = this.app.scene;
    const g = new THREE.Group();
    g.matrixAutoUpdate = false;
    g.matrix.copy(world);
    g.userData.node = obj;
    const color = this.app.selection.includes(obj) ? 0xffcc33 : 0xdddddd;
    const line = (pts: number[][]) => {
      const geo = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
      return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color }));
    };
    const t = obj.def.type;
    if (t === 'cam') {
      const asp = sc.parm(obj, 'resx') / Math.max(1, sc.parm(obj, 'resy')), f = 0.6, w = 0.4 * asp, hh = 0.4;
      const c = [[0, 0, 0], [-w, -hh, -f], [w, -hh, -f], [w, hh, -f], [-w, hh, -f]];
      g.add(line([c[0], c[1], c[0], c[2], c[0], c[3], c[0], c[4], c[1], c[2], c[2], c[3], c[3], c[4], c[4], c[1], [-w * 0.4, hh, -f], [0, hh * 1.5, -f], [0, hh * 1.5, -f], [w * 0.4, hh, -f]]));
    } else if (t === 'hlight' || t === 'envlight') {
      const r = 0.25, pts: number[][] = [];
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2, b = ((i + 1) / 16) * Math.PI * 2;
        pts.push([Math.cos(a) * r, Math.sin(a) * r, 0], [Math.cos(b) * r, Math.sin(b) * r, 0]);
      }
      pts.push([0, 0, 0], [0, 0, -1]);
      g.add(line(pts));
    } else {
      const s = 0.3;
      g.add(line([[-s, 0, 0], [s, 0, 0], [0, -s, 0], [0, s, 0], [0, 0, -s], [0, 0, s]]));
    }
    this.guides.add(g);
  }

  private addSceneLight(obj: Node, world: THREE.Matrix4): void {
    const sc = this.app.scene;
    const c = sc.parm(obj, 'light_color'), I = sc.parm(obj, 'light_intensity') * 2 ** sc.parm(obj, 'light_exposure');
    const color = new THREE.Color(c[0], c[1], c[2]);
    const type = sc.parm(obj, 'light_type');
    const pos = new THREE.Vector3().setFromMatrixPosition(world);
    const dir = new THREE.Vector3(0, 0, -1).transformDirection(world);
    let l: THREE.Light;
    if (type === 'distant' || type === 'sun') {
      const d = new THREE.DirectionalLight(color, I);
      d.position.copy(dir.clone().multiplyScalar(-10));
      l = d;
    } else if (type === 'spot') {
      const s = new THREE.SpotLight(color, I * 10, 0, (sc.parm(obj, 'coneangle') * Math.PI) / 360, 0.3, 2);
      s.position.copy(pos);
      s.target.position.copy(pos.clone().add(dir));
      this.sceneLights.add(s.target);
      l = s;
    } else {
      const p = new THREE.PointLight(color, I * 10, 0, 2);
      p.position.copy(pos);
      l = p;
    }
    this.sceneLights.add(l);
  }

  // ------------------------------------------------------------------------------------ handles

  /** Shows a transform handle for the current Transform SOP or object (Move/Rotate/Scale/Handle tools). */
  private updateGizmo(): void {
    const n = this.app.current, t = this.tool;
    const ok = !!n && t !== 'select' && t !== 'view' && (n.type === 'sop/xform' || (n.context === 'obj' && !!n.parmDef('t') && !!n.parmDef('r')));
    if (!ok || !n) {
      this.gizmo.detach();
      this.gizmoNode = null;
      return;
    }
    this.gizmoNode = n;
    if (this.gizmo.dragging) return;
    const sc = this.app.scene, has = (p: string) => !!n.parmDef(p);
    const tt: number[] = sc.parm(n, 't'), r: number[] = sc.parm(n, 'r'), s: number[] = has('s') ? sc.parm(n, 's') : [1, 1, 1];
    const us: number = has('scale') ? sc.parm(n, 'scale') : 1, pv: number[] = has('p') ? sc.parm(n, 'p') : [0, 0, 0];
    // the handle sits at the pivot, in the space of the node's parent
    const parent = n.context === 'obj' ? sc.worldTransform(n).multiply(sc.localTransform(n).invert()) : this.objectWorld(n);
    parent.clone().multiply(composeSRT(tt.map((v, i) => v + pv[i]), r, s.map((v) => v * us))).decompose(this.proxy.position, this.proxy.quaternion, this.proxy.scale);
    this.proxy.userData = { parent, pv, us };
    if (this.gizmo.object !== this.proxy) this.gizmo.attach(this.proxy);
  }

  private objectWorld(n: Node): THREE.Matrix4 {
    let o: Node | null = n;
    while (o && o.context !== 'obj') o = o.parent?.owner ?? null;
    return o ? this.app.scene.worldTransform(o) : new THREE.Matrix4();
  }

  private applyGizmo(): void {
    const n = this.gizmoNode;
    if (!n) return;
    const { parent, pv, us } = this.proxy.userData as { parent: THREE.Matrix4; pv: number[]; us: number };
    this.proxy.updateMatrix();
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    parent.clone().invert().multiply(this.proxy.matrix).decompose(p, q, s);
    const r3 = (v: number) => Math.round(v * 1000) / 1000, sc = this.app.scene, mode = this.gizmo.mode;
    // only write the channel being dragged so the others don't drift through rounding
    if (mode === 'translate') sc.setParm(n, 't', p.toArray().map((v, i) => r3(v - pv[i])));
    if (mode === 'rotate') {
      const e = new THREE.Euler().setFromQuaternion(q, 'ZYX');
      sc.setParm(n, 'r', [e.x, e.y, e.z].map((v) => r3((v * 180) / Math.PI)));
    }
    if (mode === 'scale' && n.parmDef('s')) sc.setParm(n, 's', s.toArray().map((v) => r3(v / (us || 1))));
    this.app.changed(false);
  }

  // ------------------------------------------------------------------------------------ dialogs, flipbook

  private async displayOptions(): Promise<void> {
    const o = this.opts, onOff = (b: boolean) => (b ? 'On' : 'Off'), sel = ['On', 'Off'];
    const r = await formDialog('Display Options', [
      { name: 'bg', label: 'Background', type: 'select', options: Object.keys(BACKGROUNDS), value: o.bg },
      { name: 'grid', label: 'Grid', type: 'select', options: sel, value: onOff(o.grid) },
      { name: 'gridSize', label: 'Grid Size', type: 'number', value: String(o.gridSize) },
      { name: 'gridSpacing', label: 'Grid Spacing', type: 'number', value: String(o.gridSpacing) },
      { name: 'pointSize', label: 'Point Size (px)', type: 'number', value: String(o.pointSize) },
      { name: 'wireOpacity', label: 'Wire Opacity', type: 'number', value: String(o.wireOpacity) },
      { name: 'ghostOpacity', label: 'Ghost Opacity', type: 'number', value: String(o.ghostOpacity) },
      { name: 'showGuides', label: 'Show Guides', type: 'select', options: sel, value: onOff(o.showGuides) },
      { name: 'backface', label: 'Tint Back Faces', type: 'select', options: sel, value: onOff(o.backface) },
    ]);
    if (!r) return;
    const num = (s: string, lo: number, hi: number, def: number) => {
      const v = parseFloat(s);
      return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def;
    };
    Object.assign(o, {
      bg: r.bg in BACKGROUNDS ? r.bg : o.bg, grid: r.grid === 'On', showGuides: r.showGuides === 'On', backface: r.backface === 'On',
      gridSize: num(r.gridSize, 1, 10000, o.gridSize), gridSpacing: num(r.gridSpacing, 0.01, 1000, o.gridSpacing), pointSize: num(r.pointSize, 1, 30, o.pointSize),
      wireOpacity: num(r.wireOpacity, 0, 1, o.wireOpacity), ghostOpacity: num(r.ghostOpacity, 0, 1, o.ghostOpacity),
    });
    this.rebuild();
  }

  private flipbookMenu(e: MouseEvent): void {
    const [a, b] = this.app.scene.range;
    showMenu([
      { label: `Flipbook Frame Range (${a}–${b})`, action: () => void this.flipbook(a, b) },
      { label: 'Flipbook Sub-range…', action: () => void this.flipbookDialog() },
    ], e.clientX, e.clientY);
  }

  private async flipbookDialog(): Promise<void> {
    const sc = this.app.scene, [a, b] = sc.range;
    const r = await formDialog('Flipbook', [
      { name: 'start', label: 'Start Frame', type: 'number', value: String(a) },
      { name: 'end', label: 'End Frame', type: 'number', value: String(b) },
      { name: 'fps', label: 'Frames per Second', type: 'number', value: String(sc.fps) },
    ], 'Render');
    if (!r) return;
    const s = Math.max(a, Math.round(+r.start || a)), en = Math.min(b, Math.round(+r.end || b));
    if (en < s) return this.app.status('Flipbook: the end frame is before the start frame', 'warn');
    await this.flipbook(s, en, Math.min(120, Math.max(1, +r.fps || sc.fps)));
  }

  /** Renders frames start..end of the main view to a WebM download. */
  async flipbook(start: number, end: number, fps = this.app.scene.fps): Promise<void> {
    if (this.busy) return;
    const busy = { cancel: false }, quad = this.quad;
    this.busy = busy;
    if (quad) this.setQuad(false);
    const prog = h('button', { className: 'vp-progress', onclick: () => (busy.cancel = true) });
    this.vp.append(prog);
    this.syncUI();
    try {
      const draw = () => {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        this.render();
      };
      const blob = await recordFlipbook(this.app, this.renderer.domElement, draw, start, end, fps, (i, n) => {
        prog.textContent = `Flipbook ${i + 1} / ${n} · click or Esc to cancel`;
        return !busy.cancel;
      });
      if (blob) {
        download(`flipbook_${start}-${end}.webm`, blob);
        this.app.status(`Flipbook saved (${end - start + 1} frames)`);
      } else this.app.status('Flipbook cancelled', 'warn');
    } catch (err) {
      this.app.status(`Flipbook failed: ${(err as Error).message}`, 'error');
    } finally {
      prog.remove();
      this.busy = null;
      if (quad) this.setQuad(true);
      this.syncUI();
    }
  }
}

registerPane({
  id: 'sceneview', label: 'Scene View',
  create(host, app) {
    const v = new SceneView(host, app);
    return { dispose: () => v.dispose(), onKey: (e) => v.onKey(e), onShow: () => v.resize() };
  },
});
