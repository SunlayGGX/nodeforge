import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, type Node } from '../src/core/scene.ts';
import { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { fft } from '../src/sim/ocean.ts';

/** Builds a SOP chain in a fresh scene: specs are [type, parms, inputs (indices of earlier specs)]. Returns the scene and nodes. */
function build(specs: [string, Record<string, any>?, number[]?][]): { s: Scene; n: Node[] } {
  const s = new Scene(), net = s.obj.add('geo').net!, n: Node[] = [];
  for (const [type, parms, inputs] of specs) {
    const node = net.add(type, { parms });
    inputs?.forEach((src, i) => net.connect(n[src], node, i));
    n.push(node);
  }
  return { s, n };
}

const ys = (g: Geometry) => g.P.filter((_, i) => i % 3 === 1);
const finite = (g: Geometry) => g.P.every(Number.isFinite);

function cookOk(s: Scene, node: Node, frame: number): Geometry {
  const g = s.cook(node, frame);
  assert.equal(node.error, undefined, node.error);
  return g;
}

test('vellum cloth pinned at two corners falls but stays connected', () => {
  const { s, n } = build([
    ['grid', { size: [2, 2], rows: 16, cols: 16, t: [0, 2, 0] }],
    ['vellumconstraints', { type: 'cloth', pingroup: '0 15' }, [0]],
    ['vellumsolver', { ground: false }, [1]],
  ]);
  const rest = s.cook(n[0], 1);
  let g = rest;
  for (let f = 1; f <= 24; f++) g = cookOk(s, n[2], f);
  assert.ok(finite(g));
  assert.ok(Math.min(...ys(g)) < 1.2, 'cloth falls');
  for (const pin of [0, 15]) for (let c = 0; c < 3; c++) assert.ok(Math.abs(g.P[pin * 3 + c] - rest.P[pin * 3 + c]) < 1e-9, 'pins stay');
  for (const pr of rest.prims)
    for (let k = 0; k < pr.pts.length; k++) {
      const a = pr.pts[k] * 3, b = pr.pts[(k + 1) % pr.pts.length] * 3;
      const r = Math.hypot(rest.P[a] - rest.P[b], rest.P[a + 1] - rest.P[b + 1], rest.P[a + 2] - rest.P[b + 2]);
      const l = Math.hypot(g.P[a] - g.P[b], g.P[a + 1] - g.P[b + 1], g.P[a + 2] - g.P[b + 2]);
      assert.ok(Math.abs(l / r - 1) < 0.15, `edge stretched ${(l / r).toFixed(3)}`);
    }
  assert.equal(g.points.v.size, 3);
});

test('vellum collision keeps cloth outside a sphere; auto cloth without constraints', () => {
  const { s, n } = build([
    ['grid', { size: [2, 2], rows: 16, cols: 16, t: [0, 1, 0] }],
    ['sphere', { rad: [0.6, 0.6, 0.6] }],
    ['vellumsolver', { ground: false }, [0, 1]],
  ]);
  const g = cookOk(s, n[2], 30);
  assert.ok(Math.min(...ys(g)) < 0, 'cloth drapes over the sphere');
  // the polygon sphere's faces sit inside the true radius by at most ~3%
  for (let i = 0; i < g.P.length; i += 3) assert.ok(Math.hypot(g.P[i], g.P[i + 1], g.P[i + 2]) > 0.57, 'point inside the collider');
});

test('vellum balloon keeps its volume against gravity on the ground', () => {
  const { s, n } = build([
    ['sphere', { type: 'polygon', freq: 3, t: [0, 1.5, 0], rad: [0.5, 0.5, 0.5] }],
    ['vellumconstraints', { type: 'balloon', bendstiffness: 0 }, [0]],
    ['vellumsolver', {}, [1]],
  ]);
  const g = cookOk(s, n[2], 36);
  const b = g.bbox();
  assert.ok(b.min.y > -0.05 && b.min.y < 0.1, 'rests on the ground');
  assert.ok(b.max.y - b.min.y > 0.6, 'did not collapse');
});

test('rbd: dropped box comes to rest on the ground and loses energy', () => {
  const { s, n } = build([['box'], ['xform', { t: [0, 2, 0], r: [20, 30, 10] }, [0]], ['rbdbulletsolver', {}, [1]]]);
  const energy = (g: Geometry) => {
    const v = g.points.v.data, np = g.numPoints;
    let e = 0;
    for (let i = 0; i < np; i++) e += (9.8 * g.P[i * 3 + 1] + 0.5 * (v[i * 3] ** 2 + v[i * 3 + 1] ** 2 + v[i * 3 + 2] ** 2)) / np;
    return e;
  };
  const e0 = energy(cookOk(s, n[2], 1));
  let last = e0;
  for (const f of [12, 24, 48, 72]) {
    const g = cookOk(s, n[2], f), e = energy(g);
    assert.ok(e <= last + 1e-6, `energy grew at frame ${f}`);
    assert.ok(Math.min(...ys(g)) > -0.02, 'stays above the ground');
    last = e;
  }
  const g = s.cook(n[2], 72);
  assert.ok(last < e0 * 0.5);
  assert.ok(g.points.v.data.every((v: number) => Math.abs(v) < 0.05), 'at rest');
  // a box at rest lies flat: lowest four corners at the ground
  const sorted = ys(g).sort((a, b) => a - b);
  assert.ok(sorted[3] < 0.02, 'lies on a face');
});

test('rbd: name attribute groups pieces; rbdconfigure inactive pieces stay put', () => {
  const s = new Scene(), net = s.obj.add('geo').net!;
  const box = (y: number) => s.cook(net.add('box', { parms: { t: [0, y, 0] } }), 1);
  const g = Geometry.merge([box(0.5), box(3)]);
  g.addStringAttrib('prim', 'name', 'one');
  const solver = net.add('rbdbulletsolver');
  const cook = (input: Geometry, f: number) => solver.def.cook!([input], s.evalParms(solver, f), s.cookContext(solver, f)) as Geometry;
  for (let f = 1; f <= 24; f++) cook(g, f);
  assert.ok(Math.min(...ys(cook(g, 24)).slice(8)) > 2.4, 'one rigid body: the upper box is held up by the lower one');
  const cfg = net.add('rbdconfigure', { parms: { group: '6-11', active: false } });
  const two = cfg.def.cook!([Geometry.merge([box(0.5), box(3)])], s.evalParms(cfg), s.cookContext(cfg, 1)) as Geometry;
  solver.state = undefined;
  for (let f = 1; f <= 24; f++) cook(two, f);
  assert.ok(Math.abs(Math.min(...ys(cook(two, 24)).slice(8)) - 2.5) < 1e-9, 'inactive piece does not fall');
});

test('rbd: stacked boxes do not interpenetrate', () => {
  const { s, n } = build([
    ['box', { t: [0, 0.5, 0] }],
    ['box', { t: [0.1, 1.8, 0.05] }],
    ['merge', {}, [0, 1]],
    ['rbdbulletsolver', {}, [2]],
  ]);
  const g = cookOk(s, n[3], 48), y = ys(g), A = y.slice(0, 8), B = y.slice(8);
  assert.ok(Math.min(...A) > -0.02);
  assert.ok(Math.min(...B) > Math.max(...A) - 0.05, `B sank into A: ${Math.min(...B)} vs ${Math.max(...A)}`);
  assert.ok(Math.max(...B) < 2.1, 'B rests on A');
});

test('flip: closed tank conserves particles, stays in bounds, no NaN, deterministic', () => {
  const run = () => {
    const { s, n } = build([
      ['box', { size: [0.8, 1, 0.8], t: [-0.5, 0.5, 0] }],
      ['flipsolver', { size: [2, 2, 1], t: [0, 1, 0], particlesep: 0.08 }, [0]],
    ]);
    const n0 = cookOk(s, n[1], 1).numPoints;
    return { n0, g: cookOk(s, n[1], 30) };
  };
  const { n0, g } = run();
  assert.ok(n0 > 500);
  assert.equal(g.numPoints, n0);
  assert.ok(finite(g) && g.points.v.data.every(Number.isFinite));
  const lo = [-1, 0, -0.5], hi = [1, 2, 0.5];
  for (let i = 0; i < g.P.length; i++) assert.ok(g.P[i] >= lo[i % 3] - 1e-9 && g.P[i] <= hi[i % 3] + 1e-9, 'particle left the tank');
  assert.ok(Math.max(...g.P.filter((_, i) => i % 3 === 0)) > 0.3, 'dam break spreads');
  assert.deepEqual(run().g.P, g.P);
});

test('flip continuous emission refills the source; particle fluid surface is closed and outward', () => {
  const { s, n } = build([
    ['box', { size: [0.4, 0.4, 0.4], t: [0, 1.5, 0] }],
    ['flipsolver', { size: [1.2, 2, 1.2], t: [0, 1, 0], particlesep: 0.08, emission: 'continuous' }, [0]],
    ['particlefluidsurface', {}, [1]],
  ]);
  const a = cookOk(s, n[1], 1).numPoints, b = cookOk(s, n[1], 12).numPoints;
  assert.ok(b > a * 1.5, `emission adds particles (${a} -> ${b})`);
  const surf = cookOk(s, n[2], 12);
  assert.ok(surf.prims.length > 100 && finite(surf));
  // closed: every edge shared by two triangles; outward: positive signed volume
  const edges = new Map<string, number>();
  let vol = 0;
  for (const p of surf.prims) {
    for (let k = 0; k < 3; k++) {
      const u = p.pts[k], v = p.pts[(k + 1) % 3], key = u < v ? `${u},${v}` : `${v},${u}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
    const [i, j, k] = p.pts.map((q) => q * 3), P = surf.P;
    vol += (P[i] * (P[j + 1] * P[k + 2] - P[j + 2] * P[k + 1]) + P[i + 1] * (P[j + 2] * P[k] - P[j] * P[k + 2]) + P[i + 2] * (P[j] * P[k + 1] - P[j + 1] * P[k])) / 6;
  }
  assert.ok([...edges.values()].every((c) => c === 2), 'surface has open edges');
  assert.ok(vol > 0, 'triangles face inward');
});

test('fft: inverse of a single mode is a cosine', () => {
  const N = 16, re = new Float64Array(N), im = new Float64Array(N);
  re[3] = 0.5, re[N - 3] = 0.5;
  fft(re, im, N);
  for (let i = 0; i < N; i++) assert.ok(Math.abs(re[i] - Math.cos((2 * Math.PI * 3 * i) / N)) < 1e-12 && Math.abs(im[i]) < 1e-12);
});

test('ocean: displacement is nonzero, deterministic per seed, with N and cusp', () => {
  const run = (seed: number, frame = 24) => {
    const { s, n } = build([
      ['grid', { size: [40, 40], rows: 40, cols: 40 }],
      ['oceanspectrum', { resolution: 6, gridsize: 40, seed }],
      ['oceanevaluate', {}, [0, 1]],
    ]);
    return cookOk(s, n[2], frame);
  };
  const a = run(1), b = run(1), c = run(2);
  assert.deepEqual(a.P, b.P);
  assert.notDeepEqual(a.P, c.P);
  assert.ok(finite(a));
  const h = ys(a);
  assert.ok(Math.max(...h) - Math.min(...h) > 0.5, 'waves have height');
  assert.ok(a.P.some((v, i) => i % 3 === 0 && Math.abs(v - Math.round(v * 2) / 2) > 1e-3), 'chop moves points sideways');
  assert.ok(a.points.N && a.points.cusp && a.points.cusp.data.some((v: number) => v > 0));
  assert.notDeepEqual(run(1, 30).P, a.P, 'animated');
});

test('determinism: vellum and rbd give identical results twice', () => {
  const vel = () => build([['grid', { size: [1, 1], rows: 8, cols: 8, t: [0, 1, 0] }], ['vellumconstraints', { pingroup: '0' }, [0]], ['vellumsolver', {}, [1]]]);
  const rbd = () => build([['box'], ['xform', { t: [0, 1.5, 0], r: [10, 0, 25] }, [0]], ['rbdbulletsolver', {}, [1]]]);
  for (const mk of [vel, rbd]) {
    const x = mk(), y = mk();
    assert.deepEqual(cookOk(x.s, x.n.at(-1)!, 20).P, cookOk(y.s, y.n.at(-1)!, 20).P);
  }
});
