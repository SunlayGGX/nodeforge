// Composite View: shows the display COP of /img (or of the current COP network) with zoom / pan, a float pixel
// inspector, channel display, exposure and gamma, an A/B wipe against a stored image, and a histogram.
import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { isImage, lum } from '../../cop/image.ts';
import { copSettings, gpuAvailable, PixelImage } from '../../cop/pixel.ts';
import { imageHooks, type Image } from '../../nodes/cop.ts';
import { download, drag, h } from '../dom.ts';
import { SRGB_N, toSRGB } from '../ext/cop.ts';
import { registerPane } from '../panes.ts';

const CHANNELS = ['RGB', 'R', 'G', 'B', 'A', 'L'];
const CHANNEL_LABELS = ['RGB', 'Red', 'Green', 'Blue', 'Alpha', 'Luminance'];
const BINS = 128;
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);
const fmt = (v: number) => (v !== 0 && (Math.abs(v) >= 1e4 || Math.abs(v) < 1e-3) ? v.toExponential(3) : v.toFixed(5)).padStart(10);

class CompView {
  private app: App;
  private view = st(h('div'), { flex: '1', position: 'relative', overflow: 'hidden', background: '#1c1c1c', touchAction: 'none' });
  private canvas = st(h('canvas'), { position: 'absolute', inset: '0', width: '100%', height: '100%', cursor: 'crosshair' });
  private msg = st(h('div', { className: 'empty' }), { position: 'absolute', left: '0', right: '0', top: '40%', pointerEvents: 'none' });
  private title = h('span', { className: 'ss-node' });
  private readout = st(h('span', { className: 'muted' }), { marginLeft: 'auto', font: '11px Consolas, ui-monospace, monospace', whiteSpace: 'pre' });
  private bmp = h('canvas');
  private bmpB = h('canvas');
  private img: Image | null = null;
  private imgB: Image | null = null;
  private labelB = '';
  private built: [Image | null, string][] = [[null, ''], [null, '']]; // [image, display settings] of bmp and bmpB
  private node: Node | null = null;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private autoFit = true;
  private exposure = 0;
  private gamma = 1;
  private chan = 'RGB';
  private wipe = false;
  private wipeAt = 0.5; // fraction of image A's width
  private showHist = false;
  private hist: { img: Image; chan: string; bins: Uint32Array[] } | null = null;
  private stats = '';
  private wipeBtn: HTMLButtonElement;
  private off: (() => void)[] = [];
  private ro = new ResizeObserver(() => this.draw());

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const btn = (label: string, title: string, fn: () => void) => { const b = h('button', { title }, label); b.addEventListener('click', fn); return b; };
    const slider = (label: string, min: number, max: number, def: number, show: (v: number) => string, set: (v: number) => void) => {
      const r = st(h('input', { type: 'range', min: String(min), max: String(max), step: '0.05', value: String(def), title: `${label} (double-click resets)`, 'aria-label': label }), { width: '80px' });
      const out = st(h('span', { className: 'muted' }, show(def)), { width: '34px' });
      r.addEventListener('input', () => { set(+r.value); out.textContent = show(+r.value); this.update(); });
      r.addEventListener('dblclick', () => { r.value = String(def); r.dispatchEvent(new Event('input')); });
      return [h('span', { className: 'muted' }, label), r, out];
    };
    const sel = h('select', { 'aria-label': 'Channels', title: 'Channels to view' }, ...CHANNELS.map((c, i) => h('option', { value: c }, CHANNEL_LABELS[i])));
    sel.addEventListener('change', () => { this.chan = sel.value; this.update(); });
    this.wipeBtn = btn('A|B', 'Wipe between this image (A, left) and the stored image (B, right); drag the line', () => { this.wipe = !!this.imgB && !this.wipe; this.update(); });
    const histBtn = btn('Histogram', 'Show the histogram of the viewed channels (0..1)', () => { this.showHist = !this.showHist; histBtn.classList.toggle('active', this.showHist); this.draw(); });
    const gpu = h('input', { type: 'checkbox', checked: copSettings.gpu, 'aria-label': 'GPU' });
    gpu.addEventListener('change', () => this.setGpu(gpu.checked));
    const gpuLabel = h('label', { title: gpuAvailable() ? 'Run per-pixel COPs as fused WebGL2 shaders' : 'WebGL2 float rendering is not available: COPs run on the CPU' }, gpu, ' GPU');
    const bar = st(h('div', { className: 'ss-bar' }, this.title,
      btn('Fit', 'Fit image to view (H)', () => { this.autoFit = true; this.draw(); }),
      btn('1:1', 'One image pixel per screen pixel', () => this.oneToOne()),
      ...slider('Exposure', -6, 6, 0, (v) => (v >= 0 ? '+' : '') + v.toFixed(1), (v) => (this.exposure = v)),
      ...slider('Gamma', 0.2, 4, 1, (v) => v.toFixed(2), (v) => (this.gamma = v)), sel,
      btn('Store B', 'Keep the current image as B for the A|B wipe', () => this.storeB()), this.wipeBtn, histBtn, gpuLabel,
      btn('Save PNG', 'Save the viewed image (8-bit sRGB, as displayed)', () => this.save()), this.readout), { flexWrap: 'wrap' });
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
      const r = this.view.getBoundingClientRect(), line = this.wipeLine();
      if (line !== null && e.button === 0 && Math.abs(e.clientX - r.left - line) < 6)
        return drag((m) => { this.wipeAt = (m.clientX - r.left - this.panX) / (this.zoom * this.img!.width); this.draw(); });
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

