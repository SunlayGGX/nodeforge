import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { type CurveSpec, type H, bernsteinKnots, clampedKnots, curveH, cvs, dehom, deBoorH, deCasteljauH, domain, readSpline, splineToPoly, toBezier, toNurbs, isSurf, surfGrid, surfaceH } from '../src/geo2/spline.ts';
import { edgeGroup, edgeMask, edgePattern, ekey } from '../src/geo2/topo.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}
const near = (a: number[], b: number[], eps = 1e-9) => a.every((x, i) => Math.abs(x - b[i]) <= eps);
const H3 = (pts: number[][]): H[] => pts.map(([x, y, z]) => [x, y, z, 1]);
const P = (g: Geometry, i: number) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]];

/** Every edge of the closed prims is used exactly twice, once in each direction. */
function assertManifold(g: Geometry, what: string) {
  const dir = new Map<string, number>();
  for (const p of g.prims) p.pts.forEach((a, k) => { const key = a + ',' + p.pts[(k + 1) % p.pts.length]; dir.set(key, (dir.get(key) ?? 0) + 1); });
  for (const [key, c] of dir) {
    const [a, b] = key.split(',');
    assert.equal(c, 1, `${what}: edge ${key} used ${c} times in one direction`);
    assert.equal(dir.get(b + ',' + a), 1, `${what}: edge ${key} has no opposite`);
  }
}
const curvePts = (coords: string) => cook('curve', { coords });

test('NURBS evaluation hits the end CVs for clamped knots and stays in the hull', () => {
  const Q = H3([[0, 0, 0], [1, 2, 0], [3, -1, 1], [4, 1, 0], [6, 0, 2]]);
  for (const k of [2, 3, 4, 5]) {
    const U = clampedKnots(Q.length, k);
    assert.ok(near(dehom(deBoorH(k, U, Q, 0)), [0, 0, 0]), `order ${k} start`);
    assert.ok(near(dehom(deBoorH(k, U, Q, 1)), [6, 0, 2]), `order ${k} end`);
    const mid = dehom(deBoorH(k, U, Q, 0.5));
    assert.ok(mid[0] > 0 && mid[0] < 6);
  }
});

test('Bézier (de Casteljau) equals NURBS with Bernstein knots; rational circle is exact', () => {
  const Q = H3([[0, 0, 0], [1, 2, 0], [2, 2, 1], [3, 0, 0], [4, -2, 0], [5, -1, 2], [6, 0, 0]]), k = 4, breaks = [0, 0.3, 1];
  for (let i = 0; i <= 20; i++) {
    const u = i / 20;
    assert.ok(near(deCasteljauH(k, breaks, Q, u), deBoorH(k, bernsteinKnots(breaks, k), Q, u), 1e-12), `u=${u}`);
  }
  for (const basis of ['nurbs', 'bezier']) {
    const c = cook('nurbsprim', { primtype: 'circle', basis, rad: 2 }), s = readSpline(c, 0) as CurveSpec, cv = cvs(c, c.prims[0].pts);
    for (let i = 0; i <= 40; i++) { const p = dehom(curveH(s, cv, i / 40)); assert.ok(Math.abs(Math.hypot(p[0], p[2]) - 2) < 1e-12 && Math.abs(p[1]) < 1e-12); }
  }
  const sph = cook('nurbsprim', { primtype: 'sphere', rad: 1.5 }), ss = readSpline(sph, 0)!;
  assert.ok(isSurf(ss));
  const grid = surfGrid(ss, cvs(sph, sph.prims[0].pts));
  for (const [u, v] of [[0.1, 0.2], [0.5, 0.5], [0.77, 0.9]]) { const p = dehom(surfaceH(ss, grid, u, v)); assert.ok(Math.abs(Math.hypot(...p) - 1.5) < 1e-12); }
});

test('fit: interpolation passes through every input point; approximation keeps the ends', () => {
  const src = curvePts('0,0,0 1,1,0 2,0.5,1 3,2,0 4,0,-1 5,1,0');
  for (const param of ['uniform', 'chord', 'centripetal']) {
    const g = cook('fit', { order: 4, param }, [src]), s = readSpline(g, 0) as CurveSpec, cv = cvs(g, g.prims[0].pts);
    const ts = s.knots, hits = src.prims[0].pts.map((i) => P(src, i));
    // every input point lies on the curve: search the parameter densely
    for (const q of hits) {
      let best = Infinity;
      for (let i = 0; i <= 4000; i++) { const p = dehom(curveH(s, cv, i / 4000)); best = Math.min(best, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])); }
      assert.ok(best < 2e-3, `${param}: point ${q} missed by ${best}`);
    }
    assert.equal(ts.length, cv.length + 4);
  }
  const a = cook('fit', { method: 'approx', cvs: 4, order: 3 }, [src]), sa = readSpline(a, 0) as CurveSpec, ca = cvs(a, a.prims[0].pts);
  assert.equal(ca.length, 4);
  assert.ok(near(dehom(curveH(sa, ca, 0)), [0, 0, 0]) && near(dehom(curveH(sa, ca, 1)), [5, 1, 0]));
});

