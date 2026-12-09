import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { Geometry } from '../src/core/geometry.ts';
import { Scene, evalChannel, evalRamp, type Node } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { groupMask } from '../src/core/groups.ts';
import { parseOBJ, toOBJ } from '../src/core/obj.ts';
import { examples } from '../src/core/examples.ts';

/** Cooks one SOP type directly on the given input geometries. */
export function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}

/** A scene with /obj/geo1 for network tests. */
function sopNet() {
  const s = new Scene();
  const obj = s.obj.add('geo', { name: 'geo1' });
  return { s, obj, net: obj.net! };
}

function outward(geo: Geometry, center: (pi: number) => Vector3 = () => new Vector3()) {
  const n = new Vector3(), c = new Vector3();
  for (let i = 0; i < geo.prims.length; i++) {
    geo.primNormal(i, n);
    geo.primCentroid(i, c);
    assert.ok(n.dot(c.sub(center(i))) > 0, `prim ${i} faces inward`);
  }
}

test('generators: counts and outward winding', () => {
  const box = cook('box');
  assert.equal(box.numPoints, 8);
  assert.equal(box.prims.length, 6);
  outward(box);
  const dbox = cook('box', { divs: [3, 4, 5] });
  assert.equal(dbox.numPoints, 3 * 4 * 5 - 1 * 2 * 3);
  assert.equal(dbox.prims.length, 2 * (2 * 3 + 2 * 4 + 3 * 4));
  outward(dbox);
  const sphere = cook('sphere', { rows: 7, cols: 8 });
  assert.equal(sphere.numPoints, 2 + 5 * 8);
  outward(sphere);
  outward(cook('sphere', { type: 'polygon', freq: 3 }));
  outward(cook('tube'));
  const torus = cook('torus', { rad: [2, 0.5] });
  outward(torus, (pi) => { const c = torus.primCentroid(pi); return new Vector3(c.x, 0, c.z).setLength(2); });
  const grid = cook('grid', { rows: 3, cols: 4 });
  assert.equal(grid.numPoints, 12);
  assert.ok(grid.primNormal(0).y > 0);
  assert.ok(cook('grid', { orient: 'xy' }).primNormal(0).z > 0);
  assert.ok(cook('circle').primNormal(0).y > 0);
});

test('merge unions attributes, strings and groups', () => {
  const a = cook('color', { color: [1, 0, 0] }, [cook('box')]);
  a.addStringAttrib('prim', 'name', 'a');
  a.setGroup('point', 'top', a.P.map((_, i) => i).filter((i) => i % 3 === 1).map((i) => a.P[i] > 0));
  const m = Geometry.merge([a, cook('box')]);
  assert.equal(m.numPoints, 16);
  assert.deepEqual(m.points.Cd.data.slice(45), [1, 1, 1]); // missing Cd gets Houdini's default (white)
  assert.deepEqual(m.primAttribs.name.data, [...Array(6).fill('a'), ...Array(6).fill('')]);
  assert.deepEqual(m.group('point', 'top')!.filter(Boolean).length, 4);
  assert.deepEqual(m.prims[6].pts, [8, 10, 11, 9]);
});

test('group patterns', () => {
  const g = cook('grid', { rows: 3, cols: 3 });
  g.setGroup('point', 'edge', [1, 1, 1, 0, 0, 0, 0, 0, 0]);
  const count = (pat: string) => groupMask(g, 'point', pat).filter(Boolean).length;
  assert.equal(count(''), 9);
  assert.equal(count('0-3'), 4);
  assert.equal(count('0-8:2'), 5);
  assert.equal(count('edge 8'), 4);
  assert.equal(count('* ^edge'), 6);
  assert.equal(count('!edge'), 6);
  assert.equal(count('@P.x>0'), 3);
  assert.equal(count('@ptnum=4'), 1);
  assert.throws(() => count('nogroup'), /Invalid group/);
});

test('copy to points carries attributes', () => {
  const tgt = cook('color', { colortype: 'random' }, [cook('grid', { rows: 2, cols: 3 })]);
  const out = cook('copytopoints', {}, [cook('box'), tgt]);
  assert.equal(out.numPoints, 8 * 6);
  assert.deepEqual(out.points.Cd.data.slice(8 * 3, 8 * 3 + 3), tgt.points.Cd.data.slice(3, 6));
  assert.equal(out.primAttribs.copynum.data[6], 1);
});

