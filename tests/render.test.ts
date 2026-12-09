import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineSop, Scene } from '../src/core/scene.ts';
import { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { AOVS, aovImage, denoise, develop } from '../src/render/aov.ts';
import { BVH } from '../src/render/bvh.ts';
import { fragmentShader, MAT_TEXELS, packScene, TEX_W, TRI_TEXELS } from '../src/render/gpu.ts';
import { Medium } from '../src/render/medium.ts';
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

// ------------------------------------------------------------------ round 2: GPU packing, volumes, AOVs, denoiser, DOF

test('GPU packing round trip: BVH nodes and triangles read back from the texel arrays', () => {
  const r = rng(11);
  const rs = exportScene(quadScene(), 1, { camera: '/obj/cam1' });
  const n = 50, pos = new Float32Array(n * 9);
  for (let i = 0; i < pos.length; i++) pos[i] = r() * 4 - 2;
  const scene = { ...rs, pos, nrm: pos.map((x) => x * 0.5), col: pos.map((x) => x + 3), uv: new Float32Array(n * 6).map((_, i) => i), mat: new Int32Array(n).map((_, i) => i % 2) };
  const bvh = new BVH(pos), pk = packScene(scene, bvh, {});
  const texel = (a: Float32Array, i: number) => [...a.subarray(i * 4, i * 4 + 4)];
  for (const a of [pk.nodes, pk.tris, pk.mats, pk.lights, pk.images]) assert.equal(a.length % (TEX_W * 4), 0, 'whole texture rows');
  for (let i = 0; i < bvh.nodes; i++) {
    assert.deepEqual(texel(pk.nodes, i * 2), [...bvh.bounds.subarray(i * 6, i * 6 + 3), bvh.child[i]]);
    assert.deepEqual(texel(pk.nodes, i * 2 + 1), [...bvh.bounds.subarray(i * 6 + 3, i * 6 + 6), bvh.count[i]]);
  }
  for (let j = 0; j < n; j++) {
    const s = bvh.order[j], t = (k: number) => texel(pk.tris, j * TRI_TEXELS + k);
    for (let a = 0; a < 3; a++) {
      assert.equal(t(0)[a], pos[s * 9 + a]);
      assert.ok(Math.abs(t(0)[a] + t(1)[a] - pos[s * 9 + 3 + a]) < 1e-6 && Math.abs(t(0)[a] + t(2)[a] - pos[s * 9 + 6 + a]) < 1e-6);
      assert.equal(t(3 + a)[0], scene.nrm[s * 9 + a * 3]);
      assert.equal(t(6 + a)[2], scene.col[s * 9 + a * 3 + 2]);
    }
    assert.equal(t(0)[3], scene.mat[s]);
    assert.deepEqual([3, 4, 5, 6, 7, 8].map((k) => t(k)[3]), [...scene.uv.subarray(s * 6, s * 6 + 6)]);
  }
  assert.deepEqual(texel(pk.mats, 1 * MAT_TEXELS + 3).slice(0, 3), rs.materials[1].emit);
  // every triangle is reachable: the leaves partition the BVH order
  let leafTris = 0;
  for (let i = 0; i < bvh.nodes; i++) leafTris += pk.nodes[i * 8 + 7];
  assert.equal(leafTris, n);
});

test('GPU shader declares one 3D sampler per volume', () => {
  assert.ok(!fragmentShader(0).includes('sampler3D uVol'));
  const src = fragmentShader(2);
  assert.ok(src.includes('uniform sampler3D uVol1;') && !src.includes('uVol2;') && src.includes('#define NV 2'));
});

test('volume transmittance of a constant-density box matches Beer-Lambert', () => {
  const s = new Scene();
  const obj = s.obj.add('geo', { name: 'fog', parms: { t: [1, 0, 0], s: [2, 1, 1] } }); // a 4×2×2 world box: tests the object transform too
  obj.net!.add('volume', { parms: { boundsmode: 'explicit', size: [2, 2, 2], initval: 1, voxelsize: 0.25 } });
  const rs = exportScene(s, 1);
  assert.equal(rs.volumes?.length, 1);
  const med = new Medium(rs.volumes!), sigma = rs.volumes![0].sigma;
  med.at(1, 0, 0);
  assert.ok(Math.abs(med.sigma - sigma) < 1e-6);
  med.at(3.5, 0, 0);
  assert.equal(med.sigma, 0, 'outside the box');
  const r = rng(5), N = 20000;
  for (const [o, d, len] of [[[-5, 0, 0], [1, 0, 0], 4], [[1, -5, 0], [0, 1, 0], 2], [[1, 0.5, -5], [0, 0, 1], 2]] as [number[], number[], number][]) {
    const want = Math.exp(-sigma * 0.25 * len); // scaled down so the estimate is not ~0
    const thin = new Medium(rs.volumes!.map((v) => ({ ...v, sigma: v.sigma * 0.25 })));
    let T = 0;
    for (let i = 0; i < N; i++) T += thin.transmittance(o, d, Infinity, r);
    assert.ok(Math.abs(T / N - want) < 0.015, `T ${T / N} vs ${want}`);
  }
});

test('emissive fog renders: glow without any surface or light', () => {
  const s = new Scene();
  const obj = s.obj.add('geo', { name: 'fire' });
  const vol = obj.net!.add('volume', { parms: { name: 'flame', boundsmode: 'explicit', size: [1, 1, 1], initval: 0.8, voxelsize: 0.25 } });
  const vis = obj.net!.add('volumevisualization', {});
  obj.net!.connect(vol, vis, 0);
  obj.net!.setDisplay(vis);
  s.obj.add('envlight', { parms: { light_color: [0, 0, 0] } });
  s.obj.add('cam', { name: 'cam1', parms: { t: [0, 0, 3], resx: 12, resy: 12 } });
  const rs = exportScene(s, 1, { camera: '/obj/cam1' });
  assert.ok(rs.volumes?.[0].emit, 'flame drives emission');
  const tr = new Tracer(rs, { seed: 2 });
  for (let i = 0; i < 4; i++) tr.pass();
  const img = tr.image();
  assert.ok(img[(6 * 12 + 6) * 4] > 60, `center ${img[(6 * 12 + 6) * 4]}`);
  assert.equal(img[0], 0, 'corner sees the black environment');
});

test('AOV buffers: sizes, first-hit albedo/normal/depth, develop output', () => {
  const s = quadScene();
  s.setParm(s.node('/mat/glow')!, 'basecolor', [0.2, 0.4, 0.6]);
  const rs = exportScene(s, 1, { camera: '/obj/cam1' });
  const tr = new Tracer(rs, { seed: 1, maxDepth: 2 });
  for (let i = 0; i < 2; i++) tr.pass();
  assert.equal(tr.albedo.length, 16 * 16 * 4);
  assert.equal(tr.aux.length, 16 * 16 * 4);
  const f = { w: 16, h: 16, beauty: tr.accum, albedo: tr.albedo, aux: tr.aux };
  const c = (8 * 16 + 8) * 3, alb = aovImage(f, 'albedo'), nrm = aovImage(f, 'normal'), z = aovImage(f, 'depth');
  assert.equal(alb.length, 16 * 16 * 3);
  assert.deepEqual([...alb.subarray(c, c + 3)].map((x) => +x.toFixed(4)), [0.2, 0.4, 0.6]);
  assert.ok(nrm[c + 2] > 0.99, 'quad normal faces the camera');
  assert.ok(Math.abs(z[c] - 3) < 1e-4, `depth ${z[c]}`);
  assert.equal(alb[0], 0, 'background has no albedo');
  for (const a of AOVS) assert.equal(develop(f, a).length, 16 * 16 * 4);
  assert.deepEqual(develop(f, 'beauty'), tr.image(), 'develop matches the tracer tonemap');
});

test('denoiser keeps a flat image and smooths noise on a flat surface', () => {
  const w = 24, h = 16, n = w * h;
  const fill = (v: number[]) => new Float32Array(n * 3).map((_, i) => v[i % 3]);
  const flat = fill([0.3, 0.5, 0.7]), albedo = fill([0.8, 0.8, 0.8]), normal = fill([0, 0, 1]);
  const out = denoise(flat, albedo, normal, w, h);
  for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i] - flat[i]) < 1e-5);
  const r = rng(3), noisy = flat.map((x) => x * (0.5 + r()));
  const err = (a: Float32Array) => a.reduce((s, x, i) => s + (x - flat[i]) ** 2, 0);
  assert.ok(err(denoise(noisy, albedo, normal, w, h)) < err(noisy) * 0.2);
  // short averaged normals (edge pixels, volumes) must still keep their own sample, not divide 0 by 0
  normal.set([0, 0, 0.05], 30);
  assert.ok(denoise(noisy, albedo, normal, w, h).every(Number.isFinite));
});

