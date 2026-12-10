import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineSop, Scene } from '../src/core/scene.ts';
import { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import { AOVS, aovImage, denoise, develop } from '../src/render/aov.ts';
import { Accel, capsule, sphere } from '../src/render/accel.ts';
import { BVH } from '../src/render/bvh.ts';
import { envDist, envPdf, lightMasks, sampleEnv, texelDir } from '../src/render/env.ts';
import { writeEXR, zlibStored } from '../src/render/exr.ts';
import { fragmentShader, INST_TEXELS, MAT_TEXELS, packScene, PRIM_TEXELS, TEX_W } from '../src/render/gpu.ts';
import { Medium } from '../src/render/medium.ts';
import { mxCompile, mxGlsl, mxNoise } from '../src/render/mx.ts';
import { exportScene, type RenderScene } from '../src/render/scene_export.ts';
import { Tracer } from '../src/render/tracer.ts';
import { displaceScene } from '../src/render/displace.ts';
import { exportMtlx, importMtlx } from '../src/nodes/mat.ts';
import { rng } from '../src/core/expr.ts';
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js';
import { FloatType, Matrix4 } from 'three';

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
  const scene = { ...rs, pos, nrm: pos.map((x) => x * 0.5), col: pos.map((x) => x + 3), uv: new Float32Array(n * 6).map((_, i) => i), mat: new Int32Array(n).map((_, i) => i % 2), obj: new Int32Array(n).fill(0) };
  const acc = new Accel(scene), bvh = acc.blas[0].bvh, pk = packScene(scene, acc, {});
  const texel = (a: Float32Array, i: number) => [...a.subarray(i * 4, i * 4 + 4)];
  for (const a of [pk.nodes, pk.prims, pk.data, pk.images]) assert.equal(a.length % (TEX_W * 4), 0, 'whole texture rows');
  for (let i = 0; i < bvh.nodes; i++) { // the world BLAS comes first: node and prim indices are unshifted
    assert.deepEqual(texel(pk.nodes, i * 2), [...bvh.bounds.subarray(i * 6, i * 6 + 3), bvh.child[i]]);
    assert.deepEqual(texel(pk.nodes, i * 2 + 1), [...bvh.bounds.subarray(i * 6 + 3, i * 6 + 6), bvh.count[i]]);
  }
  for (let j = 0; j < n; j++) {
    const s = bvh.order[j], t = (k: number) => texel(pk.prims, j * PRIM_TEXELS + k);
    for (let a = 0; a < 3; a++) {
      assert.equal(t(0)[a], pos[s * 9 + a]);
      assert.ok(Math.abs(t(0)[a] + t(1)[a] - pos[s * 9 + 3 + a]) < 1e-6 && Math.abs(t(0)[a] + t(2)[a] - pos[s * 9 + 6 + a]) < 1e-6);
      assert.equal(t(3 + a)[0], scene.nrm[s * 9 + a * 3]);
      assert.equal(t(6 + a)[2], scene.col[s * 9 + a * 3 + 2]);
    }
    assert.deepEqual([t(0)[3], t(1)[3], t(2)[3]], [scene.mat[s], 0, 0], 'material, kind = triangle, object');
    assert.deepEqual([3, 4, 5, 6, 7, 8].map((k) => t(k)[3]), [...scene.uv.subarray(s * 6, s * 6 + 6)]);
  }
  assert.deepEqual(texel(pk.data, 1 * MAT_TEXELS + 3).slice(0, 3), rs.materials[1].emit);
  // without packed prims the shader starts at the world BLAS (no instancing compiled in); the TLAS leaf still holds
  // the world instance (identity inverse rows, BLAS root 0)
  assert.deepEqual([pk.tlasRoot, pk.inst, pk.sph, pk.tub], [0, false, false, false]);
  assert.equal(pk.nodes[bvh.nodes * 8 + 7], 1);
  assert.deepEqual(texel(pk.data, pk.off.inst), [1, 0, 0, 0]);
  assert.equal(pk.data[(pk.off.inst + 9) * 4], 0);
  assert.equal(INST_TEXELS, 11);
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

// ------------------------------------------------------------------ round 3: points, curves, instances, HDRI, links, motion, lookdev, EXR

/** A unit cube payload (8 points, 6 quads). */
function cube(): Geometry {
  const g = new Geometry();
  for (let i = 0; i < 8; i++) g.addPoint(i & 1 ? 0.5 : -0.5, i & 2 ? 0.5 : -0.5, i & 4 ? 0.5 : -0.5);
  for (const f of [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]) g.addPrim(f);
  return g;
}
const sopOf = (type: string, cook: () => Geometry) => defineSop({ type, label: type, category: 'Test', inputs: 0, parms: [], cook });
const sceneWith = (type: string) => { const s = new Scene(); s.obj.add('geo', { name: 'g' }).net!.add(type); return s; };

test('sphere and tube intersection math', () => {
  // sphere r=1 at the origin, ray from z=-5: t counts in units of the (unnormalized) direction
  assert.ok(Math.abs(sphere(0, 0, -5, 0, 0, 1, 1, 1, Infinity) - 4) < 1e-9);
  assert.ok(Math.abs(sphere(0, 0, -5, 0, 0, 2, 4, 1, Infinity) - 2) < 1e-9);
  assert.ok(Math.abs(sphere(0, 0, 0, 1, 0, 0, 1, 1, Infinity) - 1) < 1e-9, 'from inside: the far side');
  assert.equal(sphere(0, 2, -5, 0, 0, 1, 1, 1, Infinity), -1);
  // capsule along x from -1 to 1, radius 0.5
  const cap = (o: number[], d: number[]) => capsule(o[0], o[1], o[2], d[0], d[1], d[2], d[0] ** 2 + d[1] ** 2 + d[2] ** 2, -1, 0, 0, 1, 0, 0, 0.5);
  assert.ok(Math.abs(cap([0.3, 0, -5], [0, 0, 1]) - 4.5) < 1e-9, 'body');
  assert.ok(Math.abs(cap([-5, 0, 0], [1, 0, 0]) - 3.5) < 1e-9, 'end cap along the axis');
  assert.ok(Math.abs(cap([1.2, 0, -5], [0, 0, 1]) - (5 - Math.sqrt(0.25 - 0.04))) < 1e-9, 'end cap from the side');
  assert.equal(cap([0, 0.6, -5], [0, 0, 1]), -1);
  // brute force: the analytic hit lies on the capsule surface
  const r = rng(4);
  for (let k = 0; k < 200; k++) {
    const o = [r() * 6 - 3, r() * 6 - 3, -4], d = [r() - 0.5, r() - 0.5, 1], t = cap(o, d);
    if (t < 0) continue;
    const p = o.map((x, a) => x + d[a] * t), s = Math.min(1, Math.max(-1, p[0]));
    assert.ok(Math.abs(Math.hypot(p[0] - s, p[1], p[2]) - 0.5) < 1e-6);
  }
});

test('points render as spheres (pscale) and polylines as tubes (width)', () => {
  sopOf('test_ptscurves', () => {
    const g = new Geometry();
    for (let i = 0; i < 3; i++) g.addPoint(i, 0, 0);
    const c = [g.addPoint(0, 1, 0), g.addPoint(1, 1, 0), g.addPoint(2, 1.5, 0)];
    g.addAttrib('point', 'pscale', 1, [0.2]);
    g.addAttrib('point', 'width', 1, [0.1]);
    g.points.width.data[0] = 0; // width wins over pscale; 0 width clamps to a tiny radius
    g.addPrim(c, false);
    return g;
  });
  const rs = exportScene(sceneWith('test_ptscurves'), 1);
  assert.equal(rs.pos.length, 0);
  assert.equal(rs.spheres!.mat.length, 3);
  assert.deepEqual([...rs.spheres!.p.subarray(4, 8)].map((x) => +x.toFixed(4)), [1, 0, 0, 0.05]);
  assert.equal(rs.tubes!.mat.length, 2);
  assert.ok(Math.abs(rs.tubes!.p[3] - 0.05) < 1e-6 && Math.abs(rs.tubes!.p[7] - 0.05) < 1e-6);
  const acc = new Accel(rs);
  assert.ok(acc.intersect(1, 0, -5, 0, 0, 1) && Math.abs(acc.t - 4.95) < 1e-4 && acc.kind === 1, 'sphere hit');
  assert.ok(acc.intersect(0.5, 1, -5, 0, 0, 1) && Math.abs(acc.t - 4.95) < 1e-4 && (acc.kind as number) === 2, 'tube hit');
  const sf = acc.surface([0.5, 1, -5], [0, 0, 1], 0);
  assert.ok(Math.abs(sf.n[2] + 1) < 1e-4, 'tube normal faces the ray');
});

test('two-level BVH: instance hits equal the flattened (unpacked) hits', () => {
  const r = rng(9), payload = cube(), xf: number[][] = [];
  for (let i = 0; i < 40; i++) {
    const a = r() * 6, c = Math.cos(a), s = Math.sin(a), k = 0.3 + r();
    xf.push([r() * 8 - 4, r() * 8 - 4, r() * 8 - 4, c * k, 0, s * k, 0, k * 1.5, 0, -s * k, 0, c * k]);
  }
  const packed = () => { const g = new Geometry(); for (const m of xf) g.addPacked(payload, m[0], m[1], m[2], m.slice(3)); return g; };
  sopOf('test_packed', packed);
  sopOf('test_unpacked', () => packed().unpack());
  const inst = exportScene(sceneWith('test_packed'), 1), flat = exportScene(sceneWith('test_unpacked'), 1);
  assert.equal(inst.pos.length, 0);
  assert.equal(inst.instances!.proto.length, 40);
  assert.equal(inst.protos!.length, 1, 'one shared payload');
  assert.equal(inst.spheres, undefined, "packed prims' points are not loose points");
  assert.equal(inst.protos![0].mat.length, 12);
  assert.equal(flat.mat.length, 40 * 12);
  const A = new Accel(inst), B = new Accel(flat);
  let hits = 0;
  for (let k = 0; k < 400; k++) {
    const o = [r() * 16 - 8, r() * 16 - 8, r() * 16 - 8], t = [r() * 8 - 4, r() * 8 - 4, r() * 8 - 4];
    const d = t.map((x, a) => x - o[a]), l = Math.hypot(d[0], d[1], d[2]);
    const ha = A.intersect(o[0], o[1], o[2], d[0] / l, d[1] / l, d[2] / l), hb = B.intersect(o[0], o[1], o[2], d[0] / l, d[1] / l, d[2] / l);
    assert.equal(ha, hb);
    if (!ha) continue;
    hits++;
    assert.ok(Math.abs(A.t - B.t) < 1e-4, `${A.t} vs ${B.t}`);
    const sa = A.surface(o, d.map((x) => x / l), 0), sb = B.surface(o, d.map((x) => x / l), 0);
    assert.ok(Math.abs(Math.abs(sa.ng[0] * sb.ng[0] + sa.ng[1] * sb.ng[1] + sa.ng[2] * sb.ng[2]) - 1) < 1e-4, 'same face normal');
  }
  assert.ok(hits > 50, `${hits} hits`);
});

test('environment importance sampling: CDFs, sampled frequencies and pdf normalization', () => {
  const w = 16, h = 8, data = new Float32Array(w * h * 3).fill(0.1);
  data.set([50, 50, 50], (2 * w + 5) * 3); // a sun texel
  const e = envDist({ w, h, data })!;
  assert.ok(Math.abs(e.marg[h] - 1) < 1e-6);
  for (let y = 0; y < h; y++) {
    assert.ok(Math.abs(e.cond[y * (w + 1) + w] - 1) < 1e-6);
    for (let x = 0; x < w; x++) assert.ok(e.cond[y * (w + 1) + x + 1] >= e.cond[y * (w + 1) + x]);
  }
  const r = rng(2), N = 20000, want = e.lum[2 * w + 5] / e.total;
  let inSun = 0;
  for (let i = 0; i < N; i++) {
    const s = sampleEnv(e, r(), r());
    const col = Math.floor((0.5 + Math.atan2(s.d[0], -s.d[2]) / (2 * Math.PI)) * w) % w, row = Math.floor((Math.acos(s.d[1]) / Math.PI) * h);
    if (col === 5 && row === 2) inSun++;
    assert.ok(Math.abs(s.pdf - envPdf(e, s.d)) < 1e-9 && s.pdf > 0);
  }
  assert.ok(Math.abs(inSun / N - want) < 0.02, `${inSun / N} vs ${want}`);
  // ∫ pdf dω = 1 (midpoint rule on a grid aligned with the texels)
  let sum = 0;
  const G = 8, dth = Math.PI / (h * G), dph = (2 * Math.PI) / (w * G);
  for (let i = 0; i < h * G; i++) for (let j = 0; j < w * G; j++) sum += envPdf(e, texelDir((j + 0.5) / G, (i + 0.5) / G, w, h)) * Math.sin((i + 0.5) * dth) * dth * dph;
  assert.ok(Math.abs(sum - 1) < 1e-3, `∫pdf ${sum}`);
  assert.deepEqual(texelDir(w / 2, 0, w, h).map((x) => +x.toFixed(6) || 0), [0, 1, 0], 'row 0 is straight up');
});

test('light linking: a light lights only its linked objects', () => {
  const s = new Scene();
  for (const [name, x] of [['a', -1.2], ['b', 1.2]] as const) s.obj.add('geo', { name, parms: { t: [x, 0, 0] } }).net!.add('box');
  s.obj.add('hlight', { name: 'key', parms: { t: [0, 0, 4], light_type: 'point', light_intensity: 20 } });
  s.obj.add('cam', { name: 'cam1', parms: { t: [0, 0, 6], resx: 24, resy: 12 } });
  const render = () => { const tr = new Tracer(exportScene(s, 1, { camera: '/obj/cam1' }), { seed: 1, maxDepth: 2 }); for (let i = 0; i < 4; i++) tr.pass(); return tr.image(); };
  const lumAt = (img: Uint8ClampedArray, x: number) => img[(6 * 24 + x) * 4];
  const both = render();
  assert.ok(lumAt(both, 7) > 30 && lumAt(both, 16) > 30, 'unlinked: the light lights everything');
  s.extras.lightlink = { '/obj/key': ['/obj/a'] };
  const rs = exportScene(s, 1, { camera: '/obj/cam1' }), m = lightMasks(rs)!;
  assert.deepEqual([m[0] & 1, m[1] & 1, (m[1] >> 23) & 1], [1, 0, 1], 'bit 0 = key light, bit 23 = environment');
  const linked = render();
  assert.ok(lumAt(linked, 7) > 30, 'a is still lit');
  assert.equal(lumAt(linked, 16), 0, 'b is unlit');
  delete s.extras.lightlink;
});

test('motion blur: point v moves geometry over the shutter, transforms blur as instances', () => {
  sopOf('test_moving', () => { const g = cube(); g.addAttrib('point', 'v', 3, [24, 0, 0]); return g; }); // 1 unit per frame at 24 fps
  const s = sceneWith('test_moving');
  assert.equal(exportScene(s, 1).motion, undefined, 'off by default');
  const rs = exportScene(s, 1, { mblur: 1 });
  assert.ok(rs.motion && rs.vel && Math.abs(rs.vel[0] - 1) < 1e-6);
  const acc = new Accel(rs);
  assert.ok(!acc.intersect(1.2, 0, -5, 0, 0, 1, Infinity, false, 0) && acc.intersect(1.2, 0, -5, 0, 0, 1, Infinity, false, 1), 'the box reaches x=1.2 at shutter close');
  const s2 = new Scene();
  s2.obj.add('geo', { name: 'g', parms: { t: ['$F - 1', 0, 0] } }).net!.add('box');
  const r2 = exportScene(s2, 1, { mblur: 1 });
  assert.equal(r2.instances?.proto.length, 1, 'a moving object becomes an instance of itself');
  const a2 = new Accel(r2);
  assert.ok(a2.intersect(0, 0, -5, 0, 0, 1, Infinity, false, 0) && !a2.intersect(-0.8, 0, -5, 0, 0, 1, Infinity, false, 1) && a2.intersect(0.9, 0, -5, 0, 0, 1, Infinity, false, 1));
});

test('render-time displacement subdivides without cracks', () => {
  const s = new Scene();
  s.obj.add('geo', { name: 'g', parms: { shop_materialpath: '/mat/d' } }).net!.add('grid', { parms: { size: [2, 2], rows: 3, cols: 3 } });
  s.mgr('mat').add('principledshader', { name: 'd', parms: { disp_mode: 'noise', disp_amount: 0.2, disp_freq: 3, disp_level: 2 } });
  const rs = exportScene(s, 1), d = displaceScene(rs, () => [0, 0, 0]);
  assert.equal(d.mat.length, rs.mat.length * 16);
  let off = 0;
  const seen = new Map<string, string>();
  for (let i = 0; i < d.pos.length; i += 3) {
    off = Math.max(off, Math.abs(d.pos[i + 1]));
    const k = `${d.pos[i].toFixed(5)},${d.pos[i + 2].toFixed(5)}`, y = d.pos[i + 1].toFixed(6);
    assert.equal(seen.get(k) ?? y, y, 'a shared vertex moves the same way in every triangle');
    seen.set(k, y);
  }
  assert.ok(off > 0.02 && off <= 0.2 * 1.01, `max offset ${off}`);
  const tr = new Tracer(rs, { seed: 1, maxDepth: 2 });
  assert.equal(tr.stats.triangles, rs.mat.length * 16);
});

test('lookdev lobes: coat, sheen and subsurface render finite, SSS lights the shadow side', () => {
  const s = new Scene();
  s.obj.add('geo', { name: 'g', parms: { shop_materialpath: '/mat/m' } }).net!.add('sphere', { parms: { type: 'polymesh', rows: 16, cols: 24 } });
  const m = s.mgr('mat').add('principledshader', { name: 'm', parms: { coat: 1, sheen: 1, sss: 1, sss_radius: 0.5, sss_color: [0.9, 0.9, 0.9] } });
  s.obj.add('hlight', { parms: { t: [-6, 0, 0], r: [0, -90, 0], light_type: 'distant', light_intensity: 3 } });
  s.obj.add('envlight', { parms: { light_color: [0, 0, 0] } });
  s.obj.add('cam', { name: 'cam1', parms: { t: [0, 0, 4], resx: 16, resy: 16 } });
  const shadowSide = () => {
    const tr = new Tracer(exportScene(s, 1, { camera: '/obj/cam1' }), { seed: 5, maxDepth: 6 });
    for (let i = 0; i < 24; i++) tr.pass();
    assert.ok(tr.accum.every(Number.isFinite));
    let v = 0;
    for (let y = 6; y < 10; y++) for (let x = 10; x < 13; x++) v += tr.accum[(y * 16 + x) * 4] / tr.accum[(y * 16 + x) * 4 + 3];
    return v / 12;
  };
  const withSss = shadowSide();
  s.setParm(m, 'sss', 0);
  const without = shadowSide();
  assert.ok(withSss > without * 1.5 + 1e-3, `sss ${withSss} vs ${without}`);
});

test('material graphs: MaterialX-style nodes compile to the same values on the CPU, and to GLSL', () => {
  const s = new Scene();
  const mb = s.mgr('mat').add('materialbuilder', { name: 'mb' }), net = mb.net!, surf = net.byName('standardsurface1')!;
  const ramp = net.add('mtlxramplr', { parms: { valuel: [1, 0, 0], valuer: [0, 0, 1] } }), nz = net.add('mtlxnoise3d', { parms: { amplitude: 0.5, pivot: 0.5 } });
  const mix = net.add('mtlxmix');
  net.connect(ramp, mix, 0), net.connect(nz, mix, 2), net.connect(mix, surf, 0);
  const cst = net.add('mtlxmultiply', { parms: { in1: 0.5, in2: 0.5 } });
  net.connect(cst, surf, SURF('roughness'));
  const m = s.cook(mb, 1);
  assert.equal(m.rough, 0.25, 'constant subtrees fold');
  assert.ok(m.graph?.base_color && !m.graph.roughness);
  const f = mxCompile(m.graph.base_color), ctx = { P: [0.3, 0.7, 0.1], N: [0, 1, 0], uv: [0.25, 0.5], Cd: [1, 1, 1], T: [1, 0, 0], B: [0, 0, 1], dattr: 0, img: () => [0, 0, 0] };
  const t = 0.5 * mxNoise(0.3, 0.7, 0.1) + 0.5, want = [0.75 * t, 0, 0]; // mix(fg = ramp, bg = 0, t): ramp at u=.25 = (.75, 0, .25)
  want[2] = 0.25 * t;
  assert.deepEqual(f(ctx).map((x) => +x.toFixed(6)), want.map((x) => +x.toFixed(6)));
  const glsl = mxGlsl(m.graph.base_color, () => 'vec3(0.0)');
  assert.ok(glsl.includes('mxNoise(sP)') && glsl.includes('sUV'));
  assert.ok(fragmentShader(0, { graphs: 'void graphEval() {}' }).includes('float mxNoise(vec3 p)'));
  for (const [x, y, z] of [[0, 0, 0], [3, -2, 7]]) assert.equal(mxNoise(x, y, z), 0, 'gradient noise is 0 on the lattice');
  // the renderer shades with it: a red/blue gradient across a quad
  const o = s.obj.add('geo', { parms: { shop_materialpath: '/mat/mb' } });
  o.net!.add('grid', { parms: { orient: 'xy', size: [2, 2], rows: 2, cols: 2 } });
  assert.ok(exportScene(s, 1).materials.some((d) => d.graph?.base_color));
});
const SURF = (name: string) => ['base_color', 'roughness', 'metallic', 'specular', 'specular_IOR', 'transmission', 'opacity', 'emission', 'emission_color', 'coat', 'coat_roughness', 'sheen', 'sheen_color', 'subsurface', 'subsurface_color', 'subsurface_radius', 'normal'].indexOf(name);

test('MaterialX export / import round trip', () => {
  const s = new Scene();
  const mb = s.mgr('mat').add('materialbuilder', { name: 'look' }), net = mb.net!, surf = net.byName('standardsurface1')!;
  s.setParm(surf, 'roughness', 0.42);
  const img = net.add('mtlxtiledimage', { name: 'wood', parms: { file: 'wood.png', uvtiling: [4, 2] } });
  const nz = net.add('mtlxfractal3d', { name: 'grain', parms: { amplitude: 0.7, octaves: 5 } });
  const mix = net.add('mtlxmix', { name: 'blend', parms: { bg: [0.2, 0.1, 0.05] } });
  const nmi = net.add('mtlximage', { name: 'bumps', parms: { file: 'n.png' } }), nm = net.add('mtlxnormalmap', { name: 'nmap', parms: { scale: 0.5 } });
  net.connect(img, mix, 0), net.connect(nz, mix, 2), net.connect(mix, surf, SURF('base_color'));
  net.connect(nmi, nm, 0), net.connect(nm, surf, SURF('normal'));
  const xml = exportMtlx(s, mb);
  assert.ok(xml.includes('<tiledimage name="wood" type="color3">') && xml.includes('name="specular_roughness" type="float" value="0.42"'));
  assert.ok(xml.includes('<surfacematerial name="look" type="material">') && xml.includes('nodename="standardsurface1"'));
  const mb2 = s.mgr('mat').add('materialbuilder', { name: 'look2' });
  importMtlx(s, mb2, xml);
  const shape = (n: typeof mb) => n.net!.list().map((k) => [k.name, k.def.type, (k.def.inputLabels ?? []).map((_, i) => k.inputConn(i)?.node.name ?? '').join(',')].join(' ')).sort();
  assert.deepEqual(shape(mb2), shape(mb));
  assert.deepEqual(s.cook(mb2, 1), s.cook(mb, 1), 'same material description');
  assert.equal(s.parm(mb2.net!.byName('grain')!, 'octaves'), 5);
});

test('EXR writer: header, and a round trip through three.js EXRLoader (half/float, none/zip)', async () => {
  const w = 7, h = 21, rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgb.set([x / 4, y / 8, 3.5 + x * y], (y * w + x) * 3);
  for (const half of [false, true]) for (const zip of [false, true]) {
    const bytes = await writeEXR(rgb, w, h, { half, zip });
    assert.deepEqual([...bytes.subarray(0, 4)], [0x76, 0x2f, 0x31, 0x01]);
    const text = new TextDecoder().decode(bytes.subarray(0, 400));
    assert.ok(text.includes('channels\0chlist') && text.includes('compression\0compression') && text.includes('dataWindow\0box2i'));
    const r = new EXRLoader().setDataType(FloatType).parse(bytes.slice().buffer) as { width: number; height: number; data: Float32Array };
    assert.deepEqual([r.width, r.height], [w, h]);
    const tol = half ? 0.01 : 1e-6;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
      const want = rgb[(y * w + x) * 3 + c], got = r.data[((h - 1 - y) * w + x) * 4 + c]; // EXRLoader returns rows bottom first
      assert.ok(Math.abs(got - want) <= tol * Math.max(1, Math.abs(want)), `${half} ${zip} (${x},${y},${c}): ${got} vs ${want}`);
    }
  }
  // the stored-deflate fallback is a valid zlib stream
  const { unzlibSync } = await import('three/examples/jsm/libs/fflate.module.js');
  const big = new Uint8Array(150000).map((_, i) => (i * 7) & 255);
  assert.deepEqual(unzlibSync(zlibStored(big)), big);
});