test('paths, expressions, ch() and keyframes', () => {
  const { s, net } = sopNet();
  const box = net.add('box');
  const xf = net.add('xform');
  net.connect(box, xf, 0);
  s.setParm(box, 'size', ['$F * 2', 1, 1]);
  s.setParm(xf, 't', ['ch("../box1/sizex") / 2', 'ch("box1/sizey")', 0]);
  assert.equal(s.node('/obj/geo1/box1'), box);
  assert.equal(s.node('../box1', xf), box);
  assert.equal(xf.path(), '/obj/geo1/xform1');
  s.frame = 5;
  const geo = s.cook(xf);
  assert.equal(xf.error, undefined);
  assert.equal(geo.bbox().max.x, 10);
  assert.equal(geo.bbox().max.y, 1.5);
  assert.equal(s.cook(xf), geo, 'cached when nothing changed');
  assert.ok(xf.timeDep || box.timeDep);
  const still = net.add('box');
  const before = s.cook(still);
  s.frame = 6;
  assert.notEqual(s.cook(xf), geo, 'time-dependent node recooks');
  assert.equal(s.cook(still), before, 'static node does not recook');
  // keyframes override the raw value
  s.setKey(still, 'sizex', 1, 1);
  s.setKey(still, 'sizex', 11, 3);
  assert.equal(s.parm(still, 'size', 6)[0], 2);
  assert.equal(evalChannel([{ f: 0, v: 0, interp: 'linear' }, { f: 10, v: 10 }], 2.5), 2.5);
  // string expansion
  assert.equal(s.expandString('out_$F4_`$F*2`.obj', still, 7), 'out_0007_14.obj');
  s.setParm(box, 'size', ['bad syntax (', 1, 1]);
  s.cook(xf);
  assert.ok(box.error);
});

test('ramps', () => {
  assert.equal(evalRamp({ color: false, keys: [{ t: 0, v: 0 }, { t: 1, v: 10 }] }, 0.25), 2.5);
  assert.deepEqual(evalRamp({ color: true, keys: [{ t: 0, v: [0, 0, 0] }, { t: 1, v: [1, 2, 4] }] }, 0.5), [0.5, 1, 2]);
  const g = cook('color', { colortype: 'ramp', rampattribute: 'P', rampcomponent: 0, range: [-0.5, 0.5] }, [cook('box')]);
  assert.deepEqual(g.points.Cd.data.slice(0, 6), [0, 0, 0, 1, 1, 1]);
});

test('connections reject cycles; bypass and lock flags', () => {
  const { s, net } = sopNet();
  const a = net.add('box'), b = net.add('xform', { parms: { t: [5, 0, 0] } }), c = net.add('xform');
  net.connect(a, b, 0);
  net.connect(b, c, 0);
  assert.throws(() => net.connect(c, b, 0), /cycle/);
  assert.equal(s.cook(c).bbox().max.x, 5.5);
  b.flags.bypass = true;
  assert.equal(s.cook(c).bbox().max.x, 0.5);
  b.flags.bypass = false;
  c.locked = s.cook(c);
  c.flags.lock = true;
  s.setParm(b, 't', [100, 0, 0]);
  assert.equal(s.cook(c).bbox().max.x, 5.5, 'locked output frozen');
});

test('wrangle: attributes, inputs, geometry creation', () => {
  const out = cook('attribwrangle', { snippet: '@P.y += 1; f@foo = @ptnum * 2; @Cd = [1, 0.5, 0]; s@name = "p" + @ptnum; i@group_top = @P.y > 1;' }, [cook('box')]);
  assert.equal(out.bbox().min.y, 0.5);
  assert.deepEqual(out.points.foo.data, [0, 2, 4, 6, 8, 10, 12, 14]);
  assert.equal(out.points.name.data[3], 'p3');
  assert.equal(out.group('point', 'top')!.filter(Boolean).length, 4);
  const prim = cook('attribwrangle', { class: 'prim', snippet: 'f@up = @P.y > 0.4 ? 1 : 0;' }, [cook('box')]);
  assert.deepEqual(prim.primAttribs.up.data, [0, 0, 0, 0, 0, 1]);
  assert.equal(prim.primAttribs.P, undefined);
  const two = cook('attribwrangle', { snippet: '@P = point(1, "P", @ptnum);' }, [cook('box'), cook('box', { t: [5, 0, 0] })]);
  assert.equal(two.bbox().min.x, 4.5);
  const add = cook('attribwrangle', { class: 'detail', snippet: 'int a = addpoint(0, {0,5,0}); int b = addpoint(0, {0,6,0}); addprim(0, "polyline", a, b); removeprim(0, 0, 0);' }, [cook('box')]);
  assert.equal(add.numPoints, 10);
  assert.equal(add.prims.length, 6);
  assert.equal(add.prims.at(-1)!.closed, false);
  const near = cook('attribwrangle', { snippet: 'i@n = nearpoint(1, @P);' }, [cook('box'), cook('grid', { size: [1, 1], rows: 2, cols: 2 })]);
  assert.equal(near.points.n.data.length, 8);
});

