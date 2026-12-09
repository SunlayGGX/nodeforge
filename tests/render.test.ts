import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { BVH } from '../src/render/bvh.ts';
import { exportScene } from '../src/render/scene_export.ts';
import { Tracer } from '../src/render/tracer.ts';
import { rng } from '../src/core/expr.ts';

test('BVH nearest hit matches brute force', () => {
  const r = rng(7);
  const n = 300, pos = new Float32Array(n * 9);
  for (let i = 0; i < n; i++) {
    const c = [r() * 10 - 5, r() * 10 - 5, r() * 10 - 5];
    for (let v = 0; v < 3; v++) for (let a = 0; a < 3; a++) pos[i * 9 + v * 3 + a] = c[a] + r() - 0.5;
  }
  const bvh = new BVH(pos);
  const brute = (o: number[], d: number[]) => {
    let best = Infinity, hit = -1;
    for (let i = 0; i < n; i++) {
      const one = new BVH(pos.slice(i * 9, i * 9 + 9));
      if (one.intersect(o[0], o[1], o[2], d[0], d[1], d[2]) && one.t < best) best = one.t, hit = i;
    }
    return { best, hit };
  };
  let hits = 0;
  for (let k = 0; k < 200; k++) {
    const o = [r() * 16 - 8, r() * 16 - 8, r() * 16 - 8];
    const tgt = [r() * 8 - 4, r() * 8 - 4, r() * 8 - 4];
    const d = tgt.map((x, a) => x - o[a]), l = Math.hypot(...d);
    const dn = d.map((x) => x / l);
    const b = brute(o, dn);
    const ok = bvh.intersect(o[0], o[1], o[2], dn[0], dn[1], dn[2]);
    assert.equal(ok, b.hit >= 0);
    if (ok) {
      hits++;
      assert.equal(bvh.tri, b.hit);
      assert.ok(Math.abs(bvh.t - b.best) < 1e-4);
    }
  }
  assert.ok(hits > 20, `only ${hits} hits`);
});

function boxScene() {
  const s = new Scene();
  const obj = s.obj.add('geo', { name: 'geo1', parms: { t: [5, 0, 0] } });
  const box = obj.net!.add('box');
  return { s, obj, box };
}

test('scene export triangulates and transforms a box', () => {
  const { s } = boxScene();
  const rs = exportScene(s, 1);
  assert.equal(rs.pos.length / 9, 12);
  assert.equal(rs.mat.length, 12);
  for (let i = 0; i < rs.pos.length; i += 3) assert.ok(rs.pos[i] >= 4.49 && rs.pos[i] <= 5.51);
  assert.equal(rs.width, 640);
  assert.ok(rs.lights.length > 0, 'default key light when the scene has none');
});

test('materials resolve via shop_materialpath, object parm is the fallback', () => {
  const { s, obj, box } = boxScene();
  const red = s.mgr('mat').add('principledshader', { name: 'red', parms: { basecolor: [1, 0, 0] } });
  const blue = s.mgr('mat').add('principledshader', { name: 'blue', parms: { basecolor: [0, 0, 1], metallic: 1 } });
  s.setParm(obj, 'shop_materialpath', blue.path());
  let rs = exportScene(s, 1);
  assert.deepEqual(rs.materials[rs.mat[0]].basecolor, [0, 0, 1]);
  const m = obj.net!.add('material', { parms: { group: '0-1', shop_materialpath: red.path() } });
  obj.net!.connect(box, m, 0);
  obj.net!.setDisplay(m);
  const g = s.objectGeometry(obj, 1)!;
  assert.equal(g.primAttribs.shop_materialpath.data[0], '/mat/red');
  rs = exportScene(s, 1);
  const cols = [...rs.mat].map((i) => rs.materials[i].basecolor.join());
  assert.equal(cols.filter((c) => c === '1,0,0').length, 4); // prims 0-1 → 4 triangles
  assert.equal(cols.filter((c) => c === '0,0,1').length, 8);
});

function quadScene() {
  const s = new Scene();
  const obj = s.obj.add('geo', { name: 'quad', parms: { shop_materialpath: '/mat/glow' } });
  obj.net!.add('grid', { parms: { orient: 'xy', size: [1, 1], rows: 2, cols: 2 } });
  s.mgr('mat').add('principledshader', { name: 'glow', parms: { basecolor: [0, 0, 0], emitint: 4 } });
  s.obj.add('envlight', { parms: { light_color: [0, 0, 0] } });
  s.obj.add('cam', { name: 'cam1', parms: { t: [0, 0, 3], resx: 16, resy: 16 } });
  return s;
}

test('emissive quad renders brighter in the center than the corners; deterministic', () => {
  const s = quadScene();
  const rs = exportScene(s, 1, { camera: '/obj/cam1' });
  assert.equal(rs.width, 16);
  const a = new Tracer(rs, { seed: 3, maxDepth: 3 });
  for (let i = 0; i < 4; i++) a.pass();
  const img = a.image();
  const px = (x: number, y: number) => img[(y * 16 + x) * 4];
  assert.ok(px(8, 8) > 200, `center ${px(8, 8)}`);
  for (const [x, y] of [[0, 0], [15, 0], [0, 15], [15, 15]]) assert.ok(px(x, y) < 10, `corner ${px(x, y)}`);
  const b = new Tracer(rs, { seed: 3, maxDepth: 3 });
  for (let i = 0; i < 4; i++) b.pass(0, 7), b.pass(7);
  assert.deepEqual(b.accum, a.accum);
  // two interleaved-row tracers (as split across workers) add up to the same image
  const split = [0, 1].map((k) => new Tracer(rs, { seed: 3, maxDepth: 3, rowOffset: k, rowStep: 2 }));
  for (const t of split) for (let i = 0; i < 4; i++) t.pass();
  assert.deepEqual(split[0].accum.map((x, i) => x + split[1].accum[i]), a.accum);
});

test('point-lit box is visible against a black background', () => {
  const { s } = boxScene();
  s.obj.add('hlight', { parms: { t: [5, 3, 4], light_type: 'point', light_intensity: 10 } });
  s.obj.add('cam', { name: 'cam1', parms: { t: [5, 0, 4], resx: 24, resy: 24 } });
  const tr = new Tracer(exportScene(s, 1, { camera: '/obj/cam1' }), { seed: 1 });
  for (let i = 0; i < 4; i++) tr.pass();
  const img = tr.image();
  const v = (x: number, y: number) => img[(y * 24 + x) * 4];
  assert.ok(v(12, 12) > 20, `front face ${v(12, 12)}`);
  assert.equal(v(0, 23), 0); // background: no env light, nothing hit
});
