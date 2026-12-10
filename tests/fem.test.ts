import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, type Node } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { orient, tetsOf } from '../src/fem/tet.ts';

/** Builds a SOP chain in a fresh scene: specs are [type, parms, inputs (indices of earlier specs, -1 = none)]. */
function build(specs: [string, Record<string, any>?, number[]?][]): { s: Scene; n: Node[] } {
  const s = new Scene(), net = s.obj.add('geo').net!, n: Node[] = [];
  for (const [type, parms, inputs] of specs) {
    const node = net.add(type, { parms });
    inputs?.forEach((src, i) => src >= 0 && net.connect(n[src], node, i));
    n.push(node);
  }
  return { s, n };
}

function cookOk(s: Scene, node: Node, frame = 1, out = 0): Geometry {
  const g = s.cook(node, frame, out);
  assert.equal(node.error, undefined, node.error);
  return g;
}

const tetVolume = (g: Geometry) => {
  const T = tetsOf(g);
  let v = 0;
  for (let t = 0; t < T.length; t += 4) v += orient(g.P, T[t], T[t + 1], T[t + 2], T[t + 3]) / 6;
  return v;
};
const extent = (g: Geometry, a: number) => {
  let lo = Infinity, hi = -Infinity;
  for (let i = a; i < g.P.length; i += 3) (lo = Math.min(lo, g.P[i])), (hi = Math.max(hi, g.P[i]));
  return hi - lo;
};
const maxDiff = (a: Geometry, b: Geometry) => a.P.reduce((m, v, i) => Math.max(m, Math.abs(v - b.P[i])), 0);

test('tetrahedralize fills a cube with positive tets', () => {
  const { s, n } = build([['box', { divs: [4, 4, 4] }], ['tetrahedralize', {}, [0]]]);
  const g = cookOk(s, n[1]), T = tetsOf(g);
  assert.ok(T.length / 4 > 50, `${T.length / 4} tets`);
  for (let t = 0; t < T.length; t += 4) assert.ok(orient(g.P, T[t], T[t + 1], T[t + 2], T[t + 3]) > 0, 'positive volume');
  assert.ok(Math.abs(tetVolume(g) - 1) < 1e-3, `volume ${tetVolume(g)}`);
  assert.ok(new Set(T).size === g.numPoints, 'every point is in a tet');
  assert.equal(g.group('prim', 'surface')!.filter(Boolean).length, 6 * 9, 'surface polygons kept');
  assert.ok(g.group('point', 'interior')!.some(Boolean), 'interior points added');
});

test('FEM cube drops, settles on the ground and keeps its volume', () => {
  const { s, n } = build([
    ['box', { divs: [4, 4, 4], t: [0, 1.2, 0], size: [0.6, 0.6, 0.6] }],
    ['tetrahedralize', {}, [0]],
    ['solidconfigure', { stiffness: 1e5, poisson: 0.45 }, [1]],
    ['femsolver', {}, [2]],
  ]);
  const rest = tetVolume(cookOk(s, n[2]));
  const g = cookOk(s, n[3], 72);
  assert.ok(g.P.every(Number.isFinite));
  let minY = Infinity, speed = 0;
  for (let i = 1; i < g.P.length; i += 3) minY = Math.min(minY, g.P[i]);
  for (const v of g.points.v.data) speed = Math.max(speed, Math.abs(v));
  assert.ok(minY > -0.01 && minY < 0.02, `rests on the ground (min y ${minY})`);
  assert.ok(speed < 0.5, `settled (max speed ${speed})`);
  assert.ok(Math.abs(tetVolume(g) / rest - 1) < 0.08, `volume ratio ${tetVolume(g) / rest}`);
  const surf = cookOk(s, n[3], 72, 1);
  assert.ok(surf.prims.length === 6 * 9 && surf.prims.every((p) => p.closed), 'surface output holds the input polygons');
});

test('muscle activation shortens along the fibers and keeps the volume', () => {
  const { s, n } = build([
    ['box', { size: [1, 0.3, 0.3], divs: [9, 3, 3], t: [0, 1, 0] }],
    ['tetrahedralize', {}, [0]],
    ['muscleconfigure', { activation: 1, contraction: 0.3, attach: 0 }, [1]],
    ['femsolver', { gravity: [0, 0, 0], ground: false }, [2]],
  ]);
  const rest = cookOk(s, n[2]), g = cookOk(s, n[3], 48);
  // the jittered interior points tilt the principal axis slightly
  const fiber = rest.primAttribs.fiber.data, ti = rest.prims.findIndex((_, i) => rest.primAttribs.tet.data[i]);
  assert.ok(Math.abs(fiber[ti * 3]) > 0.98, 'fiber along the principal (x) axis');
  const lx = extent(g, 0) / extent(rest, 0), lyz = Math.min(extent(g, 1) / extent(rest, 1), extent(g, 2) / extent(rest, 2));
  assert.ok(lx < 0.85 && lx > 0.6, `shortens along the fibers (${lx})`);
  assert.ok(lyz > 1.08, `bulges across them (${lyz})`);
  assert.ok(Math.abs(tetVolume(g) / tetVolume(rest) - 1) < 0.1, 'volume kept');
});