test('blast, delete, split', () => {
  assert.equal(cook('delete', { filter: '@P.y>0' }, [cook('box')]).prims.length, 1);
  const bl = cook('blast', { group: '0-2', grouptype: 'prim' }, [cook('box')]);
  assert.equal(bl.prims.length, 3);
  const { s, net } = sopNet();
  const box = net.add('box'), split = net.add('split', { parms: { group: '0 1', grouptype: 'prim' } });
  net.connect(box, split, 0);
  const n0 = net.add('null'), n1 = net.add('null');
  net.connect(split, n0, 0, 0);
  net.connect(split, n1, 0, 1);
  assert.equal(s.cook(n0).prims.length, 2);
  assert.equal(s.cook(n1).prims.length, 4);
});

test('subdivide, polyextrude, scatter, mountain, normal', () => {
  const sub = cook('subdivide', {}, [cook('box')]);
  assert.equal(sub.numPoints, 26);
  assert.equal(sub.prims.length, 24);
  outward(sub);
  assert.ok(Math.abs(sub.P[0] + 5 / 18) < 1e-12, 'corner rule');
  const quad = cook('grid', { rows: 2, cols: 2, size: [1, 1] });
  const ex = cook('polyextrude', { dist: 1 }, [quad]);
  assert.equal(ex.numPoints, 8);
  assert.equal(ex.prims.length, 5);
  assert.equal(ex.group('prim', 'extrudeSide')!.filter(Boolean).length, 4);
  outward(ex, () => new Vector3(0, 0.5, 0));
  const sc = cook('scatter', { npts: 100, seed: 3 }, [cook('box')]);
  assert.equal(sc.numPoints, 100);
  assert.deepEqual(cook('scatter', { npts: 100, seed: 3 }, [cook('box')]).P, sc.P);
  const flat = cook('grid');
  assert.notDeepEqual(cook('mountain', {}, [flat]).P, flat.P);
  assert.equal(flat.bbox().max.y, 0, 'input not mutated');
  const n = cook('normal', { type: 'point' }, [cook('sphere')]);
  assert.ok(Math.abs(n.points.N.data[1] - 1) < 1e-9);
});

test('subnet, solver, for-each, timeshift, object merge', () => {
  const { s, obj, net } = sopNet();
  // subnet passes input through its Output node
  const box = net.add('box');
  const sub = net.add('subnet');
  net.connect(box, sub, 0);
  const inner = sub.net!;
  const xf = inner.add('xform', { parms: { t: [0, 2, 0] } });
  inner.connect(inner.byName('input1')!, xf, 0);
  inner.connect(xf, inner.byName('output0')!, 0);
  assert.equal(s.cook(sub).bbox().min.y, 1.5);

  // solver: moves +1 in x per frame
  const solver = net.add('solver');
  net.connect(box, solver, 0);
  const sn = solver.net!;
  const step = sn.add('xform', { parms: { t: [1, 0, 0] } });
  sn.connect(sn.byName('Prev_Frame')!, step, 0);
  sn.connect(step, sn.byName('output0')!, 0);
  assert.equal(s.cook(solver, 1).bbox().max.x, 0.5);
  assert.equal(s.cook(solver, 4).bbox().max.x, 3.5);
  assert.equal(s.cook(solver, 2).bbox().max.x, 1.5, 'rewind resets');

  // for-each over connected pieces: scale each piece about its own centroid
  const two = net.add('merge');
  const b2 = net.add('box', { parms: { t: [3, 0, 0] } });
  net.connect(box, two, 0);
  net.connect(b2, two, 1);
  const fe = net.add('foreach', { parms: { method: 'connected' } });
  net.connect(two, fe, 0);
  const fn = fe.net!;
  const w = fn.add('attribwrangle', { parms: { class: 'detail', snippet: 'setdetailattrib(0, "it", detail(0, "iteration"));' } });
  fn.connect(fn.byName('input1')!, w, 0);
  fn.connect(w, fn.byName('output0')!, 0);
  const res = s.cook(fe);
  assert.equal(fe.error, undefined);
  assert.equal(res.numPoints, 16);

  // timeshift freezes a frame
  const anim = net.add('box', { parms: { t: ['$F', 0, 0] } });
  const ts = net.add('timeshift', { parms: { frame: 3 } });
  net.connect(anim, ts, 0);
  assert.equal(s.cook(ts, 10).bbox().min.x, 2.5);

  // object merge with transform into this object
  const other = s.obj.add('geo', { name: 'geo2', parms: { t: [10, 0, 0] } });
  other.net!.add('box');
  const om = net.add('object_merge', { parms: { objpath1: '/obj/geo2', xformtype: 'object' } });
  assert.equal(s.cook(om).bbox().min.x, 9.5);
  assert.ok(obj);
});

