/// <reference types="vite/client" />
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { prefs, type App } from '../../app.ts';
import type { Geometry } from '../../core/geometry.ts';
import { composeSRT, defKey, registry, type Node, type ParmValue } from '../../core/scene.ts';
import { formDialog } from '../dialog.ts';
import { download, drag, h, isTyping, pickFile } from '../dom.ts';
import { showMenu, type MenuItem } from '../menu.ts';
import { registerPane } from '../panes.ts';
import { appendToObject } from '../shelf_registry.ts';
import { edgePattern } from '../../geo2/topo.ts';
import { viewportHooks, type DrawContext } from '../viewport_hooks.ts';
import { BuildCache, buildObjects, disposeTree, EDGE_KEY, lineMaterial, type DisplayOpts, type PickData, type Shading } from '../viewport/build.ts';
import { recordFlipbook } from '../viewport/flipbook.ts';
import { handleSpec, uniformFactor, type HandleSpec } from '../viewport/handles.ts';
import { AOView, BACKGROUNDS, gradientTexture, imageFileURL, imageOf, makeGrid, type Plane } from '../viewport/look.ts';
import { drawLabels, drawLegend, drawTag, drawTriad, type Rect } from '../viewport/overlay.ts';
import { showRadial, type RadialItem } from '../viewport/radial.ts';
import { buildHighlight, compactPattern, nearestPoint, pickComponents, project, selectionBounds, selectionPoints, type CompMode, type PickRegion } from '../viewport/select.ts';
import { attribNames, attribScalar, findAttrib, formatValue, RAMPS } from '../viewport/vis.ts';
import './sceneview.css';

type Kind = 'persp' | 'top' | 'front' | 'right';
type Tool = 'select' | 'move' | 'rotate' | 'scale' | 'handle' | 'view' | 'measure';
type SelMode = 'objects' | CompMode;
type Snap = 'off' | 'grid' | 'points';
type Opts = DisplayOpts & {
  grid: boolean; gridSize: number; gridSpacing: number; ghost: boolean; showGuides: boolean; sceneLights: boolean; ptNums: boolean; primNums: boolean; bg: string;
  ao: boolean; snap: Snap; marker: string;
};
type Drawn = { obj: Node; geo: Geometry; group: THREE.Group; pick: PickData; ghost: boolean };
/** A saved view (scene.extras.viewport.bookmarks). */
type Bookmark = { kind: Kind; pos: number[]; target: number[]; up: number[]; zoom: number };
/** Scene View data saved with the scene: reference images (data URLs) per view and view bookmarks. */
type Extras = { images?: Partial<Record<Kind, string>>; bookmarks?: Record<string, Bookmark> };
type SnapSource = { P: Float32Array; m: THREE.Matrix4 };

