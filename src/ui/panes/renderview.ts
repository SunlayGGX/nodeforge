// Render View pane: progressive path-traced render of a scene camera or the Scene View camera, on the GPU or CPU,
// with AOV display, denoising and IPR (re-render on scene changes).
import type { App } from '../../app.ts';
import { ropHooks, type KarmaSettings } from '../../nodes/rop.ts';
import { AOVS, develop, type AovName } from '../../render/aov.ts';
import { defaultEngine, RenderJob, startRender, type Engine, type Job } from '../../render/client.ts';
import { gpuAvailable } from '../../render/gpu.ts';
import { exportScene } from '../../render/scene_export.ts';
import type { RenderProgress } from '../../render/worker.ts';
import { download, h } from '../dom.ts';
import { viewCamera } from '../material_view.ts';
import { openPane, registerPane } from '../panes.ts';
import { menuContributions } from '../shell.ts';

/** h() types `style` as a full CSSStyleDeclaration; it accepts partial objects at runtime. */
const S = (s: Partial<CSSStyleDeclaration>) => s as CSSStyleDeclaration;

const VIEW = ''; // camera menu value for the Scene View camera
let pending: { s?: KarmaSettings } | null = null;
let live: RenderView | null = null;

/** Opens the Render View and renders the current view (or a Karma ROP's settings). */
export function renderCurrentView(s?: KarmaSettings): void {
  pending = { s };
  openPane('renderview');
  live?.onShow();
}
ropHooks.renderView = renderCurrentView;

class RenderView {
  private app: App;
  private job: Job | null = null;
  private canvas = h('canvas', { width: 640, height: 360, style: S({ width: '100%', height: '100%', objectFit: 'contain' }) });
  private camSel = h('select', { title: 'Camera', 'aria-label': 'Camera' });
  private engSel = h('select', { title: 'Render engine', 'aria-label': 'Render engine' },
    h('option', { value: 'gpu', disabled: !gpuAvailable() }, 'XPU (GPU)'), h('option', { value: 'cpu' }, 'CPU'));
  private resSel = h('select', { title: 'Resolution scale', 'aria-label': 'Resolution scale' }, ...[1, 0.5, 0.25].map((v) => h('option', { value: String(v), selected: v === 0.5 }, `${v * 100}%`)));
  private aovSel = h('select', { title: 'Displayed AOV', 'aria-label': 'Displayed AOV' }, ...AOVS.map((a) => h('option', { value: a }, a[0].toUpperCase() + a.slice(1))));
  private spp = h('input', { type: 'number', value: '64', min: '1', max: '4096', title: 'Samples per pixel', 'aria-label': 'Samples per pixel', style: S({ width: '56px' }) });
  private ipr = h('input', { type: 'checkbox', title: 'Interactive: re-render when the scene changes' });
  private dof = h('input', { type: 'checkbox', title: "Depth of field from the camera's F-Stop and Focus Distance" });
  private denoise = h('input', { type: 'checkbox', title: 'Denoise (edge-aware à-trous filter guided by albedo and normals)' });
  private info = h('span', { className: 'muted', role: 'status' }, 'Press Render');
  private last: RenderProgress | null = null;
  private spp0 = 0;
  private denoisedAt = 0;
  private timer = 0;
  private off: (() => void)[] = [];

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    this.engSel.value = defaultEngine();
    const btn = (label: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, label);
    const check = (box: HTMLInputElement, label: string) => h('label', { title: box.title }, box, ' ' + label);
    const redisplay = () => this.last && this.show(this.last, true);
    this.aovSel.onchange = redisplay;
    this.denoise.onchange = redisplay;
    const bar = h('div', { role: 'toolbar', 'aria-label': 'Render', style: S({ display: 'flex', gap: '6px', alignItems: 'center', padding: '4px 6px', flexWrap: 'wrap' }) },
      btn('▶ Render', 'Render (restart)', () => this.render()), btn('■ Stop', 'Stop rendering', () => this.stop()),
      this.engSel, this.camSel, this.resSel, h('label', { title: 'Samples per pixel' }, 'Samples ', this.spp),
      check(this.ipr, 'IPR'), check(this.dof, 'DOF'), this.aovSel, check(this.denoise, 'Denoise'),
      btn('Save Image', 'Save the displayed image as PNG', () => this.save()), this.info);
    const view = h('div', { style: S({ flex: '1', minHeight: '0', background: '#1b1b1b', padding: '4px' }) }, this.canvas);
    host.append(bar, view);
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
    this.render(p.s);
  }

  private refreshCams(): void {
    const cur = this.camSel.value;
    const cams = this.app.scene.objects().filter((n) => n.def.type === 'cam').map((n) => n.path());
    this.camSel.replaceChildren(h('option', { value: VIEW }, 'Current viewport persp'), ...cams.map((c) => h('option', { value: c, selected: c === cur }, c)));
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
    const spp = s?.spp ?? Math.max(1, +this.spp.value || 1), maxDepth = s?.maxDepth ?? 6;
    const engine: Engine = s?.engine === 'cpu' ? 'cpu' : s?.engine ? defaultEngine() : (this.engSel.value as Engine);
    try {
      const rs = exportScene(sc, sc.frame, { camera: isCam ? cam : undefined, view: v ?? undefined, resx, resy, dof: s?.dof ?? this.dof.checked });
      this.canvas.width = rs.width;
      this.canvas.height = rs.height;
      this.spp0 = spp;
      this.info.textContent = `Rendering ${rs.width}×${rs.height}, ${(rs.pos.length / 9).toLocaleString()} triangles…`;
      const req = { scene: rs, spp, maxDepth }, onP = (p: RenderProgress) => this.show(p);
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
      this.canvas.getContext('2d')!.putImageData(new ImageData(px as Uint8ClampedArray<ArrayBuffer>, p.width, p.height), 0, 0);
    }
    const eng = this.job instanceof RenderJob ? 'CPU' : 'XPU';
    this.info.textContent = `${eng} · ${p.samples}/${this.spp0} spp · ${(p.ms / 1000).toFixed(1)} s · ${p.width}×${p.height}${p.done ? ' · done' : ''}`;
  }

  private stop(): void {
    if (!this.job) return;
    this.job.stop();
    this.job = null;
    if (this.last && !this.last.done) this.info.textContent += ' · stopped';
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
