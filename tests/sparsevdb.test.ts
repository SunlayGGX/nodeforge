import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry, Volume } from '../src/core/geometry.ts';
import { geoFromJSON, geoToJSON, Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { fromDense, SparseVolume } from '../src/vol/sparse.ts';
import { particlesToSparse } from '../src/vol/levelset.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1)) as Geometry;
}
const sparse = (g: Geometry, i = 0) => g.volumes[i] as SparseVolume;
const points = (...xyz: number[]) => {
  const g = new Geometry();
  for (let i = 0; i < xyz.length; i += 3) g.addPoint(xyz[i], xyz[i + 1], xyz[i + 2]);
  return g;
};
/** How many faces use each edge (2 everywhere = closed; 4 = a surface-nets pinch at a sharp crease). */
function edgeUse(m: Geometry): number[] {
  const e = new Map<string, number>();
  for (const p of m.prims) p.pts.forEach((a, k) => { const b = p.pts[(k + 1) % p.pts.length], key = a < b ? `${a},${b}` : `${b},${a}`; e.set(key, (e.get(key) ?? 0) + 1); });
  return [...e.values()];
}

test('tile accessors, iteration, dense view, dilate / erode, prune', () => {
  const s = new SparseVolume('density', 0.1);
  s.setValue(-1, -9, 7, 2), s.setValue(8, 0, 0, 3), s.setValue(0, 0, 0, 0.5, false);
  assert.deepEqual([s.getValue(-1, -9, 7), s.getValue(8, 0, 0), s.getValue(0, 0, 0), s.getValue(100, 5, -3)], [2, 3, 0.5, 0]);
  assert.ok(s.isActive(-1, -9, 7) && !s.isActive(0, 0, 0) && !s.isActive(9, 0, 0) && s.probe(0, 0, 0)?.data);
  assert.equal(s.leafCount(), 3, 'three voxels in three 8³ tiles');
  assert.equal(s.activeCount(), 2);
  const seen: number[][] = [];
  s.forEachActive((i, j, k, v) => seen.push([i, j, k, v]));
  assert.deepEqual(seen.sort((a, b) => a[0] - b[0]), [[-1, -9, 7, 2], [8, 0, 0, 3]]);
  // legacy dense view: the active bounding box
  assert.deepEqual(s.res, [10, 10, 8]);
  assert.ok(Math.abs(s.min[0] + 0.1) < 1e-9 && Math.abs(s.max[1] - 0.1) < 1e-9 && Math.abs(s.voxelSize[2] - 0.1) < 1e-9);
  assert.equal(s.data[s.index(0, 0, 7)], 2);
  assert.equal(s.data[s.index(9, 9, 0)], 3);
  assert.equal(s.get(1, 9, 0), 0.5, 'inactive values show in the view');
  // morphology on a single voxel: a 6-neighbor cross, then back
  const c = new SparseVolume('density', 1);
  c.setValue(7, 7, 7, 1);
  c.dilate();
  assert.equal(c.activeCount(), 7);
  assert.ok(c.isActive(8, 7, 7) && c.isActive(7, 7, 6) && !c.isActive(8, 8, 7));
  assert.equal(c.leafCount(), 4, 'dilation crossed into the +x, +y, +z tiles');
  c.dilate(2);
  assert.equal(c.activeCount(), 63, 'octahedron of radius 3');
  c.erode(3);
  assert.equal(c.activeCount(), 1);
  // pruning: inactive leaves holding the background vanish
  c.erode();
  c.prune('inactive');
  assert.equal(c.tiles.size, 0);
});

test('dense <-> sparse round trip keeps values, layout and the outside value', () => {
  const v = new Volume('density', [13, 9, 5], [-1, 0, 2], [0.3, 0.9, 2.5]);
  for (let i = 0; i < v.data.length; i++) v.data[i] = i % 3 ? Math.sin(i) : 0;
  const s = fromDense(v);
  assert.ok(s.activeCount() > 0 && s.activeCount() < v.data.length);
  const d = s.toDense();
  assert.deepEqual(d.res, v.res);
  assert.ok(d.min.every((x, a) => Math.abs(x - v.min[a]) < 1e-9) && d.max.every((x, a) => Math.abs(x - v.max[a]) < 1e-9));
  assert.ok(d.data.every((x, i) => x === v.data[i]));
  assert.equal(s.sample(0.05, 0.55, 2.25), v.sample(0.05, 0.55, 2.25));
  // an SDF without a band gets its largest distance as the outside value
  const sdf = new Volume('surface', [20, 20, 20], [-1, -1, -1], [1, 1, 1]);
  for (let k = 0; k < 20; k++) for (let j = 0; j < 20; j++) for (let i = 0; i < 20; i++) sdf.data[sdf.index(i, j, k)] = Math.hypot(...sdf.pos(i, j, k)) - 0.6;
  const ss = fromDense(sdf);
  assert.ok(ss.background > 1 && ss.getValue(100, 0, 0) > 1 && ss.sample(0, 0, 0) < -0.5);
  assert.ok(ss.toDense().data.every((x, i) => x === sdf.data[i]));
});

