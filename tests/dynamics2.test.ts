import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, type Node } from '../src/core/scene.ts';
import { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { buildDop } from '../src/nodes/dynamics2.ts';
import { MpmSim, svd3, svdOut } from '../src/sim2/mpm.ts';

type DopSpec = Parameters<typeof buildDop>[1];

/** /obj/geo1 with a sphere emitter (and a box) feeding a DOP Network SOP built from `dop`. */
function dopScene(dop?: DopSpec, parms: Record<string, any> = {}) {
  const s = new Scene(), net = s.obj.add('geo').net!;
  const sphere = net.add('sphere', { parms: { rad: [0.2, 0.2, 0.2], t: [0, 1, 0], rows: 6, cols: 8 } });
  const box = net.add('box', { parms: { size: [1, 0.4, 1], t: [0, 0.2, 0] } });
  const dopnet = net.add('dopnet', { parms });
  net.connect(sphere, dopnet, 0), net.connect(box, dopnet, 1);
  if (dop) buildDop(dopnet.net!, dop);
  return { s, dopnet };
}

function cookOk(s: Scene, n: Node, f: number): Geometry {
  const g = s.cook(n, f);
  assert.equal(n.error, undefined, n.error);
  for (const c of n.net?.list() ?? []) assert.equal(c.error, undefined, `${c.name}: ${c.error}`);
  return g;
}

const chain = (extra: DopSpec = {}, post = 'popsource1'): DopSpec => ({
  popobject1: { type: 'popobject', x: 0, y: 0 },
  popsource1: { type: 'popsource', x: 200, y: 0, parms: { constantrate: 240, initvel: 'set', v: [1, 3, 0], variance: [1, 1, 1], life: 10 } },
  ...extra,
  popsolver1: { type: 'popsolver', x: 0, y: 100, inputs: ['popobject1', null, post] },
  gravity1: { type: 'gravity', x: 0, y: 200, inputs: ['popsolver1'] },
  out: { type: 'output', x: 0, y: 300, inputs: ['gravity1'] },
});

test('default DOP network: dive-able child network that emits particles with v, age, life, id', () => {
  const { s, dopnet } = dopScene();
  assert.equal(dopnet.net?.context, 'dop');
  assert.ok(dopnet.net!.byName('popsolver1') && dopnet.net!.byName('output'));
  const g = cookOk(s, dopnet, 12);
  assert.ok(g.numPoints > 200, `particles: ${g.numPoints}`);
  for (const a of ['v', 'age', 'life', 'id']) assert.ok(g.points[a], `missing ${a}`);
  assert.equal(new Set(g.points.id.data).size, g.numPoints, 'unique ids');
  assert.ok(!g.points.force, 'force accumulator stripped');
});

test('DOP network cooks deterministically, frame by frame and after a rewind', () => {
  const run = () => {
    const { s, dopnet } = dopScene(chain(), { substeps: 2 });
    let g = new Geometry();
    for (let f = 1; f <= 30; f++) g = cookOk(s, dopnet, f);
    return { g, s, dopnet };
  };
  const a = run(), b = run();
  assert.equal(a.g.numPoints, 240 * 30 / 24);
  assert.deepEqual(a.g.P, b.g.P);
  // rewinding resets and re-simulates to the same state
  cookOk(a.s, a.dopnet, 5);
  assert.deepEqual(cookOk(a.s, a.dopnet, 30).P, b.g.P);
});

test('reaping at end of life and POP Kill by age / expression', () => {
  const { s, dopnet } = dopScene(chain({ kill: { type: 'popkill', x: 200, y: 50, parms: { rule: 'age', maxage: 0.5 }, inputs: ['popsource1'] } }, 'kill'));
  const g = cookOk(s, dopnet, 48);
  assert.ok(g.numPoints > 0 && g.numPoints < 240 * 0.6, `steady state count ${g.numPoints}`);
  assert.ok(g.points.age.data.every((a: number) => a <= 0.5 + 1 / 24 + 1e-9));
  const e = dopScene(chain({ kill: { type: 'popkill', x: 200, y: 50, parms: { rule: 'expression', expr: '@id % 2 == 0' }, inputs: ['popsource1'] } }, 'kill'));
  assert.ok(cookOk(e.s, e.dopnet, 10).points.id.data.every((i: number) => i % 2 === 1));
  const life = dopScene(chain({}, 'popsource1'));
  buildDop(life.dopnet.net!, { ...chain(), popsource1: { type: 'popsource', x: 200, y: 0, parms: { constantrate: 240, life: 0.25, lifevar: 0 } } });
  assert.ok(cookOk(life.s, life.dopnet, 30).points.age.data.every((a: number) => a < 0.25));
});

test('ground plane and static object collisions keep particles out', () => {
  const dop = chain();
  dop.static1 = { type: 'staticobject', x: 200, y: 200, parms: { geosource: 'input1', bounce: 0.2 } };
  dop.ground1 = { type: 'groundplane', x: 400, y: 200, parms: { t: [0, -0.5, 0] } };
  dop.merge1 = { type: 'merge', x: 0, y: 250, inputs: ['gravity1', 'static1', 'ground1'] };
  dop.out = { type: 'output', x: 0, y: 300, inputs: ['merge1'] };
  const { s, dopnet } = dopScene(dop, { substeps: 2 });
  let g = new Geometry();
  for (let f = 1; f <= 72; f++) {
    g = cookOk(s, dopnet, f);
    for (let i = 0; i < g.numPoints; i++) {
      const [x, y, z] = [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]];
      assert.ok(y >= -0.5, `below ground at frame ${f}`);
      assert.ok(!(Math.abs(x) < 0.49 && Math.abs(z) < 0.49 && y > 0.01 && y < 0.39), `inside the box at frame ${f}: ${x} ${y} ${z}`);
    }
  }
  assert.ok(g.P.some((v, i) => i % 3 === 1 && Math.abs(v - 0.4) < 0.02), 'some particles rest on the box');
  assert.ok(g.P.some((v, i) => i % 3 === 1 && Math.abs(v + 0.5) < 0.02), 'some particles rest on the ground');
});

