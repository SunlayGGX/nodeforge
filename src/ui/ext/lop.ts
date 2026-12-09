// UI of the LOP pack: Scene Graph Tree and Scene Graph Details panes, the stage in the Scene View (while the
// current network is a LOP network), a Solaris shelf, File menu USD import/export and the stage render window.
import * as THREE from 'three';
import type { App } from '../../app.ts';
import type { Network, Node, ParmValue, Scene } from '../../core/scene.ts';
import { DEFAULT_MATERIAL } from '../../nodes/mat.ts';
import { lopHooks, stageFile } from '../../nodes/lop.ts';
import { collect, triangulate, type Draw, type Lux } from '../../lop/convert.ts';
import { attrAt, LIGHT_TYPES, Stage, tupleSize, type Attr, type PrimSpec } from '../../lop/stage.ts';
import { defaultEngine, startRender } from '../../render/client.ts';
import { download, esc, h, pickFile } from '../dom.ts';
import { registerPane } from '../panes.ts';
import { menuContributions } from '../shell.ts';
import { currentObject, registerShelfTool, SHELF_SETS } from '../shelf_registry.ts';
import { viewportHooks } from '../viewport_hooks.ts';
import './lop.css';

/** Scene graph UI state shared by panes and viewport. Visibility toggles are session-only, like a viewport override. */
const ui = { selected: '', hidden: new Set<string>(), open: new Set<string>(), opened: false };

/** The LOP network on display: the current one, else /stage. */
const lopNet = (app: App): Network => (app.cwd.context === 'lop' ? app.cwd : app.scene.mgr('stage'));
function stageAt(scene: Scene, net: Network, frame: number): { node: Node | null; stage: Stage | null } {
  const node = net.displayNode(), s = node ? scene.cook(node, frame) : null;
  return { node, stage: s instanceof Stage ? s : null };
}
const isSel = (path: string) => !!ui.selected && (path === ui.selected || path.startsWith(ui.selected + '/'));
/** Selects a prim (or toggles UI state) and redraws panes and viewport without an undo step. */
const refresh = (app: App) => app.changed(false);

// ===================================================================================== Scene View

const SEL = 0xffcc33;
// metals preview black without an environment: a small sky gradient (same idea as the MAT preview)
const sky = (() => {
  const w = 32, hh = 16, d = new Uint8Array(w * hh * 4);
  for (let y = 0; y < hh; y++) {
    const t = y / (hh - 1), v = t > 0.5 ? 150 + 200 * (t - 0.5) : 40 + 220 * t;
    for (let x = 0; x < w; x++) d.set([v, v, v * 1.05, 255], (y * w + x) * 4);
  }
  const tex = new THREE.DataTexture(d, w, hh);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
})();

const place = <T extends THREE.Object3D>(o: T, m: THREE.Matrix4): T => {
  o.matrixAutoUpdate = false;
  o.matrix.copy(m);
  return o;
};

function primGeometry(p: PrimSpec, t: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  if (p.type === 'Mesh') {
    const tr = triangulate(p, t);
    g.setAttribute('position', new THREE.Float32BufferAttribute(tr.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(tr.nrm, 3));
    if (tr.col) g.setAttribute('color', new THREE.Float32BufferAttribute(tr.col, 3));
    return g;
  }
  const P: number[] = attrAt(p.attrs.points, t) ?? [], cd: number[] | undefined = attrAt(p.attrs['primvars:displayColor'], t);
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  if (cd?.length === P.length) g.setAttribute('color', new THREE.Float32BufferAttribute(cd, 3));
  if (p.type === 'BasisCurves') {
    const idx: number[] = [];
    let o = 0;
    for (const c of (attrAt(p.attrs.curveVertexCounts, t) as number[] | undefined) ?? []) {
      for (let k = 0; k + 1 < c; k++) idx.push(o + k, o + k + 1);
      o += c;
    }
    g.setIndex(idx);
  }
  return g;
}

function drawable(d: Draw, g: THREE.BufferGeometry): THREE.Object3D {
  const col = !!g.getAttribute('color');
  if (d.spec.type === 'Points') return new THREE.Points(g, new THREE.PointsMaterial({ size: 4, sizeAttenuation: false, vertexColors: col, color: col ? 0xffffff : 0xb0b0b0 }));
  if (d.spec.type === 'BasisCurves') return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: col, color: col ? 0xffffff : 0xcfcfcf }));
  const m = d.mat ?? DEFAULT_MATERIAL, e = Math.max(...m.emit);
  return new THREE.Mesh(g, new THREE.MeshPhysicalMaterial({
    color: new THREE.Color().fromArray(m.basecolor), vertexColors: col && m.usePointColor, roughness: m.rough, metalness: m.metallic, ior: m.ior,
    transmission: m.transmission, thickness: m.transmission ? 0.5 : 0, opacity: m.opac, transparent: m.opac < 1, side: THREE.DoubleSide,
    emissive: e > 0 ? new THREE.Color(m.emit[0] / e, m.emit[1] / e, m.emit[2] / e) : new THREE.Color(0), emissiveIntensity: e, envMap: sky, envMapIntensity: 0.6,
  }));
}