test('narrow-band sphere distances are within half a voxel (particles exact, polygons from a fine mesh)', () => {
  const vs = 0.05;
  const a = sparse(cook('vdbfromparticles', { voxelsize: vs, radius: 1 }, [points(0, 0, 0)]));
  assert.ok(a instanceof SparseVolume && a.name === 'surface' && Math.abs(a.background - 3 * vs) < 1e-6);
  let err = 0;
  a.forEachActive((i, j, k, v) => (err = Math.max(err, Math.abs(v - (Math.hypot(...a.world(i, j, k)) - 1)))));
  assert.ok(err < 1e-5, `particle sphere error ${err}`);
  assert.ok(a.getValue(0, 0, 0) < 0 && a.sample(0.2, 0.1, 0) < 0 && a.sample(2, 0, 0) > 0, 'interior tiles inside, background outside');
  const sp = cook('sphere', { type: 'polygon', freq: 6, rad: [1, 1, 1] });
  const b = sparse(cook('vdbfrompolygons', { voxelsize: vs }, [sp]));
  let berr = 0, n = 0;
  b.forEachActive((i, j, k, v) => (n++, (berr = Math.max(berr, Math.abs(v - (Math.hypot(...b.world(i, j, k)) - 1))))));
  assert.ok(berr < vs / 2, `polygon sphere error ${berr / vs} voxels`);
  assert.ok(Math.abs(n - (4 * Math.PI * 6) / vs ** 2) / n < 0.05, `active voxels ${n}: a 6 voxel thick shell`);
});

test('CSG on sparse grids: union = min, difference and intersection keep the narrow band', () => {
  const vs = 0.05, A = cook('vdbfromparticles', { voxelsize: vs, radius: 0.8 }, [points(-0.4, 0, 0)]), B = cook('vdbfromparticles', { voxelsize: vs, radius: 0.7 }, [points(0.5, 0.1, 0)]);
  const a = sparse(A), b = sparse(B), u = sparse(cook('vdbcombine', { op: 'sdfunion' }, [A, B]));
  let checked = 0;
  for (const key of new Set([...a.tiles.keys(), ...b.tiles.keys()]))
    for (let l = 0; l < 512; l++) {
      const t = u.tiles.get(key), x = t ? (t.data ? t.data[l] : t.value) : u.background;
      const ta = a.tiles.get(key), tb = b.tiles.get(key);
      const va = ta ? (ta.data ? ta.data[l] : ta.value) : a.background, vb = tb ? (tb.data ? tb.data[l] : tb.value) : b.background;
      assert.equal(x, Math.min(va, vb));
      checked++;
    }
  assert.ok(checked > 1e4);
  const d = sparse(cook('vdbcombine', { op: 'sdfdifference' }, [A, B])), i = sparse(cook('vdbcombine', { op: 'sdfintersect' }, [A, B]));
  assert.ok(d.sample(-0.9, 0, 0) < 0 && d.sample(0.3, 0.1, 0) > 0 && i.sample(0.1, 0.05, 0) < 0 && i.sample(-0.9, 0, 0) > 0);
  // B on another lattice is resampled onto A's
  const C = cook('vdbfromparticles', { voxelsize: 0.037, radius: 0.7 }, [points(0.5, 0.1, 0)]);
  const r = sparse(cook('vdbcombine', { op: 'sdfunion' }, [A, C]));
  assert.ok(r.vs === vs && Math.abs(r.sample(1.2, 0.1, 0)) < vs / 2);
  // the mesh of a CSG result is watertight (pinches at sharp creases are shared by 4 faces, never 1)
  assert.ok(edgeUse(cook('convertvdb', {}, [cook('vdbcombine', { op: 'sdfdifference' }, [A, B])])).every((c) => c === 2 || c === 4));
});

test('a 512³ narrow-band sphere stays small: active voxels follow the surface, not the volume', () => {
  const vs = 2 / 512, t0 = performance.now();
  const s = particlesToSparse('surface', [0, 0, 0], () => 1, null, vs, 3);
  const ms = performance.now() - t0, shell = (4 * Math.PI * 6) / vs ** 2;
  assert.ok(Math.abs(s.activeCount() - shell) / shell < 0.01, `active ${s.activeCount()} vs shell ${shell}`);
  assert.ok(s.leafCount() < 30000 && s.memory() < 100e6, `${s.leafCount()} leaves, ${(s.memory() / 1e6).toFixed(1)} MB (dense: 512 MB)`);
  assert.ok(ms < 20000, `${ms} ms`);
  // the dense view of a huge grid is downsampled to the cap
  assert.ok(s.res[0] * s.res[1] * s.res[2] <= 8e6 && s.voxelSize[0] > vs);
});

