// Render View pane: progressive path-traced render of a scene camera, the Scene View camera, or any RenderScene handed
// over by renderViewHooks.show (e.g. a LOP stage), on the GPU or CPU, with AOV display, denoising, IPR (re-render on
// scene changes), motion blur, region render (drag a box), snapshot history with an A/B wipe, and render statistics.
import type { App } from '../../app.ts';
import { ropHooks, type KarmaSettings } from '../../nodes/rop.ts';
import { AOVS, develop, type AovName } from '../../render/aov.ts';
import { defaultEngine, RenderJob, startRender, type Engine, type Job } from '../../render/client.ts';
import { gpuAvailable } from '../../render/gpu.ts';
import { exportScene, type RenderScene } from '../../render/scene_export.ts';
import type { RenderProgress } from '../../render/worker.ts';
import { download, h } from '../dom.ts';
import { viewCamera } from '../material_view.ts';
import { openPane, registerPane } from '../panes.ts';
import { menuContributions } from '../shell.ts';

/** h() types `style` as a full CSSStyleDeclaration; it accepts partial objects at runtime. */
const S = (s: Partial<CSSStyleDeclaration>) => s as CSSStyleDeclaration;

const VIEW = ''; // camera menu value for the Scene View camera
const MAX_SNAPS = 12;
type ShowOpts = { spp?: number; maxDepth?: number; engine?: Engine; label?: string };
let pending: { s?: KarmaSettings; rs?: RenderScene; o?: ShowOpts } | null = null;
let live: RenderView | null = null;

/** Opens the Render View and renders the current view (or a Karma ROP's settings). */
export function renderCurrentView(s?: KarmaSettings): void {
  pending = { s };
  openPane('renderview');
  live?.onShow();
}
ropHooks.renderView = renderCurrentView;

/** API for other packs: show any RenderScene in the Render View. */
export const renderViewHooks = {
  show(rs: RenderScene, o: ShowOpts = {}): void {
    pending = { rs, o };
    openPane('renderview');
    live?.onShow();
  },
};

type Snap = { img: ImageData; label: string };