test('forces, wrangle and color microsolvers', () => {
  const dop = chain({
    wind: { type: 'popwind', x: 200, y: 40, parms: { wind: [4, 0, 0], airresist: 5 }, inputs: ['popsource1'] },
    wr: { type: 'popwrangle', x: 200, y: 60, parms: { snippet: '@force.y += 9.80665;' }, inputs: ['wind'] },
    col: { type: 'popcolor', x: 200, y: 80, parms: { colortype: 'constant', color: [1, 0, 0] }, inputs: ['wr'] },
  }, 'col');
  const { s, dopnet } = dopScene(dop);
  const g = cookOk(s, dopnet, 48), V = g.points.v.data;
  // gravity cancelled by the wrangle, wind drags vx toward 4
  const old = g.points.age.data.map((a: number, i: number) => (a > 1 ? i : -1)).filter((i: number) => i >= 0);
  assert.ok(old.length > 10);
  for (const i of old) assert.ok(Math.abs(V[i * 3] - 4) < 0.1 && Math.abs(V[i * 3 + 1]) < 0.1, `v ${V[i * 3]} ${V[i * 3 + 1]}`);
  assert.deepEqual(g.points.Cd.data.slice(0, 3), [1, 0, 0]);
});

test('svd3 reconstructs F with rotations U, V', () => {
  const r = (k: number) => Math.sin(k * 12.9898) * 0.6;
  for (let t = 0; t < 50; t++) {
    const F = Array.from({ length: 9 }, (_, k) => (k % 4 === 0 ? 1 : 0) + r(t * 9 + k));
    if (t === 7) F.fill(0, 0, 9), (F[0] = 1), (F[4] = 1), (F[8] = -0.5); // inverted
    svd3(F);
    const { U, S, V } = svdOut;
    for (let a = 0; a < 3; a++)
      for (let b = 0; b < 3; b++) {
        let f = 0;
        for (let k = 0; k < 3; k++) f += U[a * 3 + k] * S[k] * V[b * 3 + k];
        assert.ok(Math.abs(f - F[a * 3 + b]) < 1e-6, `F[${a}${b}] ${f} vs ${F[a * 3 + b]}`);
      }
    const det = (M: Float64Array) => M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]);
    assert.ok(Math.abs(det(U) - 1) < 1e-6 && Math.abs(det(V) - 1) < 1e-6);
  }
});

/** A ball of MPM particles of one material. */
function mpmBall(material: string, sep = 0.05) {
  const s = new Scene(), net = s.obj.add('geo').net!;
  const ball = net.add('sphere', { parms: { rad: [0.25, 0.25, 0.25], t: [0, 0.6, 0], rows: 12, cols: 16 } });
  const src = net.add('mpmsource', { parms: { material, particlesep: sep, v: [1, -2, 0] } });
  net.connect(ball, src, 0);
  return { s, net, src };
}

test('MPM conserves mass and keeps every material inside the container', () => {
  const lo = [-0.6, 0, -0.4], hi = [0.6, 1, 0.4];
  for (const m of ['snow', 'sand', 'jelly', 'water']) {
    const { s, src } = mpmBall(m), g = s.cook(src, 1);
    assert.ok(g.numPoints > 300, `${m}: ${g.numPoints} particles`);
    const sim = new MpmSim(g, 0.05, 2, lo, hi);
    let mass = 0;
    for (let i = 0; i < sim.n; i++) mass += sim.mass[i];
    for (let f = 0; f < 24; f++) sim.step(1 / 24, { gravity: [0, -9.8, 0], cfl: 0.9, maxsubsteps: 400 });
    assert.ok(Math.abs(sim.gridMass() / mass - 1) < 1e-4, `${m}: grid mass ${sim.gridMass()} vs ${mass}`);
    for (let i = 0; i < sim.n * 3; i++) assert.ok(Number.isFinite(sim.x[i]) && sim.x[i] >= lo[i % 3] - 1e-6 && sim.x[i] <= hi[i % 3] + 1e-6, `${m}: particle outside`);
    let ymax = 0;
    for (let i = 0; i < sim.n; i++) ymax = Math.max(ymax, sim.x[i * 3 + 1]);
    assert.ok(ymax < 0.75, `${m}: fell (top ${ymax})`);
  }
});

