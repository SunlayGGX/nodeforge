// Motion FX View: plots the channels of the selected CHOP nodes (else the /ch display node) over time. Dragging scrubs
// the frame, middle- or Alt-drag pans, the wheel zooms, and clicking a legend entry hides or shows its channel.
import type { App } from '../../app.ts';
import type { Node } from '../../core/scene.ts';
import { sampleClip, type Clip } from '../../nodes/chop.ts';
import { drag, h } from '../dom.ts';
import { registerPane } from '../panes.ts';

const COLORS = ['#ff6b6b', '#7bd88f', '#6cb6ff', '#ffd166', '#c792ea', '#4dd0e1', '#ff9e64', '#f78fb3'];
const PAD = { l: 48, r: 10, t: 8, b: 20 };
const LEGEND_ROWS = 16;
const st = <E extends HTMLElement>(e: E, s: Partial<CSSStyleDeclaration>): E => (Object.assign(e.style, s), e);
/** 1, 2 or 5 times a power of ten, at least `x`. */
const nice = (x: number) => { const p = 10 ** Math.floor(Math.log10(x || 1)); return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= x) ?? 10 * p; };
const fmt = (v: number) => (Math.abs(v) >= 1000 || Number.isInteger(v) ? String(Math.round(v * 1000) / 1000) : v.toFixed(3));

type Series = { key: string; label: string; clip: Clip; chan: string; color: string };

class MotionView {
  private app: App;
  private view = st(h('div'), { flex: '1', position: 'relative', overflow: 'hidden', touchAction: 'none' });
  private canvas = st(h('canvas'), { position: 'absolute', inset: '0', width: '100%', height: '100%' });
  private title = h('span', { className: 'ss-node' });
  private readout = st(h('span', { className: 'muted' }), { marginLeft: 'auto', font: '11px Consolas, ui-monospace, monospace', whiteSpace: 'pre' });
  private series: Series[] = [];
  private hidden = new Set<string>();
  private legend: { key: string; x: number; y: number; w: number }[] = [];
  private shown = '';
  private msg = '';
  private errors: string[] = [];
  private f0 = 1;
  private f1 = 240;
  private v0 = -1;
  private v1 = 1;
  private hoverX: number | null = null;
  private off: (() => void)[] = [];
  private ro = new ResizeObserver(() => this.draw());