test('HDRI environment: an EXR map decodes in Node and lights a diffuse quad from the sun direction', async () => {
  const w = 32, h = 16, px = new Float32Array(w * h * 3).fill(0.05);
  for (const [x, y] of [[16, 1], [15, 1], [16, 2], [15, 2]]) px.set([200, 200, 200], (y * w + x) * 3); // a sun near the zenith
  const url = 'data:image/x-exr;base64,' + Buffer.from(await writeEXR(px, w, h, { half: false, zip: true })).toString('base64');
  const s = quadScene();
  s.setParm(s.node('/mat/glow')!, 'emitint', 0);
  s.setParm(s.node('/mat/glow')!, 'basecolor', [0.8, 0.8, 0.8]);
  const env = s.objects().find((n) => n.def.type === 'envlight')!;
  s.setParm(env, 'light_color', [1, 1, 1]);
  s.setParm(env, 'env_map', url);
  s.setParm(env, 'r', [90, 0, 0]); // the quad faces the camera (+Z): tilt the sky's zenith (and sun) to +Z
  const { loadTextures } = await import('../src/render/textures.ts');
  const rs = exportScene(s, 1, { camera: '/obj/cam1' }), textures = await loadTextures(rs);
  assert.equal(textures[url]?.w, w, 'EXR decoded');
  assert.ok(Math.abs(textures[url].data[(1 * w + 16) * 3] - 200) < 1e-3, 'top row first');
  const tr = new Tracer(rs, { seed: 1, maxDepth: 2, textures });
  for (let i = 0; i < 16; i++) tr.pass();
  const c = (8 * 16 + 8) * 4, v = tr.accum[c] / tr.accum[c + 3];
  assert.ok(Number.isFinite(v) && v > 1, `lit by the sun: ${v}`);
});