test('digital assets', () => {
  const { s, net } = sopNet();
  const sub = net.add('subnet');
  const inner = sub.net!;
  const xf = inner.add('xform');
  inner.connect(inner.byName('input1')!, xf, 0);
  inner.connect(xf, inner.byName('output0')!, 0);
  sub.spare.push({ name: 'lift', label: 'Lift', type: 'float', default: 3 });
  s.setParm(xf, 't', [0, 'ch("../lift")', 0]); // ".." from a node inside a subnet is the subnet
  s.createAsset(sub, 'lifter', 'Lifter');
  assert.equal(sub.type, 'sop/lifter');
  const box = net.add('box');
  const inst = net.add('lifter');
  net.connect(box, inst, 0);
  s.setParm(inst, 'lift', 7);
  assert.equal(s.cook(inst).bbox().min.y, 6.5);
  const j = JSON.parse(JSON.stringify(s.toJSON()));
  const s2 = new Scene();
  s2.load(j);
  const inst2 = s2.node('/obj/geo1/' + inst.name)!;
  assert.ok(inst2, 'instance survives save/load');
  assert.equal(s2.cook(inst2).bbox().min.y, 6.5);
});

test('particles emit, age and reset on rewind', () => {
  const { s, net } = sopNet();
  const src = net.add('box');
  const sim = net.add('popnet', { parms: { birthrate: 10, life: 100, lifevar: 0 } });
  net.connect(src, sim, 0);
  assert.equal(s.cook(sim, 10).numPoints, 100);
  assert.equal(s.cook(sim, 3).numPoints, 30);
});

test('OBJ, examples and scene round trips', () => {
  const box = cook('box');
  const back = parseOBJ(toOBJ(box));
  assert.deepEqual(back.P, box.P);
  assert.deepEqual(back.prims, box.prims);
  assert.throws(() => parseOBJ('v 0 0 0\nf 1 2 3'), /bad index/);
  for (const [name, build] of Object.entries(examples)) {
    const s = new Scene();
    build(s);
    s.frame = 24;
    for (const o of s.objects()) s.objectGeometry(o);
    for (const n of s.walk()) assert.equal(n.error, undefined, `${name} ${n.path()}: ${n.error}`);
    const copy = new Scene();
    copy.load(JSON.parse(JSON.stringify(s.toJSON())));
    assert.deepEqual(copy.toJSON(), s.toJSON());
  }
  assert.throws(() => new Scene().load({ format: 'x' }), /Not a Nodeforge/);
  // v1 (flat) files upgrade into /obj/geo1
  const v1 = new Scene();
  v1.load({ format: 'nodeforge', version: 1, display: 'n2', frame: 1, fps: 24, range: [1, 240], nodes: [{ id: 'n1', name: 'box1', type: 'box', x: 0, y: 0, parms: {}, inputs: [] }, { id: 'n2', name: 'transform1', type: 'transform', x: 0, y: 0, parms: { t: [1, 0, 0] }, inputs: ['n1'] }] });
  const geo1 = v1.node('/obj/geo1')!;
  assert.equal(v1.objectGeometry(geo1)!.bbox().max.x, 1.5);
});

export type { Node };
