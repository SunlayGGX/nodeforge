// Animation Editor pane: channel list + graph editor for the keyframes of the selected nodes.
import './parms.css';
import { channelNames, evalChannel, type Key, type Node } from '../../core/scene.ts';
import { drag, h, isTyping } from '../dom.ts';
import { showMenu } from '../menu.ts';
import { registerPane } from '../panes.ts';

type Chan = { node: Node; name: string; color: string; id: string };
type View = { f0: number; f1: number; v0: number; v1: number };
const COMP_COLORS = ['#e8584a', '#62c95a', '#5b8cf0', '#d9c24a'];
const M = { l: 48, r: 8, t: 8, b: 20 }; // plot margins: value labels left, frame ruler bottom
const num = (v: number) => String(Math.round(v * 1e4) / 1e4);
/** Grid step (1, 2, 5 × 10^n) so labels are at least `minPx` apart. */
const nice = (span: number, px: number, minPx: number) => {
  const raw = (span * minPx) / Math.max(1, px), p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? p * 10;
};

registerPane({
  id: 'animeditor', label: 'Animation Editor',
  create(host, app) {
    const sc = () => app.scene;
    const hidden = new Set<string>(); // unscoped channel ids
    const sel = new Set<Key>();
    let chans: Chan[] = [];
    let view: View = { f0: 0, f1: 100, v0: -1, v1: 1 };
    let band: { x0: number; y0: number; x1: number; y1: number } | null = null;
    let W = 1, H = 1;

    const list = h('div', { className: 'ae-list' });
    const cv = h('canvas', { className: 'ae-graph', tabIndex: 0, 'aria-label': 'Graph editor' });
    const fIn = h('input', { type: 'text', 'aria-label': 'Key frame' });
    const vIn = h('input', { type: 'text', 'aria-label': 'Key value' });
    host.append(
      h('div', { className: 'ae-bar' }, h('span', {}, 'Frame'), fIn, h('span', {}, 'Value'), vIn,
        h('span', { className: 'muted ae-hint' }, 'H frame all · F frame selected · wheel zoom (Ctrl: value) · MMB/Alt pan · dbl-click curve adds key')),
      h('div', { className: 'ae-body' }, list, h('div', { className: 'ae-wrap' }, cv)));

    const visible = () => chans.filter((c) => !hidden.has(c.id) && c.node.channels[c.name]?.length);
    const keysOf = (c: Chan) => c.node.channels[c.name] ?? [];
    const X = (f: number) => M.l + ((f - view.f0) / (view.f1 - view.f0)) * (W - M.l - M.r);
    const Y = (v: number) => H - M.b - ((v - view.v0) / (view.v1 - view.v0)) * (H - M.b - M.t);
    const F = (x: number) => view.f0 + ((x - M.l) / (W - M.l - M.r)) * (view.f1 - view.f0);
    const V = (y: number) => view.v0 + ((H - M.b - y) / (H - M.b - M.t)) * (view.v1 - view.v0);
    const local = (e: MouseEvent) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

    // ------------------------------------------------------------------------- channels
    const collect = () => {
      const next: Chan[] = [];
      for (const n of app.selection)
        for (const d of n.allParms()) {
          const names = channelNames(d);
          names.forEach((c, k) => {
            if (n.channels[c]?.length) next.push({ node: n, name: c, color: names.length > 1 ? COMP_COLORS[k] : '#e0a040', id: n.id + ':' + c });
          });
        }
      const changed = next.map((c) => c.id).join() !== chans.map((c) => c.id).join();
      chans = next;
      if (changed) buildList();
    };
    const buildList = () => {
      list.replaceChildren();
      let last: Node | null = null;
      for (const c of chans) {
        if (c.node !== last) list.append(h('div', { className: 'ae-node' }, (last = c.node).name));
        const cb = h('input', { type: 'checkbox', checked: !hidden.has(c.id), 'aria-label': `Show ${c.name}` });
        cb.addEventListener('change', () => { if (cb.checked) hidden.delete(c.id); else hidden.add(c.id); draw(); });
        const sw = h('span', { className: 'ae-sw' });
        sw.style.background = c.color;
        list.append(h('label', { className: 'ae-chan' }, cb, sw, c.name));
      }
      if (!chans.length) list.append(h('div', { className: 'empty' }, app.selection.length ? 'No animated channels. Alt+click a parameter label to set a key.' : 'Select a node.'));
    };

    // ------------------------------------------------------------------------- drawing
    const draw = () => {
      const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1;
      W = Math.max(1, r.width);
      H = Math.max(1, r.height);
      cv.width = W * dpr;
      cv.height = H * dpr;
      const g = cv.getContext('2d');
      if (!g) return;
      g.scale(dpr, dpr);
      const line = (x0: number, y0: number, x1: number, y1: number) => { g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
      g.fillStyle = '#262626';
      g.fillRect(0, 0, W, H);
      const [a, b] = sc().range;
      g.fillStyle = '#2e2e2e';
      g.fillRect(X(a), 0, X(b) - X(a), H - M.b);
      g.font = '10px system-ui, sans-serif';
      g.lineWidth = 1;
      const fs = Math.max(1, nice(view.f1 - view.f0, W - M.l, 50));
      for (let i = Math.ceil(view.f0 / fs); i * fs <= view.f1; i++) {
        g.strokeStyle = '#353535';
        line(Math.round(X(i * fs)) + 0.5, 0, Math.round(X(i * fs)) + 0.5, H - M.b);
      }
      const vs = nice(view.v1 - view.v0, H - M.b - M.t, 28);
      for (let i = Math.ceil(view.v0 / vs); i * vs <= view.v1; i++) {
        g.strokeStyle = i === 0 ? '#4c4c4c' : '#353535';
        line(M.l, Math.round(Y(i * vs)) + 0.5, W, Math.round(Y(i * vs)) + 0.5);
      }
      // curves and keys, clipped to the plot
      g.save();
      g.beginPath();
      g.rect(M.l, 0, W - M.l, H - M.b);
      g.clip();
      for (const c of visible()) {
        const keys = keysOf(c);
        g.strokeStyle = c.color;
        g.lineWidth = 1.5;
        g.beginPath();
        for (let x = M.l; x <= W; x += 2) g.lineTo(x, Y(evalChannel(keys, F(x))));
        g.stroke();
        g.lineWidth = 1;
        g.strokeStyle = '#111';
        for (const k of keys) {
          g.fillStyle = sel.has(k) ? '#ffcc33' : c.color;
          g.fillRect(X(k.f) - 3.5, Y(k.v) - 3.5, 7, 7);
          g.strokeRect(X(k.f) - 3.5, Y(k.v) - 3.5, 7, 7);
        }
      }
      g.restore();
      // rulers
      g.fillStyle = '#2b2b2b';
      g.fillRect(0, H - M.b, W, M.b);
      g.fillRect(0, 0, M.l, H - M.b);
      g.fillStyle = '#929292';
      g.textAlign = 'center';
      const fx = Math.round(X(sc().frame));
      for (let i = Math.ceil(view.f0 / fs); i * fs <= view.f1; i++) if (X(i * fs) > M.l && Math.abs(X(i * fs) - fx) > 20) g.fillText(num(i * fs), X(i * fs), H - 6);
      g.textAlign = 'right';
      for (let i = Math.ceil(view.v0 / vs); i * vs <= view.v1; i++) if (Y(i * vs) > M.t) g.fillText(num(i * vs), M.l - 5, Y(i * vs) + 3);
      // current frame
      if (fx >= M.l) {
        g.fillStyle = '#3d8bff';
        g.fillRect(fx - 1, 0, 2, H - M.b);
        const label = String(sc().frame), tw = g.measureText(label).width + 8;
        g.fillRect(fx - tw / 2, H - M.b + 2, tw, M.b - 4);
        g.fillStyle = '#fff';
        g.textAlign = 'center';
        g.fillText(label, fx, H - 6);
      }
      if (band) {
        g.strokeStyle = '#ffe08a';
        g.setLineDash([4, 3]);
        g.strokeRect(Math.min(band.x0, band.x1) + 0.5, Math.min(band.y0, band.y1) + 0.5, Math.abs(band.x1 - band.x0), Math.abs(band.y1 - band.y0));
        g.setLineDash([]);
      }
      if (!chans.length) {
        g.fillStyle = '#777';
        g.textAlign = 'center';
        g.fillText('No animated channels', (W + M.l) / 2, H / 2);
      }
    };

    const syncFields = () => {
      const ks = [...sel];
      fIn.disabled = ks.length !== 1;
      vIn.disabled = !ks.length;
      fIn.value = ks.length === 1 ? num(ks[0].f) : '';
      vIn.value = ks.length ? num(ks[0].v) : '';
    };
    const refresh = () => {
      const had = chans.length;
      collect();
      syncFields();
      if (!had && chans.length) frame(); // first key set: show it
      else draw();
    };

    // ------------------------------------------------------------------------- framing
    const frame = (only?: Set<Key>) => {
      let f0 = Infinity, f1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      const add = (f: number, v: number) => { f0 = Math.min(f0, f); f1 = Math.max(f1, f); v0 = Math.min(v0, v); v1 = Math.max(v1, v); };
      for (const c of visible()) {
        const keys = keysOf(c);
        for (const k of keys) if (!only || only.has(k)) add(k.f, k.v);
        if (!only && keys.length > 1) // bezier curves can overshoot their keys
          for (let i = 0, a = keys[0].f, b = keys.at(-1)!.f; i <= 100; i++) add(a, evalChannel(keys, a + ((b - a) * i) / 100));
      }
      if (f0 === Infinity) [f0, f1, v0, v1] = [...sc().range, -1, 1];
      if (f1 - f0 < 2) (f0 -= 10), (f1 += 10);
      if (v1 - v0 < 1e-6) (v0 -= 1), (v1 += 1);
      const pf = (f1 - f0) * 0.06, pv = (v1 - v0) * 0.12;
      view = { f0: f0 - pf, f1: f1 + pf, v0: v0 - pv, v1: v1 + pv };
      draw();
    };

    // ------------------------------------------------------------------------- editing
    const commit = (final = true) => { sc().touch(); app.changed(final); };
    /** Sorts edited channels and keeps one key per frame (selected keys win). */
    const normalize = () => {
      for (const c of chans) {
        const byF = new Map<number, Key>();
        for (const k of keysOf(c).sort((a, b) => a.f - b.f)) if (!byF.has(k.f) || sel.has(k)) byF.set(k.f, k);
        if (c.node.channels[c.name]) c.node.channels[c.name] = [...byF.values()];
      }
    };
    const del = () => {
      for (const c of chans) {
        const rest = keysOf(c).filter((k) => !sel.has(k));
        if (rest.length) c.node.channels[c.name] = rest;
        else delete c.node.channels[c.name];
      }
      sel.clear();
      commit();
    };
    const hitKey = (x: number, y: number): Key | null => {
      for (const c of visible()) for (const k of keysOf(c)) if (Math.abs(X(k.f) - x) < 6 && Math.abs(Y(k.v) - y) < 6) return k;
      return null;
    };

    fIn.addEventListener('change', () => {
      const k = [...sel][0], f = Number(fIn.value);
      if (sel.size === 1 && Number.isFinite(f)) { k.f = f; normalize(); commit(); }
    });
    vIn.addEventListener('change', () => {
      const v = Number(vIn.value);
      if (!Number.isFinite(v)) return;
      for (const k of sel) k.v = v;
      commit();
    });

    cv.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); }); // no autoscroll
    cv.addEventListener('pointerdown', (e) => {
      cv.focus();
      const [x, y] = local(e);
      if (e.button === 1 || (e.button === 0 && e.altKey)) { // pan
        const v0 = { ...view };
        drag((m) => {
          const df = ((m.clientX - e.clientX) / (W - M.l - M.r)) * (v0.f1 - v0.f0), dv = ((m.clientY - e.clientY) / (H - M.b - M.t)) * (v0.v1 - v0.v0);
          view = { f0: v0.f0 - df, f1: v0.f1 - df, v0: v0.v0 + dv, v1: v0.v1 + dv };
          draw();
        });
        return;
      }
      if (e.button !== 0) return;
      const hit = y < H - M.b ? hitKey(x, y) : null;
      if (!hit && (y > H - M.b || Math.abs(x - X(sc().frame)) < 4)) { // scrub the current frame
        const go = (m: MouseEvent) => app.setFrame(F(local(m)[0]));
        go(e);
        drag(go);
        return;
      }
      if (!hit) { // box select
        if (!e.shiftKey && !e.ctrlKey) sel.clear();
        band = { x0: x, y0: y, x1: x, y1: y };
        drag((m) => { [band!.x1, band!.y1] = local(m); draw(); }, () => {
          const b = band!, [xa, xb] = [b.x0, b.x1].sort((p, q) => p - q), [ya, yb] = [b.y0, b.y1].sort((p, q) => p - q);
          for (const c of visible()) for (const k of keysOf(c)) if (X(k.f) >= xa && X(k.f) <= xb && Y(k.v) >= ya && Y(k.v) <= yb) sel.add(k);
          band = null;
          syncFields();
          draw();
        });
        draw();
        return;
      }
      if (e.ctrlKey && sel.has(hit)) { sel.delete(hit); syncFields(); draw(); return; }
      if (!sel.has(hit)) { if (!e.shiftKey && !e.ctrlKey) sel.clear(); sel.add(hit); }
      syncFields();
      draw();
      // drag selected keys: frames snap to integers, Shift constrains to the dominant axis
      const start = [...sel].map((k) => ({ k, f: k.f, v: k.v })), f0 = F(x), v0 = V(y);
      let moved = false;
      drag((m) => {
        const [mx, my] = local(m);
        let df = F(mx) - f0, dv = V(my) - v0;
        if (m.shiftKey) { if (Math.abs(m.clientX - e.clientX) > Math.abs(m.clientY - e.clientY)) dv = 0; else df = 0; }
        for (const s of start) { s.k.f = Math.round(s.f + df); s.k.v = s.v + dv; }
        for (const c of chans) keysOf(c).sort((a, b) => a.f - b.f);
        moved = true;
        syncFields();
        commit(false);
      }, () => { if (moved) { normalize(); commit(); } });
    });

    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x, y] = local(e), s = Math.exp(e.deltaY * 0.0015);
      if (e.ctrlKey) { const v = V(y); view.v0 = v + (view.v0 - v) * s; view.v1 = v + (view.v1 - v) * s; }
      else { const f = F(x); view.f0 = f + (view.f0 - f) * s; view.f1 = f + (view.f1 - f) * s; }
      draw();
    }, { passive: false });

    cv.addEventListener('dblclick', (e) => {
      const [x, y] = local(e);
      if (hitKey(x, y)) return;
      let best: Chan | null = null, bd = 8;
      for (const c of visible()) {
        const d = Math.abs(Y(evalChannel(keysOf(c), F(x))) - y);
        if (d < bd) (bd = d), (best = c);
      }
      if (!best) return;
      const f = Math.round(F(x));
      sc().setKey(best.node, best.name, f, evalChannel(keysOf(best), f));
      sel.clear();
      sel.add(keysOf(best).find((k) => k.f === f)!);
      commit();
    });

    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const hit = hitKey(...(local(e) as [number, number]));
      if (hit && !sel.has(hit)) { sel.clear(); sel.add(hit); syncFields(); draw(); }
      const none = !sel.size, ks = [...sel];
      const interp = (i: NonNullable<Key['interp']>, label: string) => ({
        label, checked: !none && ks.every((k) => (k.interp ?? 'bezier') === i), action: () => { ks.forEach((k) => (k.interp = i)); commit(); },
      });
      showMenu([
        { label: 'Interpolation', disabled: none, submenu: [interp('bezier', 'Bezier'), interp('linear', 'Linear'), interp('constant', 'Constant')] },
        { label: 'Flatten Tangents', disabled: none, action: () => { ks.forEach((k) => (k.slope = 0)); commit(); } },
        { label: 'Auto Tangents', disabled: none, action: () => { ks.forEach((k) => delete k.slope); commit(); } },
        { label: 'Delete Keys', key: 'Del', disabled: none, action: del },
        '-',
        { label: 'Frame All', key: 'H', action: () => frame() },
        { label: 'Frame Selected', key: 'F', disabled: none, action: () => frame(sel) },
      ], e.clientX, e.clientY);
    });

    const offs = [
      app.on('selection', () => { sel.clear(); refresh(); frame(); }),
      app.on('loaded', () => { sel.clear(); refresh(); }),
      app.on('changed', refresh),
      app.on('frame', draw),
    ];
    const ro = new ResizeObserver(draw);
    ro.observe(cv);
    collect();
    buildList();
    syncFields();
    frame();

    return {
      dispose: () => { offs.forEach((f) => f()); ro.disconnect(); },
      onShow: draw,
      onKey: (e) => {
        if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return false;
        const k = e.key.toLowerCase();
        if ((k === 'delete' || k === 'backspace') && sel.size) return del(), true;
        if (k === 'h') return frame(), true;
        if (k === 'f') return frame(sel.size ? sel : undefined), true;
        return false;
      },
    };
  },
});
