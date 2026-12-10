import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { Geometry } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import { signedVolume } from '../src/geo/vec.ts';
import { layer } from '../src/hf/hf.ts';
import { readUV, uvIslands } from '../src/uv/uv.ts';
import '../src/nodes/index.ts';
import { toolHooks } from '../src/tools/common.ts';
import { bakeFlowmap, bakeVAT, flowField } from '../src/tools/anim.ts';
import { encodePNG } from '../src/tools/png.ts';

function cookAll(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry | Geometry[] {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}
const cook = (type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []) => cookAll(type, parms, inputs) as Geometry;
const near = (a: number, b: number, tol: number, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} != ${b} (±${tol})`);
const groupCount = (g: Geometry, name: string) => (g.group('prim', name) ?? []).filter(Boolean).length;

/** Every edge used by exactly two prims, once in each direction. */
function assertClosed(g: Geometry, what: string) {
  const dir = new Map<string, number>();
  for (const p of g.prims) p.pts.forEach((a, k) => { const key = a + ',' + p.pts[(k + 1) % p.pts.length]; dir.set(key, (dir.get(key) ?? 0) + 1); });
  for (const [key, c] of dir) {
    const [a, b] = key.split(',');
    assert.equal(c, 1, `${what}: edge ${key} used ${c} times in one direction`);
    assert.equal(dir.get(b + ',' + a), 1, `${what}: edge ${key} has no opposite`);
  }
}

test('treegen: deterministic per seed, tapered bark with uvs, packed leaves', () => {
  const parms = { seed: 3, attractors: 200, iterations: 60 };
  const a = cook('treegen', parms), b = cook('treegen', parms), c = cook('treegen', { ...parms, seed: 4 });
  assert.deepEqual(a.P, b.P);
  assert.notDeepEqual(a.P, c.P);
  const bark = groupCount(a, 'bark'), leaves = groupCount(a, 'leaves');
  assert.ok(bark > 100 && leaves > 20, `bark ${bark} leaves ${leaves}`);
  assert.equal(a.prims.filter((p) => p.packed).length, leaves);
  const uv = readUV(a).filter((_, i) => i % 2 === 0);
  assert.ok(uv.every((u) => u >= 0 && u <= 1));
  const unpacked = cook('treegen', { ...parms, pack: false });
  assert.equal(unpacked.prims.filter((p) => p.packed).length, 0);
  assert.equal(groupCount(unpacked, 'leaves'), leaves);
  // trunk base is the thickest part: points near the root are farther from the axis than points near the top
  const r = (y0: number, y1: number) => Math.max(...a.prims.slice(0, bark).flatMap((p) => p.pts).filter((i) => a.P[i * 3 + 1] >= y0 && a.P[i * 3 + 1] < y1).map((i) => Math.hypot(a.P[i * 3], a.P[i * 3 + 2])));
  near(r(0, 0.05), 0.14, 0.02, 'trunk radius');
});

test('rockgen: closed, deterministic, seed changes the shape', () => {
  const a = cook('rockgen', { seed: 2 }), b = cook('rockgen', { seed: 2 }), c = cook('rockgen', { seed: 3 });
  assertClosed(a, 'rock');
  assert.deepEqual(a.P, b.P);
  assert.notDeepEqual(a.P, c.P);
  const v = signedVolume(a);
  assert.ok(v > 0.05 && v < 1.2 * 0.8 * 1, `volume ${v}`);
});

test('lotsubdivision: lots cover the block, gaps leave roads, deterministic', () => {
  const block = cook('grid', { size: [60, 40], rows: 2, cols: 2 });
  const area = (g: Geometry) => (g.primAttribs.area.data as number[]).reduce((s, x) => s + x, 0);
  const lots = cook('lotsubdivision', { gap: 0, minarea: 100, seed: 5 }, [block]);
  near(area(lots), 2400, 1e-6, 'covered area');
  assert.ok(lots.prims.length >= 12);
  assert.ok((lots.primAttribs.area.data as number[]).every((x) => x > 0 && x < 200));
  const roads = cook('lotsubdivision', { gap: 4, minarea: 100, seed: 5 }, [block]);
  assert.ok(area(roads) < 2400 - 4 * 40 * 0.9, `area with roads ${area(roads)}`);
  assert.deepEqual(roads.P, cook('lotsubdivision', { gap: 4, minarea: 100, seed: 5 }, [block]).P);
  assert.ok(roads.prims.every((_, i) => roads.primNormal(i).y > 0), 'lots face up');
});

test('buildinggen: module counts, door, roof and height', () => {
  const g = cook('buildinggen', { minfloors: 3, maxfloors: 3, blank: 0, seed: 9 });
  // 10 x 6 footprint, 2-unit modules: 5 + 3 + 5 + 3 = 16 modules per floor
  assert.equal(groupCount(g, 'window'), 3 * 16 - 1);
  assert.equal(groupCount(g, 'door'), 1);
  assert.equal(groupCount(g, 'frame'), 47 * 4 + 3);
  assert.equal(groupCount(g, 'roof'), 2);
  assert.equal(groupCount(g, 'ledge'), 3 * 4 * 3);
  const b = g.bbox();
  near(b.max.y, 9, 1e-9, 'height');
  near(b.min.y, 0, 1e-9, 'base');
  assert.deepEqual(g.P, cook('buildinggen', { minfloors: 3, maxfloors: 3, blank: 0, seed: 9 }).P);
  // one building per footprint polygon
  const two = cook('buildinggen', { minfloors: 1, maxfloors: 1 }, [cook('lotsubdivision', { minarea: 200, gap: 2 }, [cook('grid', { size: [20, 20], rows: 2, cols: 2 })])]);
  assert.equal(new Set(two.primAttribs.building.data).size, 2);
});

test('roadgen: road on the terrain, flattened terrain and mask', () => {
  const hfGeo = cook('heightfield', { size: [20, 20], gridspacing: 0.5 }), h = layer(hfGeo, 'height')!, nx = h.res[0];
  const cx = (c: number) => h.min[0] + ((c % nx) + 0.5) * 0.5, cz = (c: number) => h.min[2] + (Math.floor(c / nx) + 0.5) * 0.5;
  for (let c = 0; c < h.data.length; c++) h.data[c] = 0.1 * cx(c) + 0.3 * Math.sin(cz(c) * 1.3);
  const curve = cook('line', { origin: [-8, 5, 0], dir: [1, 0, 0], dist: 16, points: 2 });
  const [road, ter] = cookAll('roadgen', { smooth: 0, width: 4, shoulder: 1, offset: 0.05, falloff: 2 }, [curve, hfGeo]) as Geometry[];
  assert.equal(groupCount(road, 'road'), 16);
  assert.equal(groupCount(road, 'shoulder'), 32);
  for (let i = 0; i < road.numPoints; i++) if (Math.abs(Math.abs(road.P[i * 3 + 2]) - 2) < 1e-9) near(road.P[i * 3 + 1], 0.1 * road.P[i * 3] + 0.05, 1e-6, 'road edge height');
  const th = layer(ter, 'height')!, mask = layer(ter, 'roadmask')!;
  for (let c = 0; c < th.data.length; c++) {
    const x = cx(c), z = Math.abs(cz(c));
    if (Math.abs(x) < 7.9 && z < 2) near(th.data[c], 0.1 * x, 1e-4, 'flattened'), near(mask.data[c], 1, 1e-9, 'mask on road');
    if (z > 5.1) near(th.data[c], h.data[c], 1e-9, 'untouched'), near(mask.data[c], 0, 1e-9, 'mask off road');
  }
  assert.equal(layer(hfGeo, 'roadmask'), null, 'input not modified');
});

test('edgedamage: boolean chips keep a closed, smaller solid; displace only moves edge points', () => {
  const box = cook('box', { size: [1, 1, 1] });
  const g = cook('edgedamage', { seed: 3 }, [box]);
  assertClosed(g, 'damaged box');
  const v = signedVolume(g);
  assert.ok(v < 1 - 1e-4 && v > 0.8, `volume ${v}`);
  assert.ok(groupCount(g, 'damage') > 0);
  assert.deepEqual(g.P, cook('edgedamage', { seed: 3 }, [box]).P);
  const dense = cook('box', { size: [1, 1, 1], divs: [11, 11, 11] }), d = cook('edgedamage', { mode: 'displace', depth: 0.05, size: 0.15 }, [dense]);
  let moved = 0;
  for (let i = 0; i < dense.numPoints; i++) {
    const delta = Math.hypot(d.P[i * 3] - dense.P[i * 3], d.P[i * 3 + 1] - dense.P[i * 3 + 1], d.P[i * 3 + 2] - dense.P[i * 3 + 2]);
    if (!delta) continue;
    moved++;
    const edgeAxes = [0, 1, 2].filter((k) => Math.abs(Math.abs(dense.P[i * 3 + k]) - 0.5) < 0.15 + 1e-9).length;
    assert.ok(edgeAxes >= 2, `point ${i} moved away from the edges`);
  }
  assert.ok(moved > 10);
});

test('thicken: closed slab with volume = area x thickness', () => {
  const grid = cook('grid', { size: [2, 2], rows: 3, cols: 3 });
  const g = cook('thicken', { thickness: 0.1 }, [grid]);
  assertClosed(g, 'slab');
  near(signedVolume(g), 0.4, 1e-9, 'volume');
  const c = cook('thicken', { thickness: 0.1, side: 'both' }, [grid]).bbox();
  near(c.min.y, -0.05, 1e-9), near(c.max.y, 0.05, 1e-9);
});

test('curvature: sphere and plane', () => {
  const sphere = cook('sphere', { rad: [2, 2, 2], rows: 40, cols: 60 });
  const median = (a: ArrayLike<number>) => Array.from(a).sort((x, y) => x - y)[a.length >> 1];
  near(median(cook('curvature', { type: 'mean' }, [sphere]).points.curvature.data), 0.5, 0.025, 'mean');
  near(median(cook('curvature', { type: 'gaussian' }, [sphere]).points.curvature.data), 0.25, 0.025, 'gaussian');
  assert.ok((cook('curvature', { type: 'convexity' }, [sphere]).points.curvature.data as number[]).every((x) => x > 0));
  const plane = cook('curvature', { type: 'mean', visualize: true }, [cook('grid', { rows: 5, cols: 5 })]);
  assert.ok((plane.points.curvature.data as number[]).every((x) => Math.abs(x) < 1e-9));
  assert.ok(plane.points.Cd);
});

test('occlusion: a plane under a box is darker beneath it', () => {
  const plane = cook('grid', { size: [4, 4], rows: 21, cols: 21 }), box = cook('box', { size: [1, 1, 1], t: [0, 0.6, 0] });
  const g = cook('occlusion', { samples: 64 }, [plane, box]), ao = g.points.occlusion.data as number[];
  assert.ok(ao[10 * 21 + 10] < 0.4, `under the box ${ao[220]}`);
  assert.ok(ao[0] > 0.9, `corner ${ao[0]}`);
  assert.ok(ao.every((x) => x >= 0 && x <= 1));
  assert.deepEqual(ao, cook('occlusion', { samples: 64 }, [plane, box]).points.occlusion.data);
});

test('lodcreate: packed LODs with decreasing polycounts', () => {
  const g = cook('lodcreate', { levels: 3, ratio: 0.5 }, [cook('sphere', { rows: 20, cols: 30 })]);
  assert.equal(g.prims.length, 3);
  assert.ok(g.prims.every((p) => p.packed));
  assert.deepEqual(g.primAttribs.lod.data, [0, 1, 2]);
  const pc = g.primAttribs.polycount.data as number[];
  assert.ok(pc[0] > pc[1] && pc[1] > pc[2], `polycounts ${pc}`);
  near(pc[1] / pc[0], 0.5, 0.05, 'ratio');
});

test('autouv: box faces become 6 islands inside 0..1', () => {
  const g = cook('autouv', {}, [cook('box')]), uv = readUV(g);
  assert.ok(uv.every((x) => x >= 0 && x <= 1));
  assert.equal(uvIslands(g, uv).count, 6);
});

test('voxelmesh: a box voxelizes into a closed shell of unit volume', () => {
  const g = cook('voxelmesh', { voxelsize: 0.25 }, [cook('box')]);
  assert.equal(g.prims.length, 6 * 16);
  assertClosed(g, 'voxels');
  near(signedVolume(g), 1, 1e-9, 'volume');
  const shell = cook('voxelmesh', { voxelsize: 0.25, fill: 'surface' }, [cook('sphere')]);
  assertClosed(shell, 'surface voxels');
});

test('quadrangulate halves a triangulated grid', () => {
  const tris = cook('divide', {}, [cook('grid', { rows: 6, cols: 6 })]);
  assert.equal(tris.prims.length, 50);
  const q = cook('quadrangulate', {}, [tris]);
  assert.equal(q.prims.length, 25);
  assert.ok(q.prims.every((p) => p.pts.length === 4));
});

test('colorgradient: axis ramp ends and one random color per piece', () => {
  const g = cook('colorgradient', { axis: 'x' }, [cook('grid', { rows: 3, cols: 3 })]), Cd = g.points.Cd.data as number[];
  assert.deepEqual(Cd.slice(0, 3), [0.1, 0.2, 0.55]);
  assert.deepEqual(Cd.slice(6, 9), [1, 0.85, 0.3]);
  const two = Geometry.merge([cook('box'), cook('box', { t: [3, 0, 0] })]);
  const r = cook('colorgradient', { mode: 'random', class: 'prim' }, [two]), c = r.primAttribs.Cd.data as number[];
  const color = (i: number) => c.slice(i * 3, i * 3 + 3).join();
  assert.equal(new Set([0, 1, 2, 3, 4, 5].map(color)).size, 1);
  assert.notEqual(color(0), color(6));
});

test('instancebyattrib: variant per point from the instance attribute', () => {
  const pts = cook('grid', { rows: 2, cols: 3 }), inst = pts.addAttrib('point', 'instance', 1, [], 'int');
  inst.data = [0, 1, 0, 1, 1, 0];
  const box = cook('box'), sphere = cook('sphere', { rows: 6, cols: 8 });
  const g = cook('instancebyattrib', { pack: false }, [pts, box, sphere]);
  assert.equal(g.prims.length, 3 * box.prims.length + 3 * sphere.prims.length);
  const packed = cook('instancebyattrib', {}, [pts, box, sphere]);
  assert.equal(packed.prims.length, 6);
  assert.deepEqual([...packed.primAttribs.variant.data].sort(), [0, 0, 0, 1, 1, 1]);
});

test('meshtiler and scatteralongcurve follow the curve', () => {
  const line = cook('line', { dir: [1, 0, 0], dist: 10, points: 3 });
  const t = cook('meshtiler', {}, [line, cook('box', { size: [1, 0.5, 0.2] })]), b = t.bbox();
  assert.equal(t.prims.length, 60);
  near(b.min.x, 0, 1e-9), near(b.max.x, 10, 1e-9), near(b.max.y, 0.25, 1e-9), near(b.max.z, 0.1, 1e-9);
  const s = cook('scatteralongcurve', { spacing: 1 }, [line]);
  assert.equal(s.numPoints, 11);
  assert.ok(s.points.N.data.every((x: number, i: number) => x === (i % 3 === 0 ? 1 : 0)));
  assert.equal(s.points.curveu.data[10], 1);
  assert.equal(cook('scatteralongcurve', { mode: 'count', count: 4 }, [line]).numPoints, 4);
});

test('cablegen: catenary endpoints match and sag at mid-span', () => {
  const pts = new Geometry();
  pts.addPoint(0, 2, 0), pts.addPoint(6, 3, 0);
  const g = cook('cablegen', { sag: 0.5, sagvar: 0, radius: 0, segments: 24 }, [pts]);
  assert.equal(g.prims.length, 1);
  const P = g.P, last = g.numPoints - 1;
  assert.deepEqual([P[0], P[1], P[2]], [0, 2, 0]);
  assert.deepEqual([P[last * 3], P[last * 3 + 1], P[last * 3 + 2]], [6, 3, 0]);
  near(P[12 * 3 + 1], 2.5 - 0.5, 1e-6, 'mid-span sag');
  for (let i = 1; i < last; i++) assert.ok(P[i * 3 + 1] < 2 + (i / last), 'below the chord');
  const tube = cook('cablegen', { radius: 0.05, cols: 6, segments: 10 }, [pts]);
  assert.equal(tube.prims.length, 60);
});

test('makeloop: the cycle is seamless', () => {
  const s = new Scene(), net = s.obj.add('geo').net!;
  const grid = net.add('grid', { parms: { rows: 2, cols: 2 } }), xf = net.add('xform', { parms: { t: [0, '$F', 0] } }), loop = net.add('makeloop', { parms: { range: [1, 25], blend: 6 } });
  net.connect(grid, xf, 0), net.connect(xf, loop, 0);
  const y = (f: number) => (s.cook(loop, f) as Geometry).P[1];
  assert.equal(loop.error, undefined);
  near(y(1), 19, 1e-9, 'start = one period later');
  near(y(19), y(1), 1e-9, 'periodic');
  near(y(18.999), y(19), 2e-3, 'continuous at the wrap');
  near(y(4), (22 + 4) / 2, 1e-9, 'mid blend');
  near(y(10), 10, 1e-9, 'outside the blend');
});

test('vat: bake round-trips positions; export writes PNGs and JSON', () => {
  const frames = [0, 1, 2].map((f) => { const g = cook('grid', { rows: 2, cols: 2 }); for (let i = 0; i < 4; i++) (g.P[i * 3] += f), (g.P[i * 3 + 2] += 0.5 * f); return g; });
  const v = bakeVAT(frames, 3);
  assert.deepEqual([v.width, v.rows, v.height], [3, 2, 6]);
  for (let f = 0; f < 3; f++)
    for (let i = 0; i < 4; i++) {
      const px = ((f * v.rows + Math.floor(i / v.width)) * v.width + (i % v.width)) * 4;
      [f, 0, 0.5 * f].forEach((d, k) => near(v.min[k] + (v.pos[px + k] / 65535) * (v.max[k] - v.min[k]), d, 1e-4, 'offset'));
    }
  const s = new Scene(), net = s.obj.add('geo').net!, grid = net.add('grid', { parms: { rows: 3, cols: 3 } }), xf = net.add('xform', { parms: { t: ['$F', 0, 0] } });
  const vat = net.add('vat', { parms: { range: [1, 5], basename: 'walk' } });
  net.connect(grid, xf, 0), net.connect(xf, vat, 0);
  const files: [string, string | Uint8Array][] = [];
  toolHooks.download = (name, data) => void files.push([name, data]);
  vat.def.buttons!.export(vat, s);
  assert.deepEqual(files.map((f) => f[0]), ['walk_pos.png', 'walk_nrm.png', 'walk.json']);
  const png = files[0][1] as Uint8Array, len = (png[33] << 24) | (png[34] << 16) | (png[35] << 8) | png[36];
  assert.deepEqual([...png.slice(1, 4)].map((c) => String.fromCharCode(c)).join(''), 'PNG');
  assert.equal(inflateSync(png.subarray(41, 41 + len)).length, (9 * 8 + 1) * 5); // 16-bit RGBA rows + filter bytes
  assert.equal(JSON.parse(files[2][1] as string).frames, 5);
  assert.ok((s.cook(vat) as Geometry).points.uv2);
});

test('flowmap: guide direction in uv space near the curve, still far away', () => {
  const g = cook('autouv', { rotate: false }, [cook('grid', { size: [4, 4], rows: 11, cols: 11 })]);
  const guide = cook('line', { origin: [-2, 0, 0], dir: [1, 0, 0], dist: 4, points: 2 });
  const out = cook('flowmap', { radius: 1 }, [g, guide]), fl = out.vertexAttribs.flow.data as number[];
  let v = 0;
  for (const p of out.prims)
    for (const pt of p.pts) {
      const z = Math.abs(out.P[pt * 3 + 2]);
      if (z < 1e-9) near(fl[v * 3], 1, 1e-6, 'u on the curve'), near(fl[v * 3 + 1], 0, 1e-6, 'v on the curve');
      if (z >= 1) assert.deepEqual([fl[v * 3], fl[v * 3 + 1]], [0, 0]);
      v++;
    }
  const img = bakeFlowmap(out, flowField(out, guide, 1), 16), px = (x: number, y: number) => [...img.slice((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
  assert.ok(px(8, 8)[0] > 200 && Math.abs(px(8, 8)[1] - 128) <= 2, `center ${px(8, 8)}`);
  assert.deepEqual(px(0, 0), [128, 128, 0, 255]);
  assert.equal(encodePNG(16, 16, img).length > 16 * 16 * 4, true);
});