class RenderView {
  private app: App;
  private job: Job | null = null;
  private canvas = h('canvas', { width: 640, height: 360, style: S({ position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'contain' }) });
  private bCanvas = h('canvas', { width: 1, height: 1, style: S({ position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'contain', display: 'none', pointerEvents: 'none' }) });
  private wipeLine = h('div', { style: S({ position: 'absolute', top: '0', bottom: '0', width: '0', borderLeft: '1px solid #ffd54a', display: 'none', pointerEvents: 'none' }) });
  private box = h('div', { style: S({ position: 'absolute', border: '1px dashed #ffd54a', display: 'none', pointerEvents: 'none' }) });
  private camSel = h('select', { title: 'Camera', 'aria-label': 'Camera' });
  private engSel = h('select', { title: 'Render engine', 'aria-label': 'Render engine' },
    h('option', { value: 'gpu', disabled: !gpuAvailable() }, 'XPU (GPU)'), h('option', { value: 'cpu' }, 'CPU'));
  private resSel = h('select', { title: 'Resolution scale', 'aria-label': 'Resolution scale' }, ...[1, 0.5, 0.25].map((v) => h('option', { value: String(v), selected: v === 0.5 }, `${v * 100}%`)));
  private aovSel = h('select', { title: 'Displayed AOV', 'aria-label': 'Displayed AOV' }, ...AOVS.map((a) => h('option', { value: a }, a[0].toUpperCase() + a.slice(1))));
  private spp = h('input', { type: 'number', value: '64', min: '1', max: '4096', title: 'Samples per pixel', 'aria-label': 'Samples per pixel', style: S({ width: '56px' }) });
  private ipr = h('input', { type: 'checkbox', title: 'Interactive: re-render when the scene changes' });
  private dof = h('input', { type: 'checkbox', title: "Depth of field from the camera's F-Stop and Focus Distance" });
  private mb = h('input', { type: 'checkbox', title: 'Motion blur: object motion and point velocity (v) over half a frame' });
  private denoise = h('input', { type: 'checkbox', title: 'Denoise (edge-aware à-trous filter guided by albedo and normals)' });
  private statsBox = h('input', { type: 'checkbox', title: 'Show render statistics' });
  private wipe = h('input', { type: 'range', min: '0', max: '100', value: '50', title: 'A/B wipe: snapshot B on the left, the render on the right', 'aria-label': 'A/B wipe position', style: S({ width: '90px', display: 'none' }) });
  private info = h('span', { className: 'muted', role: 'status' }, 'Press Render');
  private statsLine = h('div', { className: 'muted', role: 'status', 'aria-label': 'Render statistics', style: S({ display: 'none', padding: '0 6px 4px', fontSize: '11px', fontFamily: 'monospace', whiteSpace: 'pre-wrap' }) });
  private strip = h('div', { role: 'list', 'aria-label': 'Snapshots', style: S({ display: 'none', gap: '4px', padding: '4px 6px', overflowX: 'auto', background: 'var(--bg2)' }) });
  private last: RenderProgress | null = null;
  private spp0 = 0;
  private denoisedAt = 0;
  private timer = 0;
  private off: (() => void)[] = [];
  /** RenderScene from renderViewHooks.show (rendered instead of the scene until the camera menu changes). */
  private ext: { rs: RenderScene; o: ShowOpts } | null = null;
  /** [x0, y0, x1, y1) pixels of the region render, or null for the whole frame. */
  private region: number[] | null = null;
  private snaps: Snap[] = [];
  private compare: Snap | null = null;

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.engSel.value = defaultEngine();
    const btn = (label: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, label);
    const check = (box: HTMLInputElement, label: string) => h('label', { title: box.title }, box, ' ' + label);
    const redisplay = () => this.last && this.show(this.last, true);
    this.aovSel.onchange = redisplay;
    this.denoise.onchange = redisplay;
    this.statsBox.onchange = () => { this.statsLine.style.display = this.statsBox.checked ? 'block' : 'none'; redisplay(); };
    this.camSel.onchange = () => (this.ext = null);
    this.wipe.oninput = () => this.drawCompare();
    const bar = h('div', { role: 'toolbar', 'aria-label': 'Render', style: S({ display: 'flex', gap: '6px', alignItems: 'center', padding: '4px 6px', flexWrap: 'wrap' }) },
      btn('▶ Render', 'Render (restart); drag on the image to render a region, click to clear it', () => this.render()), btn('■ Stop', 'Stop rendering', () => this.stop()),
      this.engSel, this.camSel, this.resSel, h('label', { title: 'Samples per pixel' }, 'Samples ', this.spp),
      check(this.ipr, 'IPR'), check(this.dof, 'DOF'), check(this.mb, 'MB'), this.aovSel, check(this.denoise, 'Denoise'),
      btn('Snapshot', 'Keep the displayed image for A/B comparison', () => this.snapshot()), this.wipe,
      btn('Save Image', 'Save the displayed image as PNG', () => this.save()), check(this.statsBox, 'Stats'), this.info);
    const stage = h('div', { style: S({ position: 'absolute', inset: '4px' }) }, this.canvas, this.bCanvas, this.wipeLine, this.box);
    const view = h('div', { style: S({ flex: '1', minHeight: '0', background: '#1b1b1b', position: 'relative' }) }, stage);
    host.append(bar, this.statsLine, view, this.strip);
    this.regionDrag(stage);
    this.refreshCams();
    const kick = () => {
      if (!this.ipr.checked) return;
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.render(), 150);
    };
    this.off.push(app.on('changed', () => (this.refreshCams(), kick())), app.on('loaded', () => this.refreshCams()), app.on('frame', kick));
    live = this;
  }

  dispose(): void {
    this.job?.stop();
    clearTimeout(this.timer);
    this.off.forEach((f) => f());
    if (live === this) live = null;
  }

  onShow(): void {
    if (!pending) return;
    const p = pending;
    pending = null;
    if (p.rs) {
      this.ext = { rs: p.rs, o: p.o ?? {} };
      this.region = null;
      this.box.style.display = 'none';
    }
    this.render(p.s);
  }

  private refreshCams(): void {
    const cur = this.camSel.value;
    const cams = this.app.scene.objects().filter((n) => n.def.type === 'cam').map((n) => n.path());
    this.camSel.replaceChildren(h('option', { value: VIEW }, 'Current viewport persp'), ...cams.map((c) => h('option', { value: c, selected: c === cur }, c)));
  }

  /** Image pixel under a client position (null outside the image). */
  private pixelAt(e: PointerEvent): number[] | null {
    const r = this.canvas.getBoundingClientRect(), cw = this.canvas.width, ch = this.canvas.height;
    const k = Math.min(r.width / cw, r.height / ch), x0 = r.left + (r.width - cw * k) / 2, y0 = r.top + (r.height - ch * k) / 2;
    const x = (e.clientX - x0) / k, y = (e.clientY - y0) / k;
    return k > 0 ? [Math.max(0, Math.min(cw, x)), Math.max(0, Math.min(ch, y))] : null;
  }

  /** Shows the region box over the image (pixels → CSS). */
  private placeBox(px: number[]): void {
    const r = this.canvas.getBoundingClientRect(), pr = this.canvas.parentElement!.getBoundingClientRect(), cw = this.canvas.width, ch = this.canvas.height;
    const k = Math.min(r.width / cw, r.height / ch), ox = r.left - pr.left + (r.width - cw * k) / 2, oy = r.top - pr.top + (r.height - ch * k) / 2;
    Object.assign(this.box.style, { display: 'block', left: `${ox + px[0] * k}px`, top: `${oy + px[1] * k}px`, width: `${(px[2] - px[0]) * k}px`, height: `${(px[3] - px[1]) * k}px` });
  }

  private regionDrag(el: HTMLElement): void {
    el.onpointerdown = (e) => {
      if (e.button !== 0) return;
      const a = this.pixelAt(e);
      if (!a) return;
      el.setPointerCapture(e.pointerId);
      let rect: number[] | null = null;
      el.onpointermove = (m) => {
        const b = this.pixelAt(m);
        if (!b) return;
        rect = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map(Math.round);
        if (rect[2] - rect[0] > 2 && rect[3] - rect[1] > 2) this.placeBox(rect);
      };
      el.onpointerup = () => {
        el.onpointermove = el.onpointerup = null;
        if (rect && rect[2] - rect[0] > 2 && rect[3] - rect[1] > 2) {
          this.region = rect;
          this.render();
        } else if (this.region) {
          this.region = null;
          this.box.style.display = 'none';
          this.app.status('Region cleared: the next render covers the whole frame');
        }
      };
    };
  }

  render(s?: KarmaSettings): void {
    this.job?.stop();
    const sc = this.app.scene, cam = s?.camera ?? this.camSel.value;
    const camNode = cam ? sc.node(cam) : null, isCam = camNode?.def.type === 'cam';
    const v = isCam ? null : viewCamera();
    let resx = s?.resx, resy = s?.resy;
    if (!s) {
      const k = +this.resSel.value;
      const base = isCam ? [sc.parm(camNode!, 'resx'), sc.parm(camNode!, 'resy')] : [1280, Math.round(1280 / (v?.aspect ?? 16 / 9))];
      [resx, resy] = base.map((x) => Math.max(1, Math.round(x * k)));
    }
    if (s?.denoise) this.denoise.checked = true;
    if (s?.mblur) this.mb.checked = true;
    if (s) this.ext = null;
    const ext = this.ext;
    const spp = s?.spp ?? ext?.o.spp ?? Math.max(1, +this.spp.value || 1), maxDepth = s?.maxDepth ?? ext?.o.maxDepth ?? 6;
    const engine: Engine = s?.engine === 'cpu' ? 'cpu' : s?.engine ? defaultEngine() : ext?.o.engine ?? (this.engSel.value as Engine);
    try {
      const rs = ext?.rs ?? exportScene(sc, sc.frame, { camera: isCam ? cam : undefined, view: v ?? undefined, resx, resy, dof: s?.dof ?? this.dof.checked, mblur: s?.mblur ?? (this.mb.checked ? 0.5 : 0) });
      if (this.canvas.width !== rs.width || this.canvas.height !== rs.height) {
        this.canvas.width = rs.width, this.canvas.height = rs.height;
        if (this.region) this.region = null, this.box.style.display = 'none';
      }
      const R = this.region;
      if (R) this.placeBox(R);
      this.spp0 = spp;
      this.info.textContent = `Rendering ${ext?.o.label ? ext.o.label + ' ' : ''}${rs.width}×${rs.height}${R ? ' (region)' : ''}…`;
      const req = { scene: rs, spp, maxDepth, ...(R ? { region: R } : {}) }, onP = (p: RenderProgress) => this.show(p);
      const job = (this.job = startRender(engine, req, onP));
      job.done.then((p) => {
        if (p || this.job !== job || !job.error) return;
        if (job instanceof RenderJob) return void (this.info.textContent = 'Render failed: ' + job.error);
        this.app.status(`GPU render failed (${job.error}); rendering on the CPU`, 'warn');
        this.job = new RenderJob(req, onP);
      });
    } catch (e) {
      this.info.textContent = 'Render failed: ' + (e as Error).message;
    }
  }

  private show(p: RenderProgress, again = false): void {
    this.last = p;
    const aov = this.aovSel.value as AovName, dn = this.denoise.checked && aov === 'beauty', now = performance.now();
    // the denoiser costs ~100 ms per megapixel: refresh it at most once a second while rendering
    const skip = dn && !p.done && !again && now - this.denoisedAt < 1000;
    if (!skip) {
      const px = p.frame && (aov !== 'beauty' || dn) ? develop(p.frame, aov, { denoise: dn }) : p.pixels;
      if (dn) this.denoisedAt = performance.now();
      const img = new ImageData(px as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), R = this.region, g = this.canvas.getContext('2d')!;
      if (R) g.putImageData(img, 0, 0, R[0], R[1], R[2] - R[0], R[3] - R[1]); // a region render keeps the rest of the image
      else g.putImageData(img, 0, 0);
    }
    const eng = this.job instanceof RenderJob ? 'CPU' : 'XPU';
    this.info.textContent = `${eng} · ${p.samples}/${this.spp0} spp · ${(p.ms / 1000).toFixed(1)} s · ${p.width}×${p.height}${this.region ? ' · region' : ''}${p.done ? ' · done' : ''}`;
    if (this.statsBox.checked) this.statsLine.textContent = this.statsText(p, eng);
  }

  private statsText(p: RenderProgress, eng: string): string {
    const st = p.stats ?? {}, R = this.region, px = R ? (R[2] - R[0]) * (R[3] - R[1]) : p.width * p.height;
    const renderS = (st.renderMs ?? p.ms - (st.setupMs ?? 0)) / 1000, rate = renderS > 0 ? (px * p.samples) / renderS / 1e6 : 0;
    const n = (k: string) => (st[k] ?? 0).toLocaleString(), ms = (k: string) => (st[k] !== undefined ? `${Math.round(st[k])} ms` : '–');
    return [
      `${eng}${st.workers ? ` (${st.workers} workers)` : ''} · ${p.width}×${p.height}${R ? ` region ${R[2] - R[0]}×${R[3] - R[1]}` : ''} · ${p.samples}/${this.spp0} spp · ${rate.toFixed(2)} M camera samples/s`,
      `triangles ${n('triangles')} · spheres ${n('spheres')} · tubes ${n('tubes')} · instances ${n('instances')} of ${n('payloads')} payloads · lights ${n('lights')}`,
      `setup ${ms('setupMs')} (BVH ${ms('buildMs')}${st.compileMs !== undefined ? `, shader ${ms('compileMs')}` : ''}) · render ${(renderS).toFixed(1)} s${st.gpuMB ? ` · GPU data ${st.gpuMB.toFixed(1)} MB` : ''}`,
    ].join('\n');
  }

  private stop(): void {
    if (!this.job) return;
    this.job.stop();
    this.job = null;
    if (this.last && !this.last.done) this.info.textContent += ' · stopped';
  }

  private snapshot(): void {
    if (!this.last) return this.app.status('Nothing rendered yet', 'warn');
    const img = this.canvas.getContext('2d')!.getImageData(0, 0, this.canvas.width, this.canvas.height);
    const snap: Snap = { img, label: `${new Date().toLocaleTimeString()} · ${this.info.textContent}` };
    this.snaps.unshift(snap);
    this.snaps.length = Math.min(this.snaps.length, MAX_SNAPS);
    this.drawStrip();
    this.app.status('Snapshot taken: click it below the image to compare (A/B wipe)');
  }

  private drawStrip(): void {
    this.strip.style.display = this.snaps.length ? 'flex' : 'none';
    this.strip.replaceChildren(...this.snaps.map((s, i) => {
      const c = h('canvas', { width: s.img.width, height: s.img.height, style: S({ height: '48px', cursor: 'pointer', outline: s === this.compare ? '2px solid #ffd54a' : '1px solid #444' }) });
      c.getContext('2d')!.putImageData(s.img, 0, 0);
      const pick = () => { this.compare = this.compare === s ? null : s; this.drawStrip(); this.drawCompare(); };
      return h('button', { role: 'listitem', title: `B: ${s.label} (click to compare; right-click to delete)`, 'aria-label': `Snapshot ${i + 1}`, style: S({ padding: '0', background: 'none', border: 'none' }), onclick: pick,
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.snaps.splice(this.snaps.indexOf(s), 1); if (this.compare === s) this.compare = null; this.drawStrip(); this.drawCompare(); } }, c);
    }));
  }

  /** B (the snapshot) left of the wipe, A (the live render) right of it. */
  private drawCompare(): void {
    const b = this.compare, on = !!b;
    this.wipe.style.display = this.bCanvas.style.display = this.wipeLine.style.display = on ? '' : 'none';
    if (!b) return;
    if (this.bCanvas.width !== b.img.width || this.bCanvas.height !== b.img.height) this.bCanvas.width = b.img.width, this.bCanvas.height = b.img.height;
    this.bCanvas.getContext('2d')!.putImageData(b.img, 0, 0);
    const w = +this.wipe.value;
    this.bCanvas.style.clipPath = `inset(0 ${100 - w}% 0 0)`;
    this.wipeLine.style.left = `${w}%`;
  }

  private save(): void {
    if (!this.last) return this.app.status('Nothing rendered yet', 'warn');
    this.canvas.toBlob((b) => b && download(`render.${String(this.app.scene.frame).padStart(4, '0')}.png`, b), 'image/png');
  }
}

registerPane({
  id: 'renderview', label: 'Render View',
  create(host, app) {
    const v = new RenderView(host, app);
    return { dispose: () => v.dispose(), onShow: () => v.onShow() };
  },
});

menuContributions.Render.push((app) => [
  { label: 'Render Current View', action: () => renderCurrentView() },
  {
    label: 'Create Karma ROP',
    action: () => {
      const out = app.scene.mgr('out');
      const cam = app.scene.objects().find((n) => n.def.type === 'cam');
      const n = out.add('karma', { parms: { camera: cam?.path() ?? '' }, x: out.list().length * 30, y: out.list().length * 60 });
      app.setCwd(out);
      app.select([n]);
      app.changed();
      app.status(`Created ${n.path()}`);
    },
  },
]);
