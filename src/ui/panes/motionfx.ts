// Motion FX View: plots the channels of the current CHOP over its frame range.
import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { sampleClip, type Clip } from '../../nodes/chop.ts';
import { drag, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const COLORS = ['#ff6b6b', '#7bd88f', '#6cb6ff', '#ffd166', '#c792ea', '#4dd0e1', '#ff9e64', '#f78fb3'];
const PAD = { l: 48, r: 10, t: 8, b: 20 };
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);
/** 1, 2 or 5 times a power of ten, at least `x`. */
const nice = (x: number) => { const p = 10 ** Math.floor(Math.log10(x || 1)); return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= x) ?? 10 * p; };
const fmt = (v: number) => (Math.abs(v) >= 1000 || Number.isInteger(v) ? String(Math.round(v * 1000) / 1000) : v.toFixed(3));

class MotionView {
  private app: App;
  private view = st(h('div'), { flex: '1', position: 'relative', overflow: 'hidden', touchAction: 'none' });
  private canvas = st(h('canvas'), { position: 'absolute', inset: '0', width: '100%', height: '100%' });
  private title = h('span', { className: 'ss-node' });
  private readout = st(h('span', { className: 'muted' }), { marginLeft: 'auto', font: '11px Consolas, ui-monospace, monospace', whiteSpace: 'pre', overflow: 'hidden' });
  private node: Node | null = null;
  private clip: Clip | null = null;
  private msg = '';
  private f0 = 1;
  private f1 = 240;
  private v0 = -1;
  private v1 = 1;
  private hoverX: number | null = null;
  private off: (() => void)[] = [];
  private ro = new ResizeObserver(() => this.draw());

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const home = h('button', { title: 'Frame all channels (H)' }, 'Home');
    home.addEventListener('click', () => this.home());
    host.append(h('div', { className: 'ss-bar' }, this.title, home, st(h('span', { className: 'muted' }, 'wheel: zoom time · shift+wheel: zoom values · drag: pan · click: set frame'), { fontSize: '11px' }), this.readout), this.view);
    this.view.append(this.canvas);
    this.view.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x, y] = this.local(e), f = e.deltaY < 0 ? 0.8 : 1.25;
      if (e.shiftKey) {
        const v = this.valAt(y);
        [this.v0, this.v1] = [v + (this.v0 - v) * f, v + (this.v1 - v) * f];
      } else {
        const fr = this.frameAt(x);
        [this.f0, this.f1] = [fr + (this.f0 - fr) * f, fr + (this.f1 - fr) * f];
      }
      this.draw();
    }, { passive: false });
    this.view.addEventListener('pointerdown', (e) => {
      if (e.button > 1) return;
      e.preventDefault();
      const x0 = e.clientX, y0 = e.clientY, s = [this.f0, this.f1, this.v0, this.v1], [w, hh] = this.plotSize();
      let moved = false;
      drag((m) => {
        const dx = m.clientX - x0, dy = m.clientY - y0;
        moved ||= Math.abs(dx) + Math.abs(dy) > 3;
        const df = (dx / w) * (s[1] - s[0]), dv = (dy / hh) * (s[3] - s[2]);
        [this.f0, this.f1, this.v0, this.v1] = [s[0] - df, s[1] - df, s[2] + dv, s[3] + dv];
        this.draw();
      }, (u) => { if (!moved) this.app.setFrame(this.frameAt(this.local(u)[0])); });
    });
    this.view.addEventListener('pointermove', (e) => { this.hoverX = this.local(e)[0]; this.draw(); });
    this.view.addEventListener('pointerleave', () => { this.hoverX = null; this.draw(); });
    this.ro.observe(this.view);
    for (const evt of ['changed', 'frame', 'selection', 'cwd', 'loaded'] as const) this.off.push(app.on(evt, () => this.update()));
    this.update();
  }

  dispose(): void {
    this.off.forEach((f) => f());
    this.ro.disconnect();
  }

  onKey(e: KeyboardEvent): boolean {
    if (e.key !== 'h') return false;
    this.home();
    return true;
  }

  private target(): Node | null {
    const cur = this.app.current;
    if (cur?.context === 'chop') return cur;
    return (this.app.cwd.context === 'chop' ? this.app.cwd : this.app.scene.mgr('ch')).displayNode();
  }

  update(): void {
    const node = this.target(), changed = node !== this.node;
    this.node = node;
    this.title.textContent = node ? node.path() : '/ch';
    this.clip = null;
    if (!node) this.msg = 'No channels: create CHOP nodes in /ch';
    else {
      const c = this.app.scene.cook(node);
      if (node.error) this.msg = `${node.name}: ${node.error}`;
      else if (c?.channels) (this.clip = c), (this.msg = Object.keys(c.channels).length ? '' : `${node.name} has no channels`);
      else this.msg = `${node.name} produced no channels`;
    }
    if (changed) this.home();
    else this.draw();
  }

  /** Frames the whole clip range and value range. */
  home(): void {
    const c = this.clip;
    if (c) {
      let lo = Infinity, hi = -Infinity;
      for (const a of Object.values(c.channels)) for (const v of a) if (Number.isFinite(v)) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
      if (!(hi > lo)) (lo = (Number.isFinite(lo) ? lo : 0) - 1), (hi = lo + 2);
      const m = (hi - lo) * 0.08;
      [this.f0, this.f1, this.v0, this.v1] = [c.start, c.end > c.start ? c.end : c.start + 1, lo - m, hi + m];
    }
    this.draw();
  }

  private local(e: { clientX: number; clientY: number }): [number, number] {
    const r = this.view.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  private plotSize(): [number, number] {
    const r = this.view.getBoundingClientRect();
    return [Math.max(1, r.width - PAD.l - PAD.r), Math.max(1, r.height - PAD.t - PAD.b)];
  }
  private X(f: number): number { return PAD.l + ((f - this.f0) / (this.f1 - this.f0)) * this.plotSize()[0]; }
  private Y(v: number): number { return PAD.t + (1 - (v - this.v0) / (this.v1 - this.v0)) * this.plotSize()[1]; }
  private frameAt(x: number): number { return this.f0 + ((x - PAD.l) / this.plotSize()[0]) * (this.f1 - this.f0); }
  private valAt(y: number): number { return this.v0 + (1 - (y - PAD.t) / this.plotSize()[1]) * (this.v1 - this.v0); }

  draw(): void {
    const r = this.view.getBoundingClientRect(), dpr = devicePixelRatio || 1, W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
    if (this.canvas.width !== W || this.canvas.height !== H) Object.assign(this.canvas, { width: W, height: H });
    const g = this.canvas.getContext('2d')!, [pw, ph] = this.plotSize();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#262626';
    g.fillRect(0, 0, r.width, r.height);
    g.font = '10.5px sans-serif';
    // grid + labels
    const fs = nice(((this.f1 - this.f0) / pw) * 70), vs = nice(((this.v1 - this.v0) / ph) * 36);
    g.lineWidth = 1;
    g.textAlign = 'center';
    for (let f = Math.ceil(this.f0 / fs) * fs; f <= this.f1; f += fs) {
      const x = Math.round(this.X(f)) + 0.5;
      g.strokeStyle = '#323232';
      g.beginPath(); g.moveTo(x, PAD.t); g.lineTo(x, PAD.t + ph); g.stroke();
      g.fillStyle = '#8c8c8c';
      g.fillText(fmt(f), x, r.height - 6);
    }
    g.textAlign = 'right';
    for (let v = Math.ceil(this.v0 / vs) * vs; v <= this.v1; v += vs) {
      const y = Math.round(this.Y(v)) + 0.5;
      g.strokeStyle = Math.abs(v) < vs / 2 ? '#4a4a4a' : '#323232';
      g.beginPath(); g.moveTo(PAD.l, y); g.lineTo(PAD.l + pw, y); g.stroke();
      g.fillStyle = '#8c8c8c';
      g.fillText(fmt(Math.abs(v) < vs / 2 ? 0 : v), PAD.l - 6, y + 3);
    }
    g.strokeStyle = '#444';
    g.strokeRect(PAD.l + 0.5, PAD.t + 0.5, pw, ph);
    const c = this.clip;
    if (!c || this.msg) {
      g.textAlign = 'center';
      g.fillStyle = '#8c8c8c';
      g.fillText(this.msg, PAD.l + pw / 2, PAD.t + ph / 2);
      this.readout.textContent = '';
      return;
    }
    // curves
    g.save();
    g.beginPath(); g.rect(PAD.l, PAD.t, pw, ph); g.clip();
    const names = Object.keys(c.channels);
    names.forEach((n, k) => {
      const a = c.channels[n];
      g.strokeStyle = COLORS[k % COLORS.length];
      g.lineWidth = 1.5;
      g.beginPath();
      for (let i = 0; i < a.length; i++) {
        const x = this.X(c.start + i / c.rate), y = this.Y(a[i]);
        if (i) g.lineTo(x, y); else g.moveTo(x, y);
      }
      g.stroke();
    });
    // current frame and hover line
    const fx = Math.round(this.X(this.app.scene.frame)) + 0.5;
    g.strokeStyle = '#e8a33d';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(fx, PAD.t); g.lineTo(fx, PAD.t + ph); g.stroke();
    if (this.hoverX !== null) {
      g.strokeStyle = 'rgba(255,255,255,.35)';
      g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(this.hoverX + 0.5, PAD.t); g.lineTo(this.hoverX + 0.5, PAD.t + ph); g.stroke();
      g.setLineDash([]);
    }
    g.restore();
    // legend
    g.textAlign = 'left';
    names.slice(0, 16).forEach((n, k) => {
      const y = PAD.t + 14 + k * 15;
      g.fillStyle = 'rgba(30,30,30,.75)';
      g.fillRect(PAD.l + 6, y - 10, g.measureText(n).width + 24, 14);
      g.fillStyle = COLORS[k % COLORS.length];
      g.fillRect(PAD.l + 10, y - 5, 10, 3);
      g.fillStyle = '#ddd';
      g.fillText(n, PAD.l + 24, y);
    });
    const f = this.hoverX !== null ? this.frameAt(this.hoverX) : this.app.scene.frame;
    this.readout.textContent = `f ${f.toFixed(1)}  ` + names.slice(0, 6).map((n) => `${n} ${sampleClip(c, n, f).toFixed(3)}`).join('  ');
  }
}

registerPane({
  id: 'motionfx', label: 'Motion FX View',
  create(host, app) {
    const v = new MotionView(host, app);
    return { dispose: () => v.dispose(), onKey: (e) => v.onKey(e), onShow: () => v.update() };
  },
});