  constructor(host: HTMLElement, app: App) {
    this.app = app;
    const home = h('button', { title: 'Frame all visible channels (H)' }, 'Home');
    home.addEventListener('click', () => this.home());
    const hint = st(h('span', { className: 'muted' }, 'drag: scrub · middle/Alt+drag: pan · wheel: zoom (Shift: values) · click legend: hide'), { fontSize: '11px' });
    host.append(h('div', { className: 'ss-bar' }, this.title, home, hint, this.readout), this.view);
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
    this.view.addEventListener('pointerdown', (e) => this.press(e));
    this.view.addEventListener('pointermove', (e) => { this.hoverX = this.local(e)[0]; this.draw(); });
    this.view.addEventListener('pointerleave', () => { this.hoverX = null; this.draw(); });
    this.view.addEventListener('contextmenu', (e) => e.preventDefault());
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

  private press(e: PointerEvent): void {
    const [x, y] = this.local(e), hit = this.legend.find((l) => x >= l.x && x <= l.x + l.w && y >= l.y - 11 && y <= l.y + 3);
    if (e.button === 0 && hit) {
      if (!this.hidden.delete(hit.key)) this.hidden.add(hit.key);
      return this.draw();
    }
    if (e.button > 1) return;
    e.preventDefault();
    if (e.button === 0 && !e.altKey && !e.shiftKey) {
      // scrub: the frame follows the pointer
      this.app.setFrame(this.frameAt(x));
      return drag((m) => this.app.setFrame(this.frameAt(this.local(m)[0])));
    }
    const x0 = e.clientX, y0 = e.clientY, s = [this.f0, this.f1, this.v0, this.v1], [w, hh] = this.plotSize();
    drag((m) => {
      const df = ((m.clientX - x0) / w) * (s[1] - s[0]), dv = ((m.clientY - y0) / hh) * (s[3] - s[2]);
      [this.f0, this.f1, this.v0, this.v1] = [s[0] - df, s[1] - df, s[2] + dv, s[3] + dv];
      this.draw();
    });
  }

  /** The selected CHOP nodes, else the display node of the current (or /ch) CHOP network. */
  private targets(): Node[] {
    const sel = this.app.selection.filter((n) => n.context === 'chop');
    if (sel.length) return sel;
    const d = (this.app.cwd.context === 'chop' ? this.app.cwd : this.app.scene.mgr('ch')).displayNode();
    return d ? [d] : [];
  }

  update(): void {
    const nodes = this.targets(), shown = nodes.map((n) => n.id).join(' ');
    this.series = [];
    this.errors = [];
    for (const n of nodes) {
      const c = this.app.scene.cook(n) as Clip | null;
      if (n.error || !c?.channels) {
        this.errors.push(`${n.name}: ${n.error ?? 'no channels'}`);
        continue;
      }
      for (const chan of Object.keys(c.channels))
        this.series.push({ key: `${n.id}/${chan}`, label: nodes.length > 1 ? `${n.name}/${chan}` : chan, clip: c, chan, color: COLORS[this.series.length % COLORS.length] });
    }
    this.title.textContent = nodes.length ? nodes.map((n) => n.path()).join('  ') : '/ch';
    this.msg = this.series.length ? '' : this.errors[0] ?? (nodes.length ? `${nodes[0].name} has no channels` : 'No channels: create CHOP nodes in /ch');
    if (shown === this.shown) return this.draw();
    this.shown = shown;
    this.home();
  }

  /** Frames the visible channels: their whole frame range and value range. */
  home(): void {
    const vis = this.series.filter((s) => !this.hidden.has(s.key));
    if (vis.length) {
      let lo = Infinity, hi = -Infinity, a = Infinity, b = -Infinity;
      for (const s of vis) {
        (a = Math.min(a, s.clip.start)), (b = Math.max(b, s.clip.end));
        for (const v of s.clip.channels[s.chan]) if (Number.isFinite(v)) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
      }
      if (!(hi > lo)) (lo = (Number.isFinite(lo) ? lo : 0) - 1), (hi = lo + 2);
      const m = (hi - lo) * 0.08;
      [this.f0, this.f1, this.v0, this.v1] = [a, b > a ? b : a + 1, lo - m, hi + m];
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

  /** One channel as a polyline, or as min/max columns when there are several samples per pixel (audio). */
  private curve(g: CanvasRenderingContext2D, s: Series, pw: number): void {
    const c = s.clip, a = c.channels[s.chan], n = a.length;
    g.beginPath();
    if (((this.f1 - this.f0) * c.rate) / pw <= 2) {
      const i0 = Math.max(0, Math.floor((this.f0 - c.start) * c.rate) - 1), i1 = Math.min(n - 1, Math.ceil((this.f1 - c.start) * c.rate) + 1);
      for (let i = i0; i <= i1; i++) {
        const x = this.X(c.start + i / c.rate), y = this.Y(a[i]);
        if (i > i0) g.lineTo(x, y);
        else g.moveTo(x, y);
      }
    } else {
      let first = true;
      for (let px = 0; px < pw; px++) {
        const lo = Math.max(0, Math.ceil((this.frameAt(PAD.l + px) - c.start) * c.rate)), hi = Math.min(n - 1, Math.floor((this.frameAt(PAD.l + px + 1) - c.start) * c.rate));
        if (hi < lo) continue;
        let mn = Infinity, mx = -Infinity;
        for (let i = lo; i <= hi; i++) (mn = Math.min(mn, a[i])), (mx = Math.max(mx, a[i]));
        const x = PAD.l + px + 0.5;
        if (first) (first = false), g.moveTo(x, this.Y(mx));
        else g.lineTo(x, this.Y(mx));
        g.lineTo(x, this.Y(mn));
      }
    }
    g.stroke();
  }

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
    this.legend = [];
    if (this.msg) {
      g.textAlign = 'center';
      g.fillStyle = '#8c8c8c';
      g.fillText(this.msg, PAD.l + pw / 2, PAD.t + ph / 2);
      this.readout.textContent = '';
      return;
    }
    const f = this.hoverX !== null ? this.frameAt(this.hoverX) : this.app.scene.frame, vis = this.series.filter((s) => !this.hidden.has(s.key));
    // curves, current frame, hover line, value dots
    g.save();
    g.beginPath(); g.rect(PAD.l, PAD.t, pw, ph); g.clip();
    g.lineWidth = 1.5;
    for (const s of vis) (g.strokeStyle = s.color), this.curve(g, s, pw);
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
    for (const s of vis) {
      g.fillStyle = s.color;
      g.beginPath(); g.arc(this.X(f), this.Y(sampleClip(s.clip, s.chan, f)), 3, 0, 2 * Math.PI); g.fill();
    }
    g.restore();
    // legend with the values at the readout frame; click an entry to hide or show it
    g.textAlign = 'left';
    g.font = '11px Consolas, ui-monospace, monospace';
    this.series.slice(0, LEGEND_ROWS).forEach((s, k) => {
      const y = PAD.t + 14 + k * 15, off = this.hidden.has(s.key), text = `${s.label}  ${off ? 'hidden' : sampleClip(s.clip, s.chan, f).toFixed(3)}`, w = g.measureText(text).width + 24;
      g.fillStyle = 'rgba(30,30,30,.8)';
      g.fillRect(PAD.l + 6, y - 10, w, 14);
      g.fillStyle = off ? '#555' : s.color;
      g.fillRect(PAD.l + 10, y - 5, 10, 3);
      g.fillStyle = off ? '#777' : '#ddd';
      g.fillText(text, PAD.l + 24, y);
      this.legend.push({ key: s.key, x: PAD.l + 6, y, w });
    });
    g.fillStyle = '#8c8c8c';
    if (this.series.length > LEGEND_ROWS) g.fillText(`+${this.series.length - LEGEND_ROWS} more channels`, PAD.l + 10, PAD.t + 14 + LEGEND_ROWS * 15);
    g.fillStyle = '#ff8080';
    this.errors.forEach((m, k) => g.fillText(m, PAD.l + 10, PAD.t + ph - 8 - k * 14));
    const hid = this.series.length - vis.length;
    this.readout.textContent = `frame ${f.toFixed(1)} · ${this.series.length} channel${this.series.length === 1 ? '' : 's'}${hid ? ` (${hid} hidden)` : ''}`;
  }
}

registerPane({
  id: 'motionfx', label: 'Motion FX View',
  create(host, app) {
    const v = new MotionView(host, app);
    return { dispose: () => v.dispose(), onKey: (e) => v.onKey(e), onShow: () => v.update() };
  },
});
