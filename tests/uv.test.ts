import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/core/scene.ts';
import type { Geometry } from '../src/core/geometry.ts';
import { readUV, uvIslands, islandPrims, vertexPoints } from '../src/uv/uv.ts';
import { torusSeams } from '../src/nodes/uv.ts';
import '../src/nodes/index.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;
/** Planar grid in XZ with vertex uv = (x + 0.5, z + 0.5). */
const uvGrid = (rows = 5, cols = 4) => cook('uvtexture', { axis: 'y', class: 'vertex' }, [cook('grid', { size: [1, 1], rows, cols })]);
const vertexUVCount = (g: Geometry) => assert.equal(g.vertexAttribs.uv?.data.length, g.numVertices * 3, 'vertex uv matches the vertex count');
/** Every vertex uv equals the planar projection of its point. */
function uvFollowsPoints(g: Geometry, label: string) {
  const uv = readUV(g), vp = vertexPoints(g);
  vp.forEach((pt, v) => assert.ok(near(uv[v * 2], g.P[pt * 3] + 0.5) && near(uv[v * 2 + 1], g.P[pt * 3 + 2] + 0.5), `${label}: vertex ${v}`));
}
/** Distinct (point, uv) pairs. */
const uvPairs = (g: Geometry) => { const uv = readUV(g); return new Set([...vertexPoints(g)].map((pt, v) => `${pt}:${uv[v * 2].toFixed(5)},${uv[v * 2 + 1].toFixed(5)}`)).size; };

test('uv texture writes vertex uv; edited nodes keep it attached to the right points', () => {
  const g = uvGrid();
  vertexUVCount(g);
  uvFollowsPoints(g, 'uvtexture');
  for (const [type, parms] of [
    ['reverse', {}], ['divide', {}], ['clip', { dir: [1, 0, 0.3], clipop: 'both' }], ['fuse', {}], ['facet', { unique: true }],
    ['blast', { group: '0-3' }], ['clean', { orientpolys: true }], ['sort', { primsort: 'random' }],
  ] as [string, Record<string, any>][]) {
    const out = cook(type, parms, [g]);
    vertexUVCount(out);
    uvFollowsPoints(out, type);
  }
  for (const [type, parms] of [['mirror', {}], ['subdivide', { iterations: 2 }], ['polyextrude', { outputback: true }]] as [string, Record<string, any>][]) {
    const out = cook(type, parms, [g]);
    vertexUVCount(out);
    assert.ok(readUV(out).every((x) => x >= -1e-9 && x <= 1 + 1e-9), type);
  }
  // reversing winding keeps each uv on its point and flips the face
  const r = cook('reverse', {}, [g]);
  assert.deepEqual(r.prims[0].pts, [g.prims[0].pts[0], ...g.prims[0].pts.slice(1).reverse()]);
});

test('uv project vertex class fixes the cylindrical wrap seam', () => {
  const t = cook('uvtexture', { type: 'cylin', axis: 'y', class: 'vertex' }, [cook('tube')]);
  vertexUVCount(t);
  const uv = readUV(t), off = t.vertexOffsets();
  t.prims.forEach((p, i) => {
    if (p.pts.length > 4) return; // caps go all the way around
    const us = p.pts.map((_, k) => uv[(off[i] + k) * 2]);
    assert.ok(Math.max(...us) - Math.min(...us) < 0.5, `face ${i} does not span the whole texture`);
  });
});

test('normal: vertex normals split at cusps (box), points and prims', () => {
  const box = cook('box');
  const n = cook('normal', { type: 'vertex' }, [box]), N = n.vertexAttribs.N.data;
  assert.equal(N.length, 24 * 3);
  assert.equal(n.points.N, undefined);
  const off = n.vertexOffsets();
  n.prims.forEach((_, i) => {
    const f = n.primNormal(i).normalize();
    for (let v = off[i]; v < off[i + 1]; v++) assert.ok(near(N[v * 3], f.x) && near(N[v * 3 + 1], f.y) && near(N[v * 3 + 2], f.z));
  });
  assert.equal(new Set([...vertexPoints(n)].map((pt, v) => `${pt}:${N.slice(v * 3, v * 3 + 3).map((x: number) => x.toFixed(4))}`)).size, 24, '24 distinct vertex normals');
  assert.equal(cook('vertexsplit', { attribname: 'N' }, [n]).numPoints, 24);
  // a wide cusp angle smooths everything: each point's vertices agree
  const smooth = cook('normal', { type: 'vertex', cuspangle: 180 }, [box]);
  assert.equal(cook('vertexsplit', { attribname: 'N' }, [smooth]).numPoints, 8);
  assert.equal(cook('normal', { type: 'point' }, [box]).points.N.data.length, 24);
  assert.equal(cook('normal', { type: 'prim' }, [box]).primAttribs.N.data.length, 18);
});