test('convert round trips: NURBS → Bézier → NURBS is exact, polygon → Bézier → polygon gives the points back', () => {
  const fit = cook('fit', { order: 4 }, [curvePts('0,0,0 1,1,0 2,0.5,1 3,2,0 4,0,-1')]), s = readSpline(fit, 0) as CurveSpec, cv = cvs(fit, fit.prims[0].pts);
  const bz = cook('convert', { totype: 'bezier' }, [fit]), sb = readSpline(bz, 0) as CurveSpec, cb = cvs(bz, bz.prims[0].pts);
  assert.equal(sb.basis, 'bezier');
  assert.equal((cb.length - 1) % (sb.order - 1), 0);
  const back = cook('convert', { totype: 'nurbs' }, [bz]), sn = readSpline(back, 0) as CurveSpec, cn = cvs(back, back.prims[0].pts);
  const [a0, a1] = domain(s, cv.length), [b0, b1] = domain(sn, cn.length);
  for (let i = 0; i <= 30; i++) {
    const t = i / 30, p = dehom(curveH(s, cv, a0 + (a1 - a0) * t));
    assert.ok(near(p, dehom(curveH(sb, cb, sb.knots[0] + (sb.knots.at(-1)! - sb.knots[0]) * t)), 1e-9));
    assert.ok(near(p, dehom(curveH(sn, cn, b0 + (b1 - b0) * t)), 1e-9));
  }
  const poly = curvePts('0,0,0 1,0,0 1,1,0 0,2,1');
  const again = cook('convert', { totype: 'poly', lod: 1 }, [cook('convert', { totype: 'bezier', order: 4 }, [poly])]);
  assert.equal(again.prims[0].pts.length, 4); // lod 1 = one division per Bézier span
  for (const i of [0, 1, 2, 3]) assert.ok(near(P(again, again.prims[0].pts[i]), P(poly, i), 1e-12));
  // periodic NURBS circle of a closed polygon converts to an exact periodic Bézier
  const sq = cook('convert', { totype: 'nurbs', order: 3 }, [cook('circle', { divs: 6 })]), ss = readSpline(sq, 0) as CurveSpec, cs = cvs(sq, sq.prims[0].pts);
  const zb = toBezier(ss, cs), zn = toNurbs(zb.spec, zb.P);
  for (let i = 0; i <= 24; i++) assert.ok(near(dehom(curveH(ss, cs, i / 24)), dehom(curveH(zn.spec, zn.P, i / 24)), 1e-9));
  assert.ok(sq.prims[0].closed && zb.spec.periodic);
});

test('refine and basis: refine keeps the shape, splineToPoly evaluates splines', () => {
  const fit = cook('fit', { order: 4 }, [curvePts('0,0,0 1,1,0 2,0.5,1 3,2,0')]), s = readSpline(fit, 0) as CurveSpec, cv = cvs(fit, fit.prims[0].pts);
  const r = cook('refine', { divs: 2 }, [fit]), sr = readSpline(r, 0) as CurveSpec, cr = cvs(r, r.prims[0].pts);
  assert.ok(cr.length > cv.length);
  for (let i = 0; i <= 20; i++) assert.ok(near(dehom(curveH(s, cv, i / 20)), dehom(curveH(sr, cr, i / 20)), 1e-9));
  const poly = splineToPoly(fit, 5);
  assert.equal(poly.primAttribs.__spline, undefined);
  assert.equal(poly.prims[0].pts.length, 1 + 5 * (cv.length - 3));
  const sphere = splineToPoly(cook('nurbsprim', { primtype: 'sphere' }), 4);
  assert.equal(sphere.prims.length, 16 * 8);
  const b = cook('basis', { uorder: 3 }, [fit]);
  assert.equal((readSpline(b, 0) as CurveSpec).order, 3);
});