test('MPM solver SOP with a collider and container outputs particles with stress attributes', () => {
  const { s, net, src } = mpmBall('jelly');
  const wall = net.add('box', { parms: { size: [0.3, 1, 1], t: [0.45, 0.5, 0] } });
  const coll = net.add('mpmcollider', { parms: { boundary: 'slip' } });
  const cont = net.add('mpmcontainer', { parms: { t: [0, 0.6, 0], size: [1.6, 1.2, 1] } });
  const solver = net.add('mpmsolver');
  net.connect(wall, coll, 0), net.connect(src, solver, 0), net.connect(coll, solver, 1), net.connect(cont, solver, 2);
  const n0 = s.cook(src, 1).numPoints;
  let g = new Geometry();
  for (let f = 1; f <= 20; f++) g = s.cook(solver, f);
  assert.equal(solver.error, undefined, solver.error);
  assert.equal(g.numPoints, n0);
  for (const a of ['v', 'J', 'Jp', 'stress', 'Cd', 'mpm_material']) assert.ok(g.points[a], `missing ${a}`);
  for (let i = 0; i < g.numPoints; i++) assert.ok(g.P[i * 3] < 0.3 + 0.05, 'particle entered the wall collider');
  const surf = net.add('mpmsurface');
  net.connect(solver, surf, 0);
  const m = s.cook(surf, 20);
  assert.equal(surf.error, undefined, surf.error);
  assert.ok(m.prims.length > 100 && m.points.Cd);
});

test('Vellum grains settle into a pile without overlapping', () => {
  const s = new Scene(), net = s.obj.add('geo').net!;
  const col = net.add('box', { parms: { size: [0.4, 0.8, 0.4], t: [0, 0.45, 0] } });
  const gr = net.add('vellumconstraints_grain', { parms: { particlesep: 0.08 } });
  const sol = net.add('vellumsolver', { parms: { substeps: 8, iterations: 12, friction: 0.9 } });
  net.connect(col, gr, 0), net.connect(gr, sol, 0);
  const g0 = s.cook(gr, 1);
  assert.ok(g0.numPoints > 100 && g0.points.isgrain.data.every((v: number) => v === 1));
  let g = g0;
  for (let f = 1; f <= 96; f++) g = s.cook(sol, f);
  assert.equal(sol.error, undefined, sol.error);
  const n = g.numPoints, P = g.P, V = g.points.v.data, r = 0.04;
  let xmax = 0;
  const speeds = Array.from({ length: n }, (_, i) => Math.hypot(V[i * 3], V[i * 3 + 1], V[i * 3 + 2])).sort((a, b) => a - b);
  for (let i = 0; i < n; i++) {
    xmax = Math.max(xmax, Math.hypot(P[i * 3], P[i * 3 + 2]));
    assert.ok(P[i * 3 + 1] >= r - 1e-6, 'grain below the ground');
  }
  // a few grains still drop into voids of the loose initial packing; the pile as a whole is at rest
  assert.ok(speeds.reduce((a, b) => a + b, 0) / n < 0.03, 'pile still moving');
  assert.ok(speeds[Math.floor(n * 0.98)] < 0.2, `still moving: ${speeds[Math.floor(n * 0.98)]}`);
  assert.ok(xmax > 0.35, 'the column spread into a pile');
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
      assert.ok(d > 2 * r * 0.8, `grains ${i},${j} overlap: ${d}`);
    }
});

test('FLIP whitewater emits spray/foam/bubbles deterministically and keeps them near the fluid', () => {
  const run = () => {
    const s = new Scene(), net = s.obj.add('geo').net!;
    const src = net.add('box', { parms: { size: [0.6, 1, 0.8], t: [-0.6, 0.55, 0] } });
    const flip = net.add('flipsolver', { parms: { size: [1.8, 1.4, 0.8], t: [0, 0.7, 0], particlesep: 0.08 } });
    const ww = net.add('whitewatersolver');
    net.connect(src, flip, 0), net.connect(flip, ww, 0);
    let g = new Geometry();
    for (let f = 1; f <= 30; f++) g = s.cook(ww, f);
    assert.equal(ww.error, undefined, ww.error);
    return { g, fluid: s.cook(flip, 30) };
  };
  const { g, fluid } = run();
  assert.ok(g.numPoints > 20, `whitewater particles: ${g.numPoints}`);
  const groups = ['spray', 'foam', 'bubble'].map((k) => g.group('point', k)!);
  for (let i = 0; i < g.numPoints; i++) assert.equal(groups.filter((m) => m[i]).length, 1, 'exactly one type per particle');
  const b = fluid.bbox();
  for (let i = 0; i < g.numPoints; i++) assert.ok(g.P[i * 3] > b.min.x - 0.2 && g.P[i * 3] < b.max.x + 0.2 && g.P[i * 3 + 1] > b.min.y - 0.2);
  assert.deepEqual(run().g.P, g.P);
});