test('tissue solve carries the points inside the muscles and simulates the rest', () => {
  const { s, n } = build([
    ['box', { size: [1, 0.24, 0.24], divs: [6, 2, 2], t: [0, 1, 0] }],
    ['tetrahedralize', {}, [0]],
    ['xform', { t: [0, '($F - 1) * 0.01', 0] }, [1]],
    ['box', { size: [1.2, 0.5, 0.5], divs: [7, 3, 3], t: [0, 1, 0] }],
    ['tetrahedralize', { spacing: 0.1 }, [3]],
    ['tissuesolve', { gravity: [0, 0, 0] }, [4, 2]],
  ]);
  const rest = cookOk(s, n[4]), g = cookOk(s, n[5], 12);
  assert.ok(g.P.every(Number.isFinite));
  let inside = 0, free = 0;
  for (let i = 0; i < rest.numPoints; i++) {
    const [x, y, z] = [rest.P[i * 3], rest.P[i * 3 + 1] - 1, rest.P[i * 3 + 2]], dy = g.P[i * 3 + 1] - rest.P[i * 3 + 1];
    if (Math.abs(x) < 0.49 && Math.abs(y) < 0.11 && Math.abs(z) < 0.11) inside++, assert.ok(Math.abs(dy - 0.11) < 1e-6, `muscle point follows (${dy})`);
    else if (Math.abs(y) > 0.2) free++, assert.ok(dy > 0.01 && dy < 0.2, `tissue point is dragged along (${dy})`);
  }
  assert.ok(inside > 0 && free > 0);
  assert.equal(cookOk(s, n[5], 12, 1).prims.length, rest.group('prim', 'surface')!.filter(Boolean).length, 'skin output = the tissue surface polygons');
});

test('point deform, lattice and delta mush are the identity on an unmoved lattice / rest shape', () => {
  const { s, n } = build([
    ['torus', { rows: 12, cols: 24 }],
    ['box', { size: [3, 1, 3], divs: [4, 2, 4] }],
    ['pointdeform', {}, [0, 1, 1]],
    ['pointdeform', { rotate: false, maxpts: 4 }, [0, 1, 1]],
    ['lattice', { divs: [4, 2, 4] }, [0, 1, 1]],
    ['lattice', { divs: [4, 2, 4], interp: 'linear' }, [0, 1, 1]],
    ['deltamush', {}, [0, 0]],
    ['tetrahedralize', {}, [1]],
    ['pointdeform', {}, [0, 7, 7]],
  ]);
  const src = cookOk(s, n[0]);
  for (const k of [2, 3, 4, 5, 6, 8]) assert.ok(maxDiff(cookOk(s, n[k]), src) < 1e-9, `${n[k].def.type} ${k} is the identity`);
});

test('lattice and point deform follow a moved lattice', () => {
  const { s, n } = build([
    ['sphere', { rows: 8, cols: 12 }],
    ['box', { size: [2.2, 2.2, 2.2], divs: [3, 3, 3] }],
    ['xform', { t: [0.5, 0, 0] }, [1]],
    ['lattice', { divs: [3, 3, 3] }, [0, 1, 2]],
    ['pointdeform', {}, [0, 1, 2]],
  ]);
  const src = cookOk(s, n[0]);
  for (const k of [3, 4]) {
    const g = cookOk(s, n[k]);
    for (let i = 0; i < g.P.length; i += 3) assert.ok(Math.abs(g.P[i] - src.P[i] - 0.5) < 1e-6, `${n[k].def.type} translates with the cage`);
  }
});

test('wire hangs from its pinned root and keeps its length', () => {
  const { s, n } = build([
    ['line', { origin: [0, 2, 0], dir: [1, 0, 0], dist: 1, points: 21 }],
    ['wireobject', { bend: 0.001, twist: 0.001 }, [0]],
    ['wiresolver', { clamproots: false, ground: false }, [1]],
  ]);
  const rest = cookOk(s, n[0]), g = cookOk(s, n[2], 72);
  let len = 0;
  for (let i = 0; i + 1 < g.numPoints; i++) len += Math.hypot(g.P[i * 3 + 3] - g.P[i * 3], g.P[i * 3 + 4] - g.P[i * 3 + 1], g.P[i * 3 + 5] - g.P[i * 3 + 2]);
  assert.ok(Math.abs(len - 1) < 0.02, `length ${len}`);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(g.P[c] - rest.P[c]) < 1e-9, 'root stays');
  const tip = g.P.slice(-3);
  assert.ok(tip[1] < 1.2 && Math.abs(tip[0]) < 0.4, `hangs down (tip ${tip.map((v) => v.toFixed(2))})`);
  assert.equal(g.points.orient.size, 4);
});

test('path deform along a straight curve from the origin is the identity', () => {
  const { s, n } = build([
    ['tube', { height: 2, t: [0, 1, 0], rows: 5 }],
    ['line', { dir: [0, 1, 0], dist: 3, points: 4 }],
    ['pathdeform', { axis: 'y', up: [0, 0, 1] }, [0, 1]],
  ]);
  assert.ok(maxDiff(cookOk(s, n[2]), cookOk(s, n[0])) < 1e-9);
});
