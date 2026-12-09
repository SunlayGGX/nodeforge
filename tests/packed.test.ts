import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4 } from 'three';
import { Geometry } from '../src/core/geometry.ts';
import { Scene, geoFromJSON, geoToJSON } from '../src/core/scene.ts';
import '../src/nodes/index.ts';

const quad = () => {
  const g = new Geometry();
  for (const [x, z] of [[0, 0], [1, 0], [1, 1], [0, 1]]) g.addPoint(x, 0, z);
  g.addPrim([0, 1, 2, 3]);
  return g;
};

test('vertex attributes follow prim edits', () => {
  const g = quad().append(quad());
  const uv = g.addAttrib('vertex', 'uv', 2);
  assert.equal(uv.data.length, 16);
  for (let v = 0; v < 8; v++) uv.data[v * 2] = v;
  g.addPrim([0, 1, 2]);
  assert.equal(g.vertexAttribs.uv.data.length, 22);
  g.keepPrimsOnly([false, true, true]);
  assert.deepEqual(g.vertexAttribs.uv.data.slice(0, 8).filter((_, i) => i % 2 === 0), [4, 5, 6, 7]);
  const c = g.clone().append(g);
  assert.equal(c.vertexAttribs.uv.data.length, c.numVertices * 2);
  const j = geoFromJSON(JSON.parse(JSON.stringify(geoToJSON(c))));
  assert.deepEqual(j.vertexAttribs.uv.data, c.vertexAttribs.uv.data);
});

test('stale vertex attributes are dropped instead of misindexed', () => {
  const g = quad();
  g.addAttrib('vertex', 'uv', 2);
  g.prims.push({ pts: [0, 1, 2], closed: true }); // a node that bypassed addPrim
  g.validateVertexAttribs();
  assert.equal(g.vertexAttribs.uv, undefined);
});

test('packed prims transform, unpack and serialize', () => {
  const g = new Geometry();
  const piece = quad();
  g.addPacked(piece, 10, 0, 0);
  g.addPacked(piece, 0, 5, 0, [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  g.addAttrib('prim', 'id', 1).data.splice(0, 2, 7, 8);
  g.transform(new Matrix4().makeRotationY(Math.PI / 2));
  const b = g.bbox();
  assert.ok(b.max.y > 4.9);
  const u = g.unpack();
  assert.equal(u.prims.length, 2);
  assert.equal(u.numPoints, 8);
  assert.deepEqual(u.primAttribs.id.data, [7, 8]);
  // the scaled copy spans 2 units after unpacking
  const ys = u.P.filter((_, i) => i % 3 === 0).slice(4);
  assert.ok(Math.abs(Math.max(...ys) - Math.min(...ys) - 2) < 1e-9);
  const j = geoToJSON(g);
  assert.equal(j.packed!.length, 1); // shared payload stored once
  const back = geoFromJSON(JSON.parse(JSON.stringify(j)));
  assert.equal(back.unpack().numPoints, 8);
  assert.equal(piece.numPoints, 4); // payload never mutated
});

test('Pack, Copy to Points (pack and instance), Unpack', () => {
  const s = new Scene();
  const obj = s.obj.add('geo');
  const net = obj.net!;
  const box = net.add('box');
  const grid = net.add('grid', { parms: { rows: 3, cols: 3 } });
  const copy = net.add('copytopoints', { parms: { pack: true } });
  net.connect(box, copy, 0);
  net.connect(grid, copy, 1);
  const packed = s.cook(copy) as Geometry;
  assert.equal(packed.prims.length, 9);
  assert.ok(packed.prims.every((p) => p.packed));
  const un = net.add('unpack');
  net.connect(copy, un, 0);
  const plain = s.cook(un) as Geometry;
  const boxGeo = s.cook(box) as Geometry;
  assert.equal(plain.prims.length, 9 * boxGeo.prims.length);
  const pack = net.add('pack');
  net.connect(box, pack, 0);
  assert.equal((s.cook(pack) as Geometry).prims.length, 1);
});
