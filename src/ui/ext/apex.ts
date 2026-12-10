// UI extensions of the apex pack: the Rig Animate State (control drawing, picking, dragging, Set Key) and the
// Motion Mixer pane. Imported from src/ui/panes/extra.ts.
import './apex.css';
import * as THREE from 'three';
import type { App } from '../../app.ts';
import type { Geometry } from '../../core/geometry.ts';
import { removeInstance, type Node, type Scene } from '../../core/scene.ts';
import { CONTROLS_KEY, ensureRigParms, rigOf, rotateParm, type EvalControl } from '../../apex/graph.ts';
import { drag, h, isTyping } from '../dom.ts';
import { openPane, registerPane } from '../panes.ts';
import { menuContributions } from '../shell.ts';
import { appendToObject, registerShelfTool } from '../shelf_registry.ts';
import { viewportHooks, type PointerContext, type PointerDrag } from '../viewport_hooks.ts';

// ================================================================================ rig animate state

/** On / off, selected control names, and the Rig Evaluate node last worked on. */
const st = { on: false, sel: new Set<string>(), path: '' };
const isEval = (n: Node) => n.type === 'sop/rigevaluate';
const objectOf = (n: Node): Node | null => {
  let o = n.parent?.owner ?? null;
  while (o && o.context !== 'obj') o = o.parent?.owner ?? null;
  return o;
};

/** Rig Evaluate node the state works on: selected, else the last one, else one in the current network, else the first in the scene. */
function target(app: App): { node: Node; obj: Node } | null {
  const last = st.path ? app.scene.node(st.path) : null;
  const node = app.selection.find(isEval) ?? (last && isEval(last) ? last : undefined) ?? app.cwd.list().find(isEval) ?? [...app.scene.walk()].find(isEval);
  const obj = node ? objectOf(node) : null;
  if (!node || !obj) return null;
  st.path = node.path();
  return { node, obj };
}

const cooked = (sc: Scene, node: Node, frame: number) => sc.cook(node, frame) as Geometry;
const visibleControls = (g: Geometry) => ((g.detail[CONTROLS_KEY] ?? []) as EvalControl[]).filter((c) => !c.hidden);

/** Line segments of a control shape in control space. */
function shapeLines(c: EvalControl): number[] {
  const s = c.size, out: number[] = [], u = new THREE.Vector3(), w = new THREE.Vector3();
  const push = (...v: THREE.Vector3[]) => v.forEach((p) => out.push(p.x, p.y, p.z));
  /** u, w: unit vectors perpendicular to n and each other. */
  const basis = (n: THREE.Vector3) => {
    u.set(Math.abs(n.x) > 0.9 ? 0 : 1, Math.abs(n.x) > 0.9 ? 1 : 0, 0);
    u.addScaledVector(n, -u.dot(n)).normalize();
    w.crossVectors(n, u);
  };
  const ring = (n: THREE.Vector3) => {
    basis(n);
    const at = (k: number) => u.clone().multiplyScalar(Math.cos((k / 32) * Math.PI * 2) * s).addScaledVector(w, Math.sin((k / 32) * Math.PI * 2) * s);
    for (let k = 0; k < 32; k++) push(at(k), at(k + 1));
  };
  const ax = new THREE.Vector3().fromArray(c.axis ?? [0, 1, 0]).normalize();
  if (c.shape === 'circle') ring(ax);
  else if (c.shape === 'sphere') [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)].forEach(ring);
  else if (c.shape === 'box') {
    const v = (i: number) => new THREE.Vector3(i & 1 ? s : -s, i & 2 ? s : -s, i & 4 ? s : -s);
    for (let i = 0; i < 8; i++) for (const b of [1, 2, 4]) if (!(i & b)) push(v(i), v(i | b));
  } else {
    basis(ax);
    const tip = ax.clone().multiplyScalar(2 * s), back = ax.clone().multiplyScalar(1.4 * s);
    push(new THREE.Vector3(), tip);
    for (const d of [u, w, u.clone().negate(), w.clone().negate()]) push(tip, back.clone().addScaledVector(d, 0.35 * s));
  }
  return out;
}