/** Wire guide for a light or camera, in its local space (lights and cameras look down -Z). */
function guide(l: Lux, t: number, selected: boolean): THREE.Object3D {
  const pts: number[][] = [], a = (n: string, def: number) => (attrAt(l.spec.attrs[n], t) as number | undefined) ?? def;
  const ring = (r: number) => {
    for (let i = 0; i < 24; i++) {
      const u = (i / 24) * Math.PI * 2, v = ((i + 1) / 24) * Math.PI * 2;
      pts.push([Math.cos(u) * r, Math.sin(u) * r, 0], [Math.cos(v) * r, Math.sin(v) * r, 0]);
    }
  };
  const type = l.spec.type;
  if (type === 'Camera') {
    const f = 0.6, w = (0.6 * a('horizontalAperture', 20.955)) / a('focalLength', 50) / 2, hh = (w * a('verticalAperture', 15.29)) / a('horizontalAperture', 20.955);
    const c = [[0, 0, 0], [-w, -hh, -f], [w, -hh, -f], [w, hh, -f], [-w, hh, -f]];
    pts.push(c[0], c[1], c[0], c[2], c[0], c[3], c[0], c[4], c[1], c[2], c[2], c[3], c[3], c[4], c[4], c[1], [-w * 0.4, hh, -f], [0, hh * 1.5, -f], [0, hh * 1.5, -f], [w * 0.4, hh, -f]);
  } else if (type === 'RectLight') {
    const w = a('inputs:width', 1) / 2, hh = a('inputs:height', 1) / 2;
    pts.push([-w, -hh, 0], [w, -hh, 0], [w, -hh, 0], [w, hh, 0], [w, hh, 0], [-w, hh, 0], [-w, hh, 0], [-w, -hh, 0], [0, 0, 0], [0, 0, -1]);
  } else if (type === 'DomeLight') {
    ring(1);
    pts.push(...pts.map(([x, y]) => [x, 0, y]));
  } else {
    ring(type === 'DistantLight' ? 0.15 : Math.max(0.1, a('inputs:radius', 0.25)));
    pts.push([0, 0, 0], [0, 0, type === 'DistantLight' ? -2 : -1]);
  }
  const g = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
  return place(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: selected ? SEL : type === 'Camera' ? 0xdddddd : 0xfff1a8 })), l.world);
}

viewportHooks.world.push(({ scene, frame, cwd }) => {
  let net: Network | null = cwd; // inside a LOP node (SOP Create, Material Library) show the enclosing stage
  while (net && net.context !== 'lop') net = net.owner.parent;
  const { stage } = net ? stageAt(scene, net, frame) : { stage: null };
  if (!stage) return [];
  // shortcut: meshes are re-triangulated on every viewport rebuild, cache buffers per PrimSpec if big stages get slow
  const { draws, lights, cameras } = collect(stage, frame, { skip: ['guide', 'render'], hidden: ui.hidden });
  const out: THREE.Object3D[] = [], geos = new Map<PrimSpec, THREE.BufferGeometry>();
  for (const d of draws) {
    let g = geos.get(d.spec);
    const shared = !!g; // instances share their prototype's buffers
    if (!g) geos.set(d.spec, (g = primGeometry(d.spec, frame)));
    const o = place(drawable(d, g), d.world);
    o.userData.shared = shared;
    out.push(o);
    if (isSel(d.path) && d.spec.type === 'Mesh') out.push(place(new THREE.LineSegments(new THREE.WireframeGeometry(g), new THREE.LineBasicMaterial({ color: SEL, transparent: true, opacity: 0.6 })), d.world));
  }
  for (const l of [...lights, ...cameras]) out.push(guide(l, frame, isSel(l.path)));
  return out;
});

