import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Geometry } from '../src/core/geometry.ts';
import { defKey, registry } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { BuildCache, buildObjects, uniqueEdges, type DisplayOpts } from '../src/ui/viewport/build.ts';
import { handleSpec, uniformFactor } from '../src/ui/viewport/handles.ts';
import { radialSector } from '../src/ui/viewport/radial.ts';
import { compactPattern, nearestPoint, pickComponents } from '../src/ui/viewport/select.ts';
import { attribScalar, colorOverride, formatValue, parseAttrSpec, rampAt, RAMPS } from '../src/ui/viewport/vis.ts';

const OPTS: DisplayOpts = { shading: 'smoothwire', points: false, normals: false, pointSize: 5, wireOpacity: 0.45, ghostOpacity: 0.25, backface: false };

/** n x n quads on the XZ plane. */
function grid(n: number): Geometry {
  const g = new Geometry();
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) g.addPoint(i, 0, j);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) g.addPrim([j * (n + 1) + i, (j + 1) * (n + 1) + i, (j + 1) * (n + 1) + i + 1, j * (n + 1) + i + 1]);
  return g;
}

/** `count` packed copies of `payload` along x, with a point colour each. */
function packed(payload: Geometry, count: number): Geometry {
  const g = new Geometry();
  for (let i = 0; i < count; i++) g.addPacked(payload, i * 5, 0, 0);
  const cd = g.addAttrib('point', 'Cd', 3);
  for (let i = 0; i < count; i++) cd.data.splice(i * 3, 3, i / count, 0.5, 1);
  return g;
}

test('unique edges without sorting: shared edges counted once, wire edges first', () => {
  const g = grid(3);
  g.addPrim([0, 5], false); // an open polyline along the diagonal
  const closed = Uint8Array.from(g.prims, (p) => (p.closed ? 1 : 0));
  const { edges, nWire } = uniqueEdges(g.prims, g.numPoints, closed);
  assert.equal(nWire / 2, 24); // 3x3 quads: 2 * 3 * 4 edges
  assert.equal(edges.length / 2, 25);
  const keys = new Set<string>();
  for (let k = 0; k < edges.length; k += 2) keys.add(`${edges[k]}-${edges[k + 1]}`), assert.ok(edges[k] < edges[k + 1]);
  assert.equal(keys.size, 25);
});

test('packed prims draw as one InstancedMesh per payload with per-instance colour', () => {
  const box = grid(2), g = packed(box, 7);
  g.addPacked(grid(1), 0, 3, 0); // a second payload
  const { objs, pick } = buildObjects(g, OPTS, false, null);
  const ims = objs.filter((o): o is THREE.InstancedMesh => (o as THREE.InstancedMesh).isInstancedMesh);
  assert.equal(ims.length, 2);
  assert.equal(ims[0].count, 7);
  assert.deepEqual([...pick.inst[0].prims], [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...pick.inst[1].prims], [7]);
  // instance 3 sits at its packed point and carries the point colour
  assert.equal(ims[0].instanceMatrix.array[3 * 16 + 12], 15);
  assert.ok(Math.abs(ims[0].instanceColor!.array[3 * 3] - 3 / 7) < 1e-6);
  // the payload is built once: its 8 triangles, not 8 x 7
  assert.equal(ims[0].geometry.index!.count, 8 * 3);
});

test('nested packs are unpacked once and still instanced', () => {
  const inner = grid(1), mid = new Geometry();
  mid.addPacked(inner, 0, 0, 0);
  mid.addPacked(inner, 2, 0, 0);
  const { pick } = buildObjects(packed(mid, 4), OPTS, false, null);
  assert.equal(pick.inst.length, 1);
  assert.equal(pick.inst[0].prims.length, 4);
  assert.equal(pick.inst[0].geo!.index!.count, 2 * 2 * 3); // the unpacked payload: two quads
});

test('build cache reuses buffers while the geometry is unchanged and frees them after a sweep', () => {
  const cache = new BuildCache(), g = grid(4), payload = grid(2), p = packed(payload, 3);
  const a = buildObjects(g, OPTS, false, null, cache), b = buildObjects(g, OPTS, true, null, cache);
  assert.equal(a.pick.P, b.pick.P);
  assert.equal(a.pick.mesh!.geometry, b.pick.mesh!.geometry);
  buildObjects(p, OPTS, false, null, cache);
  const n = cache.size; // grid, packed geometry, payload
  assert.equal(n, 3);
  cache.sweep();
  buildObjects(p, OPTS, false, null, cache); // reusing the packed geometry keeps its payload alive
  cache.sweep();
  assert.equal(cache.size, 2);
  const flat = buildObjects(p, { ...OPTS, shading: 'flat' }, false, null, cache);
  assert.notEqual(flat.pick.inst[0].geo, null);
  assert.equal(cache.size, 4); // flat normals are separate buffers
});

