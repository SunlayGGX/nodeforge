import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry, Volume } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { layer } from '../src/hf/hf.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}
const L = (g: Geometry, name: string) => layer(g, name)!;
const sum = (d: ArrayLike<number>) => Array.from(d).reduce((a, b) => a + b, 0);
const max = (d: ArrayLike<number>) => Array.from(d).reduce((a, b) => Math.max(a, b), -Infinity);

test('heightfield layers: 2D volumes on XZ with one voxel in Y, cell (i,k) at data[k*nx+i]', () => {
  const g = cook('heightfield', { size: [4, 2], gridspacing: 0.5, t: [1, 0], initheight: 0.3 });
  const h = L(g, 'height'), m = L(g, 'mask');
  assert.deepEqual(h.res, [8, 1, 4]);
  assert.deepEqual([h.min[0], h.max[0], h.min[2], h.max[2]], [-1, 3, -1, 1]);
  assert.ok(Math.abs(h.pos(0, 0, 0)[1]) < 1e-9, 'cell centers at y = 0');
  assert.ok(h.data.every((x) => Math.abs(x - 0.3) < 1e-6) && m.data.every((x) => x === 0));
});

test('heightfield_noise is deterministic and mask-aware', () => {
  const hf = cook('heightfield', { size: [4, 4], gridspacing: 0.1 });
  for (const mode of ['perlin', 'ridged', 'billow', 'worley']) {
    const a = L(cook('heightfield_noise', { mode, elementsize: 2 }, [hf]), 'height'), b = L(cook('heightfield_noise', { mode, elementsize: 2 }, [hf]), 'height');
    assert.deepEqual(a.data, b.data, mode);
    assert.ok(max(a.data) - Math.min(...a.data) > 0.1, `${mode} varies`);
  }
  // mask on the left half only: the right half stays flat
  const half = cook('heightfield_maskclear', { value: 0 }, [hf]);
  const m = L(half, 'mask');
  for (let c = 0; c < m.data.length; c++) m.data[c] = c % 40 < 20 ? 1 : 0;
  const n = L(cook('heightfield_noise', {}, [half]), 'height');
  assert.ok(n.data.every((x, c) => (c % 40 < 20 ? true : x === 0)));
  assert.ok(n.data.some((x, c) => c % 40 < 20 && x !== 0));
});

test('heightfield_erode conserves material approximately and lowers peaks', () => {
  const hf = cook('heightfield', { size: [6, 6], gridspacing: 0.1 });
  const noisy = cook('heightfield_noise', { mode: 'ridged', amp: 1.5, elementsize: 3 }, [hf]);
  const before = L(noisy, 'height').data, out = cook('heightfield_erode', { iterations: 40 }, [noisy]), after = L(out, 'height').data;
  assert.ok(Math.abs(sum(after) - sum(before)) / before.length < 1e-3, `mean height drift ${(sum(after) - sum(before)) / before.length}`);
  assert.ok(max(after) < max(before) - 0.01, `peak ${max(before)} -> ${max(after)}`);
  for (const name of ['flow', 'sediment', 'debris', 'water']) assert.ok(L(out, name), name);
  assert.ok(max(L(out, 'flow').data) <= 1 && max(L(out, 'sediment').data) > 0);
});

test('heightfield_maskbyfeature selects a slope range', () => {
  const hf = cook('heightfield', { size: [4, 4], gridspacing: 0.1 });
  const h = L(hf, 'height'), nx = h.res[0];
  // 45 degree ramp for x > 0, flat for x < 0
  for (let c = 0; c < h.data.length; c++) h.data[c] = Math.max(0, h.min[0] + ((c % nx) + 0.5) * 0.1);
  const m = L(cook('heightfield_maskbyfeature', { minslope: 30, maxslope: 60, falloff: 0 }, [hf]), 'mask');
  const at = (i: number, k: number) => m.data[k * nx + i];
  assert.equal(at(30, 20), 1);
  assert.equal(at(5, 20), 0);
  const flat = L(cook('heightfield_maskbyfeature', { minslope: 0, maxslope: 10, falloff: 0 }, [hf]), 'mask');
  assert.equal(flat.data[20 * nx + 5], 1);
  assert.equal(flat.data[20 * nx + 30], 0);
});

test('heightfield_scatter density follows the mask', () => {
  const hf = cook('heightfield', { size: [4, 4], gridspacing: 0.1 });
  const m = L(hf, 'mask'), nx = m.res[0];
  for (let c = 0; c < m.data.length; c++) m.data[c] = c % nx < nx / 2 ? 0.25 : 0.75;
  const pts = cook('heightfield_scatter', { npts: 2000 }, [hf]);
  assert.equal(pts.numPoints, 2000);
  let right = 0;
  for (let i = 0; i < pts.numPoints; i++) if (pts.P[i * 3] > 0) right++;
  assert.ok(Math.abs(right / 2000 - 0.75) < 0.05, `right fraction ${right / 2000}`);
  assert.equal(pts.points.pscale.data.length, 2000);
  assert.equal(pts.points.up.data[1], 1);
  m.data.fill(0).fill(1, 0, nx); // one row only
  const row = cook('heightfield_scatter', { npts: 100 }, [hf]);
  assert.ok(row.P.every((x, i) => i % 3 !== 2 || x < m.min[2] + 0.1 + 1e-6));
});

