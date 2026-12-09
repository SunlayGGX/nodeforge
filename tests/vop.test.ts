import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene, type Node } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';

/** /obj/geo with box (+ optional normal SOP) -> attribvop. */
function setup(normals = false) {
  const s = new Scene();
  const net = s.obj.add('geo').net!;
  let src = net.add('box');
  if (normals) { const nm = net.add('normal'); net.connect(src, nm, 0); src = nm; }
  const av = net.add('attribvop');
  net.connect(src, av, 0);
  const vn = av.net!;
  const gl = vn.byName('geometryvopglobal1')!, out = vn.byName('geometryvopoutput1')!;
  const cook = (n: Node = av) => { const g = s.cook(n) as Geometry; assert.equal(n.error, undefined, n.error); return g; };
  return { s, net, src, av, vn, gl, out, cook };
}
const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-9) => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < eps, `[${i}] ${a[i]} vs ${b[i]}`);
};

test('default attribvop is identity (P wired to P)', () => {
  const { s, src, cook, out } = setup();
  const g = cook(), box = s.cook(src) as Geometry;
  assert.deepEqual(Object.keys(g.points), Object.keys(box.points));
  close(g.P, box.P);
  assert.ok(out.inputConn(0), 'P is wired by default');
});

test('P += N * 0.1 matches the attribwrangle equivalent', () => {
  const { s, net, src, vn, gl, out, cook } = setup(true);
  const bind = vn.add('bind', { parms: { attribname: 'N', attribtype: 'vector' } });
  const k = vn.add('constant', { parms: { floatdef: 0.1 } });
  const mul = vn.add('multiply'), add = vn.add('add');
  vn.connect(bind, mul, 0); vn.connect(k, mul, 1);
  vn.connect(gl, add, 0, 0); vn.connect(mul, add, 1);
  vn.connect(add, out, 0);
  const w = net.add('attribwrangle', { parms: { snippet: '@P = add(@P, mul(@N, 0.1));' } });
  net.connect(src, w, 0);
  const g = cook(), ref = s.cook(w) as Geometry;
  close(g.P, ref.P);
  assert.notDeepEqual(g.P, (s.cook(src) as Geometry).P);
});

test('parameter VOP becomes a spare parm on the attribvop and drives the result', () => {
  const { s, src, av, vn, gl, out, cook } = setup();
  const prm = vn.add('parameter', { parms: { parmname: 'amp', parmlabel: 'Amplitude', floatdef: 2 } });
  const mul = vn.add('multiply');
  vn.connect(gl, mul, 0, 0); vn.connect(prm, mul, 1);
  vn.connect(mul, out, 0);
  const box = (s.cook(src) as Geometry).P;
  close(cook().P, box.map((v) => v * 2));
  assert.equal(av.parmDef('amp')?.type, 'float');
  s.setParm(av, 'amp', 3);
  close(cook().P, box.map((v) => v * 3));
});

test('ramp parameter maps ptnum/numpt to Cd', () => {
  const { vn, gl, out, av, cook } = setup();
  const div = vn.add('divide'), ramp = vn.add('rampparm', { parms: { parmname: 'cramp', ramptype: 'color' } });
  vn.connect(gl, div, 0, GLOBAL.ptnum); vn.connect(gl, div, 1, GLOBAL.numpt);
  vn.connect(div, ramp, 0);
  vn.connect(ramp, out, 3);
  const g = cook(), n = g.numPoints;
  assert.equal(av.parmDef('cramp')?.type, 'ramp');
  close(g.points.Cd.data, Array.from({ length: n * 3 }, (_, j) => Math.floor(j / 3) / n), 1e-9);
});

test('turbulent noise is deterministic and displaces points', () => {
  const run = () => {
    const { vn, gl, out, cook } = setup();
    const nz = vn.add('turbnoise', { parms: { signature: 'vector', freq: [1.7, 1.7, 1.7], offset: [0.3, 0.1, 0.2] } });
    const add = vn.add('add');
    vn.connect(gl, add, 0); vn.connect(nz, add, 1);
    vn.connect(add, out, 0);
    return cook().P;
  };
  const a = run(), b = run(), base = setup().cook().P;
  assert.deepEqual(a, b);
  assert.ok(a.some((v, i) => Math.abs(v - base[i]) > 1e-3));
});

test('compile cache: same result object until a child parm changes', () => {
  const { s, vn, out, cook } = setup();
  const c = vn.add('constant', { parms: { consttype: 'color', vectordef: [1, 0, 0] } });
  vn.connect(c, out, 3);
  const g1 = cook();
  assert.equal(cook(), g1, 'unchanged network reuses the cooked result');
  assert.deepEqual(g1.points.Cd.data.slice(0, 3), [1, 0, 0]);
  s.setParm(c, 'vectordef', [0, 1, 0]);
  const g2 = cook();
  assert.notEqual(g2, g1);
  assert.deepEqual(g2.points.Cd.data.slice(0, 3), [0, 1, 0]);
});

test('bind export, getattrib, group and prim class', () => {
  const { s, av, vn, gl, cook } = setup();
  // id = P.y of point (ptnum) read back from input 1 via Get Attribute
  const ga = vn.add('getattrib', { parms: { attribname: 'P', type: 'vector' } });
  vn.connect(gl, ga, 0, GLOBAL.OpInput1); vn.connect(gl, ga, 1, GLOBAL.ptnum);
  const v2f = vn.add('vectofloat'), ex = vn.add('bindexport', { parms: { attribname: 'py', attribtype: 'float' } });
  vn.connect(ga, v2f, 0); vn.connect(v2f, ex, 0, 1);
  s.setParm(av, 'group', '0-3');
  const g = cook();
  for (let i = 0; i < g.numPoints; i++) assert.equal(g.points.py.data[i], i <= 3 ? g.P[i * 3 + 1] : 0);
  s.setParm(av, 'group', '');
  s.setParm(av, 'class', 'prim');
  const gp = cook();
  assert.equal(gp.primAttribs.py.data.length, gp.prims.length);
});

test('cycles are reported as node errors', () => {
  const { s, av, vn, out } = setup();
  const a = vn.add('negate'), b = vn.add('negate');
  a.inputs = [b.id]; b.inputs = [a.id]; out.inputs = [a.id]; // connect() refuses cycles; loaded files might not
  s.cook(av);
  assert.match(av.error ?? '', /cycle/);
});

const GLOBAL = { ptnum: 5, numpt: 6, OpInput1: 10 };