test('GPU layout: the shader traversal (mirrored in JS) over the packed textures matches the CPU accel', () => {
  const r = rng(21), payload = cube();
  sopOf('test_gpumix', () => {
    const g = new Geometry();
    for (let i = 0; i < 12; i++) g.addPacked(payload, r() * 6 - 3, r() * 6 - 3, r() * 6 - 3, [0.5, 0, 0, 0, 0.8, 0, 0, 0, 0.5]);
    for (let i = 0; i < 20; i++) g.addPoint(r() * 6 - 3, r() * 6 - 3, r() * 6 - 3);
    const c = [g.addPoint(-3, 0, 0), g.addPoint(0, 1, 1), g.addPoint(3, 0, 0)];
    g.addPrim(c, false);
    g.addAttrib('point', 'pscale', 1, [0.3]);
    g.append(cube().transform(new Matrix4().makeScale(8, 0.2, 8)));
    return g;
  });
  const rs = exportScene(sceneWith('test_gpumix'), 1), acc = new Accel(rs), pk = packScene(rs, acc, {});
  assert.ok(pk.inst && pk.sph && pk.tub);
  const tx = (a: Float32Array, i: number) => a.subarray(i * 4, i * 4 + 4);
  const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // a line-by-line JS mirror of trace() in gpu.ts
  const gpuTrace = (ow: number[], dw: number[]) => {
    let o = ow, d = dw, inB = false, inst = 0, best = Infinity, hit = -1;
    const st = [pk.tlasRoot];
    while (st.length) {
      const e = st.pop()!;
      if (e < 0) { inB = false, o = ow, d = dw; continue; }
      const a = tx(pk.nodes, e * 2), b = tx(pk.nodes, e * 2 + 1);
      let lo = -Infinity, hi = Infinity;
      for (let k = 0; k < 3; k++) { const inv = 1 / (d[k] || 1e-20), t0 = (a[k] - o[k]) * inv, t1 = (b[k] - o[k]) * inv; lo = Math.max(lo, Math.min(t0, t1)), hi = Math.min(hi, Math.max(t0, t1)); }
      if (!(hi >= lo && hi > 0 && lo < best)) continue;
      const c = b[3], first = a[3];
      if (c === 0) { st.push(first + 1, first); continue; }
      if (!inB) {
        const base = pk.off.inst + first * INST_TEXELS, root = tx(pk.data, base + 9)[0];
        if (root < 0) continue;
        const R = [0, 1, 2].map((k) => tx(pk.data, base + k)), oh = [...ow, 1];
        o = R.map((row) => row[0] * oh[0] + row[1] * oh[1] + row[2] * oh[2] + row[3]), d = R.map((row) => dot(row, dw));
        inB = true, inst = first;
        st.push(-1, root);
        continue;
      }
      for (let j = first; j < first + c; j++) {
        const p0 = tx(pk.prims, j * 9), p1 = tx(pk.prims, j * 9 + 1), p2 = tx(pk.prims, j * 9 + 2), kind = p1[3];
        let t = -1;
        if (kind === 0) {
          const pv = [d[1] * p2[2] - d[2] * p2[1], d[2] * p2[0] - d[0] * p2[2], d[0] * p2[1] - d[1] * p2[0]], det = dot(p1, pv);
          if (det === 0) continue;
          const tv = [0, 1, 2].map((k) => o[k] - p0[k]), u = dot(tv, pv) / det;
          if (u < 0 || u > 1) continue;
          const q = [tv[1] * p1[2] - tv[2] * p1[1], tv[2] * p1[0] - tv[0] * p1[2], tv[0] * p1[1] - tv[1] * p1[0]], v = dot(d, q) / det;
          if (v < 0 || u + v > 1) continue;
          t = dot(p2, q) / det;
        } else if (kind === 1) t = sphere(o[0] - p0[0], o[1] - p0[1], o[2] - p0[2], d[0], d[1], d[2], dot(d, d), p2[0], best);
        else t = capsule(o[0], o[1], o[2], d[0], d[1], d[2], dot(d, d), p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0]);
        if (t > 0 && t < best) best = t, hit = j, void inst;
      }
    }
    return hit < 0 ? -1 : best;
  };
  let hits = 0;
  for (let k = 0; k < 300; k++) {
    const o = [r() * 12 - 6, r() * 12 - 6, r() * 12 - 6], t = [r() * 6 - 3, r() * 6 - 3, r() * 6 - 3];
    const d = t.map((x, a) => x - o[a]), l = Math.hypot(d[0], d[1], d[2]), dn = d.map((x) => x / l);
    const want = acc.intersect(o[0], o[1], o[2], dn[0], dn[1], dn[2]) ? acc.t : -1, got = gpuTrace(o, dn);
    assert.ok(Math.abs(got - want) < 1e-3, `ray ${k}: gpu ${got} vs cpu ${want}`);
    if (want > 0) hits++;
  }
  assert.ok(hits > 100, `${hits} hits`);
});
