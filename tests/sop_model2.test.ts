import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Geometry } from '../src/core/geometry.ts';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';

function cook(type: string, parms: Record<string, any> = {}, inputs: Geometry[] = []): Geometry {
  const s = new Scene();
  const n = s.obj.add('geo').net!.add(type, { parms });
  return n.def.cook!(inputs, s.evalParms(n), s.cookContext(n, 1));
}

/** Volume by the divergence theorem (fan triangles of every closed prim). */
function volume(g: Geometry): number {
  const P = g.P;
  let v = 0;
  for (const p of g.prims)
    for (let k = 1; k < p.pts.length - 1; k++) {
      const [a, b, c] = [p.pts[0], p.pts[k], p.pts[k + 1]].map((i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]);
      v += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
  return v;
}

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

const box = (size = [1, 1, 1], t = [0, 0, 0]) => cook('box', { size, t });
const line = (dist = 1, points = 2) => cook('line', { dist, points, dir: [1, 0, 0] });

test('resample: by length, by segment count, curveu', () => {
  assert.equal(cook('resample', { length: 0.1 }, [line()]).numPoints, 11);
  const r = cook('resample', { dolength: false, dosegs: true, segs: 5, docurveuattr: true }, [line(2, 3)]);
  assert.equal(r.numPoints, 6);
  assert.deepEqual(r.prims[0].pts.map((i) => +r.points.curveu.data[i].toFixed(6)), [0, 0.2, 0.4, 0.6, 0.8, 1]);
  const circ = cook('resample', { length: 0.5 }, [cook('circle', { divs: 4 })]);
  assert.ok(circ.prims[0].closed && circ.numPoints === Math.ceil((4 * Math.SQRT2) / 0.5));
});

test('carve keeps the inside or the outside', () => {
  const inside = cook('carve', { domainu1: 0.25, domainu2: 0.75 }, [line(4)]);
  assert.equal(inside.prims.length, 1);
  assert.deepEqual([inside.bbox().min.x, inside.bbox().max.x], [1, 3]);
  const outside = cook('carve', { domainu1: 0.25, domainu2: 0.75, keepin: false, keepout: true }, [line(4)]);
  assert.equal(outside.prims.length, 2);
});

test('sweep: counts, caps and outward normals', () => {
  const g = cook('sweep', { cols: 8, radius: 0.2, endcaptype: 'single' }, [line(2, 5)]);
  assert.equal(g.numPoints, 5 * 8);
  assert.equal(g.prims.length, 4 * 8 + 2);
  assertClosed(g, 'capped sweep');
  assert.ok(volume(g) > 0, 'faces point outward');
  const vol = Math.PI * 0.2 * 0.2 * 2, poly = 8 / 2 * Math.sin((2 * Math.PI) / 8) * 0.04 * 2;
  assert.ok(Math.abs(volume(g) - poly) < 1e-9 && poly < vol);
  assert.ok(g.points.uv);
  const ribbon = cook('sweep', { surfaceshape: 'ribbon', cols: 3 }, [line(1, 4)]);
  assert.equal(ribbon.prims.length, 3 * 2);
  // a closed backbone wraps without caps
  const ring = cook('sweep', { cols: 6, endcaptype: 'single' }, [cook('circle', { divs: 12 })]);
  assert.equal(ring.prims.length, 12 * 6);
  assertClosed(ring, 'torus sweep');
});

test('revolve: half circle profile makes a closed sphere', () => {
  const prof = cook('circle', { type: 'polyline', orient: 'xy', arc: true, angle: [-90, 90], divs: 8 });
  const g = cook('revolve', { divs: 16 }, [prof]);
  assertClosed(g, 'revolve');
  const v = volume(g);
  assert.ok(Math.abs(Math.abs(v) - (4 / 3) * Math.PI) < 0.35, `volume ${v}`);
  const part = cook('revolve', { divs: 4, angle: [0, 90] }, [cook('circle', { orient: 'xy', divs: 6, t: [2, 0, 0], rad: [0.5, 0.5] })]);
  assertClosed(part, 'partial revolve with caps');
  assert.ok(volume(part) > 0);
});

test('boolean union / subtract / intersect of two boxes', () => {
  const A = box(), B = box([1, 1, 1], [0.5, 0.5, 0.5]);
  const u = cook('boolean', { booleanop: 'union' }, [A, B]);
  assertClosed(u, 'union');
  assert.deepEqual([...u.bbox().min.toArray(), ...u.bbox().max.toArray()], [-0.5, -0.5, -0.5, 1, 1, 1]);
  assert.ok(Math.abs(volume(u) - (2 - 0.125)) < 1e-9, `union volume ${volume(u)}`);
  const s = cook('boolean', { booleanop: 'subtract' }, [A, B]);
  assertClosed(s, 'subtract');
  assert.ok(Math.abs(volume(s) - 0.875) < 1e-9);
  assert.ok(s.group('prim', 'Aonly')!.some(Boolean) && s.group('prim', 'Bonly')!.some(Boolean));
  const i = cook('boolean', { booleanop: 'intersect' }, [A, B]);
  assertClosed(i, 'intersect');
  assert.ok(Math.abs(volume(i) - 0.125) < 1e-9);
  const red = cook('color', { class: 'prim', color: [1, 0, 0] }, [A]);
  const c = cook('boolean', {}, [red, B]), inA = c.group('prim', 'Aonly')!;
  assert.ok(inA.every((a, k) => c.primAttribs.Cd.data[k * 3] === (a ? 1 : 0)), 'Cd follows the source face');
});

test('voronoi fracture: one piece per inside site, volume preserved', () => {
  const src = box([2, 1, 1]);
  const sites = cook('scatter', { npts: 12, seed: 3 }, [cook('box', { size: [1.6, 0.6, 0.6] })]);
  const g = cook('voronoifracture', {}, [src, sites]);
  const names = new Set(g.primAttribs.name.data);
  assert.equal(names.size, 12);
  assert.ok(Math.abs(volume(g) - 2) < 1e-6, `volume ${volume(g)}`);
  assert.ok(g.group('prim', 'inside')!.some(Boolean));
  for (const n of names) {
    const piece = g.clone().keepPrims(g.primAttribs.name.data.map((x) => x === n));
    assertClosed(piece, String(n));
    assert.ok(volume(piece) > 0);
  }
});

test('platonic solids face counts', () => {
  const counts: Record<string, [number, number]> = { tetra: [4, 4], cube: [8, 6], octa: [6, 8], icosa: [12, 20], dodeca: [20, 12] };
  for (const [type, [pts, faces]] of Object.entries(counts)) {
    const g = cook('platonic', { type, rad: 2 });
    assert.equal(g.numPoints, pts, type);
    assert.equal(g.prims.length, faces, type);
    assertClosed(g, type);
    assert.ok(volume(g) > 0, type);
  }
});

test('teapot is deterministic, quads and welded', () => {
  const a = cook('testgeometry_teapot', { divs: 4 }), b = cook('testgeometry_teapot', { divs: 4 });
  assert.equal(a.numPoints, b.numPoints);
  assert.deepEqual(a.P, b.P);
  assert.ok(a.numPoints > 300 && a.numPoints < 32 * 25, `points ${a.numPoints}`);
  assert.ok(a.prims.every((p) => p.pts.length === 3 || p.pts.length === 4));
  assert.ok(volume(a) > 0, 'outward');
});

test('lsystem, helix, font, curve produce polylines', () => {
  const ls = cook('lsystem');
  assert.ok(ls.prims.length > 5 && ls.points.width);
  assert.ok(ls.prims.every((p) => !p.closed && p.pts.length >= 2));
  const koch = cook('lsystem', { premise: 'F', rules: 'F=F+F--F+F', angle: 60, generations: 2 });
  assert.equal(koch.prims.length, 1);
  assert.equal(koch.numPoints, 17);
  assert.equal(cook('helix', { points: 50 }).numPoints, 50);
  const f = cook('font', { text: 'Hi 2' });
  assert.equal(f.prims.length, 3 + 2 + 1);
  assert.equal(cook('curve', { type: 'catmullrom', divs: 4 }).numPoints, 3 * 4 + 1);
});

test('convex hull of a cube', () => {
  const pts = box([1, 1, 1]);
  pts.prims = [];
  const merged = cook('convexhull', {}, [pts]);
  assert.equal(merged.prims.length, 6);
  assertClosed(merged, 'hull');
  assert.ok(Math.abs(volume(merged) - 1) < 1e-9);
  assert.equal(cook('convexhull', { mergefaces: false }, [pts]).prims.length, 12);
  const sphere = cook('convexhull', {}, [cook('sphere', { type: 'polygon', freq: 3 })]);
  assertClosed(sphere, 'sphere hull');
});

test('polyreduce, polybevel, triangulate2d, uvproject', () => {
  const sph = cook('sphere', { rows: 24, cols: 32 });
  const r = cook('polyreduce', { percentage: 25 }, [sph]);
  const tris = sph.prims.reduce((s, p) => s + p.pts.length - 2, 0);
  assert.ok(r.prims.length <= Math.round(tris * 0.25) + 2 && r.prims.length > tris * 0.2, `reduced to ${r.prims.length} of ${tris}`);
  assertClosed(r, 'reduced sphere');
  assert.ok(Math.abs(volume(r) - volume(sph)) < 0.1 * volume(sph));

  const bev = cook('polybevel', { offset: 0.1 }, [box()]);
  assert.equal(bev.prims.length, 6 + 12 + 8);
  assertClosed(bev, 'bevel');
  assert.ok(volume(bev) < 1 && volume(bev) > 0.9);

  const grid = cook('grid', { rows: 5, cols: 4 });
  const t = cook('triangulate2d', { plane: 'zx' }, [grid]);
  assert.equal(t.prims.length, 2 * 4 * 3);
  const fit = cook('triangulate2d', {}, [grid]);
  assert.equal(fit.prims.length, 2 * 4 * 3);

  const uv = cook('uvproject', {}, [grid]);
  assert.equal(uv.points.uv.size, 3);
  const cyl = cook('uvtexture', { type: 'cylin', axis: 'y' }, [cook('tube')]);
  assert.ok(cyl.points.uv.data.every((x: number) => x >= 0 && x <= 1));
});
