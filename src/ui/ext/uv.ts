// UI extensions of the uv pack: UV checker material in the Scene View (uvquickshade detail attribute or the
// Windows > UV Checker toggle) and the UV View pane (2D uv layout of the current SOP). Imported from src/ui/panes/extra.ts.
import * as THREE from 'three';
import type { App } from '../../app.ts';
import type { Geometry } from '../../core/geometry.ts';
import { readUV, uvIslands } from '../../uv/uv.ts';
import { drag, h } from '../dom.ts';
import { registerPane } from '../panes.ts';
import { menuContributions } from '../shell.ts';
import { viewportHooks } from '../viewport_hooks.ts';

const hasUV = (g: Geometry) => [g.vertexAttribs.uv, g.points.uv].some((a) => a && a.type !== 'string' && a.size >= 2);

// ------------------------------------------------------------------ checker material

let checkerOn = false, checker: HTMLCanvasElement | null = null;
const textures = new Map<string, THREE.CanvasTexture>();

/** 8x8 checker with a hue per column and a label per cell (A1 = bottom left), so stretching, flips and seams show. */
function checkerCanvas(): HTMLCanvasElement {
  if (checker) return checker;
  const S = 1024, n = 8, c = S / n, g = (checker = h('canvas', { width: S, height: S })).getContext('2d')!;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = `bold ${Math.round(c * 0.34)}px sans-serif`;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const dark = (i + j) % 2 === 0, x = i * c, y = (n - 1 - j) * c; // canvas rows run down; v runs up
      g.fillStyle = `hsl(${(i * 300) / n} ${dark ? 40 : 60}% ${dark ? 28 : 70}%)`;
      g.fillRect(x, y, c, c);
      g.strokeStyle = dark ? 'rgba(255,255,255,.18)' : 'rgba(0,0,0,.18)';
      for (let k = 1; k < 4; k++) g.strokeRect(x + (k * c) / 4, y, 0, c), g.strokeRect(x, y + (k * c) / 4, c, 0);
      g.fillStyle = dark ? '#f2f2f2' : '#151515';
      g.fillText(String.fromCharCode(65 + i) + (j + 1), x + c / 2, y + c / 2);
    }
  return checker;
}

function checkerTexture(su: number, sv: number): THREE.CanvasTexture {
  const key = su + ',' + sv;
  let t = textures.get(key);
  if (!t) {
    t = new THREE.CanvasTexture(checkerCanvas());
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(su, sv);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    textures.set(key, t);
  }
  return t;
}

viewportHooks.material.push((_obj, geo) => {
  const q = geo.detail.uvquickshade;
  if ((!q && !checkerOn) || !hasUV(geo)) return null;
  const r = Array.isArray(q) ? q.map(Number) : [1, 1];
  // a new material per rebuild: the viewport disposes (and may ghost) it; the texture is shared
  return new THREE.MeshStandardMaterial({ map: checkerTexture(r[0] || 1, r[1] || 1), side: THREE.DoubleSide, roughness: 0.8 });
});

menuContributions.Windows.push((app) => [{ label: 'UV Checker in Scene View', checked: checkerOn, action: () => { checkerOn = !checkerOn; app.changed(false); } }]);

// ------------------------------------------------------------------ UV View pane

type Drawn = { title: string; fills: Path2D[]; colors: string[]; edges: Path2D; islands: number };
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);

