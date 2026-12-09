import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry, Volume } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = [], frame = 1): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, frame));
}
const vol = (g: Geometry, name: string) => g.volumes.find((v) => v.name === name)!;
const sum = (v: Volume) => v.data.reduce((a, b) => a + b, 0);

test('vdbfrompolygons: SDF of a box is negative inside, positive outside, ~0 on the surface', () => {
  const box = cook('box', { size: [2, 2, 2] });
  const g = cook('vdbfrompolygons', { voxelsize: 0.1, exband: 3, output: 'both' }, [box]);
  const s = vol(g, 'surface'), f = vol(g, 'density');
  assert.ok(s.sample(0, 0, 0) < 0 && s.sample(0.5, 0.2, -0.3) < 0, 'interior is clamped to -band but negative');
  assert.ok(Math.abs(s.sample(0.8, 0.2, -0.3) + 0.2) < 0.02, 'distance to nearest face');
  assert.ok(s.sample(1.2, 0, 0) > 0 && s.sample(0, -1.25, 0.3) > 0);
  assert.ok(Math.abs(s.sample(1, 0.33, 0.21)) < 0.06);
  assert.ok(f.sample(0, 0, 0) > 0.99 && f.sample(1.3, 0, 0) < 0.01);
});

test('convertvdb: sphere SDF meshes to a closed surface with area ~ 4 pi r^2', () => {
  const sp = cook('sphere', { type: 'polygon', freq: 5, rad: [1, 1, 1] });
  const sdf = cook('vdbfrompolygons', { voxelsize: 0.05 }, [sp]);
  const m = cook('convertvdb', {}, [sdf]);
  assert.equal(m.volumes.length, 0);
  assert.ok(m.prims.length > 100 && m.points.N?.size === 3);
  let area = 0, vol6 = 0;
  const edges = new Map<string, number>();
  m.prims.forEach((p, i) => {
    area += m.primNormal(i).length() / 2;
    const c = m.primCentroid(i), n = m.primNormal(i);
    vol6 += c.dot(n); // divergence theorem: sum(c . n2A) = 6 V
    p.pts.forEach((a, k) => { const b = p.pts[(k + 1) % p.pts.length]; const key = a < b ? `${a},${b}` : `${b},${a}`; edges.set(key, (edges.get(key) ?? 0) + 1); });
  });
  assert.ok(Math.abs(area - 4 * Math.PI) / (4 * Math.PI) < 0.1, `area ${area}`);
  assert.ok(Math.abs(vol6 / 6 - (4 / 3) * Math.PI) / ((4 / 3) * Math.PI) < 0.1, `outward-facing volume ${vol6 / 6}`);
  assert.ok([...edges.values()].every((c) => c === 2), 'closed: every edge shared by two faces');
});

test('metaball gives a non-empty surface; volume mode gives a field', () => {
  const g = cook('metaball', {});
  assert.ok(g.prims.length > 50 && g.volumes.length === 0);
  const pts = new Geometry();
  pts.addPoint(0, 0, 0), pts.addPoint(0.8, 0, 0);
  const f = cook('metaball', { output: 'volume' }, [pts]);
  assert.ok(vol(f, 'density').sample(0.4, 0, 0) > 0.25, 'two balls blend');
});

test('volumeblur roughly preserves the total', () => {
  const v = cook('volume', { boundsmode: 'explicit', size: [2, 2, 2], voxelsize: 0.1 });
  const d = vol(v, 'density');
  for (let k = 8; k < 12; k++) for (let j = 8; j < 12; j++) for (let i = 8; i < 12; i++) d.data[d.index(i, j, k)] = 1;
  for (const mode of ['gaussian', 'box']) {
    const b = vol(cook('volumeblur', { mode, radius: 2, iterations: 2 }, [v]), 'density');
    assert.ok(Math.abs(sum(b) - 64) < 0.5, `${mode} sum ${sum(b)}`);
    assert.ok(b.data[d.index(10, 10, 10)] < 1 && b.data[d.index(5, 10, 10)] > 0);
  }
});

test('volumewrangle, volumemix, rasterize, pointsfromvolume', () => {
  const v = cook('volume', { boundsmode: 'explicit', size: [1, 1, 1], voxelsize: 0.25, initval: 1 });
  const w = cook('volumewrangle', { snippet: '@density = @P.x > 0 ? 2 : 0; v@vel = set(@ix, 0, 0);' }, [v]);
  assert.equal(vol(w, 'density').sample(0.3, 0, 0), 2);
  assert.equal(vol(w, 'vel.x').data[3], 3);
  const m = cook('volumemix', { method: 'add', scale: 2 }, [w, v]);
  assert.equal(vol(m, 'density').data[3], 4);
  const pts = new Geometry();
  pts.addPoint(0, 0, 0);
  const r = cook('volumerasterizeattributes', { pscale: 0.5, voxelsize: 0.05 }, [pts]);
  assert.ok(Math.abs(sum(vol(r, 'density')) * 0.05 ** 3 - (4 / 3) * Math.PI * 0.125) < 0.05);
  const pv = cook('pointsfromvolume', { threshold: 0.5, jitter: 0 }, [r]);
  assert.ok(pv.numPoints > 100 && pv.P.every((x) => Math.abs(x) < 0.55));
});

function pyroScene(parms: Record<string, any> = {}) {
  const s = new Scene();
  const net = s.obj.add('geo').net!;
  const sp = net.add('sphere', { parms: { type: 'polygon', freq: 2, rad: [0.5, 0.5, 0.5] } });
  const py = net.add('pyrosolver', { parms: { voxelsize: 0.2, ...parms } });
  net.connect(sp, py, 0);
  return { s, py, at: (f: number) => s.cook(py, f) as Geometry };
}

test('pyrosolver: density grows with the source, stays finite, is deterministic and resets on rewind', () => {
  const a = pyroScene({ srcflame: 1, turb: 1 });
  const d5 = sum(vol(a.at(5), 'density')), d15 = sum(vol(a.at(15), 'density'));
  assert.ok(d5 > 0 && d15 > d5, `${d5} -> ${d15}`);
  const g = a.at(30);
  for (const v of g.volumes) assert.ok(v.data.every(Number.isFinite), v.name);
  assert.ok(Math.max(...vol(g, 'density').data) < 5, 'no blow-up');
  assert.ok(vol(g, 'vel.y').data.some((x) => x > 0.1), 'buoyant gas rises');
  const b = pyroScene({ srcflame: 1, turb: 1 });
  assert.deepEqual(vol(b.at(30), 'density').data, vol(g, 'density').data);
  assert.deepEqual(vol(a.at(5), 'density').data, vol(b.at(5), 'density').data, 'rewind resimulates');
  assert.equal(a.py.state.frame, 5);
});