test('skin interpolates its curves; rails puts the section ends on the rails', () => {
  const c = (z: number, y: number) => curvePts(`-1,0,${z} 0,${y},${z} 1,0,${z}`);
  const sk = cook('skin', { vorder: 3 }, [Geometry.merge([c(0, 0), c(1, 1), c(2, 0.2)])]), s = readSpline(sk, 0)!;
  assert.ok(isSurf(s) && s.ucount === 3 && s.vcount === 3);
  const grid = surfGrid(s, cvs(sk, sk.prims[0].pts));
  const at = (u: number, v: number) => dehom(surfaceH(s, grid, u, v));
  let hitMid = false;
  for (let i = 0; i <= 200; i++) { const p = at(0.5, i / 200); if (Math.abs(p[2] - 1) < 0.01 && Math.abs(p[1] - 0.5) < 0.02) hitMid = true; }
  assert.ok(hitMid, 'middle curve (order 3 over 3 CVs peaks at 0.5) is on the surface');
  const sec = curvePts('0,0,0 0.5,0.5,0 1,0,0');
  const rails = Geometry.merge([curvePts('0,0,0 0,0,4'), curvePts('2,0,0 3,0,4')]);
  const r = cook('rails', { stations: 5, output: 'poly', lod: 2 }, [sec, rails]);
  assert.ok(r.prims.length > 0 && Math.abs(r.bbox().max.x - 3) < 1e-6 && Math.abs(r.bbox().max.z - 4) < 1e-6);
});

test('edge groups: pattern parsing, boundary / feature filters, merge ops', () => {
  const grid = cook('grid', { rows: 3, cols: 3, size: [2, 2] }); // 4 quads, 12 edges, 8 on the boundary
  const keys = edgeMask(grid, 'p0-1 p4-1 p3-4-5 p0-8');
  assert.deepEqual([...keys].sort((a, b) => a - b), [ekey(0, 1), ekey(1, 4), ekey(3, 4), ekey(4, 5)].sort((a, b) => a - b), 'non-edges are ignored');
  assert.equal(edgePattern([ekey(4, 3)]), 'p3-4');
  const g = cook('groupedges', { groupname: 'border', boundary: true }, [grid]);
  assert.equal(edgeGroup(g, 'border')!.length, 8);
  const g2 = cook('groupedges', { groupname: 'border', basegroup: 'p0-1 p1-4', mergeop: 'subtract' }, [g]);
  assert.equal(edgeGroup(g2, 'border')!.length, 7);
  assert.equal(edgeMask(g2, 'border ^p1-2').size, 6);
  assert.throws(() => edgeMask(g2, 'nosuchgroup'));
  const box = cook('box');
  assert.equal(edgeGroup(cook('groupedges', { groupname: 'f', feature: true, angle: 30 }, [box]), 'f')!.length, 12);
});

test('dissolve: edges merge faces, points merge their fan', () => {
  const grid = cook('grid', { rows: 4, cols: 4, size: [3, 3] }); // 9 quads, 16 points
  const e = cook('dissolve', { group: 'p5-6', coline: false }, [grid]);
  assert.equal(e.prims.length, 8);
  assert.equal(e.numPoints, 16);
  const pt = cook('dissolve', { grouptype: 'points', group: '5', coline: false }, [grid]);
  assert.deepEqual([pt.prims.length, pt.numPoints], [6, 15]);
  assert.ok(pt.prims.some((p) => p.pts.length === 8));
  const inline = cook('dissolve', { grouptype: 'points', group: '5' }, [grid]);
  assert.equal(inline.numPoints, 13);
});

test('bridge and fill: counts and watertight results', () => {
  const tube = (y: number) => cook('tube', { rows: 2, cols: 8, cap: false, t: [0, y, 0], height: 1 });
  const two = Geometry.merge([tube(0), tube(3)]);
  const b = cook('polybridge', { divisions: 3 }, [two]);
  assert.equal(b.prims.length, 8 + 8 + 3 * 8);
  assert.equal(b.numPoints, 32 + 2 * 8);
  const filled = cook('polyfill', { fillmode: 'single' }, [b]);
  assert.equal(filled.prims.length, b.prims.length + 2);
  assertManifold(filled, 'bridged + filled');
  const fan = cook('polyfill', { fillmode: 'fan' }, [b]);
  assert.deepEqual([fan.prims.length, fan.numPoints], [b.prims.length + 16, b.numPoints + 2]);
  const quads = cook('polyfill', { fillmode: 'quads' }, [b]);
  assert.equal(quads.prims.length, b.prims.length + 2 * 3);
  assertManifold(quads, 'quad fill');
  const unequal = cook('polybridge', {}, [Geometry.merge([tube(0), cook('tube', { rows: 2, cols: 5, cap: false, t: [0, 3, 0] })])]);
  assert.equal(unequal.prims.length, 8 + 5 + 13);
});

