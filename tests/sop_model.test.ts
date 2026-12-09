import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { Geometry } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}
const box = (parms: Record<string, any> = {}) => cook('box', parms);
const grid = (parms: Record<string, any> = {}) => cook('grid', parms);
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const pt = (g: Geometry, i: number) => new Vector3().fromArray(g.P, i * 3);
/** Every polygon faces away from `c`. */
function outward(g: Geometry, c = new Vector3()) {
  const n = new Vector3(), m = new Vector3();
  for (let i = 0; i < g.prims.length; i++) assert.ok(g.primNormal(i, n).dot(g.primCentroid(i, m).sub(c)) > 0, `prim ${i} faces inward`);
}

test('groups: create (bbox, normal, merge), expression, promote, delete', () => {
  const g = grid({ size: [10, 10], rows: 11, cols: 11 });
  const src = g.clone();
  const b = cook('groupcreate', { groupname: 'mid', grouptype: 'point', groupbounding: true, size: [2, 2, 2] }, [g]);
  assert.equal(b.group('point', 'mid')!.filter(Boolean).length, 9);
  assert.deepEqual(g.P, src.P);
  assert.equal(g.groupNames('point').length, 0, 'input untouched');
  const prims = cook('groupcreate', { groupname: 'mid', grouptype: 'prim', groupbounding: true, size: [2, 2, 2] }, [g]);
  assert.equal(prims.group('prim', 'mid')!.filter(Boolean).length, 4);
  const top = cook('groupcreate', { groupname: 'top', groupnormal: true, dir: [0, 1, 0], angle: 10 }, [box()]);
  assert.equal(top.group('prim', 'top')!.filter(Boolean).length, 1);
  const u = cook('groupcreate', { groupname: 'top', mergeop: 'union', groupnormal: true, dir: [0, -1, 0], angle: 10 }, [top]);
  assert.equal(u.group('prim', 'top')!.filter(Boolean).length, 2);
  const e = cook('groupexpression', { grouptype: 'point', groupname: 'up', snippet: '@P.y > 0' }, [box()]);
  assert.equal(e.group('point', 'up')!.filter(Boolean).length, 4);
  const pr = cook('grouppromote', { group: 'up', fromtype: 'point', totype: 'prim', onlyfull: true }, [e]);
  assert.equal(pr.group('prim', 'up')!.filter(Boolean).length, 1);
  assert.equal(pr.group('point', 'up'), null, 'original removed');
  const any = cook('grouppromote', { group: 'up', fromtype: 'point', totype: 'prim' }, [e]);
  assert.equal(any.group('prim', 'up')!.filter(Boolean).length, 5);
  const back = cook('grouppromote', { group: 'top', fromtype: 'prim', totype: 'point' }, [top]);
  assert.equal(back.group('point', 'top')!.filter(Boolean).length, 4);
  const two = cook('groupcreate', { groupname: 'piece2', grouptype: 'point' }, [cook('groupcreate', { groupname: 'piece1', grouptype: 'point' }, [e])]);
  const del = cook('groupdelete', { group: 'piece* ^piece2' }, [two]);
  assert.deepEqual(del.groupNames('point').sort(), ['piece2', 'up']);
});