test('LSCM of a flat grid is a similarity (no angle distortion)', () => {
  const g = cook('xform', { r: [30, 20, 10] }, [cook('grid', { size: [2, 1.3], rows: 7, cols: 9 })]);
  const f = cook('uvflatten', {}, [g]);
  vertexUVCount(f);
  const uv = readUV(f), off = f.vertexOffsets(), P = f.P;
  let ratio = 0;
  f.prims.forEach((p, i) => {
    const n = p.pts.length;
    for (let k = 0; k < n; k++) {
      const a = off[i] + k, b = off[i] + ((k + 1) % n), c = off[i] + ((k + n - 1) % n);
      const e3 = (x: number, y: number) => [0, 1, 2].map((t) => P[p.pts[(y - off[i])] * 3 + t] - P[p.pts[(x - off[i])] * 3 + t]);
      const e2 = (x: number, y: number) => [uv[y * 2] - uv[x * 2], uv[y * 2 + 1] - uv[x * 2 + 1]];
      const ang = (u: number[], v: number[]) => Math.acos(u.reduce((s, x, t) => s + x * v[t], 0) / Math.hypot(...u) / Math.hypot(...v));
      assert.ok(near(ang(e3(a, b), e3(a, c)), ang(e2(a, b), e2(a, c)), 1e-6), 'angle preserved');
      const r = Math.hypot(...e2(a, b)) / Math.hypot(...e3(a, b));
      if (!ratio) ratio = r;
      assert.ok(near(r, ratio, 1e-6 * ratio), 'uniform scale');
    }
  });
});

/** uv islands of a geometry with their uv bounding boxes. */
function islandBoxes(g: Geometry) {
  const uv = readUV(g), off = g.vertexOffsets();
  return islandPrims(uvIslands(g, uv)).map((prims) => {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of prims) for (let v = off[p]; v < off[p + 1]; v++) b[0] = Math.min(b[0], uv[v * 2]), b[1] = Math.min(b[1], uv[v * 2 + 1]), b[2] = Math.max(b[2], uv[v * 2]), b[3] = Math.max(b[3], uv[v * 2 + 1]);
    return b;
  });
}
function assertPacked(g: Geometry, islands: number) {
  const boxes = islandBoxes(g);
  assert.equal(boxes.length, islands);
  for (const b of boxes) assert.ok(b[0] >= -1e-9 && b[1] >= -1e-9 && b[2] <= 1 + 1e-9 && b[3] <= 1 + 1e-9, 'inside 0-1');
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      assert.ok(a[2] <= b[0] + 1e-9 || b[2] <= a[0] + 1e-9 || a[3] <= b[1] + 1e-9 || b[3] <= a[1] + 1e-9, `islands ${i} and ${j} overlap`);
    }
}

test('unwrap + layout: islands fit 0-1 without overlap; torus seams give one island', () => {
  const box = cook('uvunwrap', {}, [cook('box', { divs: [3, 3, 3] })]);
  assertPacked(box, 6);
  const scrambled = cook('uvtransform', { t: [3, -2], r: 40, s: [2, 0.5] }, [box]);
  assertPacked(cook('uvlayout', { padding: 0.02 }, [scrambled]), 6);
  const sph = cook('uvunwrap', { angle: 40 }, [cook('sphere', { rows: 12, cols: 16 })]);
  const n = islandBoxes(sph).length;
  assert.ok(n > 2, `sphere charts: ${n}`);
  assertPacked(cook('uvlayout', {}, [sph]), n);
  const torus = cook('uvflatten', { seams: torusSeams(12, 24) }, [cook('torus')]);
  assertPacked(torus, 1);
  // a seam group from uvautoseam drives uvflatten the same way as automatic seams
  const seams = cook('uvautoseam', {}, [cook('box')]);
  assert.equal(seams.group('vertex', 'seams')!.filter(Boolean).length, 24);
  assertPacked(cook('uvflatten', { seams: 'seams' }, [seams]), 6);
});

test('uvfuse merges coincident uvs per point; vertexsplit promotes uv to points', () => {
  const box = cook('uvunwrap', {}, [cook('box')]);
  assert.equal(uvPairs(box), 24);
  assert.equal(uvPairs(cook('uvfuse', { dist: 1e-4 }, [box])), 24);
  assert.equal(uvPairs(cook('uvfuse', { dist: 10 }, [box])), 8);
  const split = cook('vertexsplit', {}, [box]);
  assert.equal(split.numPoints, 24);
  assert.equal(split.vertexAttribs.uv, undefined);
  assert.equal(split.points.uv.data.length, 24 * 3);
  assert.equal(cook('uvvisualize', {}, [box]).numPoints, 24);
});

test('attribute and group nodes handle the vertex class', () => {
  const g = uvGrid(3, 3);
  const pt = cook('attribpromote', { inname: 'uv', inclass: 'vertex', outclass: 'point' }, [g]);
  assert.equal(pt.vertexAttribs.uv, undefined);
  pt.P.forEach((_, i) => i % 3 === 0 && assert.ok(near(pt.points.uv.data[i], pt.P[i] + 0.5)));
  const back = cook('attribpromote', { inname: 'uv', inclass: 'point', outclass: 'vertex' }, [pt]);
  uvFollowsPoints(back, 'point -> vertex');
  assert.equal(cook('attribpromote', { inname: 'uv', inclass: 'vertex', outclass: 'prim' }, [g]).primAttribs.uv.data.length, 4 * 3);
  const c = cook('attribcreate', { name: 'w', class: 'vertex', value: [2, 0, 0, 0] }, [g]);
  assert.deepEqual(c.vertexAttribs.w.data, new Array(16).fill(2));
  assert.equal(cook('attribdelete', { vtxdel: 'uv' }, [g]).vertexAttribs.uv, undefined);
  assert.ok(cook('attribrename', { class: 'vertex', oldname: 'uv', newname: 'st' }, [g]).vertexAttribs.st);
  const grp = cook('groupcreate', { grouptype: 'vertex', groupexpr: true, expr: '@P.x > 0' }, [g]);
  assert.equal(grp.group('vertex', 'group1')!.filter(Boolean).length, 4);
  const pg = cook('grouppromote', { fromtype: 'vertex', totype: 'point' }, [grp]);
  assert.equal(pg.group('point', 'group1')!.filter(Boolean).length, 3);
});