  /** Switches the GPU path and recooks every COP (their cached results came from the other path). */
  private setGpu(on: boolean): void {
    copSettings.gpu = on;
    for (const n of this.app.scene.walk()) if (n.context === 'cop') n.sig = undefined;
    this.app.emit('changed');
  }

  update(): void {
    const node = (this.node = this.target());
    this.title.textContent = node ? node.path() : '/img';
    let img: Image | null = null, msg = '';
    const t0 = performance.now();
    if (!node) msg = 'No image: create COP nodes in /img';
    else {
      const v = this.app.scene.cook(node);
      if (node.error) msg = `${node.name}: ${node.error}`;
      else if (isImage(v) && v.data instanceof Float32Array) img = v; // reading data runs a pending GPU pass, so it is timed too
      else msg = `${node.name} produced no image`;
    }
    this.stats = img ? `   ${img instanceof PixelImage ? 'GPU' : 'CPU'} ${Math.round(performance.now() - t0)} ms` : '';
    this.msg.textContent = msg;
    this.img = img;
    this.wipeBtn.disabled = !this.imgB;
    this.wipeBtn.classList.toggle('active', this.wipe);
    // cached COP outputs are reused objects, so identity means "unchanged"
    const key = `${this.exposure}|${this.gamma}|${this.chan}`, stale = (i: Image, slot: number) => this.built[slot][0] !== i || this.built[slot][1] !== key;
    if (img && stale(img, 0)) this.paint(img, this.bmp, 0);
    if (this.imgB && this.wipe && stale(this.imgB, 1)) this.paint(this.imgB, this.bmpB, 1);
    this.draw();
  }

  /** Converts a float image into an 8-bit display bitmap (exposure, gamma, channel, sRGB). */
  private paint(img: Image, cv: HTMLCanvasElement, slot: number): void {
    const { width: w, height: hh, data } = img;
    cv.width = w;
    cv.height = hh;
    const g = cv.getContext('2d')!, id = g.createImageData(w, hh), o = id.data, m = 2 ** this.exposure, ig = 1 / this.gamma, ci = CHANNELS.indexOf(this.chan) - 1;
    const enc = (v: number) => {
      v *= m;
      if (ig !== 1 && v > 0) v **= ig;
      return toSRGB[v <= 0 ? 0 : v >= 1 ? SRGB_N : (v * SRGB_N) | 0];
    };
    for (let k = 0; k < data.length; k += 4) {
      if (ci < 0) for (let c = 0; c < 3; c++) o[k + c] = enc(data[k + c]);
      else o[k] = o[k + 1] = o[k + 2] = ci === 3 ? data[k + 3] * 255 : enc(ci === 4 ? lum(data[k], data[k + 1], data[k + 2]) : data[k + ci]);
      o[k + 3] = 255;
    }
    g.putImageData(id, 0, 0);
    this.built[slot] = [img, `${this.exposure}|${this.gamma}|${this.chan}`];
  }