// ===================================================================================== Scene Graph Tree

const LIGHT_GLYPH: [string, string] = ['✺', '#fff1a8'];
const GLYPHS: Record<string, [string, string]> = {
  Xform: ['⊕', '#c9c9c9'], Scope: ['▢', '#9a9a9a'], Mesh: ['▲', '#8fc4ff'], Points: ['∴', '#8fc4ff'], BasisCurves: ['∿', '#8fc4ff'],
  Camera: ['◫', '#ffe08a'], Material: ['●', '#ff8fd0'], Shader: ['◐', '#ff8fd0'], PointInstancer: ['⁂', '#9df0a6'], RenderSettings: ['⚙', '#ff8fd0'],
};
const glyph = (type: string) => (LIGHT_TYPES.includes(type) ? LIGHT_GLYPH : GLYPHS[type] ?? ['○', '#8c8c8c']);

class SceneGraph {
  private app: App;
  private list = h('div', { className: 'sp-scroll', role: 'tree', 'aria-label': 'Scene graph' });
  private filter = h('input', { type: 'text', placeholder: 'Filter prims…', 'aria-label': 'Filter primitives' });
  private src = h('span', { className: 'muted sg-src' });
  private off: (() => void)[] = [];
  private queued = false;

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.filter.addEventListener('input', () => this.render());
    const all = (on: boolean) => () => {
      ui.open.clear();
      const s = stageAt(app.scene, lopNet(app), app.scene.frame).stage;
      if (on && s) for (const k of s.flat().prims.keys()) ui.open.add(k);
      this.render();
    };
    host.append(h('div', { className: 'sp-bar' }, this.filter,
      h('button', { title: 'Expand all', 'aria-label': 'Expand all', onclick: all(true) }, '+'),
      h('button', { title: 'Collapse all', 'aria-label': 'Collapse all', onclick: all(false) }, '−'), this.src), this.list);
    this.list.addEventListener('click', (e) => {
      const t = e.target as HTMLElement, path = t.closest<HTMLElement>('.sg-row')?.dataset.path;
      if (!path) return;
      if (t.classList.contains('tv-tog')) {
        if (!ui.open.delete(path)) ui.open.add(path);
        return this.render();
      }
      if (t.classList.contains('sg-eye')) {
        if (!ui.hidden.delete(path)) ui.hidden.add(path);
      } else ui.selected = ui.selected === path && e.ctrlKey ? '' : path;
      refresh(app);
    });
    for (const evt of ['changed', 'frame', 'loaded', 'cwd'] as const) this.off.push(app.on(evt, () => this.schedule()));
    this.render();
  }
  dispose(): void {
    this.off.forEach((f) => f());
  }
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => ((this.queued = false), this.render()));
  }

  render(): void {
    if (!this.list.isConnected) return;
    const app = this.app, frame = app.scene.frame, { node, stage } = stageAt(app.scene, lopNet(app), frame);
    this.src.textContent = node ? node.path() : '';
    if (!stage) return void (this.list.innerHTML = `<div class="empty">${node ? esc(node.error ?? 'No stage') : 'No LOP node with the display flag in ' + esc(lopNet(app).path())}</div>`);
    const f = stage.flat(), kids = f.children(), q = this.filter.value.trim().toLowerCase();
    if (!ui.opened) for (const r of kids.get('/') ?? []) (ui.opened = true), ui.open.add(r);
    const keep = new Set<string>();
    if (q) for (const k of f.prims.keys()) if (k.toLowerCase().includes(q)) for (let p = k; p !== '/' && !keep.has(p); p = p.slice(0, p.lastIndexOf('/')) || '/') keep.add(p);
    let html = '';
    const walk = (path: string, depth: number) => {
      for (const c of kids.get(path) ?? []) {
        if (q && !keep.has(c)) continue;
        const p = f.get(c)!, has = kids.has(c), open = has && (!!q || ui.open.has(c)), [g, color] = glyph(p.type), hid = ui.hidden.has(c);
        const off = p.meta.active === false || attrAt(p.attrs.visibility, frame) === 'invisible';
        html += `<div class="tv-row sg-row${c === ui.selected ? ' sel' : ''}${off ? ' sg-off' : ''}" role="treeitem" aria-selected="${c === ui.selected}"${has ? ` aria-expanded="${open}"` : ''} data-path="${esc(c)}" style="padding-left:${4 + depth * 14}px">` +
          `<span class="tv-tog">${has ? (open ? '▾' : '▸') : ''}</span><span class="sg-glyph" style="color:${color}">${g}</span>` +
          `<span class="tv-name">${esc(c.slice(c.lastIndexOf('/') + 1))}</span><span class="tv-type">${esc(p.type || p.spec)}</span>` +
          `<span class="sg-eye${hid ? ' hid' : ''}" role="button" title="${hid ? 'Show' : 'Hide'} in the viewport">${hid ? '○' : '◉'}</span></div>`;
        if (open) walk(c, depth + 1);
      }
    };
    walk('/', 0);
    this.list.innerHTML = html || '<div class="empty">Empty stage</div>';
  }
}