test('heightfield_convert: grid polygons and back', () => {
  const hf = cook('heightfield', { size: [2, 1], gridspacing: 0.1, initheight: 0.5 });
  const poly = cook('heightfield_convert', {}, [hf]);
  assert.equal(poly.numPoints, 20 * 10);
  assert.equal(poly.prims.length, 19 * 9);
  assert.equal(poly.volumes.length, 0);
  assert.ok(poly.primNormal(0).y > 0, 'faces up');
  assert.equal(poly.points.mask.data.length, 200);
  const back = cook('heightfield_convert', { mode: 'heightfield', gridspacing: 0.1 }, [poly]);
  const h = L(back, 'height');
  assert.ok(Math.abs(h.data[h.data.length >> 1] - 0.5) < 1e-6);
});

test('heightfield_project rasterizes geometry with max', () => {
  const hf = cook('heightfield', { size: [4, 4], gridspacing: 0.1 });
  const box = cook('box', { size: [1, 2, 1] });
  const g = cook('heightfield_project', {}, [hf, box]), h = L(g, 'height');
  assert.ok(Math.abs(h.sample(0, 0, 0) - 1) < 1e-6 && h.sample(1.5, 0, 1.5) === 0);
  assert.equal(sum(L(g, 'mask').data), 100);
});

function sphereSdf(r: number, c: number[], res = 40, size = 4): Volume {
  const v = new Volume('surface', [res, res, res], [-size / 2, -size / 2, -size / 2], [size / 2, size / 2, size / 2]);
  for (let k = 0; k < res; k++) for (let j = 0; j < res; j++) for (let i = 0; i < res; i++) {
    const p = v.pos(i, j, k);
    v.data[v.index(i, j, k)] = Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) - r;
  }
  return v;
}

test('vdbcombine: SDF union = min, difference = max(a, -b)', () => {
  const A = new Geometry(), B = new Geometry();
  A.volumes = [sphereSdf(0.8, [-0.4, 0, 0])], B.volumes = [sphereSdf(0.8, [0.4, 0, 0])];
  const u = cook('vdbcombine', { op: 'sdfunion' }, [A, B]).volumes[0];
  assert.ok(u.data.every((x, i) => x === Math.min(A.volumes[0].data[i], B.volumes[0].data[i])));
  const d = cook('vdbcombine', { op: 'sdfdifference' }, [A, B]).volumes[0];
  assert.ok(d.data.every((x, i) => x === Math.max(A.volumes[0].data[i], -B.volumes[0].data[i])));
  // different grids: B is resampled onto A
  B.volumes = [sphereSdf(0.8, [0.4, 0, 0], 23, 3)];
  const r = cook('vdbcombine', { op: 'sdfunion' }, [A, B]).volumes[0];
  assert.deepEqual(r.res, [40, 40, 40]);
  assert.ok(Math.abs(r.sample(1.2, 0, 0)) < 0.05);
});

test('vdbreshapesdf offsets a sphere SDF radius', () => {
  const sp = cook('sphere', { type: 'polygon', freq: 6, rad: [1, 1, 1] });
  const sdf = cook('vdbfrompolygons', { voxelsize: 0.05 }, [sp]);
  const r0 = sdf.volumes[0].sample(1, 0, 0);
  const dil = cook('vdbreshapesdf', { op: 'dilate', offset: 0.25 }, [sdf]).volumes[0];
  assert.ok(Math.abs(dil.sample(1.25, 0, 0) - r0) < 0.03, `dilated surface at r=1.25: ${dil.sample(1.25, 0, 0)}`);
  assert.ok(dil.max[0] > 1.3, 'grid grew');
  const ero = cook('vdbreshapesdf', { op: 'erode', offset: 0.25 }, [sdf]).volumes[0];
  assert.ok(Math.abs(ero.sample(0.75, 0, 0) - r0) < 0.03, `eroded surface at r=0.75: ${ero.sample(0.75, 0, 0)}`);
});

test('vdbanalysis gradient of a sphere SDF is the unit radial direction; activate expands the grid', () => {
  const g = new Geometry();
  g.volumes = [sphereSdf(1, [0, 0, 0])];
  const a = cook('vdbanalysis', { op: 'gradient' }, [g]);
  const gx = a.volumes.find((v) => v.name === 'gradient.x')!, gy = a.volumes.find((v) => v.name === 'gradient.y')!;
  assert.ok(Math.abs(gx.sample(1.2, 0, 0) - 1) < 0.02 && Math.abs(gy.sample(1.2, 0, 0)) < 0.02);
  const c = cook('vdbanalysis', { op: 'curvature' }, [g]).volumes.find((v) => v.name === 'curvature')!;
  assert.ok(Math.abs(c.sample(1, 0, 0) - 1) < 0.1, `mean curvature ${c.sample(1, 0, 0)}`);
  const e = cook('vdbactivate', { voxels: 3 }, [g]).volumes[0];
  assert.deepEqual(e.res, [46, 46, 46]);
  assert.ok(Math.abs(e.sample(0.5, 0.2, 0) - g.volumes[0].sample(0.5, 0.2, 0)) < 1e-6);
  const sl = cook('volumeslice', { source: 'surface', plane: 'zx' }, [g]);
  assert.equal(sl.prims.length, 39 * 39);
  assert.ok(sl.primNormal(0).y > 0 && sl.points.Cd.size === 3);
});