  private storeB(): void {
    if (!this.img) return this.app.status('Nothing to store', 'warn');
    this.imgB = this.img;
    this.labelB = `${this.node?.path() ?? ''} @${this.app.scene.frame}`;
    this.wipe = true;
    this.update();
  }

  /** Screen x of the wipe line, or null when the wipe is off. */
  private wipeLine(): number | null {
    return this.wipe && this.imgB && this.img ? this.panX + this.wipeAt * this.img.width * this.zoom : null;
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
    const line = this.wipeLine();
    if (line !== null) {
      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.beginPath();
      g.rect(line, 0, w, hh);
      g.clip();
      g.setTransform(dpr * this.zoom, 0, 0, dpr * this.zoom, dpr * this.panX, dpr * this.panY);
      g.drawImage(this.bmpB, 0, 0);
      g.restore();
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.strokeStyle = '#555';
    g.strokeRect(this.panX - 0.5, this.panY - 0.5, img.width * this.zoom + 1, img.height * this.zoom + 1);
    g.font = '11px sans-serif';
    if (line !== null) {
      g.fillStyle = '#ffd27a';
      g.fillRect(line - 1, 0, 2, hh);
      g.fillText('A', line - 14, 16);
      g.fillText(`B  ${this.labelB}`, line + 6, 16);
    }
    g.fillStyle = '#888';
    g.fillText(`${img.width} × ${img.height}   ${Math.round(this.zoom * 100)}%${this.stats}`, 8, hh - 8);
    if (this.showHist) this.drawHistogram(g, img, w, hh);
  }

  /** Histogram of the viewed channels over 0..1 (values outside land in the end bins), bottom right. */
  private drawHistogram(g: CanvasRenderingContext2D, img: Image, w: number, hh: number): void {
    if (this.hist?.img !== img || this.hist.chan !== this.chan) {
      const ci = CHANNELS.indexOf(this.chan) - 1, chans = ci < 0 ? [0, 1, 2] : [ci], bins = chans.map(() => new Uint32Array(BINS)), d = img.data;
      const bin = (v: number) => (v <= 0 ? 0 : v >= 1 ? BINS - 1 : (v * BINS) | 0);
      for (let k = 0; k < d.length; k += 4) chans.forEach((c, i) => bins[i][bin(c === 4 ? lum(d[k], d[k + 1], d[k + 2]) : d[k + c])]++);
      this.hist = { img, chan: this.chan, bins };
    }
    const bw = 2, ph = 90, x0 = w - BINS * bw - 12, y0 = hh - ph - 24, { bins } = this.hist;
    const peak = Math.max(1, ...bins.flatMap((b) => [...b.subarray(1, BINS - 1)])); // end bins often hold clipped spikes
    g.fillStyle = 'rgba(0, 0, 0, 0.65)';
    g.fillRect(x0 - 6, y0 - 6, BINS * bw + 12, ph + 22);
    g.globalCompositeOperation = 'lighter';
    bins.forEach((b, i) => {
      g.fillStyle = bins.length === 1 ? '#bbb' : ['#c33', '#3b3', '#36d'][i];
      for (let j = 0; j < BINS; j++) {
        const v = Math.min(ph, (b[j] / peak) * ph);
        g.fillRect(x0 + j * bw, y0 + ph - v, bw, v);
      }
    });
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#999';
    g.fillText('0', x0, y0 + ph + 12);
    g.fillText('1', x0 + BINS * bw - 6, y0 + ph + 12);
  }

  private hover(e: PointerEvent): void {
    if (!this.img) return;
    const r = this.view.getBoundingClientRect(), sx = e.clientX - r.left, line = this.wipeLine();
    const img = line !== null && sx > line ? this.imgB! : this.img;
    const x = Math.floor((sx - this.panX) / this.zoom), y = Math.floor((e.clientY - r.top - this.panY) / this.zoom);
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return void (this.readout.textContent = '');
    const k = (y * img.width + x) * 4, d = img.data;
    this.readout.textContent = `${img === this.img ? '' : 'B '}(${x}, ${y})  R${fmt(d[k])} G${fmt(d[k + 1])} B${fmt(d[k + 2])} A${fmt(d[k + 3])}`;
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