class UVView {
  private app: App;
  private view = st(h('div'), { flex: '1', position: 'relative', overflow: 'hidden', background: '#1b1b1b', touchAction: 'none' });
  private canvas = st(h('canvas'), { position: 'absolute', inset: '0', width: '100%', height: '100%', cursor: 'crosshair' });
  private msg = st(h('div', { className: 'empty' }), { position: 'absolute', left: '0', right: '0', top: '40%', pointerEvents: 'none' });
  private title = h('span', { className: 'ss-node' });
  private readout = st(h('span', { className: 'muted' }), { marginLeft: 'auto', font: '11px Consolas, ui-monospace, monospace', whiteSpace: 'pre' });
  private data: Drawn | null = null;
  private geo: Geometry | null = null;
  /** Screen = (ox + u * k, oy - v * k) in CSS pixels. */
  private k = 1;
  private ox = 0;
  private oy = 0;
  private autoFit = true;
  private off: (() => void)[] = [];
  private ro = new ResizeObserver(() => this.draw());

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const home = h('button', { title: 'Frame the 0–1 square (H)' }, 'Home');
    home.addEventListener('click', () => { this.autoFit = true; this.draw(); });
    host.append(h('div', { className: 'ss-bar' }, this.title, home, this.readout), this.view);
    this.view.append(this.canvas, this.msg);
    this.view.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = this.view.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, f = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      this.ox = mx - (mx - this.ox) * f;
      this.oy = my - (my - this.oy) * f;
      this.k *= f;
      this.autoFit = false;
      this.draw();
    }, { passive: false });
    this.view.addEventListener('pointerdown', (e) => {
      if (e.button > 1) return;
      e.preventDefault();
      const x0 = e.clientX, y0 = e.clientY, ox = this.ox, oy = this.oy;
      drag((m) => { this.ox = ox + m.clientX - x0; this.oy = oy + m.clientY - y0; this.autoFit = false; this.draw(); });
    });
    this.view.addEventListener('pointermove', (e) => {
      const r = this.view.getBoundingClientRect();
      this.readout.textContent = `u ${((e.clientX - r.left - this.ox) / this.k).toFixed(3)}  v ${((this.oy - (e.clientY - r.top)) / this.k).toFixed(3)}`;
    });
    this.view.addEventListener('pointerleave', () => (this.readout.textContent = ''));
    this.ro.observe(this.view);
    for (const evt of ['changed', 'frame', 'selection', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.update()));
    this.update();
  }

  dispose(): void {
    this.off.forEach((f) => f());
    this.ro.disconnect();
  }

  onKey(e: KeyboardEvent): boolean {
    if (e.key !== 'h' && e.key !== 'f') return false;
    this.autoFit = true;
    this.draw();
    return true;
  }

  /** The current SOP (as the spreadsheet picks it), else the first object with uvs. */
  private target(): [string, Geometry | null] {
    const sc = this.app.scene;
    let node = this.app.current;
    if (!node && this.app.cwd.context === 'sop') node = this.app.cwd.displayNode();
    if (node?.context === 'sop') return [node.path(), sc.cook(node)];
    if (node?.context === 'obj') return [node.path(), sc.objectGeometry(node)];
    for (const o of sc.objects()) {
      const g = o.net?.context === 'sop' ? sc.objectGeometry(o) : null;
      if (g && hasUV(g)) return [o.path(), g];
    }
    return ['No node', null];
  }

  update(): void {
    const [title, geo] = this.target();
    this.title.textContent = title;
    if (geo !== this.geo || this.data?.title !== title) this.data = geo && hasUV(geo) ? this.build(title, geo) : null;
    this.geo = geo;
    this.msg.textContent = !geo ? 'Select a geometry node.' : this.data ? '' : 'No uv attribute (try UV Texture, UV Unwrap or UV Flatten).';
    this.draw();
  }

  /** uv-space paths: one fill per island (translucent, so overlaps show darker) and all edges. */
  private build(title: string, geo: Geometry): Drawn {
    const g = geo.hasPacked() ? geo.unpack() : geo, uv = readUV(g), isl = uvIslands(g, uv), off = g.vertexOffsets();
    const fills = Array.from({ length: isl.count }, () => new Path2D()), edges = new Path2D();
    g.prims.forEach((p, i) => {
      const n = p.pts.length;
      if (!n) return;
      const paths = isl.island[i] >= 0 ? [fills[isl.island[i]], edges] : [edges];
      for (const path of paths) {
        path.moveTo(uv[off[i] * 2], uv[off[i] * 2 + 1]);
        for (let k = 1; k < n; k++) path.lineTo(uv[(off[i] + k) * 2], uv[(off[i] + k) * 2 + 1]);
        if (p.closed) path.closePath();
      }
    });
    const colors = fills.map((_, j) => `hsla(${(j * 137.5) % 360} 70% 60% / .28)`);
    return { title, fills, colors, edges, islands: isl.count };
  }

  draw(): void {
    const W = this.view.clientWidth, H = this.view.clientHeight, dpr = devicePixelRatio || 1;
    if (!W || !H) return;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) (this.canvas.width = Math.round(W * dpr)), (this.canvas.height = Math.round(H * dpr));
    if (this.autoFit) (this.k = Math.min(W, H) * 0.85), (this.ox = (W - this.k) / 2), (this.oy = (H + this.k) / 2);
    const g = this.canvas.getContext('2d')!, k = this.k;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    // 0–1 square with a 0.1 grid
    g.fillStyle = '#262626';
    g.fillRect(this.ox, this.oy - k, k, k);
    g.lineWidth = 1;
    g.strokeStyle = '#333';
    g.beginPath();
    for (let i = 1; i < 10; i++) {
      const x = Math.round(this.ox + (i * k) / 10) + 0.5, y = Math.round(this.oy - (i * k) / 10) + 0.5;
      g.moveTo(x, this.oy - k), g.lineTo(x, this.oy), g.moveTo(this.ox, y), g.lineTo(this.ox + k, y);
    }
    g.stroke();
    g.strokeStyle = '#6a6a6a';
    g.strokeRect(this.ox, this.oy - k, k, k);
    g.fillStyle = '#8a8a8a';
    g.font = '11px sans-serif';
    g.fillText('0', this.ox - 10, this.oy + 12), g.fillText('1', this.ox + k + 3, this.oy + 12), g.fillText('1', this.ox - 10, this.oy - k + 4);
    const d = this.data;
    if (!d) return;
    g.setTransform(dpr * k, 0, 0, -dpr * k, dpr * this.ox, dpr * this.oy);
    d.fills.forEach((f, i) => ((g.fillStyle = d.colors[i]), g.fill(f)));
    g.lineWidth = 1 / k;
    g.strokeStyle = 'rgba(210, 230, 215, .85)';
    g.stroke(d.edges);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#aaa';
    g.fillText(`${d.islands} island${d.islands === 1 ? '' : 's'}`, 8, H - 8);
  }
}

registerPane({ id: 'uvview', label: 'UV View', create: (host, app) => new UVView(host, app) });