test('polysplit inserts a loop around a box strip; edge divide; polypath; doctor', () => {
  const box = cook('box');
  const top = box.prims.findIndex((_, i) => box.primNormal(i).y > 0.5), [a, b] = box.prims[top].pts;
  const split = cook('polysplit', { splitloc: `p${a}-${b}` }, [box]);
  assert.equal(split.prims.length, 10);
  assert.equal(split.numPoints, 12);
  assertManifold(split, 'edge loop');
  const div = cook('edgedivide', { group: `p${a}-${b}`, numdivs: 4 }, [box]);
  assert.equal(div.numPoints, 11);
  assertManifold(div, 'edge divide');
  const lines = Geometry.merge([curvePts('0,0,0 1,0,0'), curvePts('1,0,0 2,0,0 2,1,0'), curvePts('2,1,0 0,0,0')]);
  const fused = cook('fuse', {}, [lines]), path = cook('polypath', {}, [fused]);
  assert.equal(path.prims.length, 1);
  assert.ok(path.prims[0].closed && path.prims[0].pts.length === 4);
  const bad = box.clone();
  bad.addPrim([0, 1, 1]);
  bad.addPrim(box.prims[0].pts.slice()); // a third face on four edges
  const doc = cook('polydoctor', {}, [bad]);
  assert.equal(doc.prims.length, 7);
  assert.equal(edgeGroup(doc, 'nonmanifold')!.length, 4);
});

test('remesh: edge lengths near the target, manifold and closed', () => {
  const sphere = cook('sphere', { rows: 10, cols: 16 });
  for (const target of [0.15, 0.3]) {
    const r = cook('remesh', { targetsize: target, iterations: 4 }, [sphere]);
    assert.ok(r.prims.every((p) => p.pts.length === 3));
    assertManifold(r, `remesh ${target}`);
    assert.equal(new Set(r.prims.flatMap((p) => p.pts)).size, r.numPoints, 'no leftover points');
    const lens: number[] = [];
    for (const p of r.prims) p.pts.forEach((v, k) => { const w = p.pts[(k + 1) % 3]; if (v < w) lens.push(Math.hypot(...P(r, v).map((x, i) => x - P(r, w)[i]))); });
    const mean = lens.reduce((s, x) => s + x, 0) / lens.length, within = lens.filter((l) => l > 0.5 * target && l < 1.5 * target).length / lens.length;
    assert.ok(mean > 0.8 * target && mean < 1.2 * target, `mean ${mean} for target ${target}`);
    assert.ok(within > 0.9, `${within} of edges within ±50%`);
    for (let i = 0; i < r.numPoints; i++) { const d = Math.hypot(...P(r, i)); assert.ok(d > 0.95 && d < 1 + 1e-9, `point ${i} at radius ${d} left the input facets`); }
  }
  const flat = cook('remesh', { targetsize: 0.25 }, [cook('grid', { rows: 3, cols: 3, size: [2, 2] })]), bb = flat.bbox();
  assert.ok(near([bb.min.x, bb.max.x, bb.min.z, bb.max.z], [-1, 1, -1, 1], 1e-9) && flat.P.every((x, i) => i % 3 !== 1 || x === 0), 'boundary kept, stays planar');
});

test('knife keeps both halves with a cut edge group; edge cusp writes split vertex normals', () => {
  const k = cook('knife', { origin: [0, 0.1, 0] }, [cook('box')]);
  assert.equal(k.prims.length, 10);
  assert.equal(edgeGroup(k, 'cut')!.length, 4);
  const c = cook('edgecusp', { cuspangle: 30 }, [cook('box')]);
  assert.equal(c.vertexAttribs.N.data.length, 24 * 3);
  const off = c.vertexOffsets();
  c.prims.forEach((p, pi) => { const n = c.primNormal(pi).normalize(); p.pts.forEach((_, j) => assert.ok(near(c.vertexAttribs.N.data.slice((off[pi] + j) * 3, (off[pi] + j) * 3 + 3), n.toArray(), 1e-9))); });
  const smooth = cook('edgecusp', { cuspangle: 100 }, [cook('box')]);
  assert.ok(Math.abs(Math.abs(smooth.vertexAttribs.N.data[0]) - 1 / Math.sqrt(3)) < 1e-9);
});