test('depth of field: thin lens from the camera fstop/focal, off by default', () => {
  const s = quadScene();
  const cam = s.node('/obj/cam1')!;
  s.setParm(cam, 'fstop', 2);
  s.setParm(cam, 'focus', 3);
  assert.equal(exportScene(s, 1, { camera: '/obj/cam1' }).camera.lens, undefined);
  const c = exportScene(s, 1, { camera: '/obj/cam1', dof: true }).camera;
  assert.ok(Math.abs(c.lens! - 0.05 / 4) < 1e-9 && c.focus === 3);
  // the quad sits on the focus plane, so it stays sharp: same corners as the pinhole render
  const tr = new Tracer(exportScene(s, 1, { camera: '/obj/cam1', dof: true }), { seed: 3, maxDepth: 3 });
  for (let i = 0; i < 4; i++) tr.pass();
  const img = tr.image();
  assert.ok(img[(8 * 16 + 8) * 4] > 200 && img[0] < 10);
});

test('vertex uv and N win over point attributes in the export', () => {
  defineSop({
    type: 'test_vtxattr', label: 'Test vertex attribs', category: 'Test', inputs: 0, parms: [],
    cook() {
      const g = new Geometry();
      for (const p of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]) g.addPoint(p[0], p[1], p[2]);
      g.addAttrib('point', 'uv', 3, [0.5, 0.5, 0]);
      g.addAttrib('vertex', 'uv', 3);
      g.addAttrib('vertex', 'N', 3);
      g.addPrim([0, 1, 2, 3]);
      g.vertexAttribs.uv.data = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
      g.vertexAttribs.N.data = [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0];
      return g;
    },
  });
  const s = new Scene();
  s.obj.add('geo', { name: 'q' }).net!.add('test_vtxattr');
  const rs = exportScene(s, 1);
  assert.deepEqual([...rs.uv.subarray(0, 6)], [0, 0, 1, 0, 1, 1]);
  // the vertex normal (+Y) is perpendicular to the face (+Z) but still used
  assert.deepEqual([...rs.nrm.subarray(0, 3)], [0, 1, 0]);
});