const KINDS: Kind[] = ['persp', 'top', 'front', 'right'];
const PLANE: Record<Kind, Plane> = { persp: 'xz', top: 'xz', front: 'xy', right: 'yz' };
const SHADINGS: Shading[] = ['smoothwire', 'smooth', 'wire', 'flat', 'flatwire', 'hidden', 'matcap'];
const SHADING_LABEL: Record<Shading, string> = {
  smoothwire: 'Smooth Wire Shaded', smooth: 'Smooth Shaded', wire: 'Wireframe', flat: 'Flat Shaded', flatwire: 'Flat Wire Shaded', hidden: 'Hidden Line', matcap: 'Matcap',
};
const SNAP_LABEL: Record<Snap, string> = { off: 'Snap Off', grid: 'Grid Snap', points: 'Point Snap' };
const COMPS = ['value / length', 'x', 'y', 'z', 'w'];
const LABEL_BUDGET = 3000;
const SEL_COLOR = 0xffd23a;
const BOOKMARKS = 6;

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${body}</svg>`;
const ICON: Record<string, string> = {
  select: svg('<path d="M6 3l12 10-5.5.8 3 6.2-2.3 1-3-6.3L6 18z" fill="currentColor" fill-opacity=".25"/>'),
  move: svg('<path d="M12 3v18M3 12h18M12 3L9.5 5.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5"/>'),
  rotate: svg('<path d="M19.5 12A7.5 7.5 0 1 1 17 6.4"/><path d="M17.5 2.5v4.2h-4.2"/>'),
  scale: svg('<rect x="3.5" y="10.5" width="10" height="10"/><path d="M11 13l9-9M14 4h6v6"/>'),
  handle: svg('<circle cx="12" cy="12" r="3"/><path d="M12 3v5M12 16v5M3 12h5M16 12h5"/><circle cx="12" cy="12" r="8.5" stroke-dasharray="2 3"/>'),
  view: svg('<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  measure: svg('<path d="M3 16L16 3l5 5L8 21z"/><path d="M7 12l2 2M10 9l2 2M13 6l2 2"/>'),
  objects: svg('<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>'),
  points: svg('<circle cx="6" cy="17" r="1.8" fill="currentColor"/><circle cx="12" cy="7" r="1.8" fill="currentColor"/><circle cx="18" cy="15" r="1.8" fill="currentColor"/>'),
  edges: svg('<path d="M5 18L12 6l7 12z" stroke-width="2.2"/>'),
  prims: svg('<path d="M5 18L12 6l7 12z" fill="currentColor" fill-opacity=".5"/>'),
  smoothwire: svg('<circle cx="12" cy="12" r="8" fill="currentColor" fill-opacity=".35"/><ellipse cx="12" cy="12" rx="8" ry="3"/><path d="M12 4v16"/>'),
  smooth: svg('<circle cx="12" cy="12" r="8" fill="currentColor" fill-opacity=".6"/>'),
  wire: svg('<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="8" ry="3"/><ellipse cx="12" cy="12" rx="3" ry="8"/>'),
  flat: svg('<path d="M12 4l7 4v8l-7 4-7-4V8z" fill="currentColor" fill-opacity=".4"/><path d="M12 4v8l7 4M12 12l-7 4"/>'),
  flatwire: svg('<path d="M12 4l7 4v8l-7 4-7-4V8z" fill="currentColor" fill-opacity=".4"/><path d="M5 8l7 4 7-4M12 12v8"/>'),
  hidden: svg('<path d="M12 4l7 4v8l-7 4-7-4V8z"/><path d="M5 8l7 4 7-4M12 12v8"/>'),
  matcap: svg('<circle cx="12" cy="12" r="8" fill="currentColor" fill-opacity=".25"/><circle cx="9.5" cy="9.5" r="2.6" fill="currentColor" fill-opacity=".85" stroke="none"/>'),
  xray: svg('<rect x="4" y="7" width="11" height="11" fill="currentColor" fill-opacity=".15"/><rect x="9" y="3.5" width="11" height="11" stroke-dasharray="2 1.6"/>'),
  ptnum: svg('<circle cx="5.5" cy="18" r="1.8" fill="currentColor"/><text x="8.5" y="14" font-size="10" font-family="sans-serif" fill="currentColor" stroke="none">12</text>'),
  primnum: svg('<path d="M2.5 20l5.5-9 5.5 9z" fill="currentColor" fill-opacity=".45"/><text x="13" y="11" font-size="10" font-family="sans-serif" fill="currentColor" stroke="none">7</text>'),
  normals: svg('<path d="M3 19h18M8 19V8M8 8l-2.5 2.5M8 8l2.5 2.5M16 19V8M16 8l-2.5 2.5M16 8l2.5 2.5"/>'),
  vis: svg('<rect x="3" y="16" width="18" height="4" rx="1" fill="currentColor" fill-opacity=".35"/><path d="M5 12l4-5 3 3 6-6"/>'),
  grid: svg('<path d="M2 18l5-10h10l5 10z"/><path d="M9.7 8L8.3 18M14.3 8l1.4 10M4.5 13h15"/>'),
  ghost: svg('<rect x="3" y="8" width="10" height="10" stroke-dasharray="2 2"/><rect x="10" y="5" width="10" height="10" fill="currentColor" fill-opacity=".3"/>'),
  guides: svg('<rect x="3" y="7" width="12" height="10" rx="1"/><path d="M15 10l6-3v10l-6-3z"/>'),
  lights: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>'),
  shadows: svg('<circle cx="10" cy="9" r="5" fill="currentColor" fill-opacity=".35"/><ellipse cx="14" cy="19" rx="7" ry="2" fill="currentColor" fill-opacity=".6" stroke="none"/>'),
  ao: svg('<path d="M3 20h18M5 20V8h14v12"/><path d="M5 8l4 4h6l4-4M9 12v8M15 12v8" stroke-opacity=".55"/>'),
  backface: svg('<path d="M4 6l8-3v15l-8 3z" fill="currentColor" fill-opacity=".3"/><path d="M12 3l8 3v15l-8-3" stroke-dasharray="2 2"/>'),
  snap: svg('<path d="M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4z"/><path d="M6 7.5h4M14 7.5h4"/>'),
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
  /** Background (gradient, plus the reference image) and its cache key. */
  bgTex: THREE.Texture | null = null;
  bgKey = '';
  ao: AOView | null = null;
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
    xray: false, shadows: false, ao: false, snap: 'off', colorVis: null, vecAttr: '', vecScale: 1, marker: '',
  };
  /** Built buffers, reused between rebuilds while a geometry (uid) is unchanged. */
  readonly cache = new BuildCache();
  private proxy = new THREE.Object3D();
  private content = new THREE.Group();
  private guides = new THREE.Group();
  private hilite = new THREE.Group();
  private sceneLights = new THREE.Group();
  private measureGroup = new THREE.Group();
  private measurePts: THREE.Vector3[] = [];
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
  private gridKey = '';
  /** Bounds of the drawn content (AO radius, shadow cameras). */
  private bounds = new THREE.Sphere(new THREE.Vector3(), 5);
  private mouse = { x: -1, y: -1 };
  private radial: { release: () => void; close: () => void } | null = null;
  /** Points to snap the handle to, captured when a point-snapping drag starts. */
  private snapPts: SnapSource[] | null = null;
  /** A locked parm was warned about during the current handle drag. */
  private lockWarned = false;
  private legend: { key: string; lo: number; hi: number } | null = null;

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.lastCurrent = app.current;
    this.applyPrefs();
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(devicePixelRatio);
    this.views = KINDS.map((k) => new View(k));
    this.active = this.views[0];
    viewportHooks.camera = this.views[0].persp;
    viewportHooks.app = this.app;
    this.overlay = h('canvas', { className: 'vp-overlay' });
    this.viewsEl = h('div', { className: 'vp-views' }, ...this.views.map((v) => v.el));
    this.info = h('div', { className: 'vp-info' });
    this.marquee = h('div', { className: 'vp-marquee', hidden: true });
    this.vp = h('div', { className: 'vp' }, this.renderer.domElement, this.overlay, this.viewsEl, this.info, this.marquee);
    Object.assign(this.vp, { nfView: this }); // scripts and screenshot tests reach the view as document.querySelector('.vp').nfView
    host.append(this.toolsBar(), h('div', { className: 'vp-main' }, this.header(), this.vp), this.toolbar());

    this.gizmo = new TransformControls(this.active.persp, this.active.el);
    this.gizmo.addEventListener('dragging-changed', (e) => {
      for (const v of this.views) v.controls.enabled = !e.value && !v.lookThrough;
      this.lockWarned = false;
      // point snapping targets: everything drawn when the drag starts, except the object being moved
      this.snapPts = e.value && this.opts.snap === 'points' ? this.drawn.filter((d) => d.obj !== this.gizmoNode).map((d) => ({ P: d.pick.P, m: d.group.matrix.clone() })) : null;
      if (!e.value) this.app.changed();
    });
    this.gizmo.addEventListener('objectChange', () => {
      this.snapProxy();
      this.applyGizmo();
    });
    this.gizmo.addEventListener('change', () => this.requestRender());
    for (const v of this.views) {
      v.controls.addEventListener('change', () => this.requestRender());
      v.label.addEventListener('click', (e) => showMenu(this.cameraMenu(v), e.clientX, e.clientY));
      v.el.addEventListener('pointerenter', () => this.setActive(v));
      this.setKind(v, v.kind);
    }
    this.setQuad(false);
    this.scene.add(this.hemi, this.head, this.head.target, this.content, this.guides, this.hilite, this.sceneLights, this.measureGroup, this.proxy, this.gizmo.getHelper());
    this.vp.addEventListener('pointerdown', (e) => this.onPointerDown(e), true);
    this.vp.addEventListener('pointermove', (e) => ((this.mouse.x = e.clientX), (this.mouse.y = e.clientY)));
    this.vp.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    this.ro = new ResizeObserver(() => this.requestRender());
    this.ro.observe(this.vp);
    const keyup = (e: KeyboardEvent) => this.onKeyUp(e);
    window.addEventListener('keyup', keyup);
    this.off.push(() => window.removeEventListener('keyup', keyup));
    for (const evt of ['changed', 'frame', 'loaded', 'cwd'] as const) this.off.push(app.on(evt, () => this.rebuild()));
    this.off.push(app.on('selection', () => this.onSelection()));
    this.off.push(prefs.onChange((k, v) => {
      if (k === 'viewport.shading' && SHADINGS.includes(v as Shading)) this.opts.shading = v as Shading;
      else if (k === 'viewport.pointSize') this.opts.pointSize = Number(v) || this.opts.pointSize;
      else if (k === 'viewport.background' && String(v) in BACKGROUNDS) this.opts.bg = String(v);
      else return;
      this.rebuild();
    }));
    this.rebuild();
  }

  dispose(): void {
    if (this.busy) this.busy.cancel = true;
    this.radial?.close();
    if (viewportHooks.camera === this.views[0].persp) viewportHooks.camera = null;
    this.off.forEach((f) => f());
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    for (const v of this.views) v.controls.dispose(), v.ao?.dispose(), v.bgTex?.dispose();
    this.gizmo.detach();
    this.gizmo.dispose();
    for (const g of [this.content, this.guides, this.hilite, this.measureGroup]) disposeTree(g);
    this.cache.clear();
    for (const g of this.grids.values()) g.geometry.dispose(), (g.material as THREE.Material).dispose();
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

  /** Viewport preferences (Edit > Preferences): default shading, point size and background. */
  private applyPrefs(): void {
    const s = prefs.get('viewport.shading') as Shading, bg = prefs.get('viewport.background');
    if (SHADINGS.includes(s)) this.opts.shading = s;
    if (bg in BACKGROUNDS) this.opts.bg = bg;
    this.opts.pointSize = prefs.get('viewport.pointSize') || this.opts.pointSize;
  }

  // ------------------------------------------------------------------------------------ rendering

  /** Renders every visible view into its rectangle of the shared canvas, then the 2D overlay. */
  render(): void {
    const W = this.vp.clientWidth, H = this.vp.clientHeight;
    if (!W || !H) return;
    const r = this.renderer, size = r.getSize(new THREE.Vector2());
    if (size.x !== W || size.y !== H) r.setSize(W, H);
    this.updateGrids();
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
      this.scene.background = this.backdrop(v, Math.round(rc.w), Math.round(rc.h));
      if (this.opts.ao) (v.ao ??= new AOView(r, this.scene, cam)).render(cam, rc.w, rc.h, Math.max(0.02, this.bounds.radius * 0.04));
      else r.render(this.scene, cam);
    }
    r.setScissorTest(false);
    this.gizmo.camera = this.active.camera;
    this.drawOverlay(rects, W, H);
  }

  private updateGrids(): void {
    const o = this.opts, key = `${o.gridSize}/${o.gridSpacing}/${o.bg === 'Gradient light'}`;
    if (this.gridKey === key) return;
    for (const g of this.grids.values()) this.scene.remove(g), g.geometry.dispose(), (g.material as THREE.Material).dispose();
    for (const p of ['xz', 'xy', 'yz'] as const) {
      const g = makeGrid(p, o.gridSize, o.gridSpacing, o.bg === 'Gradient light');
      this.grids.set(p, g);
      this.scene.add(g);
    }
    this.gridKey = key;
  }

  /**
   * Background of one view: the gradient, with the view's reference image fitted on top when it has one.
   * shortcut: the image is fixed to the screen; ortho views don't pan/zoom it with the grid (place it in world space for blueprints).
   */
  private backdrop(v: View, w: number, h: number): THREE.Texture {
    const url = this.extras().images?.[v.kind], colors = BACKGROUNDS[this.opts.bg] ?? BACKGROUNDS['Gradient dark'];
    const img = url ? imageOf(url, () => this.requestRender()) : undefined, ok = !!img?.complete && !!img.naturalWidth;
    const key = ok ? `${this.opts.bg}|${url!.length}:${url!.slice(-24)}|${w}x${h}` : this.opts.bg;
    if (v.bgKey !== key || !v.bgTex) {
      v.bgTex?.dispose();
      v.bgTex = ok ? gradientTexture(colors, img, w, h) : gradientTexture(colors);
      v.bgKey = key;
    }
    return v.bgTex;
  }

  private drawOverlay(rects: [View, Rect][], W: number, H: number): void {
    const c = this.overlay, dpr = devicePixelRatio, o = this.opts;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
      Object.assign(c.style, { width: W + 'px', height: H + 'px' });
    }
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const cur = this.currentObject(), cv = o.colorVis;
    for (const [v, rc] of rects) {
      drawTriad(g, v.camera, rc.x + 30, rc.y + rc.h - 30);
      if (cv && this.legend) drawLegend(g, rc, RAMPS[cv.ramp] ?? RAMPS['Infra-red'], this.legend.lo, this.legend.hi, cv.attr + (cv.comp >= 0 ? '.' + 'xyzw'[cv.comp] : ''));
      this.drawMeasure(g, v, rc);
      if (!o.ptNums && !o.primNums && !o.marker) continue;
      g.save();
      g.beginPath();
      g.rect(rc.x, rc.y, rc.w, rc.h);
      g.clip();
      let budget = LABEL_BUDGET;
      for (const d of this.drawn) {
        if (d.ghost || (cur && d.obj !== cur) || budget <= 0) continue;
        if (o.ptNums || o.primNums) budget -= drawLabels(g, d.pick, d.group.matrix, v.camera, rc, o.ptNums, o.primNums, budget);
        // shortcut: text markers for point and prim attributes only (vertex attributes have no marker position yet)
        const f = o.marker ? findAttrib(d.geo, o.marker, () => true) : null;
        if (f && f.cls !== 'vertex' && budget > 0) budget -= drawLabels(g, d.pick, d.group.matrix, v.camera, rc, f.cls === 'point', f.cls === 'prim', budget, (i) => formatValue(f.a, i), '#c6f59a');
      }
      g.restore();
    }
  }

  private drawMeasure(g: CanvasRenderingContext2D, v: View, rc: Rect): void {
    const [a, b] = this.measurePts;
    if (!a || !b) return;
    const m = a.clone().add(b).multiplyScalar(0.5).project(v.camera);
    if (m.z > 1) return;
    const d = [b.x - a.x, b.y - a.y, b.z - a.z].map((x) => +x.toFixed(3));
    drawTag(g, `${+a.distanceTo(b).toPrecision(5)}   Δ ${d.join(', ')}`, rc.x + ((m.x + 1) / 2) * rc.w, rc.y + ((1 - m.y) / 2) * rc.h - 14);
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
      h('div', { className: 'tb-sep' }), tool('handle', 'Handle (Enter): parameter handles of the selected node'), tool('view', 'View (Esc)'),
      h('div', { className: 'tb-sep' }), tool('measure', 'Measure: click two points'));
  }

  /** Top bar: selection modes (inside SOP networks), snapping, quad view, flipbook and display options. */
  private header(): HTMLElement {
    const modes = h('div', { className: 'vp-selmodes', role: 'group', 'aria-label': 'Selection mode' });
    const names = { objects: 'Objects', points: 'Points', edges: 'Edges', prims: 'Primitives' };
    (['objects', 'points', 'edges', 'prims'] as const).forEach((m, i) =>
      modes.append(this.button(ICON[m], `Select ${names[m]} (${i + 1})`, () => this.selMode === m, () => this.setSelMode(m), names[m])));
    this.syncs.push(() => (modes.hidden = !this.currentObject()));
    const snap = this.button(ICON.snap, 'Handle snapping (X): off, grid or points', () => this.opts.snap !== 'off', (e) => showMenu(this.snapMenu(), e.clientX, e.clientY), SNAP_LABEL.off);
    this.syncs.push(() => (snap.querySelector('span')!.textContent = SNAP_LABEL[this.opts.snap]));
    return h('div', { className: 'vp-header' }, modes, h('div', { className: 'vp-spacer' }), snap,
      this.button(ICON.quad, 'Quad view (B)', () => this.quad, () => this.setQuad(!this.quad)),
      this.button(ICON.flipbook, 'Flipbook', () => !!this.busy, (e) => this.flipbookMenu(e), 'Flipbook'),
      this.button(ICON.options, 'Display options (D)', () => false, () => void this.displayOptions()));
  }

  /** Right toolbar: display options. */
  private toolbar(): HTMLElement {
    const o = this.opts, re = (f: () => void) => () => (f(), this.rebuild()), rr = (f: () => void) => () => (f(), this.requestRender());
    const shade = this.button(ICON[o.shading], 'Shading mode (C: display radial menu)', () => false, (e) => showMenu(this.shadingMenu(), e.clientX, e.clientY));
    this.syncs.push(() => ((shade.innerHTML = ICON[o.shading]), (shade.title = `Shading: ${SHADING_LABEL[o.shading]} (C: display radial menu)`)));
    return h('div', { className: 'vp-toolbar', role: 'toolbar', 'aria-label': 'Display options' },
      shade, this.button(ICON.xray, 'X-ray: see-through surfaces', () => !!o.xray, re(() => (o.xray = !o.xray))),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.points, 'Display points', () => o.points, re(() => (o.points = !o.points))),
      this.button(ICON.ptnum, 'Point numbers', () => o.ptNums, rr(() => (o.ptNums = !o.ptNums))),
      this.button(ICON.primnum, 'Primitive numbers', () => o.primNums, rr(() => (o.primNums = !o.primNums))),
      this.button(ICON.normals, 'Display normals', () => o.normals, re(() => (o.normals = !o.normals))),
      this.button(ICON.vis, 'Visualizers: color by attribute, vectors, text markers', () => !!(o.colorVis || o.vecAttr || o.marker), () => void this.visualizers()),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.grid, 'Grid', () => o.grid, rr(() => (o.grid = !o.grid))),
      this.button(ICON.ghost, 'Ghost other objects', () => o.ghost, re(() => (o.ghost = !o.ghost))),
      this.button(ICON.guides, 'Show lights and cameras', () => o.showGuides, re(() => (o.showGuides = !o.showGuides))),
      this.button(ICON.lights, 'Use scene lights', () => o.sceneLights, re(() => (o.sceneLights = !o.sceneLights))),
      this.button(ICON.shadows, 'Shadows from scene lights', () => !!o.shadows, re(() => this.toggleShadows())),
      this.button(ICON.ao, 'Ambient occlusion', () => o.ao, rr(() => (o.ao = !o.ao))),
      this.button(ICON.backface, 'Tint back faces', () => o.backface, re(() => (o.backface = !o.backface))),
      h('div', { className: 'tb-sep' }),
      this.button(ICON.home, 'Home all (H)', () => false, () => this.frame()),
      this.button(ICON.frame, 'Frame selected (F)', () => false, () => this.frame(true)));
  }

  private syncUI(): void {
    for (const f of this.syncs) f();
    this.vp.dataset.tool = this.tool;
    const shading = SHADING_LABEL[this.opts.shading] + (this.opts.xray ? ' · X-ray' : '');
    for (const v of this.views) v.label.replaceChildren(h('b', {}, (v.lookThrough ? v.lookThrough.name : v.kind + '1') + ' ▾'), h('span', {}, shading));
  }

  private shadingMenu(): MenuItem[] {
    const o = this.opts;
    return [
      ...SHADINGS.map((s) => ({ label: SHADING_LABEL[s], checked: o.shading === s, action: () => ((o.shading = s), this.rebuild()) })),
      '-',
      { label: 'X-ray', checked: !!o.xray, action: () => ((o.xray = !o.xray), this.rebuild()) },
    ];
  }

  private snapMenu(): MenuItem[] {
    return (['off', 'grid', 'points'] as const).map((s) => ({ label: SNAP_LABEL[s], checked: this.opts.snap === s, action: () => this.setSnap(s) }));
  }

  private setSnap(s: Snap): void {
    this.opts.snap = s;
    this.updateGizmo();
    this.syncUI();
  }

  private toggleShadows(): void {
    this.opts.shadows = !this.opts.shadows;
    if (this.opts.shadows && !this.app.scene.objects().some((n) => n.def.type === 'hlight')) this.app.status('Shadows come from light objects: add a light (Lights and Cameras shelf)', 'warn');
  }

  /** C: Houdini-style radial menu with shading modes and display toggles. */
  private displayRadial(): RadialItem[] {
    const o = this.opts, re = (f: () => void) => () => (f(), this.rebuild()), rr = (f: () => void) => () => (f(), this.syncUI(), this.requestRender());
    return [
      { label: 'Shading', sub: () => [...SHADINGS.map((s) => ({ label: SHADING_LABEL[s], checked: o.shading === s, action: re(() => (o.shading = s)) })), { label: 'X-ray', checked: !!o.xray, action: re(() => (o.xray = !o.xray)) }] },
      { label: 'Points', checked: o.points, action: re(() => (o.points = !o.points)) },
      { label: 'Point Numbers', checked: o.ptNums, action: rr(() => (o.ptNums = !o.ptNums)) },
      { label: 'Prim Numbers', checked: o.primNums, action: rr(() => (o.primNums = !o.primNums)) },
      { label: 'Normals', checked: o.normals, action: re(() => (o.normals = !o.normals)) },
      {
        label: 'Lighting', sub: () => [
          { label: 'Scene Lights', checked: o.sceneLights, action: re(() => (o.sceneLights = !o.sceneLights)) },
          { label: 'Shadows', checked: !!o.shadows, action: re(() => this.toggleShadows()) },
          { label: 'Ambient Occlusion', checked: o.ao, action: rr(() => (o.ao = !o.ao)) },
          { label: 'Tint Back Faces', checked: o.backface, action: re(() => (o.backface = !o.backface)) },
        ],
      },
      { label: 'Visualizers…', checked: !!(o.colorVis || o.vecAttr || o.marker), action: () => void this.visualizers() },
      {
        label: 'Guides', sub: () => [
          { label: 'Grid', checked: o.grid, action: rr(() => (o.grid = !o.grid)) },
          { label: 'Ghost Other Objects', checked: o.ghost, action: re(() => (o.ghost = !o.ghost)) },
          { label: 'Lights and Cameras', checked: o.showGuides, action: re(() => (o.showGuides = !o.showGuides)) },
        ],
      },
    ];
  }

  private openRadial(items: RadialItem[]): void {
    this.radial?.close();
    const b = this.vp.getBoundingClientRect(), inside = this.mouse.x >= b.left && this.mouse.x <= b.right && this.mouse.y >= b.top && this.mouse.y <= b.bottom;
    this.radial = showRadial(items, inside ? this.mouse.x : b.left + b.width / 2, inside ? this.mouse.y : b.top + b.height / 2);
  }

  private cameraMenu(v: View): MenuItem[] {
    const objs = this.app.scene.objects(), cams = objs.filter((n) => n.def.type === 'cam'), lights = objs.filter((n) => n.def.type === 'hlight');
    const look = (c: Node) => ({ label: c.path(), checked: v.lookThrough === c, action: () => ((v.lookThrough = c), this.rebuild()) });
    const marks = this.extras().bookmarks ?? {}, slots = Array.from({ length: BOOKMARKS }, (_, i) => String(i + 1));
    const mark = (s: string) => `Bookmark ${s}` + (marks[s] ? ` (${marks[s].kind})` : '');
    return [
      ...KINDS.map((k, i) => ({ label: k[0].toUpperCase() + k.slice(1), key: `Space+${i + 1}`, checked: !v.lookThrough && v.kind === k, action: () => this.setKind(v, k) })),
      '-',
      ...(cams.length ? cams.map(look) : [{ label: 'No cameras', disabled: true }]),
      { label: 'Look Through Light', submenu: lights.length ? lights.map(look) : [{ label: 'No lights', disabled: true }] },
      '-',
      { label: 'New Camera from View', action: () => this.cameraFromView(v) },
      { label: 'Save View', submenu: slots.map((s) => ({ label: mark(s), action: () => this.saveView(v, s) })) },
      { label: 'Restore View', submenu: slots.map((s) => ({ label: mark(s), disabled: !marks[s], action: () => this.restoreView(v, s) })) },
      '-',
      { label: `Background Image (${v.kind})…`, action: () => void this.pickBackground(v) },
      { label: 'Clear Background Image', disabled: !this.extras().images?.[v.kind], action: () => this.setBackground(v.kind, null) },
      '-',
      { label: 'Quad View', key: 'B', checked: this.quad, action: () => this.setQuad(!this.quad) },
      { label: 'Display Options…', key: 'D', action: () => void this.displayOptions() },
    ];
  }

  // ------------------------------------------------------------------------------------ views

  setKind(v: View, kind: Kind): void {
    if (v.lookThrough) v.persp.fov = 45;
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

  /** Puts the view's camera where a camera or light object is (cameras use their lens, spot lights their cone). */
  private applyLookThrough(v: View): void {
    const cam = v.lookThrough;
    if (!cam) return;
    const sc = this.app.scene;
    if (!sc.nodesById.has(cam.id)) return this.setKind(v, v.kind);
    sc.worldTransform(cam).decompose(v.persp.position, v.persp.quaternion, new THREE.Vector3());
    if (cam.def.type === 'cam') {
      const ap = sc.parm(cam, 'aperture'), fl = sc.parm(cam, 'focal'), asp = sc.parm(cam, 'resx') / Math.max(1, sc.parm(cam, 'resy'));
      v.persp.fov = (2 * Math.atan(ap / asp / 2 / fl) * 180) / Math.PI;
    } else v.persp.fov = sc.parm(cam, 'light_type') === 'spot' ? Math.min(170, Math.max(1, sc.parm(cam, 'coneangle'))) : 45;
    v.persp.updateProjectionMatrix();
    v.controls.object = v.persp;
    v.controls.enabled = false;
    if (v === this.active) this.gizmo.camera = v.persp;
  }

  /** Frames everything (H) or the selection (F: components, else the current / selected objects and guides) in the active view. */
  frame(selectedOnly = false): void {
    const v = this.active, box = new THREE.Box3();
    this.scene.updateMatrixWorld();
    if (selectedOnly) {
      const d = this.curDrawn();
      if (d && this.comp.ids.size && this.selMode !== 'objects') selectionBounds(d.pick, d.geo.prims, this.selMode, this.comp.ids, d.group.matrix, box);
      else {
        for (const x of this.drawn) if (x.obj === this.currentObject() || this.app.selection.includes(x.obj)) box.expandByObject(x.group);
        for (const g of this.guides.children) if (this.app.selection.includes(g.userData.node)) box.expandByObject(g);
      }
    }
    if (box.isEmpty()) box.expandByObject(this.content);
    if (box.isEmpty()) return;
    const s = box.getBoundingSphere(new THREE.Sphere()), rad = Math.max(s.radius, 1e-4);
    if (v.lookThrough) this.setKind(v, v.kind);
    const ctl = v.controls, cam = v.camera, aspect = v.persp.aspect || 1;
    if (v.kind === 'persp') {
      // fit the bounding sphere in the narrower of the two fields of view
      const fov = (v.persp.fov * Math.PI) / 180, fit = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect));
      const dir = cam.position.clone().sub(ctl.target).normalize();
      cam.position.copy(s.center).addScaledVector(dir, (rad / Math.sin(fit / 2)) * 1.05);
      v.persp.near = Math.min(0.01, rad / 100);
      v.persp.far = Math.max(5000, rad * 100);
    } else {
      cam.position.add(s.center.clone().sub(ctl.target)); // keep the ortho view axis
      v.ortho.zoom = Math.min(10, 10 * aspect) / (rad * 2.1);
      v.ortho.updateProjectionMatrix();
    }
    ctl.target.copy(s.center);
    ctl.update();
    this.requestRender();
  }

  private extras(): Extras {
    return (this.app.scene.extras.viewport ?? {}) as Extras;
  }
  /** Edits scene.extras.viewport (a fresh object, so undo snapshots stay intact) and records an undo step. */
  private editExtras(f: (x: Extras) => void): void {
    const x: Extras = { ...this.extras() };
    f(x);
    this.app.scene.extras.viewport = x;
    this.app.changed();
  }

  private saveView(v: View, slot: string): void {
    const cam = v.camera;
    this.editExtras((x) => (x.bookmarks = { ...x.bookmarks, [slot]: { kind: v.kind, pos: cam.position.toArray(), target: v.controls.target.toArray(), up: cam.up.toArray(), zoom: v.ortho.zoom } }));
    this.app.status(`Saved view bookmark ${slot}`);
  }

  private restoreView(v: View, slot: string): void {
    const b = this.extras().bookmarks?.[slot];
    if (!b) return;
    this.setKind(v, b.kind);
    v.camera.position.fromArray(b.pos);
    v.camera.up.fromArray(b.up);
    v.controls.target.fromArray(b.target);
    v.ortho.zoom = b.zoom;
    v.ortho.updateProjectionMatrix();
    v.controls.update();
    this.requestRender();
  }

  private async pickBackground(v: View): Promise<void> {
    const f = await pickFile('image/*');
    if (!f) return;
    try {
      this.setBackground(v.kind, await imageFileURL(f));
    } catch (err) {
      this.app.status(`Could not read ${f.name}: ${(err as Error).message}`, 'error');
    }
  }

  private setBackground(kind: Kind, url: string | null): void {
    this.editExtras((x) => {
      x.images = { ...x.images };
      if (url) x.images[kind] = url;
      else delete x.images[kind];
    });
  }

  // ------------------------------------------------------------------------------------ tools, keys, pointer

  setTool(t: Tool): void {
    this.tool = t;
    if (t !== 'measure' && this.measurePts.length) (this.measurePts = []), this.updateMeasure();
    if (t === 'measure') this.app.status('Measure: click two points (clicks snap to geometry points within 10 px)');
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
      case 'c':
        if (!e.repeat) this.openRadial(this.displayRadial());
        return true;
      case 'x':
        if (!e.repeat) this.openRadial((['off', 'grid', 'points'] as const).map((s) => ({ label: SNAP_LABEL[s], checked: this.opts.snap === s, action: () => this.setSnap(s) })));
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
    const k = e.key.toLowerCase();
    if ((k === 'c' || k === 'x') && this.radial) this.radial.release(); // flick-and-release picks the highlighted item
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
    if (this.tool === 'measure') return this.measureClick(v, e.clientX - b.left, e.clientY - b.top);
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
      { label: 'Visualizers…', action: () => void this.visualizers() },
      { label: 'Display Options…', key: 'D', action: () => void this.displayOptions() },
      { label: 'Flipbook…', action: () => void this.flipbookDialog() });
    showMenu(items, e.clientX, e.clientY);
  }

  // ------------------------------------------------------------------------------------ snapping and measuring

  /** World position of the point of `src` nearest to view pixel (x, y) within maxPx (null when none). */
  private nearestOf(v: View, src: SnapSource[], x: number, y: number, maxPx: number): THREE.Vector3 | null {
    const cam = v.camera, w = v.el.clientWidth, hh = v.el.clientHeight;
    let best: THREE.Vector3 | null = null;
    for (const s of src) {
      const i = nearestPoint(s.P, s.m, cam, w, hh, x, y, maxPx);
      if (i < 0) continue;
      best = new THREE.Vector3().fromArray(s.P, i * 3).applyMatrix4(s.m);
      const q = best.clone().project(cam);
      maxPx = Math.hypot(((q.x + 1) / 2) * w - x, ((1 - q.y) / 2) * hh - y);
    }
    return best;
  }

  /** Point snapping: puts the dragged handle on the nearest geometry point (as drawn when the drag started) within 12 px. */
  private snapProxy(): void {
    if (!this.snapPts || this.gizmo.mode !== 'translate') return;
    const v = this.active, s = this.proxy.position.clone().project(v.camera);
    const p = this.nearestOf(v, this.snapPts, ((s.x + 1) / 2) * v.el.clientWidth, ((1 - s.y) / 2) * v.el.clientHeight, 12);
    if (p) this.proxy.position.copy(p);
  }

  /** Measure tool: two clicks give a distance; clicks snap to points, else hit surfaces, else the construction plane. */
  private measureClick(v: View, x: number, y: number): void {
    v.camera.updateMatrixWorld();
    let p = this.nearestOf(v, this.drawn.map((d) => ({ P: d.pick.P, m: d.group.matrix })), x, y, 10);
    if (!p) {
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2((x / v.el.clientWidth) * 2 - 1, 1 - (y / v.el.clientHeight) * 2), v.camera);
      const hit = rc.intersectObjects(this.drawn.flatMap((d) => [d.pick.mesh, ...d.pick.inst.map((i) => i.mesh)].filter((m): m is THREE.Mesh => !!m)), false)[0];
      const n = { xz: [0, 1, 0], xy: [0, 0, 1], yz: [1, 0, 0] }[v.lookThrough ? 'xz' : PLANE[v.kind]];
      p = hit ? hit.point.clone() : rc.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(n[0], n[1], n[2]), 0), new THREE.Vector3());
    }
    if (!p) return;
    if (this.measurePts.length >= 2) this.measurePts = [];
    this.measurePts.push(p);
    this.updateMeasure();
    if (this.measurePts.length === 2) this.app.status(`Distance ${+this.measurePts[0].distanceTo(p).toPrecision(6)}`);
  }

  private updateMeasure(): void {
    disposeTree(this.measureGroup);
    const p = this.measurePts;
    if (p.length) {
      const mat = { color: SEL_COLOR, depthTest: false, transparent: true };
      this.measureGroup.add(new THREE.Points(new THREE.BufferGeometry().setFromPoints(p), new THREE.PointsMaterial({ ...mat, size: 8, sizeAttenuation: false })));
      if (p.length === 2) this.measureGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(p), new THREE.LineBasicMaterial(mat)));
      for (const o of this.measureGroup.children) o.renderOrder = 10;
    }
    this.requestRender();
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

  /** Objects under a click (mesh or instance raycast, else nearest point / guide within a few pixels) or inside a box. */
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
    const owner = new Map<THREE.Object3D, Node>();
    for (const d of this.drawn) for (const m of [d.pick.mesh, ...d.pick.inst.map((i) => i.mesh)]) if (m) owner.set(m, d.obj);
    const hit = ray.intersectObjects([...owner.keys()], false)[0];
    if (hit) return [owner.get(hit.object)!];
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
      if (!this.app.selection.includes(x.obj)) continue;
      for (const w of x.pick.wires) {
        const mat = lineMaterial(SEL_COLOR, 0.75, (w.geometry as THREE.InstancedBufferGeometry).isInstancedBufferGeometry ? 1 : 0);
        mat.depthFunc = THREE.LessEqualDepth;
        const l = new THREE.LineSegments(w.geometry, mat);
        Object.assign(l, { matrixAutoUpdate: false, renderOrder: 5 });
        l.userData.shared = true; // geometry belongs to the drawn object
        l.matrix.copy(x.group.matrix);
        this.hilite.add(l);
      }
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
    const sc = this.app.scene, frame = sc.frame, o = this.opts;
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
    const useLights = o.sceneLights || !!o.shadows, lightObjs: [Node, THREE.Matrix4][] = [];
    const template: DisplayOpts = { ...o, shading: 'wire', points: false, normals: false, xray: false, shadows: false, colorVis: null, vecAttr: '' };
    for (const hook of viewportHooks.world) for (const x of hook({ scene: sc, frame, cwd: this.app.cwd })) this.content.add(x);
    for (const obj of stage ? [] : sc.objects()) {
      const world = sc.worldTransform(obj, frame);
      if (useLights && obj.def.type === 'hlight') lightObjs.push([obj, world]);
      if (obj.net?.context !== 'sop') continue;
      const visible = obj.flags.display && (sc.parm(obj, 'tdisplay') ?? true);
      if (!visible && obj !== cur) continue;
      const ghost = !!cur && obj !== cur && o.ghost;
      const geo = sc.objectGeometry(obj, frame);
      if (!geo) continue;
      if (!ghost) (pts += geo.numPoints), (prims += geo.prims.length);
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      group.matrix.copy(world);
      const ctx: DrawContext = { scene: sc, obj, frame, ghost };
      let mat: THREE.Material | null = null;
      for (const hook of viewportHooks.material) mat ??= hook(obj, geo, ctx);
      const { objs, pick } = buildObjects(geo, o, ghost, mat, this.cache);
      for (const x of objs) group.add(x);
      for (const hook of viewportHooks.geometry) for (const x of hook(geo, ctx)) group.add(x);
      // templated SOPs inside the current object draw as wireframe
      if (obj === cur && obj.net)
        for (const n of obj.net.list())
          if (n.flags.template && !n.flags.display) for (const x of buildObjects(sc.cook(n, frame), template, true, null, this.cache).objs) group.add(x);
      this.content.add(group);
      this.drawn.push({ obj, geo, group, pick, ghost });
    }
    this.cache.sweep();
    const box = new THREE.Box3().setFromObject(this.content);
    this.bounds = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 5) : box.getBoundingSphere(new THREE.Sphere());
    for (const [obj, world] of lightObjs) this.addSceneLight(obj, world, !!o.shadows);
    this.renderer.shadowMap.enabled = !!o.shadows;
    this.stats = { pts, prims, ms: performance.now() - t0 };
    const lit = useLights && this.sceneLights.children.length > 0;
    this.hemi.intensity = lit ? 0.25 : 1.2;
    this.head.intensity = lit ? 0 : 1.6;
    this.updateLegend();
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

  /** Range of the colour visualizer on the first drawn geometry that has its attribute (for the legend). */
  private updateLegend(): void {
    const cv = this.opts.colorVis, d = cv ? this.drawn.find((x) => !x.ghost && findAttrib(x.geo, cv.attr)) : undefined;
    if (!cv || !d) return void (this.legend = null);
    const key = `${d.geo.uid}|${JSON.stringify(cv)}`;
    if (this.legend?.key === key) return;
    let [lo, hi] = cv.range ?? [Infinity, -Infinity];
    if (!cv.range) for (const x of attribScalar(findAttrib(d.geo, cv.attr)!.a, cv.comp)) (lo = Math.min(lo, x)), (hi = Math.max(hi, x));
    this.legend = { key, lo, hi };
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

  /** A three.js light for a light object; with shadows on, its shadow camera covers the drawn content. */
  private addSceneLight(obj: Node, world: THREE.Matrix4, shadows: boolean): void {
    const sc = this.app.scene, { center, radius } = this.bounds;
    const c = sc.parm(obj, 'light_color'), I = sc.parm(obj, 'light_intensity') * 2 ** sc.parm(obj, 'light_exposure');
    const color = new THREE.Color(c[0], c[1], c[2]);
    const type = sc.parm(obj, 'light_type');
    const pos = new THREE.Vector3().setFromMatrixPosition(world);
    const dir = new THREE.Vector3(0, 0, -1).transformDirection(world);
    let l: THREE.DirectionalLight | THREE.SpotLight | THREE.PointLight;
    if (type === 'distant' || type === 'sun') {
      const d = new THREE.DirectionalLight(color, I);
      d.position.copy(center).addScaledVector(dir, -radius * 2);
      d.target.position.copy(center);
      this.sceneLights.add(d.target);
      Object.assign(d.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, near: radius * 0.01, far: radius * 4 });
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
    if (shadows) {
      l.castShadow = true;
      l.shadow.mapSize.set(2048, 2048);
      l.shadow.bias = -0.0005;
      l.shadow.normalBias = radius * 0.002;
      if (!(l instanceof THREE.DirectionalLight)) Object.assign(l.shadow.camera, { near: radius * 0.005, far: pos.distanceTo(center) + radius * 2 });
      l.shadow.camera.updateProjectionMatrix();
    }
    this.sceneLights.add(l);
  }

  // ------------------------------------------------------------------------------------ handles

  /**
   * Transform handle of the current node for the Move/Rotate/Scale/Handle tools: objects, Transform SOPs and any node
   * with t/center/origin, r or size/rad/radius/scale parms (see handles.ts). The Handle tool picks move, else scale.
   */
  private updateGizmo(): void {
    const n = this.app.current, t = this.tool, grid = this.opts.snap === 'grid';
    this.gizmo.translationSnap = grid ? this.opts.gridSpacing : null;
    this.gizmo.rotationSnap = grid ? Math.PI / 12 : null;
    this.gizmo.scaleSnap = grid ? 0.1 : null;
    const spec = n && (n.context === 'sop' || n.context === 'obj') && t !== 'select' && t !== 'view' && t !== 'measure' ? handleSpec(n.allParms()) : null;
    const mode = !spec ? null : t === 'move' ? 'translate' : t === 'rotate' ? 'rotate' : t === 'scale' ? 'scale' : spec.move ? 'translate' : spec.scale ? 'scale' : 'rotate';
    const parm = mode === 'translate' ? spec?.move : mode === 'rotate' ? spec?.rotate : spec?.scale;
    if (!n || !spec || !mode || !parm) {
      this.gizmo.detach();
      this.gizmoNode = null;
      return;
    }
    this.gizmoNode = n;
    if (this.gizmo.dragging) return;
    this.gizmo.setMode(mode);
    const sc = this.app.scene, val = <T>(p: string | undefined, def: T): T => (p ? sc.parm(n, p) : def);
    const tt = val(spec.move, [0, 0, 0]), r = val(spec.rotate, [0, 0, 0]), pv = val(spec.pivot, [0, 0, 0]), us = val(spec.us, 1);
    const base = spec.scale ? sc.parm(n, spec.scale) : null;
    const s: number[] = spec.scale && !spec.uniform ? base.map((v: number) => v * us || 1e-4) : [1, 1, 1];
    // the handle sits at the pivot, in the space of the node's parent
    const parent = n.context === 'obj' ? sc.worldTransform(n).multiply(sc.localTransform(n).invert()) : this.objectWorld(n);
    parent.clone().multiply(composeSRT(tt.map((v, i) => v + pv[i]), r, s)).decompose(this.proxy.position, this.proxy.quaternion, this.proxy.scale);
    this.proxy.userData = { parent, pv, us, spec, base };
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
    const { parent, pv, us, spec, base } = this.proxy.userData as { parent: THREE.Matrix4; pv: number[]; us: number; spec: HandleSpec; base: number | number[] | null };
    this.proxy.updateMatrix();
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    parent.clone().invert().multiply(this.proxy.matrix).decompose(p, q, s);
    const r3 = (v: number) => Math.round(v * 1000) / 1000, sc = this.app.scene, mode = this.gizmo.mode;
    // a locked parm just doesn't move (one warning per drag instead of an error on every pointer move)
    const set = (name: string, v: ParmValue) => {
      try {
        sc.setParm(n, name, v);
      } catch (err) {
        if (!this.lockWarned) this.app.status((err as Error).message, 'warn');
        this.lockWarned = true;
      }
    };
    // only write the channel being dragged so the others don't drift through rounding
    if (mode === 'translate' && spec.move) set(spec.move, p.toArray().map((v, i) => r3(v - pv[i])));
    if (mode === 'rotate' && spec.rotate) {
      const e = new THREE.Euler().setFromQuaternion(q, 'ZYX');
      set(spec.rotate, [e.x, e.y, e.z].map((v) => r3((v * 180) / Math.PI)));
    }
    if (mode === 'scale' && spec.scale && base !== null) {
      const f = uniformFactor(s.toArray());
      if (!spec.uniform) set(spec.scale, s.toArray().map((v) => r3(v / (us || 1))));
      else set(spec.scale, Array.isArray(base) ? base.map((v) => r3(v * f)) : r3(base * f));
    }
    this.app.changed(false);
  }

  // ------------------------------------------------------------------------------------ dialogs, flipbook

  private async displayOptions(): Promise<void> {
    const o = this.opts, onOff = (b: boolean) => (b ? 'On' : 'Off'), sel = ['On', 'Off'];
    const r = await formDialog('Display Options', [
      { name: 'shading', label: 'Shading', type: 'select', options: SHADINGS.map((s) => SHADING_LABEL[s]), value: SHADING_LABEL[o.shading] },
      { name: 'bg', label: 'Background', type: 'select', options: Object.keys(BACKGROUNDS), value: o.bg },
      { name: 'grid', label: 'Grid', type: 'select', options: sel, value: onOff(o.grid) },
      { name: 'gridSize', label: 'Grid Size', type: 'number', value: String(o.gridSize) },
      { name: 'gridSpacing', label: 'Grid Spacing (and grid snap)', type: 'number', value: String(o.gridSpacing) },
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
      shading: SHADINGS.find((s) => SHADING_LABEL[s] === r.shading) ?? o.shading,
      bg: r.bg in BACKGROUNDS ? r.bg : o.bg, grid: r.grid === 'On', showGuides: r.showGuides === 'On', backface: r.backface === 'On',
      gridSize: num(r.gridSize, 1, 10000, o.gridSize), gridSpacing: num(r.gridSpacing, 0.01, 1000, o.gridSpacing), pointSize: num(r.pointSize, 1, 30, o.pointSize),
      wireOpacity: num(r.wireOpacity, 0, 1, o.wireOpacity), ghostOpacity: num(r.ghostOpacity, 0, 1, o.ghostOpacity),
    });
    this.rebuild();
  }

  /** Visualizers: colour by an attribute through a ramp, vector lines, and value text markers. */
  private async visualizers(): Promise<void> {
    const o = this.opts, cv = o.colorVis, geos = this.drawn.filter((d) => !d.ghost).map((d) => d.geo);
    const r = await formDialog('Visualizers', [
      { name: 'color', label: 'Color by Attribute', type: 'select', options: ['Off', ...attribNames(geos, (a) => a.type !== 'string')], value: cv?.attr ?? 'Off' },
      { name: 'comp', label: 'Component', type: 'select', options: COMPS, value: COMPS[(cv?.comp ?? -1) + 1] },
      { name: 'ramp', label: 'Ramp', type: 'select', options: Object.keys(RAMPS), value: cv?.ramp ?? 'Infra-red' },
      { name: 'range', label: 'Range (min max; empty = auto)', value: cv?.range?.join(' ') ?? '' },
      { name: 'vec', label: 'Vector Lines', type: 'select', options: ['Off', ...attribNames(geos, (a) => a.size === 3 && a.type !== 'string')], value: o.vecAttr || 'Off' },
      { name: 'vecScale', label: 'Vector Scale', type: 'number', value: String(o.vecScale ?? 1) },
      { name: 'marker', label: 'Text Markers', type: 'select', options: ['Off', ...attribNames(geos)], value: o.marker || 'Off' },
    ], 'Apply', 'Attributes of the displayed geometry (point, primitive or vertex).');
    if (!r) return;
    const range = r.range.trim().split(/[\s,]+/).map(Number);
    o.colorVis = r.color === 'Off' ? null : { attr: r.color, comp: Math.max(0, COMPS.indexOf(r.comp)) - 1, ramp: r.ramp, range: range.length === 2 && range.every(Number.isFinite) ? [range[0], range[1]] : null };
    o.vecAttr = r.vec === 'Off' ? '' : r.vec;
    o.vecScale = Number.isFinite(parseFloat(r.vecScale)) ? parseFloat(r.vecScale) : 1;
    o.marker = r.marker === 'Off' ? '' : r.marker;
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