test('attributes: create, delete, rename, promote', () => {
  const c = cook('attribcreate', { name: 'w', class: 'point', type: 'float', size: 1, value: [2, 0, 0, 0], group: '0-3' }, [box()]);
  assert.deepEqual(c.points.w.data, [2, 2, 2, 2, 0, 0, 0, 0]);
  const v = cook('attribcreate', { name: 'dir', class: 'prim', type: 'vector', value: [1, 2, 3, 0] }, [box()]);
  assert.equal(v.primAttribs.dir.size, 3);
  assert.deepEqual(v.primAttribs.dir.data.slice(0, 3), [1, 2, 3]);
  const s = cook('attribcreate', { name: 'tag', class: 'detail', type: 'string', string: 'hi' }, [box()]);
  assert.equal(s.detail.tag, 'hi');
  const d = cook('attribdelete', { ptdel: '* ^w' }, [cook('attribcreate', { name: 'q' }, [c])]);
  assert.deepEqual(Object.keys(d.points).sort(), ['P', 'w']);
  const r = cook('attribrename', { class: 'point', oldname: 'w', newname: 'weight' }, [c]);
  assert.ok(r.points.weight && !r.points.w);

  const g = box();
  g.addAttrib('point', 'a', 1).data = [0, 1, 2, 3, 4, 5, 6, 7];
  const avg = cook('attribpromote', { inname: 'a', inclass: 'point', outclass: 'prim', method: 'mean' }, [g]);
  g.prims.forEach((p, i) => near(avg.primAttribs.a.data[i], p.pts.reduce((s, k) => s + k, 0) / p.pts.length));
  assert.equal(avg.points.a, undefined, 'original deleted');
  const mx = cook('attribpromote', { inname: 'a', inclass: 'point', outclass: 'detail', method: 'max', deletein: false }, [g]);
  assert.equal(mx.detail.a, 7);
  assert.ok(mx.points.a);
  const sum = cook('attribpromote', { inname: 'a', inclass: 'prim', outclass: 'point', method: 'sum' }, [avg]);
  assert.equal(sum.points.a.data.length, 8);
  const det = cook('attribpromote', { inname: 'a', inclass: 'detail', outclass: 'point' }, [mx]);
  assert.ok(det.points.a.data.every((x: number) => x === 7));
});

test('attribtransfer: nearest within threshold, blend, unaffected beyond', () => {
  const src = new Geometry();
  src.addPoint(0, 0, 0), src.addPoint(10, 0, 0);
  src.addAttrib('point', 'Cd', 3).data = [1, 0, 0, 0, 0, 1];
  const dst = new Geometry();
  dst.addPoint(0.05, 0, 0), dst.addPoint(9.9, 0, 0), dst.addPoint(5, 0, 0), dst.addPoint(0.15, 0, 0);
  const out = cook('attribtransfer', { thresholddist: 0.11, blendwidth: 0.1 }, [dst, src]);
  const cd = out.points.Cd.data;
  assert.deepEqual(cd.slice(0, 9), [1, 0, 0, 0, 0, 1, 0, 0, 0]);
  near(cd[9], 0.6, 1e-6);
  assert.equal(out.points.P.data[0], 0.05, 'P not transferred by *');
  const all = cook('attribtransfer', { threshold: false }, [dst, src]);
  assert.deepEqual(all.points.Cd.data.slice(6, 9), [1, 0, 0]);
});

test('attribute noise / randomize / blur / remap', () => {
  const g = grid({ rows: 6, cols: 6, size: [5, 5] });
  const n1 = cook('attribnoise', { attribs: 'P', amplitude: 0.3 }, [g]), n2 = cook('attribnoise', { attribs: 'P', amplitude: 0.3 }, [g]);
  assert.deepEqual(n1.P, n2.P);
  assert.notDeepEqual(n1.P, g.P);
  const n3 = cook('attribnoise', { attribs: 'P', amplitude: 0.3, offset: [0.5, 0, 0] }, [g]);
  assert.notDeepEqual(n3.P, n1.P, 'offset animates');
  const cd = cook('attribnoise', { attribs: 'Cd', class: 'prim' }, [g]);
  assert.equal(cd.primAttribs.Cd.size, 3);

  const r = cook('attribrandomize', { name: 'Cd', min: [0.2, 0.2, 0.2, 0], max: [0.4, 0.4, 0.4, 0] }, [g]);
  assert.ok(r.points.Cd.data.every((x: number) => x >= 0.2 && x <= 0.4));
  assert.deepEqual(r.points.Cd.data, cook('attribrandomize', { name: 'Cd', min: [0.2, 0.2, 0.2, 0], max: [0.4, 0.4, 0.4, 0] }, [g]).points.Cd.data);
  const gs = cook('attribrandomize', { name: 'h', dimension: 1, distribution: 'gaussian', mean: [5, 0, 0, 0], deviation: [1, 1, 1, 1] }, [grid({ rows: 30, cols: 30 })]);
  const mean = gs.points.h.data.reduce((a: number, b: number) => a + b, 0) / gs.points.h.data.length;
  near(mean, 5, 0.15);

  const noisy = cook('attribrandomize', { name: 'v', dimension: 1 }, [g]);
  const variance = (d: number[]) => { const m = d.reduce((a, b) => a + b, 0) / d.length; return d.reduce((a, b) => a + (b - m) ** 2, 0); };
  const bl = cook('attribblur', { attributes: 'v', iterations: 5 }, [noisy]);
  assert.ok(variance(bl.points.v.data) < variance(noisy.points.v.data) * 0.5);

  const rm = cook('attribremap', { attrib: 'v', inrange: [0, 1], outrange: [10, 20] }, [noisy]);
  rm.points.v.data.forEach((x: number, i: number) => near(x, 10 + 10 * noisy.points.v.data[i]));
});