test('material builder folds its VOP network into a material description', () => {
  const s = new Scene();
  const mb = s.mgr('mat').add('materialbuilder', { name: 'mb' });
  const net = mb.net!, surf = net.byName('standardsurface1')!;
  s.setParm(surf, 'roughness', 0.7);
  let m = s.cook(mb, 1);
  assert.deepEqual([m.basecolor, m.rough, m.texture], [[0.8, 0.8, 0.8], 0.7, '']);
  // constant colors mixed by noise over uv → a baked texture between the two colors
  const red = net.add('constant', { parms: { consttype: 'color', vectordef: [1, 0, 0] } });
  const blue = net.add('constant', { parms: { consttype: 'color', vectordef: [0, 0, 1] } });
  const nz = net.add('turbnoise', { parms: { freq: [4, 4, 4] } }), mix = net.add('mix');
  net.connect(red, mix, 0), net.connect(blue, mix, 1), net.connect(nz, mix, 2), net.connect(mix, surf, 0);
  m = s.cook(mb, 1);
  assert.ok(m.texture.startsWith('data:image/bmp;base64,'));
  const bmp = Buffer.from(m.texture.split(',')[1], 'base64');
  assert.equal(bmp.length, 54 + 128 * 128 * 3);
  assert.equal(bmp.readUInt32LE(18), 128);
  let mixed = 0;
  for (let i = 54; i < bmp.length; i += 3) { assert.equal(bmp[i + 1], 0, 'no green between red and blue'); if (bmp[i] && bmp[i + 2]) mixed++; }
  assert.ok(mixed > 1000, 'noise blends the colors');
  assert.equal(s.cook(mb, 1), m, 'cached while the network is unchanged');
  // a texture passes straight through, and the object renders with the builder's material
  const tex = net.add('texture', { parms: { map: 'wood.png', tint: [0.5, 0.5, 0.5] } });
  net.connect(tex, surf, 0);
  m = s.cook(mb, 1);
  assert.deepEqual([m.texture, m.basecolor], ['wood.png', [0.5, 0.5, 0.5]]);
  const obj = s.obj.add('geo', { parms: { shop_materialpath: '/mat/mb' } });
  obj.net!.add('box');
  const rs = exportScene(s, 1);
  assert.equal(rs.materials[rs.mat[0]].texture, 'wood.png');
});
