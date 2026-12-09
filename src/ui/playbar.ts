import type { App } from '../app.ts';
import { h } from './dom.ts';

/** Houdini-style playbar: transport buttons, frame field, time ruler with keys, range, realtime toggle. */
export function buildPlaybar(app: App): HTMLElement {
  const sc = () => app.scene;
  const btn = (label: string, title: string, fn: () => void) => {
    const b = h('button', { className: 'pb-btn', title, 'aria-label': title }, label);
    b.addEventListener('click', fn);
    return b;
  };
  const keyFrames = (): number[] => {
    const n = app.current;
    if (!n) return [];
    return [...new Set(Object.values(n.channels).flatMap((ks) => ks.map((k) => k.f)))].sort((a, b) => a - b);
  };
  const jumpKey = (dir: 1 | -1) => {
    const f = sc().frame, ks = keyFrames();
    const t = dir > 0 ? ks.find((k) => k > f) : [...ks].reverse().find((k) => k < f);
    if (t !== undefined) app.setFrame(t);
  };
  const play = btn('▶', 'Play forward', () => app.play(app.playing === 1 ? 0 : 1));
  const rev = btn('◀', 'Play backward', () => app.play(app.playing === -1 ? 0 : -1));
  const frameIn = h('input', { type: 'number', className: 'pb-frame', 'aria-label': 'Current frame' });
  frameIn.addEventListener('change', () => app.setFrame(+frameIn.value));
  const startIn = h('input', { type: 'number', className: 'pb-range', 'aria-label': 'Start frame', title: 'Start frame' });
  const endIn = h('input', { type: 'number', className: 'pb-range', 'aria-label': 'End frame', title: 'End frame' });
  const setRange = () => {
    const a = Math.round(+startIn.value), b = Math.round(+endIn.value);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) sc().range = [a, b];
    app.commit();
    app.setFrame(sc().frame);
    draw();
  };
  startIn.addEventListener('change', setRange);
  endIn.addEventListener('change', setRange);
  const real = h('button', { className: 'pb-btn on', title: 'Realtime playback', 'aria-label': 'Realtime playback', 'aria-pressed': true }, '⏱');
  real.addEventListener('click', () => { app.realtime = !app.realtime; real.classList.toggle('on', app.realtime); real.setAttribute('aria-pressed', String(app.realtime)); });
  const fps = h('select', { className: 'pb-fps', 'aria-label': 'Frames per second' }, ...[12, 15, 24, 25, 30, 48, 50, 60].map((f) => h('option', { value: String(f) }, `${f} fps`)));
  fps.addEventListener('change', () => { sc().fps = +fps.value; sc().touch(); app.changed(); });

  const ruler = h('canvas', { className: 'pb-ruler', 'aria-label': 'Timeline' });
  const draw = () => {
    const r = ruler.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    ruler.width = Math.max(1, r.width * dpr);
    ruler.height = Math.max(1, r.height * dpr);
    const g = ruler.getContext('2d');
    if (!g) return;
    g.scale(dpr, dpr);
    const [a, b] = sc().range, w = r.width, ht = r.height;
    const x = (f: number) => 8 + ((f - a) / Math.max(1, b - a)) * (w - 16);
    g.fillStyle = '#262626';
    g.fillRect(0, 0, w, ht);
    const span = b - a, step = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => (span / s) * 40 < w) ?? 1000;
    g.font = '10px system-ui, sans-serif';
    g.textAlign = 'center';
    for (let f = Math.ceil(a / step) * step; f <= b; f += step) {
      g.fillStyle = '#5a5a5a';
      g.fillRect(Math.round(x(f)), ht - 9, 1, 9);
      g.fillStyle = '#9a9a9a';
      g.fillText(String(f), x(f), ht - 12);
    }
    if (step > 1) for (let f = Math.ceil(a / (step / 5)) * (step / 5); f <= b; f += step / 5) { g.fillStyle = '#444'; g.fillRect(Math.round(x(f)), ht - 4, 1, 4); }
    for (const k of keyFrames()) { g.fillStyle = '#e8483a'; g.fillRect(Math.round(x(k)) - 1, 2, 3, ht - 4); }
    const f = sc().frame;
    g.fillStyle = '#3d8bff';
    g.fillRect(Math.round(x(f)) - 1, 0, 2, ht);
  };
  const scrubTo = (clientX: number) => {
    const r = ruler.getBoundingClientRect(), [a, b] = sc().range;
    app.setFrame(a + ((clientX - r.left - 8) / (r.width - 16)) * (b - a));
  };
  ruler.addEventListener('pointerdown', (e) => {
    ruler.setPointerCapture(e.pointerId);
    scrubTo(e.clientX);
    const move = (m: PointerEvent) => scrubTo(m.clientX);
    ruler.addEventListener('pointermove', move);
    ruler.addEventListener('pointerup', () => ruler.removeEventListener('pointermove', move), { once: true });
  });
  new ResizeObserver(draw).observe(ruler);

  const sync = () => {
    frameIn.value = String(sc().frame);
    startIn.value = String(sc().range[0]);
    endIn.value = String(sc().range[1]);
    fps.value = String(sc().fps);
    play.textContent = app.playing === 1 ? '⏸' : '▶';
    rev.textContent = app.playing === -1 ? '⏸' : '◀';
    play.classList.toggle('on', app.playing === 1);
    rev.classList.toggle('on', app.playing === -1);
    draw();
  };
  for (const evt of ['frame', 'playing', 'loaded', 'selection', 'changed'] as const) app.on(evt, sync);

  // playback loop
  let last = 0;
  const tick = (now: number) => {
    if (app.playing) {
      if (!app.realtime || now - last >= 1000 / sc().fps - 2) {
        last = now;
        const [a, b] = sc().range;
        const f = sc().frame + app.playing;
        app.setFrame(f > b ? a : f < a ? b : f);
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const bar = h('div', { className: 'playbar' },
    h('div', { className: 'pb-group' },
      btn('⏮', 'Jump to start', () => app.setFrame(sc().range[0])),
      btn('⇤', 'Previous keyframe', () => jumpKey(-1)),
      btn('◂', 'Step back', () => app.setFrame(sc().frame - 1)),
      rev,
      btn('■', 'Stop', () => app.play(0)),
      play,
      btn('▸', 'Step forward', () => app.setFrame(sc().frame + 1)),
      btn('⇥', 'Next keyframe', () => jumpKey(1)),
      btn('⏭', 'Jump to end', () => app.setFrame(sc().range[1]))),
    frameIn, ruler, startIn, endIn, real, fps);
  queueMicrotask(sync);
  return bar;
}
