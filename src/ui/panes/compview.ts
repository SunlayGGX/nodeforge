// Composite View: shows the display COP of /img (or of the current COP network).
import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { imageHooks, type Image } from '../../nodes/cop.ts';
import { download, drag, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const N = 4096;
const toLinear = Float32Array.from({ length: 256 }, (_, i) => { const s = i / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
const toSRGB = Uint8ClampedArray.from({ length: N + 1 }, (_, i) => { const l = i / N; return Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)); });

// File COP decoding: data URL -> linear, premultiplied float RGBA
imageHooks.decode = async (url) => {
  const bmp = await createImageBitmap(await (await fetch(url)).blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  const src = g.getImageData(0, 0, bmp.width, bmp.height).data, data = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3] / 255;
    data[i] = toLinear[src[i]] * a; data[i + 1] = toLinear[src[i + 1]] * a; data[i + 2] = toLinear[src[i + 2]] * a; data[i + 3] = a;
  }
  return { width: bmp.width, height: bmp.height, data };
};

const CHANNELS = ['RGB', 'R', 'G', 'B', 'A'];
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);

class CompView {
  private app: App;
  private view = st(h('div'), { flex: '1', position: 'relative', overflow: 'hidden', background: '#1c1c1c', touchAction: 'none' });
  private canvas = st(h('canvas'), { position: 'absolute', inset: '0', width: '100%', height: '100%', cursor: 'crosshair' });
  private msg = st(h('div', { className: 'empty' }), { position: 'absolute', left: '0', right: '0', top: '40%', pointerEvents: 'none' });
  private title = h('span', { className: 'ss-node' });
  private readout = st(h('span', { className: 'muted' }), { marginLeft: 'auto', font: '11px Consolas, ui-monospace, monospace', whiteSpace: 'pre' });
  private bmp = h('canvas');
  private img: Image | null = null;
  private built: [Image | null, number, string] = [null, 0, ''];
  private node: Node | null = null;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private autoFit = true;
  private exposure = 0;
  private chan = 'RGB';
  private off: (() => void)[] = [];
  private ro = new ResizeObserver(() => this.draw());

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const btn = (label: string, title: string, fn: () => void) => { const b = h('button', { title }, label); b.addEventListener('click', fn); return b; };
    const exp = st(h('input', { type: 'range', min: '-6', max: '6', step: '0.1', value: '0', title: 'Exposure (stops)', 'aria-label': 'Exposure' }), { width: '90px' });
    const expLabel = st(h('span', { className: 'muted' }, '+0.0'), { width: '34px' });
    exp.addEventListener('input', () => { this.exposure = +exp.value; expLabel.textContent = (this.exposure >= 0 ? '+' : '') + this.exposure.toFixed(1); this.update(); });
    exp.addEventListener('dblclick', () => { exp.value = '0'; exp.dispatchEvent(new Event('input')); });
    const sel = h('select', { 'aria-label': 'Channels', title: 'Channels to view' }, ...CHANNELS.map((c) => h('option', { value: c }, c)));
    sel.addEventListener('change', () => { this.chan = sel.value; this.update(); });
    const bar = h('div', { className: 'ss-bar' }, this.title,
      btn('Fit', 'Fit image to view (H)', () => { this.autoFit = true; this.draw(); }),
      btn('1:1', 'One image pixel per screen pixel', () => this.oneToOne()),
      h('span', { className: 'muted' }, 'Exposure'), exp, expLabel, sel,
      btn('Save PNG', 'Save the viewed image (8-bit sRGB)', () => this.save()), this.readout);
    this.view.append(this.canvas, this.msg);
    host.append(bar, this.view);