test('enumerate, name, connectivity, measure', () => {
  const two = Geometry.merge([box(), box({ t: [3, 0, 0] })]);
  const c = cook('connectivity', { connecttype: 'prim' }, [two]);
  assert.deepEqual(c.primAttribs.class.data, [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
  const cp = cook('connectivity', { attribtype: 'string' }, [two]);
  assert.equal(cp.points.class.data[9], 'piece1');
  const nm = cook('name', { method: 'connectivity' }, [two]);
  assert.equal(nm.primAttribs.name.data[0], 'piece0');
  assert.equal(nm.primAttribs.name.data[11], 'piece1');
  const en = cook('enumerate', { grouptype: 'prim', usepieceattrib: true, pieceattrib: 'name' }, [nm]);
  assert.deepEqual(en.primAttribs.index.data, [0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5]);
  const area = cook('measure', { measure: 'area' }, [box()]);
  area.primAttribs.area.data.forEach((a: number) => near(a, 1));
  cook('measure', { measure: 'perimeter' }, [box()]).primAttribs.perimeter.data.forEach((a: number) => near(a, 4));
  const sph = cook('sphere', { type: 'polygon', freq: 4, rad: [2, 2, 2] });
  const H = cook('measure', { measure: 'curvature' }, [sph]).points.curvature.data, K = cook('measure', { measure: 'curvature', curvaturetype: 'gaussian' }, [sph]).points.curvature.data;
  near(H.reduce((a: number, b: number) => a + b, 0) / H.length, 0.5, 0.05);
  near(K.reduce((a: number, b: number) => a + b, 0) / K.length, 0.25, 0.03);
});

test('fuse, facet, clean, reverse', () => {
  const g = grid({ rows: 3, cols: 3, size: [2, 2] });
  const u = cook('facet', { unique: true, postnml: true }, [g]);
  assert.equal(u.numPoints, 16);
  assert.equal(u.prims.length, 4);
  const f = cook('fuse', {}, [u]);
  assert.equal(f.numPoints, 9);
  assert.equal(f.prims.length, 4);
  const deg = g.clone();
  deg.addPrim([0, 1, 1]), deg.addPoint(9, 9, 9);
  const c = cook('clean', {}, [deg]);
  assert.equal(c.prims.length, 4);
  assert.equal(c.numPoints, 9);
  const flipped = box();
  flipped.prims[3].pts.reverse();
  outward(cook('clean', { orientpolys: true }, [flipped]));
  const r = cook('reverse', {}, [box()]);
  assert.deepEqual(r.prims[0].pts, [0, 1, 3, 2]);
  const n = new Vector3(), m = new Vector3();
  near(r.primNormal(0, n).normalize().dot(box().primNormal(0, m).normalize()), -1);
});

test('divide triangulates concave polygons', () => {
  const g = new Geometry();
  for (const [x, z] of [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]]) g.addPoint(x, 0, -z); // L shape, CCW seen from +Y
  g.addPrim([0, 1, 2, 3, 4, 5]);
  g.addAttrib('prim', 'id', 1).data = [7];
  const t = cook('divide', {}, [g]);
  assert.equal(t.prims.length, 4);
  const n = new Vector3();
  let area = 0;
  for (let i = 0; i < 4; i++) { t.primNormal(i, n); assert.ok(n.y > 0, 'same winding'); area += n.length() / 2; }
  near(area, 3);
  assert.deepEqual(t.primAttribs.id.data, [7, 7, 7, 7]);
  assert.equal(cook('divide', {}, [grid({ rows: 3, cols: 3 })]).prims.length, 8);
  assert.equal(cook('divide', { numsides: 4 }, [cook('circle', { divs: 6 })]).prims.length, 2);
});

test('mirror doubles prims, flips winding, welds the seam', () => {
  const b = cook('xform', { t: [1, 0, 0] }, [box()]);
  const m = cook('mirror', {}, [b]);
  assert.equal(m.prims.length, 12);
  assert.equal(m.numPoints, 16);
  outward(m.clone().keepPrims(m.prims.map((_, i) => i >= 6)), new Vector3(-1, 0, 0));
  const half = grid({ orient: 'xy', size: [1, 1], rows: 3, cols: 3, t: [0.5, 0, 0] });
  const w = cook('mirror', { createGroup: true }, [half]);
  assert.equal(w.numPoints, 15);
  assert.equal(w.prims.length, 8);
  assert.equal(w.group('prim', 'mirrored')!.filter(Boolean).length, 4);
  assert.equal(cook('fuse', {}, [w]).numPoints, 15);
});

test('clip splits polygons along the plane', () => {
  const a = cook('clip', {}, [box()]);
  assert.equal(a.prims.length, 5);
  assert.equal(a.numPoints, 8);
  for (let i = 0; i < a.numPoints; i++) assert.ok(a.P[i * 3 + 1] >= -1e-9);
  const both = cook('clip', { clipop: 'both', newg: true }, [box()]);
  assert.equal(both.prims.length, 10);
  assert.equal(both.numPoints, 12);
  assert.equal(both.group('prim', 'below')!.filter(Boolean).length, 5);
  const tri = new Geometry();
  tri.addPoint(0, -1, 0), tri.addPoint(1, 1, 0), tri.addPoint(-1, 1, 0);
  tri.addPrim([0, 1, 2]);
  tri.addAttrib('point', 'u', 1).data = [0, 1, 1];
  const c = cook('clip', { clipop: 'both' }, [tri]);
  assert.deepEqual(c.prims.map((p) => p.pts.length).sort(), [3, 4]);
  const cut = [3, 4].map((i) => c.points.u.data[i]);
  cut.forEach((u: number) => near(u, 0.5));
  const line = cook('line', { origin: [0, -1, 0], points: 5, dist: 2 });
  const lc = cook('clip', {}, [line]);
  assert.equal(lc.prims.length, 1);
  assert.equal(lc.prims[0].pts.length, 3);
});

test('deformers: bend, twist, peak, smooth, pointjitter, relax', () => {
  const line = cook('line', { points: 11 });
  const b = cook('bend', { bend: 90 }, [line]);
  const R = 2 / Math.PI, end = pt(b, 10);
  near(end.x, R), near(end.y, R), near(end.z, 0);
  near(pt(b, 0).y, 0);
  let len = 0;
  for (let i = 0; i < 10; i++) len += pt(b, i).distanceTo(pt(b, i + 1));
  near(len, 1, 0.01);
  const t = new Geometry();
  t.addPoint(1, 1, 0);
  const tw = cook('twist', { strength: 90 }, [t]);
  near(tw.P[0], 0), near(tw.P[2], -1); // right-handed about +Y
  const pk = cook('peak', { dist: 0.5 }, [box()]).bbox();
  assert.ok(pk.max.x > 0.7);
  const noisy = cook('pointjitter', { scale: 0.3, seed: 3 }, [grid({ rows: 8, cols: 8 })]);
  assert.deepEqual(noisy.P, cook('pointjitter', { scale: 0.3, seed: 3 }, [grid({ rows: 8, cols: 8 })]).P);
  const rough = (g: Geometry) => g.P.filter((_, i) => i % 3 === 1).reduce((a, y) => a + y * y, 0);
  assert.ok(rough(cook('smooth', { iterations: 10 }, [noisy])) < rough(noisy) * 0.5);
  const pts = new Geometry();
  for (let i = 0; i < 20; i++) pts.addPoint(Math.cos(i) * 0.01, 0, Math.sin(i) * 0.01);
  const rx = cook('relax', { iterations: 100, radius: 0.1 }, [pts]);
  let minD = Infinity;
  for (let i = 0; i < 20; i++) for (let j = i + 1; j < 20; j++) minD = Math.min(minD, pt(rx, i).distanceTo(pt(rx, j)));
  assert.ok(minD > 0.15, `min distance ${minD}`);
});

test('bound, sort, copyxform, matchsize, ray', () => {
  const s = cook('sphere', { rad: [1, 2, 1] });
  const bb = cook('bound', { minpad: [0.5, 0, 0] }, [s]);
  assert.equal(bb.numPoints, 8);
  assert.equal(bb.prims.length, 6);
  near(bb.bbox().min.x, -1.5), near(bb.bbox().max.y, 2);
  outward(bb);
  const bs = cook('bound', { boundtype: 'sphere' }, [s]).bbox();
  near(bs.max.y, 2, 1e-6);

  const srt = cook('sort', { ptsort: 'byx', primsort: 'rev' }, [box()]);
  for (let i = 1; i < 8; i++) assert.ok(srt.P[i * 3] >= srt.P[(i - 1) * 3]);
  outward(srt);
  assert.equal(srt.prims[0].pts.length, 4);
  const rnd = cook('sort', { ptsort: 'random', pointseed: 4 }, [grid()]);
  assert.equal(rnd.numPoints, 100);
  assert.notDeepEqual(rnd.P, grid().P);

  const cx = cook('copyxform', { ncy: 4, t: [2, 0, 0] }, [box()]);
  assert.equal(cx.numPoints, 32);
  assert.equal(cx.prims.length, 24);
  near(cx.bbox().max.x, 6.5);
  assert.deepEqual([...new Set(cx.primAttribs.copynum.data)], [0, 1, 2, 3]);

  const ms = cook('matchsize', { doscale: true, size: [2, 2, 2], justify_y: 'min' }, [s]);
  const mb = ms.bbox();
  near(mb.min.y, -1), near(mb.max.y - mb.min.y, 2, 1e-9);
  near(mb.max.x - mb.min.x, 1, 1e-9);
  const ref = cook('matchsize', {}, [box(), cook('xform', { t: [5, 5, 5] }, [box()])]).bbox();
  near(ref.min.x, 4.5);

  const pts = cook('xform', { t: [0, 3, 0] }, [grid({ size: [2, 2], rows: 5, cols: 5 })]);
  const ground = grid({ size: [10, 10], rows: 3, cols: 3 });
  const r = cook('ray', { putdist: true, newgrp: true }, [pts, ground]);
  for (let i = 0; i < r.numPoints; i++) near(r.P[i * 3 + 1], 0, 1e-9);
  assert.ok(r.points.dist.data.every((d: number) => Math.abs(d - 3) < 1e-9));
  assert.equal(r.group('point', 'rayHitGroup')!.filter(Boolean).length, 25);
  const miss = cook('ray', { dir: [0, 1, 0] }, [pts, ground]);
  assert.deepEqual(miss.P, pts.P);
  const lifted = cook('ray', { lift: 0.1 }, [pts, ground]);
  near(lifted.P[1], 0.1);
});