const SEL = [1, 1, 0.5];
/** All visible controls as one line object, drawn on top of the geometry. */
function drawControls(ctrls: EvalControl[]): THREE.Object3D[] {
  const pos: number[] = [], col: number[] = [], m = new THREE.Matrix4(), v = new THREE.Vector3();
  for (const c of ctrls) {
    m.fromArray(c.xform);
    const lines = shapeLines(c), color = st.sel.has(c.name) ? SEL : c.color;
    for (let i = 0; i < lines.length; i += 3) {
      v.set(lines[i], lines[i + 1], lines[i + 2]).applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
      col.push(color[0], color[1], color[2]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const obj = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
  obj.renderOrder = 10;
  return [obj];
}

viewportHooks.geometry.push((_geo, ctx) => {
  const app = viewportHooks.app;
  if (!st.on || !app) return [];
  const t = target(app);
  return t && t.obj === ctx.obj ? drawControls(visibleControls(cooked(ctx.scene, t.node, ctx.frame))) : [];
});

/** Nearest control along an object-space ray within its size (or a few pixels' worth of distance). */
// shortcut: every shape picks as a sphere around its centre, so overlapping controls go to the nearest; pick against the drawn lines if rigs get dense
function pickControl(ctrls: EvalControl[], ray: THREE.Ray): EvalControl | null {
  let best: EvalControl | null = null, bestT = Infinity;
  const p = new THREE.Vector3();
  for (const c of ctrls) {
    p.set(c.xform[12], c.xform[13], c.xform[14]);
    const t = p.clone().sub(ray.origin).dot(ray.direction);
    if (t > 0 && t < bestT && ray.distanceToPoint(p) < Math.max(c.size * 1.15, t * 0.015)) (best = c), (bestT = t);
  }
  return best;
}

const round = (x: number) => Math.round(x * 1e5) / 1e5;
/** Sets a vector control parameter; channels that already have keys get a key at the current frame (auto-key). */
function setVec(app: App, node: Node, name: string, v: number[]): void {
  const sc = app.scene;
  try {
    v.forEach((x, k) => node.channels[name + 'xyz'[k]]?.length && sc.setKey(node, name + 'xyz'[k], sc.frame, x));
    sc.setParm(node, name, v);
    app.changed(false);
  } catch (e) {
    app.status((e as Error).message, 'error');
  }
}

/** Drag on a control: FK (rotate-only) controls turn with a screen-space trackball, others move on a view plane. Ctrl+drag rotates. */
function dragControl(ctx: PointerContext, node: Node, c: EvalControl, e: PointerEvent, inv: THREE.Matrix4, ray: THREE.Ray): PointerDrag {
  const app = ctx.app, rig = rigOf(cooked(ctx.scene, node, ctx.frame));
  if (rig) ensureRigParms(node, rig, (n) => n === c.name + '_t' || n === c.name + '_r');
  const space = new THREE.Matrix4().fromArray(c.space), xf = new THREE.Matrix4().fromArray(c.xform);
  const done = { up: () => app.changed() };
  ctx.camera.updateMatrixWorld();
  if (c.channels === 'r' || (c.channels === 'tr' && (e.ctrlKey || e.metaKey))) {
    const q0 = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(xf));
    const right = new THREE.Vector3().setFromMatrixColumn(ctx.camera.matrixWorld, 0).transformDirection(inv);
    const up = new THREE.Vector3().setFromMatrixColumn(ctx.camera.matrixWorld, 1).transformDirection(inv);
    return {
      ...done,
      move: (m) => {
        const dx = m.clientX - e.clientX, dy = m.clientY - e.clientY, len = Math.hypot(dx, dy);
        if (len < 1) return;
        const q = new THREE.Quaternion().setFromAxisAngle(up.clone().multiplyScalar(dx).addScaledVector(right, dy).normalize(), len * 0.01).multiply(q0);
        setVec(app, node, c.name + '_r', rotateParm(space, q));
      },
    };
  }
  const p0 = new THREE.Vector3().setFromMatrixPosition(xf), n = ctx.camera.getWorldDirection(new THREE.Vector3()).transformDirection(inv);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, p0), hit0 = ray.intersectPlane(plane, new THREE.Vector3()), toSpace = space.clone().invert();
  if (!hit0) return done;
  return {
    ...done,
    move: (_m, r) => {
      const hit = r.clone().applyMatrix4(inv).intersectPlane(plane, new THREE.Vector3());
      if (hit) setVec(app, node, c.name + '_t', p0.clone().add(hit.sub(hit0)).applyMatrix4(toSpace).toArray().map(round));
    },
  };
}

viewportHooks.pointer.push((e, ray, ctx) => {
  if (!st.on) return null;
  const t = target(ctx.app);
  if (!t) return null;
  const inv = ctx.scene.worldTransform(t.obj, ctx.frame).invert(), local = ray.clone().applyMatrix4(inv);
  const hit = pickControl(visibleControls(cooked(ctx.scene, t.node, ctx.frame)), local);
  if (!hit) {
    if (st.sel.size && !e.shiftKey) st.sel.clear(), ctx.app.changed(false);
    return null;
  }
  if (e.shiftKey && st.sel.has(hit.name)) st.sel.delete(hit.name);
  else if (e.shiftKey) st.sel.add(hit.name);
  else if (!st.sel.has(hit.name)) st.sel = new Set([hit.name]);
  if (t.node.parent === ctx.app.cwd && !ctx.app.selection.includes(t.node)) ctx.app.select([t.node]);
  ctx.app.status(`${[...st.sel].join(', ') || 'No control'} selected · drag to pose${hit.channels === 'tr' ? ' (Ctrl+drag rotates)' : ''} · K sets keys`);
  ctx.app.changed(false);
  return dragControl(ctx, t.node, hit, e, inv, local);
});

/** Keys the translate / rotate channels of the selected controls at the current frame. */
function setKeys(app: App): void {
  const t = target(app);
  if (!st.on || !t || !st.sel.size) return app.status('Select rig controls first (Edit > Rig Animate State, then click a control)', 'warn');
  const sc = app.scene, f = sc.frame, rig = rigOf(cooked(sc, t.node, f)), names = [...st.sel].flatMap((c) => [c + '_t', c + '_r']);
  try {
    if (rig) ensureRigParms(t.node, rig, (n) => names.includes(n));
    let n = 0;
    for (const name of names) {
      if (!t.node.parmDef(name)) continue;
      (sc.parm(t.node, name) as number[]).forEach((x, k) => (sc.setKey(t.node, name + 'xyz'[k], f, x), n++));
    }
    if (t.node.parent === app.cwd && !app.selection.includes(t.node)) app.select([t.node]);
    app.changed();
    app.status(`Set ${n} keys on ${[...st.sel].join(', ')} at frame ${f}`);
  } catch (e) {
    app.status((e as Error).message, 'error');
  }
}

function toggleState(app: App): void {
  if (st.on) {
    st.on = false;
    st.sel.clear();
    app.status('Rig Animate State off');
    return app.changed(false);
  }
  const t = target(app);
  if (!t) return app.status('No Rig Evaluate node: build a rig (Autorig Builder → Rig Evaluate) first', 'warn');
  st.on = true;
  if (t.node.parent && app.cwd !== t.node.parent) app.setCwd(t.node.parent);
  app.select([t.node]);
  app.status('Rig Animate State: click a control to select it, drag to pose it (Shift adds), K sets keys');
  app.changed(false);
}

// the Scene View has no K binding; take it while the state is on and the pointer is over a Scene View
window.addEventListener('keydown', (e) => {
  const app = viewportHooks.app;
  if (!st.on || !app || e.key.toLowerCase() !== 'k' || e.ctrlKey || e.metaKey || e.altKey || isTyping(e) || !document.querySelector('.pane-sceneview:hover')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  setKeys(app);
});

menuContributions.Edit.push((app) => [
  { label: 'Rig Animate State', checked: st.on, action: () => toggleState(app) },
  { label: 'Set Key on Rig Controls', key: 'K', disabled: !st.on || !st.sel.size, action: () => setKeys(app) },
]);

/** Automation / debugging handle (screenshots, the Python shell). */
Object.assign(globalThis, { nfApex: { state: st, toggle: toggleState, setKeys, hooks: viewportHooks } });

// ================================================================================ Motion Mixer pane

const isMixer = (n: Node) => n.type === 'sop/motionmixer';
const LW = 160; // track label column
const HUES = [205, 30, 140, 280, 0, 60];

registerPane({
  id: 'motionmixer', label: 'Motion Mixer',
  create(host, app) {
    let node: Node | null = null, W = 1;
    const sc = () => app.scene;
    const title = h('span', { className: 'mm-title' });
    const add = h('button', { title: 'Add a track at the current frame' }, '+ Track');
    const ruler = h('div', { className: 'mm-ruler', title: 'Click or drag to set the frame' });
    const lanes = h('div', { className: 'mm-lanes' });
    const head = h('div', { className: 'mm-head' });
    const body = h('div', { className: 'mm-body' }, ruler, lanes, head);
    host.append(h('div', { className: 'mm-bar' }, title, h('span', { className: 'grow' }), h('span', { className: 'muted' }, 'drag blocks to move · edges to trim · top corners set blends'), add), body);

    const range = () => sc().range;
    const X = (f: number) => LW + ((f - range()[0]) / Math.max(1, range()[1] - range()[0])) * (W - LW);
    const perPx = () => Math.max(1, range()[1] - range()[0]) / Math.max(1, W - LW);
    const find = () => {
      const last = node && sc().nodesById.get(node.id) === node ? node : undefined;
      return app.selection.find(isMixer) ?? last ?? app.cwd.list().find(isMixer) ?? [...sc().walk()].find(isMixer) ?? null;
    };
    const set = (parm: string, v: number | string, commit = false) => {
      try {
        sc().setParm(node!, parm, v);
        app.changed(commit);
      } catch (e) {
        app.status((e as Error).message, 'error');
      }
    };

    const ticks = () => {
      const [a, b] = range(), raw = (b - a) / Math.max(1, (W - LW) / 60), p = 10 ** Math.floor(Math.log10(raw || 1));
      const step = [1, 2, 5, 10].map((m) => m * p).find((x) => x >= raw) ?? p * 10;
      const out: HTMLElement[] = [];
      for (let f = Math.ceil(a / step) * step; f <= b; f += step) out.push(h('span', { className: 'mm-tick', style: { left: X(f) + 'px' } }, String(f)));
      return out;
    };

    /** Drag on a block part: changes start / length / blends of track `k` by whole frames. */
    const grab = (e: PointerEvent, k: number, t: Record<string, any>, part: 'move' | 'left' | 'right' | 'in' | 'out') => {
      e.preventDefault();
      e.stopPropagation();
      if (node!.parent === app.cwd && !app.selection.includes(node!)) app.select([node!]);
      drag((m) => {
        const d = Math.round((m.clientX - e.clientX) * perPx());
        if (part === 'move') set('start' + k, t.start + d);
        else if (part === 'right') set('length' + k, Math.max(1, t.length + d));
        else if (part === 'left') {
          const dd = Math.min(d, t.length - 1);
          set('start' + k, t.start + dd);
          set('length' + k, t.length - dd);
        } else if (part === 'in') set('blendin' + k, Math.min(t.length, Math.max(0, t.blendin + d)));
        else set('blendout' + k, Math.min(t.length, Math.max(0, t.blendout - d)));
      }, () => app.changed());
    };

    const render = () => {
      node = find();
      W = body.clientWidth || 600;
      title.textContent = node ? node.path() : 'No Motion Mixer node (Characters shelf > Motion Mixer)';
      add.disabled = !node;
      ruler.replaceChildren(...(node ? ticks() : []));
      head.hidden = !node;
      head.style.left = X(sc().frame) + 'px';
      if (!node) return void lanes.replaceChildren();
      const tracks = sc().parm(node, 'tracks') as Record<string, any>[], weights = (cooked(sc(), node, sc().frame).detail['mixer:weights'] ?? []) as number[];
      lanes.replaceChildren(...tracks.map((t, i) => {
        const k = i + 1, x0 = X(t.start), x1 = X(t.start + t.length), wpx = Math.max(4, x1 - x0), hue = HUES[i % HUES.length];
        const del = h('button', { className: 'mm-del', title: 'Remove track', 'aria-label': `Remove track ${k}` }, '×');
        del.addEventListener('click', () => {
          removeInstance(node!, node!.parmDef('tracks')!, k);
          sc().touch();
          app.changed();
        });
        const part = (cls: string, p: 'left' | 'right' | 'in' | 'out', style: Partial<CSSStyleDeclaration> = {}) => {
          const el = h('div', { className: cls, style });
          el.addEventListener('pointerdown', (e) => grab(e, k, t, p));
          return el;
        };
        const fin = (t.blendin / t.length) * 100, fout = (t.blendout / t.length) * 100;
        const block = h('div', { className: 'mm-block', title: `${t.clip}: frames ${t.start}–${t.start + t.length}, speed ${t.speed}, weight ${t.weight}`, style: { left: x0 + 'px', width: wpx + 'px', background: `hsl(${hue} 45% 55%)` } },
          h('div', { className: 'mm-fade', style: { left: '0', width: fin + '%', background: 'linear-gradient(to right, #000a, transparent)' } }),
          h('div', { className: 'mm-fade', style: { right: '0', width: fout + '%', background: 'linear-gradient(to left, #000a, transparent)' } }),
          h('span', { className: 'mm-name', style: { marginLeft: fin + '%' } }, `${t.clip}${t.speed !== 1 ? ` ×${t.speed}` : ''}`),
          part('mm-edge l', 'left'), part('mm-edge r', 'right'),
          part('mm-bh', 'in', { left: `calc(${fin}% - 4px)` }), part('mm-bh', 'out', { left: `calc(${100 - fout}% - 4px)` }));
        block.addEventListener('pointerdown', (e) => grab(e, k, t, 'move'));
        const pct = Math.round((weights[i] ?? 0) * 100);
        return h('div', { className: 'mm-lane' + (pct ? ' live' : '') },
          h('div', { className: 'mm-label' }, h('b', {}, `${k}. ${t.clip || '—'}`), h('span', { className: 'mm-w', title: 'Weight at the current frame' }, `${pct}%`), del), block);
      }));
    };

    add.addEventListener('click', () => {
      if (!node) return;
      const tracks = sc().parm(node, 'tracks') as Record<string, any>[], last = tracks[tracks.length - 1], k = tracks.length + 1;
      const clip = node.inputs.filter(Boolean).length >= k ? String(k) : last?.clip ?? '1';
      set('tracks', k);
      for (const [p, v] of [['clip', clip], ['start', sc().frame], ['length', 48], ['blendin', 8], ['blendout', 8]] as const) set(p + k, v);
      app.changed();
    });
    ruler.addEventListener('pointerdown', (e) => {
      const r = ruler.getBoundingClientRect(), at = (m: PointerEvent) => app.setFrame(Math.round(range()[0] + (m.clientX - r.left - LW) * perPx()));
      at(e);
      drag(at);
    });
    const ro = new ResizeObserver(render);
    ro.observe(body);
    const off = (['changed', 'selection', 'cwd', 'loaded', 'frame'] as const).map((ev) => app.on(ev, render));
    render();
    return { dispose: () => (off.forEach((f) => f()), ro.disconnect()), onShow: render };
  },
});

// ================================================================================ shelf tools

const tool = (shelf: string, label: string, type: string, icon: string, help: string) =>
  registerShelfTool({ shelf, label, icon, help, requires: `sop/${type}`, run: (app) => void appendToObject(app, type) });
tool('Rigging', 'Autorig Builder', 'autorigbuilder', 'rig', 'Biped rig graph from joint names (append after a rest skeleton)');
tool('Rigging', 'Rig Component', 'rigcomponent', 'rig', 'Add an FK / IK / look-at / spline / constraint component to the rig');
tool('Rigging', 'Rig Controls', 'rigcontrols', 'rig', 'Control shapes, sizes and colors');
tool('Rigging', 'Rig Evaluate', 'rigevaluate', 'rig', 'Pose the skeleton from the rig controls (keyframeable)');
registerShelfTool({ shelf: 'Rigging', label: 'Animate State', icon: 'animate', help: 'Toggle the Rig Animate State: pick and drag rig controls in the Scene View, K sets keys', run: (app) => toggleState(app) });
registerShelfTool({ shelf: 'Rigging', label: 'Autorig Example', icon: 'rig', run: (app) => void app.run('example.Autorig and animate') });
registerShelfTool({
  shelf: 'Characters', label: 'Motion Mixer', icon: 'mixer', requires: 'sop/motionmixer', help: 'Layer motion clips on tracks (append after a Motion Clip) and open the Motion Mixer pane',
  run: (app) => {
    appendToObject(app, 'motionmixer');
    openPane('motionmixer');
  },
});
registerShelfTool({ shelf: 'Characters', label: 'Mixer Example', icon: 'mixer', run: (app) => void app.run('example.Motion mixer') });