test('prim picking hits packed prims through their instances', () => {
  const g = packed(grid(2), 3), { objs, pick } = buildObjects(g, OPTS, false, null);
  const root = new THREE.Group();
  for (const o of objs) root.add(o);
  root.updateMatrixWorld(true);
  const cam = new THREE.OrthographicCamera(-20, 20, 20, -20, 0.1, 100);
  cam.position.set(0, 10, 0);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  // instance 2 covers x 10..12, z 0..2: aim at its middle
  const w = 400, h = 400, s = new THREE.Vector3(11, 0, 1).project(cam), x = ((s.x + 1) / 2) * w, y = ((1 - s.y) / 2) * h;
  assert.deepEqual(pickComponents(pick, new THREE.Matrix4(), cam, w, h, 'prims', { x0: x, y0: y, x1: x, y1: y, click: true }), [2]);
  assert.equal(nearestPoint(pick.P, new THREE.Matrix4(), cam, w, h, x, y, 50), 2); // the packed point at x = 10
});

test('visualizer helpers: attribute specs, components, ramps, overrides and labels', () => {
  assert.deepEqual(parseAttrSpec('P.y'), { attr: 'P', comp: 1 });
  assert.deepEqual(parseAttrSpec('Cd[2]'), { attr: 'Cd', comp: 2 });
  assert.deepEqual(parseAttrSpec('v'), { attr: 'v', comp: -1 });
  const a = { size: 3, data: [3, 4, 0, 0, 0, 2] };
  assert.deepEqual([...attribScalar(a, -1)], [5, 2]);
  assert.deepEqual([...attribScalar(a, 0)], [3, 0]);
  const out = new Float32Array(3), keys = RAMPS.Grey;
  rampAt(keys, 0.25, out, 0);
  assert.ok(Math.abs(out[0] - 0.25) < 1e-6);
  rampAt(keys, 7, out, 0);
  assert.equal(out[2], 1);
  const g = grid(1);
  g.addAttrib('point', 'h', 1).data.splice(0, 4, 0, 1, 2, 4);
  const ov = colorOverride(g, { attr: 'h', comp: -1, ramp: 'Grey', range: null })!;
  assert.equal(ov.cls, 'point');
  assert.deepEqual([ov.lo, ov.hi], [0, 4]);
  assert.ok(Math.abs(ov.rgb[3] - 0.25) < 1e-6 && ov.rgb[9] === 1);
  assert.equal(colorOverride(g, { attr: 'missing', comp: -1, ramp: 'Grey', range: null }), null);
  assert.equal(formatValue({ size: 3, data: [0, 1.5, 2.25] }, 0), '(0, 1.500, 2.250)');
  assert.equal(formatValue({ size: 1, data: ['a', 'b'], type: 'string' }, 1), 'b');
});

test('per-node handles come from parameter names', () => {
  const spec = (t: string) => handleSpec(registry.get(defKey('sop', t))!.parms);
  assert.deepEqual(spec('box'), { move: 't', rotate: undefined, scale: 'size', uniform: false, us: 'scale' });
  assert.deepEqual(spec('xform'), { move: 't', rotate: 'r', scale: 's', uniform: false, us: 'scale', pivot: 'p' });
  assert.equal(spec('sphere')!.scale, 'rad');
  assert.deepEqual([spec('grid')!.scale, spec('grid')!.uniform], ['size', true]);
  assert.equal(spec('line')!.move, 'origin');
  assert.equal(uniformFactor([1, 1.5, 1]), 1.5);
  assert.equal(uniformFactor([0.5, 1, 1.2]), 0.5);
});

test('radial menu sectors start at the top and go clockwise', () => {
  assert.equal(radialSector(0, -50, 8), 0);
  assert.equal(radialSector(50, 0, 8), 2);
  assert.equal(radialSector(0, 50, 8), 4);
  assert.equal(radialSector(-50, 0, 8), 6);
  assert.equal(radialSector(5, 5, 8), -1); // dead zone
  assert.equal(radialSector(-50, 0, 3), -1); // no item there
  assert.equal(compactPattern([3, 1, 2, 7]), '1-3 7');
});