registerPane({
  id: 'scenegraph', label: 'Scene Graph Tree',
  create(host, app) {
    const p = new SceneGraph(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});

// ===================================================================================== Scene Graph Details

const num = (x: number) => (typeof x === 'number' ? String(+x.toFixed(4)) : JSON.stringify(x));
function fmt(a: Attr, t: number): string {
  if (a.connect) return '→ ' + a.connect.join(', ');
  const v = attrAt(a, t), n = tupleSize(a.type);
  let s: string;
  if (v === undefined) s = '—';
  else if (Array.isArray(v)) {
    const items = n > 1 ? Array.from({ length: v.length / n }, (_, i) => '(' + v.slice(i * n, i * n + n).map(num).join(', ') + ')') : v.map(num);
    s = a.type.endsWith('[]') ? `[${items.slice(0, 5).join(', ')}${items.length > 5 ? `, … ${items.length} items` : ''}]` : items.join(', ');
  } else s = num(v);
  if (s.length > 300) s = s.slice(0, 300) + '…';
  return s + (a.samples ? `  (${a.samples.length} time samples)` : '') + (a.meta?.interpolation ? `  ${a.meta.interpolation}` : '');
}

class Details {
  private app: App;
  private body = h('div', { className: 'sp-scroll sg-details' });
  private off: (() => void)[] = [];
  constructor(host: HTMLElement, app: App) {
    this.app = app;
    host.append(this.body);
    for (const evt of ['changed', 'frame', 'loaded', 'cwd'] as const) this.off.push(app.on(evt, () => this.render()));
    this.render();
  }
  dispose(): void {
    this.off.forEach((f) => f());
  }
  render(): void {
    const app = this.app, t = app.scene.frame, { stage } = stageAt(app.scene, lopNet(app), t), p = stage?.flat().get(ui.selected);
    if (!p) return void (this.body.innerHTML = '<div class="empty">Select a primitive in the Scene Graph Tree</div>');
    const sec = (title: string, rows: [string, string, string][]) =>
      rows.length ? `<tr><th colspan="3">${title}</th></tr>` + rows.map(([a, b, c]) => `<tr><td>${esc(a)}</td><td class="t">${esc(b)}</td><td>${esc(c)}</td></tr>`).join('') : '';
    const meta = Object.entries(p.meta).map(([k, v]): [string, string, string] => [k, '', typeof v === 'object' ? JSON.stringify(v) : String(v)]);
    const vsets = Object.entries(p.vsets ?? {}).map(([k, v]): [string, string, string] => [k, 'variant set', `${v.sel || '(none)'}  of ${Object.keys(v.opts).join(', ') || '—'}`]);
    this.body.innerHTML = `<table class="sg-table">` +
      sec('Primitive', [['Path', '', ui.selected], ['Type', '', p.type || '(typeless)'], ['Specifier', '', p.spec], ...meta]) + sec('Variant Sets', vsets) +
      sec('Attributes', Object.entries(p.attrs).map(([k, a]) => [k, (a.uniform ? 'uniform ' : '') + a.type, fmt(a, t)])) +
      sec('Relationships', Object.entries(p.rels).map(([k, r]) => [k, 'rel', r.join(', ') || '—'])) + '</table>';
  }
}

registerPane({
  id: 'scenegraphdetails', label: 'Scene Graph Details',
  create(host, app) {
    const p = new Details(host, app);
    return { dispose: () => p.dispose(), onShow: () => p.render() };
  },
});

// ===================================================================================== stage render window

let mplay: { stop(): void } | null = null;
lopHooks.renderView = (rs, spp, maxDepth) => {
  mplay?.stop();
  const canvas = h('canvas', { width: rs.width, height: rs.height }), info = h('span', { className: 'muted', role: 'status' }, 'Rendering…');
  const ctx = canvas.getContext('2d')!;
  const job = startRender(defaultEngine(), { scene: rs, spp, maxDepth }, (p) => {
    ctx.putImageData(new ImageData(p.pixels as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), 0, 0);
    info.textContent = `${p.samples}/${spp} spp · ${(p.ms / 1000).toFixed(1)} s · ${p.width}×${p.height}${p.done ? ' · done' : ''}`;
  });
  job.done.then(() => { if (job.error) info.textContent = 'Render failed: ' + job.error; });
  const close = () => (job.stop(), win.remove(), (mplay = null));
  const save = () => canvas.toBlob((b) => b && download('stage_render.png', b), 'image/png');
  const win = h('div', { className: 'lop-mplay', role: 'dialog', 'aria-label': 'Stage render' },
    h('div', { className: 'lop-mplay-bar' }, h('b', {}, 'Stage Render'), info, h('span', { className: 'grow' }),
      h('button', { onclick: save, title: 'Save the image as PNG' }, 'Save'), h('button', { onclick: close, title: 'Close', 'aria-label': 'Close' }, '×')), canvas);
  document.body.append(win);
  mplay = { stop: close };
};

// ===================================================================================== shelf and menus

/** Appends a LOP node after the display node of the current (or /stage) network and shows it. */
function appendLop(app: App, type: string, parms: Record<string, ParmValue> = {}): Node {
  const net = lopNet(app), last = net.displayNode();
  const n = net.add(type, { parms, x: last?.x ?? 0, y: (last?.y ?? 0) + 70 });
  if (last && n.def.inputs > 0) net.connect(last, n, 0);
  net.setDisplay(n);
  app.setCwd(net);
  app.select([n]);
  app.changed();
  return n;
}

if (!SHELF_SETS.flat().includes('Solaris')) SHELF_SETS[1].splice(1, 0, 'Solaris'); // next to Lights and Cameras
const tool = (label: string, type: string, icon: string, parms: (app: App) => Record<string, ParmValue> = () => ({})) =>
  registerShelfTool({ shelf: 'Solaris', label, icon, requires: 'lop/' + type, run: (app) => void appendLop(app, type, parms(app)) });
tool('SOP Import', 'sopimport', 'objmerge', (app) => ({ soppath: (currentObject(app) ?? app.scene.objects().find((o) => o.net?.context === 'sop'))?.path() ?? '' }));
tool('SOP Create', 'sopcreate', 'subnet');
tool('Material Library', 'materiallibrary', 'mat', () => ({ matnet: '/mat' }));
tool('Assign Material', 'assignmaterial', 'matsop');
tool('Camera', 'camera', 'cam', () => ({ t: [0, 1.5, 8] }));
tool('Point Light', 'light', 'light', () => ({ lighttype: 'point', t: [3, 4, 3], intensity: 20 }));
tool('Rect Light', 'light', 'arealight', () => ({ lighttype: 'rect', t: [0, 4, 2], r: [-60, 0, 0], intensity: 10 }));
tool('Distant Light', 'light', 'distantlight', () => ({ lighttype: 'distant', r: [-45, 30, 0], intensity: 2 }));
tool('Dome Light', 'domelight', 'envlight');
tool('Render Settings', 'rendersettings', 'rop');
tool('USD Render ROP', 'usdrender_rop', 'karma');
tool('USD ROP', 'usd_rop', 'ropgeo');

menuContributions.File.push((app) => [
  {
    label: 'Import USD (Sublayer)…',
    action: async () => {
      const f = await pickFile('.usda');
      if (!f) return;
      appendLop(app, 'sublayer', { filepath1: await f.text() });
      app.status(`Sublayered ${f.name} in ${lopNet(app).path()}`);
    },
  },
  {
    label: 'Export Stage (USDA)…',
    action: () => {
      const { node, stage } = stageAt(app.scene, lopNet(app), app.scene.frame);
      if (!node || !stage) return app.status('No displayed LOP node with a stage to export', 'warn');
      download(`${node.name}.usda`, stageFile(app.scene, stage));
    },
  },
]);