    this.view.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = this.view.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, f = e.deltaY < 0 ? 1.25 : 0.8;
      this.panX = mx - (mx - this.panX) * f;
      this.panY = my - (my - this.panY) * f;
      this.zoom *= f;
      this.autoFit = false;
      this.draw();
    }, { passive: false });
    this.view.addEventListener('pointerdown', (e) => {
      if (e.button > 1) return;
      e.preventDefault();
      const x0 = e.clientX, y0 = e.clientY, px = this.panX, py = this.panY;
      drag((m) => { this.panX = px + m.clientX - x0; this.panY = py + m.clientY - y0; this.autoFit = false; this.draw(); });
    });
    this.view.addEventListener('pointermove', (e) => this.hover(e));
    this.view.addEventListener('pointerleave', () => (this.readout.textContent = ''));
    this.ro.observe(this.view);
    for (const evt of ['changed', 'frame', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.update()));
    imageHooks.onLoad = () => app.emit('changed');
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

  private target(): Node | null {
    const net = this.app.cwd.context === 'cop' ? this.app.cwd : this.app.scene.mgr('img');
    return net.displayNode();
  }

  update(): void {
    const node = (this.node = this.target());
    this.title.textContent = node ? node.path() : '/img';
    let img: Image | null = null, msg = '';
    if (!node) msg = 'No image: create COP nodes in /img';
    else {
      const v = this.app.scene.cook(node);
      if (node.error) msg = `${node.name}: ${node.error}`;
      else if (v?.data instanceof Float32Array) img = v;
      else msg = `${node.name} produced no image`;
    }
    this.msg.textContent = msg;
    this.img = img;
    const [bi, be, bc] = this.built;
    if (img && (bi !== img || be !== this.exposure || bc !== this.chan)) this.rebuild(img);
    this.draw();
  }

  /** Converts the float image into the 8-bit display bitmap (exposure, channel, sRGB). */
  private rebuild(img: Image): void {
    const { width: w, height: hh, data } = img;
    this.bmp.width = w;
    this.bmp.height = hh;
    const g = this.bmp.getContext('2d')!, id = g.createImageData(w, hh), o = id.data, m = 2 ** this.exposure * N, ci = CHANNELS.indexOf(this.chan) - 1;
    for (let k = 0; k < data.length; k += 4) {
      for (let c = 0; c < 3; c++) {
        if (ci === 3) { o[k + c] = data[k + 3] * 255; continue; }
        const v = data[k + (ci < 0 ? c : ci)] * m;
        o[k + c] = toSRGB[v <= 0 ? 0 : v >= N ? N : v | 0];
      }
      o[k + 3] = 255;
    }
    g.putImageData(id, 0, 0);
    this.built = [img, this.exposure, this.chan]; // cached COP outputs are reused objects, so identity means "unchanged"
  }

  private size(): [number, number] {
    const r = this.view.getBoundingClientRect();
    return [r.width, r.height];
  }

  private oneToOne(): void {
    if (!this.img) return;
    const [w, hh] = this.size();
    this.zoom = 1;
    this.panX = Math.round((w - this.img.width) / 2);
    this.panY = Math.round((hh - this.img.height) / 2);
    this.autoFit = false;
    this.draw();
  }

  draw(): void {
    const [w, hh] = this.size(), dpr = devicePixelRatio || 1, W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(hh * dpr));
    if (this.canvas.width !== W || this.canvas.height !== H) Object.assign(this.canvas, { width: W, height: H });
    const g = this.canvas.getContext('2d')!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#1c1c1c';
    g.fillRect(0, 0, W, H);
    const img = this.img;
    if (!img) return;
    if (this.autoFit) {
      this.zoom = Math.min((w - 20) / img.width, (hh - 20) / img.height) || 1;
      this.panX = (w - img.width * this.zoom) / 2;
      this.panY = (hh - img.height * this.zoom) / 2;
    }
    g.setTransform(dpr * this.zoom, 0, 0, dpr * this.zoom, dpr * this.panX, dpr * this.panY);
    g.imageSmoothingEnabled = this.zoom < 1;
    g.drawImage(this.bmp, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.strokeStyle = '#555';
    g.strokeRect(this.panX - 0.5, this.panY - 0.5, img.width * this.zoom + 1, img.height * this.zoom + 1);
    g.fillStyle = '#888';
    g.font = '11px sans-serif';
    g.fillText(`${img.width} × ${img.height}   ${Math.round(this.zoom * 100)}%`, 8, hh - 8);
  }

  private hover(e: PointerEvent): void {
    const img = this.img;
    if (!img) return;
    const r = this.view.getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left - this.panX) / this.zoom), y = Math.floor((e.clientY - r.top - this.panY) / this.zoom);
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return void (this.readout.textContent = '');
    const k = (y * img.width + x) * 4, f = (v: number) => v.toFixed(4).padStart(7);
    this.readout.textContent = `(${x}, ${y})  R${f(img.data[k])} G${f(img.data[k + 1])} B${f(img.data[k + 2])} A${f(img.data[k + 3])}`;
  }

  private save(): void {
    if (!this.img) return this.app.status('Nothing to save', 'warn');
    const name = this.node?.name ?? 'image';
    this.bmp.toBlob((b) => (b ? download(`${name}.png`, b, 'image/png') : this.app.status('PNG encoding failed', 'error')), 'image/png');
  }
}

registerPane({
  id: 'compview', label: 'Composite View',
  create(host, app) {
    const v = new CompView(host, app);
    return { dispose: () => v.dispose(), onKey: (e) => v.onKey(e), onShow: () => v.update() };
  },
});