test('surface nets over the leaves: closed mesh on the radius; fog, reshape and resample', () => {
  const vs = 0.04, sdf = cook('vdbfromparticles', { voxelsize: vs, radius: 1, output: 'both' }, [points(0, 0, 0)]);
  const m = cook('convertvdb', { group: 'surface' }, [sdf]);
  assert.ok(m.prims.length > 1000 && m.points.N.size === 3);
  assert.ok(edgeUse(m).every((c) => c === 2), 'closed');
  for (let i = 0; i < m.P.length; i += 3) assert.ok(Math.abs(Math.hypot(m.P[i], m.P[i + 1], m.P[i + 2]) - 1) < 0.05 * vs);
  let vol6 = 0;
  m.prims.forEach((_, i) => (vol6 += m.primCentroid(i).dot(m.primNormal(i))));
  assert.ok(vol6 > 0, 'faces point outward');
  const fog = sdf.volumes.find((v) => v.name === 'density')!;
  assert.ok(fog instanceof SparseVolume && fog.sample(0, 0, 0) === 1 && fog.sample(1.5, 0, 0) === 0);
  const big = sparse(cook('vdbreshapesdf', { op: 'dilate', offset: 0.2 }, [sdf]));
  assert.ok(big instanceof SparseVolume && Math.abs(big.sample(1.2, 0, 0)) < vs / 2 && Math.abs(big.sample(0, 0.6, 0.96) - (Math.hypot(0.6, 0.96) - 1.2)) < vs / 2);
  const coarse = sparse(cook('vdbresample', { voxelsize: 0.1 }, [sdf]));
  assert.ok(coarse.vs === 0.1 && Math.abs(coarse.sample(1, 0, 0)) < 0.05 && coarse.leafCount() < sparse(sdf).leafCount());
});

test('segment, fracture, clip, prune, activate and save/load of sparse grids', () => {
  const vs = 0.05, two = cook('vdbfromparticles', { voxelsize: vs, radius: 0.5 }, [points(-1, 0, 0, 1, 0, 0, 3, 0, 0)]);
  const seg = cook('vdbsegmentbyconnectivity', {}, [two]);
  assert.equal(seg.volumes.length, 3);
  for (const v of seg.volumes) assert.ok(v.name === 'surface' && [-1, 1, 3].filter((x) => v.sample(x, 0, 0) < 0).length === 1, 'one ball per piece');
  const ball = cook('vdbfromparticles', { voxelsize: vs, radius: 1 }, [points(0, 0, 0)]);
  const fr = cook('vdbfracture', {}, [ball, points(-0.5, 0, 0, 0.5, 0.1, 0, 0, 0.6, 0.2)]);
  const names = new Set(fr.primAttribs.name.data);
  assert.deepEqual([...names].sort(), ['piece0', 'piece1', 'piece2']);
  assert.ok(edgeUse(fr).every((c) => c === 2 || c === 4) && fr.volumes.length === 0);
  const half = sparse(cook('vdbclip', {}, [ball, points(-2, -2, -2, 2, 0, 2)]));
  assert.ok(half.sample(0, -0.5, 0) < 0 && half.sample(0, 0.5, 0) > 0 && half.activeBox()!.hi[1] <= 1);
  const pr = sparse(cook('vdbprune', { mode: 'levelset' }, [ball]));
  assert.equal(pr.activeCount(), sparse(ball).activeCount());
  const grown = sparse(cook('vdbactivate', { voxels: 2 }, [ball]));
  assert.ok(grown.activeCount() > sparse(ball).activeCount() && grown.sample(0.3, 0, 0) === sparse(ball).sample(0.3, 0, 0));
  // scenes save sparse grids sparse (volumeCodecs); they load back sparse with the same values
  const back = geoFromJSON(JSON.parse(JSON.stringify(geoToJSON(ball)))).volumes[0];
  assert.ok(back instanceof SparseVolume && back.res.join() === sparse(ball).res.join() && Math.abs(back.sample(0.95, 0.1, 0) - sparse(ball).sample(0.95, 0.1, 0)) < 1e-6);
  // clones are independent
  const c = sparse(ball).clone();
  c.setValue(0, 0, 0, 5);
  assert.ok(sparse(ball).getValue(0, 0, 0) < 0);
});

test('sparse grids stay sparse through scene save / load', () => {
  const vs = 0.05, s = particlesToSparse('surface', [0, 0, 0], () => 1, null, vs, 3);
  const g = new Geometry();
  g.volumes.push(s);
  const j = JSON.parse(JSON.stringify(geoToJSON(g)));
  assert.equal(j.volumes[0].kind, 'sparse');
  assert.ok(!('data' in j.volumes[0]), 'no dense data array in the file');
  const back = geoFromJSON(j).volumes[0] as SparseVolume;
  assert.ok(back instanceof SparseVolume);
  assert.equal(back.leafCount(), s.leafCount());
  assert.equal(back.activeCount(), s.activeCount());
  for (const [i, j2, k] of [[20, 0, 0], [0, 19, 3], [0, 0, 0], [7, 7, 7]]) assert.equal(back.getValue(i, j2, k), s.getValue(i, j2, k));
});
