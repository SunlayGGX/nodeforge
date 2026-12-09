// Node pack sop_curves: NURBS / Bézier curves and surfaces, edge groups, and polygon modeling (remesh, edge loops, bridge, fill …).
import { Geometry } from '../core/geometry.ts';
import { defineSop, defKey, P, registry, type CookContext } from '../core/scene.ts';
import { groupMask } from '../core/groups.ts';
import { buildObject, examples } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, createSop, registerShelfTool } from '../ui/shelf_registry.ts';
import { connectedComponents } from './sop_core.ts';
import { type V3, add, cross, dist, dot, len, madd, mul, newell, norm, perp, sub, v3 } from '../geo/vec.ts';
import {
  type CurveSpec, type H, type SplineSpec, type SurfSpec, addH, addSpline, approximate, bernsteinKnots, carried, checkSpline, clampedKnots, cvs,
  dehom, evalPrim, fitParams, gridQuads, hullPoints, interpolate, isSurf, mapSurface, periodicKnots, readSpline, refineCurve, resampleH,
  sampleSurface, skinRows, splineToPoly, surfGrid, toBezier, toNurbs, uSpec, vSpec, writeSpline,
} from '../geo2/spline.ts';
import { type NewPrim, boundaryEdges, boundaryLoops, edgeGroup, edgeMask, edgePrims, ekey, featureEdges, kedge, rebuild, setEdgeGroup } from '../geo2/topo.ts';
import { bridge, cuspNormals, dissolve, doctor, edgeDivide, edgeLoop, fillHoles, polyPath } from '../geo2/mesh.ts';
import { remesh } from '../geo2/remesh.ts';

const S2 = Math.SQRT1_2, range = (n: number) => Array.from({ length: n }, (_, i) => i);
const primMask = (g: Geometry, pat: string, ctx: CookContext) => groupMask(g, 'prim', pat, ctx.frame, ctx.time);
const hide = (name: string, ...vals: any[]) => ({ hideWhen: (p: Record<string, any>) => !vals.includes(p[name]) });
const h1 = (p: V3, w = 1): H => [p[0] * w, p[1] * w, p[2] * w, w];
const PARAM = ['uniform', 'chord', 'centripetal'], PARAM_L = ['Uniform', 'Chord Length', 'Centripetal'];

/** CVs and NURBS spec of a curve prim: spline curves as stored, polylines / polygons with their points as CVs of order k. */
function curveOf(g: Geometry, pi: number, k: number): { spec: CurveSpec; P: H[] } | null {
  const pr = g.prims[pi], s = readSpline(g, pi), P = cvs(g, pr.pts);
  if (s) return isSurf(s) || checkSpline(s, P.length) ? null : toNurbs(s, P);
  if (P.length < 2 || pr.packed) return null;
  const kk = Math.max(2, Math.min(k, P.length));
  return { spec: { basis: 'nurbs', order: kk, knots: pr.closed ? periodicKnots(P.length, kk) : clampedKnots(P.length, kk), periodic: pr.closed }, P };
}

type Repl = { pts: number[]; closed: boolean; spline?: SplineSpec | null };
/** Rebuilds the prims selected by `group`: fn returns replacement prims (adding points to g) or null to keep the prim. */
function eachPrim(src: Geometry, group: string, ctx: CookContext, fn: (g: Geometry, pi: number) => Repl[] | null): Geometry {
  const g = src.clone(), mask = primMask(g, group, ctx), out: (NewPrim & { spline?: SplineSpec | null })[] = [];
  g.prims.forEach((pr, pi) => {
    const r = mask[pi] ? fn(g, pi) : null;
    if (!r) return void out.push({ ...pr, from: pi });
    for (const q of r) out.push({ ...q, from: pi, spline: q.spline ?? null });
  });
  const res = rebuild(g, out, src.numPoints);
  out.forEach((q, i) => q.spline !== undefined && writeSpline(res, i, q.spline));
  return res;
}
const hullPrim = (g: Geometry, spec: SplineSpec, P: H[]): Repl => ({ ...hullPoints(g, spec, P, carried(g)), spline: spec });

// ================================================================================ spline primitives

defineSop({
  type: 'nurbsprim', label: 'NURBS Primitive', category: 'Primitive', inputs: 0, icon: 'nurbsprim',
  parms: [
    P.menu('primtype', 'Primitive Type', ['circle', 'grid', 'sphere', 'tube'], { menuLabels: ['Circle', 'Grid', 'Sphere', 'Tube'] }),
    P.menu('basis', 'Basis', ['nurbs', 'bezier'], { menuLabels: ['NURBS', 'Bézier'] }),
    P.float('rad', 'Radius', 1, hide('primtype', 'circle', 'sphere', 'tube')), P.float('height', 'Height', 2, hide('primtype', 'tube')),
    P.vec2('size', 'Size', [4, 4], hide('primtype', 'grid')), P.int('rows', 'Rows', 5, hide('primtype', 'grid')), P.int('cols', 'Columns', 5, hide('primtype', 'grid')),
    P.int('order', 'Order', 4, { min: 2, max: 8, ...hide('primtype', 'grid') }), P.vec3('t', 'Center', [0, 0, 0]),
  ],
  help: 'Spline primitives: an exact rational circle (ZX plane), sphere and tube (order 3, weights in Pw), or a flat NURBS / Bézier grid with Rows × Columns hull points (Bézier grids round the counts up to whole segments). The hull is kept as a polyline and the spline description in the "__spline" prim attribute; the viewport draws the smooth curve or surface. Convert turns them into polygons.',
  cook(_, p) {
    const g = new Geometry(), [cx, cy, cz] = p.t, bez = p.basis === 'bezier', quarter = [0, 0.25, 0.5, 0.75, 1];
    const circ: [number, number, number][] = [[1, 0, 1], [1, 1, S2], [0, 1, 1], [-1, 1, S2], [-1, 0, 1], [-1, -1, S2], [0, -1, 1], [1, -1, S2], [1, 0, 1]];
    const knots = (breaks: number[], k: number) => (bez ? breaks : bernsteinKnots(breaks, k));
    if (p.primtype === 'circle') {
      addSpline(g, { basis: p.basis, order: 3, knots: knots(quarter, 3) }, circ.map(([x, z, w]) => h1([cx + x * p.rad, cy, cz + z * p.rad], w)));
      return g;
    }
    let rows: H[][], u: { order: number; knots: number[] }, v: { order: number; knots: number[] };
    if (p.primtype === 'grid') {
      const k = Math.max(2, Math.min(8, p.order)), fit = (n: number) => (bez ? 1 + Math.max(1, Math.ceil((Math.max(2, n) - 1) / (k - 1))) * (k - 1) : Math.max(k, n));
      const nu = fit(p.cols), nv = fit(p.rows), bk = (n: number) => (bez ? range((n - 1) / (k - 1) + 1).map((i) => (i * (k - 1)) / (n - 1)) : clampedKnots(n, k));
      rows = range(nv).map((j) => range(nu).map((i) => h1([cx + (i / (nu - 1) - 0.5) * p.size[0], cy, cz + (j / (nv - 1) - 0.5) * p.size[1]])));
      (u = { order: k, knots: bk(nu) }), (v = { order: k, knots: bk(nv) });
    } else {
      const hh = p.height / 2 / (p.rad || 1);
      const prof: [number, number, number][] = p.primtype === 'sphere' ? [[0, -1, 1], [1, -1, S2], [1, 0, 1], [1, 1, S2], [0, 1, 1]] : [[1, -hh, 1], [1, hh, 1]];
      rows = prof.map(([r, y, wp]) => circ.map(([x, z, wc]) => h1([cx + x * r * p.rad, cy + y * p.rad, cz + z * r * p.rad], wc * wp)));
      u = { order: 3, knots: knots(quarter, 3) };
      v = p.primtype === 'sphere' ? { order: 3, knots: knots([0, 0.5, 1], 3) } : { order: 2, knots: bez ? [0, 1] : [0, 0, 1, 1] };
    }
    addSpline(g, { basis: p.basis, uorder: u.order, vorder: v.order, ucount: rows[0].length, vcount: rows.length, uknots: u.knots, vknots: v.knots }, rows.flat());
    return g;
  },
});

// ================================================================================ conversion and basis edits

defineSop({
  type: 'convert', label: 'Convert', category: 'Curve', inputs: 1, minInputs: 1, icon: 'convert',
  parms: [
    P.group(), P.menu('totype', 'Convert To', ['poly', 'nurbs', 'bezier'], { menuLabels: ['Polygons', 'NURBS', 'Bézier'] }),
    P.int('lod', 'Level of Detail', 8, { min: 1, max: 64, help: 'Divisions per knot span when converting splines to polygons', ...hide('totype', 'poly') }),
    P.int('order', 'Order', 4, { min: 2, max: 8, help: 'Order of curves made from polygons', ...hide('totype', 'nurbs', 'bezier') }),
  ],
  help: 'Converts primitives between polygons, NURBS and Bézier. Splines become polylines / quads with Level of Detail divisions per knot span. Polygons become spline curves using their points as the hull (NURBS: clamped uniform knots, periodic when closed; Bézier: every edge becomes a straight segment, so converting back gives the polygon). NURBS ↔ Bézier is exact: knot spans are extracted as Bézier segments, Béziers get Bernstein knots.',
  cook([src], p, ctx) {
    const lod = Math.max(1, Math.min(64, p.lod)), attrs = carried(src);
    return eachPrim(src, p.group, ctx, (g, pi) => {
      const pr = g.prims[pi], s = readSpline(g, pi), P = cvs(g, pr.pts, attrs);
      if (s && checkSpline(s, P.length)) return null;
      if (s && p.totype === 'poly') return evalPrim(g, s, P, lod, attrs);
      if (s && s.basis === p.totype) return null;
      if (s && !isSurf(s)) { const r = p.totype === 'bezier' ? toBezier(s, P) : toNurbs(s, P); return [hullPrim(g, r.spec, r.P)]; }
      if (s && isSurf(s)) {
        const f = p.totype === 'bezier' ? toBezier : toNurbs, a = mapSurface(s, surfGrid(s, P), 'u', f), b = mapSurface(a.spec, a.grid, 'v', f);
        return [hullPrim(g, { ...b.spec, basis: p.totype }, b.grid)];
      }
      if (p.totype === 'poly' || pr.pts.length < 2 || pr.packed) return null;
      const k = Math.max(2, Math.min(8, p.order));
      if (p.totype === 'nurbs') return [hullPrim(g, curveOf(g, pi, k)!.spec, P)];
      const n = pr.pts.length, segs = pr.closed ? n : n - 1, Q: H[] = [];
      for (let e = 0; e < segs; e++) for (let j = 0; j < k - 1; j++) Q.push(P[e].map((x, d) => x + (P[(e + 1) % n][d] - x) * (j / (k - 1))));
      if (!pr.closed) Q.push(P[n - 1]);
      return [hullPrim(g, { basis: 'bezier', order: k, knots: range(segs + 1).map((i) => i / segs), periodic: pr.closed }, Q)];
    });
  },
});

defineSop({
  type: 'fit', label: 'Fit', category: 'Curve', inputs: 1, minInputs: 1, icon: 'fit',
  parms: [
    P.group(), P.menu('method', 'Method', ['interp', 'approx'], { menuLabels: ['Interpolate Through Points', 'Approximate (Least Squares)'] }),
    P.int('order', 'Order', 4, { min: 2, max: 8 }), P.int('cvs', 'Control Points', 8, { min: 2, ...hide('method', 'approx') }),
    P.menu('param', 'Parameterization', PARAM, { menuLabels: PARAM_L, default: 'chord' }),
  ],
  help: 'Fits a NURBS curve to the points of each polyline or polygon. Interpolate makes a curve through every point (global interpolation, knots by averaging the parameters); Approximate makes a least-squares curve with the given number of control points that still passes through the end points. Parameters follow uniform, chord-length or centripetal spacing. Closed polygons are fitted as a curve that returns to its start point.',
  cook([src], p, ctx) {
    const poly = splineToPoly(src), attrs = carried(poly);
    return eachPrim(poly, p.group, ctx, (g, pi) => {
      const pr = g.prims[pi], Q = cvs(g, pr.closed ? [...pr.pts, pr.pts[0]] : pr.pts, attrs);
      if (pr.packed || Q.length < 2) return null;
      const r = p.method === 'interp' ? interpolate(Q, p.order, p.param) : approximate(Q, p.order, p.cvs, p.param);
      return [hullPrim(g, r.spec, r.P)];
    });
  },
});

defineSop({
  type: 'basis', label: 'Basis', category: 'Curve', inputs: 1, minInputs: 1, icon: 'basis',
  parms: [
    P.group(), P.int('uorder', 'U Order', 4, { min: 2, max: 8 }), P.int('vorder', 'V Order', 4, { min: 2, max: 8, help: 'Surfaces only' }),
    P.menu('spacing', 'Knot Spacing', ['uniform', 'chord'], { menuLabels: ['Uniform', 'Chord Length (of the hull)'] }),
  ],
  help: 'Changes the order and the knot spacing of NURBS curves and surfaces while keeping their hulls (the shape changes, as when reparameterizing in Houdini). Uniform spacing gives clamped uniform knots (uniform periodic knots for closed curves); Chord Length spaces the knots by the hull edge lengths. Bézier primitives only get the new knot spacing; convert them to NURBS to change their order.',
  cook([src], p, ctx) {
    const knots = (k: number, hull: H[], s: CurveSpec) => {
      const n = hull.length;
      if (s.basis === 'bezier') {
        const segs = s.knots.length - 1, t = p.spacing === 'chord' ? fitParams(s.periodic ? [...hull, hull[0]] : hull, 'chord') : null;
        return { order: s.order, knots: range(segs + 1).map((i) => (t ? t[i * (s.order - 1)] : i / segs)) };
      }
      const kk = Math.max(2, Math.min(k, n));
      if (s.periodic || p.spacing !== 'chord') return { order: kk, knots: s.periodic ? periodicKnots(n, kk) : clampedKnots(n, kk) };
      const t = fitParams(hull, 'chord'), U = Array(kk).fill(0);
      for (let j = 1; j < n - kk + 1; j++) U.push(t.slice(j, j + kk - 1).reduce((a, b) => a + b, 0) / (kk - 1));
      return { order: kk, knots: [...U, ...Array(kk).fill(1)] };
    };
    return eachPrim(src, p.group, ctx, (g, pi) => {
      const pr = g.prims[pi], s = readSpline(g, pi), P = cvs(g, pr.pts);
      if (!s || checkSpline(s, P.length)) return null;
      if (!isSurf(s)) return [{ pts: pr.pts, closed: pr.closed, spline: { ...s, ...knots(p.uorder, P, s) } }];
      const G = surfGrid(s, P), u = knots(p.uorder, G.slice(0, s.ucount), uSpec(s)), v = knots(p.vorder, range(s.vcount).map((j) => G[j * s.ucount]), vSpec(s));
      return [{ pts: pr.pts, closed: pr.closed, spline: { ...s, uorder: u.order, uknots: u.knots, vorder: v.order, vknots: v.knots } }];
    });
  },
});

defineSop({
  type: 'refine', label: 'Refine', category: 'Curve', inputs: 1, minInputs: 1, icon: 'refine',
  parms: [
    P.group(), P.menu('mode', 'Mode', ['subdivide', 'insert'], { menuLabels: ['Subdivide Every Span', 'Insert Knots at U'] }),
    P.int('divs', 'Divisions', 1, { min: 1, max: 16, help: 'New knots per knot span', ...hide('mode', 'subdivide') }),
    P.string('uvalues', 'U Values', '0.5', { help: 'Space separated, 0..1 over the domain', ...hide('mode', 'insert') }),
    P.menu('dir', 'Surface Direction', ['uv', 'u', 'v'], { menuLabels: ['U and V', 'U', 'V'] }),
  ],
  help: 'Adds control points without changing the shape (Boehm knot insertion). Subdivide inserts evenly spaced knots into every knot span; Insert adds knots at the given normalized U positions (up to multiplicity order − 1). Bézier segments are split (de Casteljau). Closed NURBS curves come out open, with their wrapped control points made explicit.',
  cook([src], p, ctx) {
    const us = (s: CurveSpec, n: number): number[] => {
      if (p.mode === 'insert') return String(p.uvalues).trim().split(/[\s,]+/).filter(Boolean).map(Number).filter((x) => x > 0 && x < 1);
      const f = s.basis === 'bezier' ? s.knots : s.knots.slice(s.order - 1, (s.periodic ? n + s.order - 1 : n) + 1), a = f[0], b = f[f.length - 1], brk = [...new Set(f)];
      return brk.slice(0, -1).flatMap((x, i) => range(p.divs).map((j) => (x + ((brk[i + 1] - x) * (j + 1)) / (p.divs + 1) - a) / (b - a)));
    };
    const ref = (c: CurveSpec, Q: H[]) => refineCurve(c, Q, us(c, Q.length));
    return eachPrim(src, p.group, ctx, (g, pi) => {
      const s = readSpline(g, pi), P = cvs(g, g.prims[pi].pts);
      if (!s || checkSpline(s, P.length)) return null;
      if (!isSurf(s)) { const r = ref(s, P); return [hullPrim(g, r.spec, r.P)]; }
      let r = { spec: s, grid: surfGrid(s, P) };
      if (p.dir !== 'v') r = mapSurface(r.spec, r.grid, 'u', ref);
      if (p.dir !== 'u') r = mapSurface(r.spec, r.grid, 'v', ref);
      return [hullPrim(g, r.spec, r.grid)];
    });
  },
});

// ================================================================================ surfaces from curves

/** Rows of compatible CVs from curve prims; incompatible curves are resampled by arc length to a common count. */
function curveRows(g: Geometry, prims: number[], uorder: number, ctx: CookContext): { rows: H[][]; u: CurveSpec } | null {
  const cs = prims.map((pi) => curveOf(g, pi, uorder)).filter((c) => c !== null);
  if (cs.length < 2) return null;
  const key = (c: { spec: CurveSpec; P: H[] }) => JSON.stringify([c.spec.order, c.spec.knots, !!c.spec.periodic, c.P.length, c.P[0].length]);
  if (cs.every((c) => key(c) === key(cs[0]))) return { rows: cs.map((c) => c.P), u: cs[0].spec };
  // shortcut: incompatible curves are resampled into hulls (approximate); make them compatible upstream (same CV count / Refine) for exact skins
  ctx.warn('Curves differ in order, knots or point count: resampled to a common hull');
  const closed = cs.every((c) => c.spec.periodic), m = Math.max(...cs.map((c) => c.P.length)), k = Math.max(2, Math.min(uorder, m));
  const rows = cs.map((c) => { const t = new Geometry(), q = evalPrim(t, c.spec, c.P.map((h) => h.slice(0, 4)), 8, [])[0]; return resampleH(cvs(t, q.pts, []), closed, m); });
  return { rows, u: { basis: 'nurbs', order: k, knots: closed ? periodicKnots(m, k) : clampedKnots(m, k), periodic: closed } };
}

const surfOut = () => [P.menu('output', 'Output', ['nurbs', 'poly'], { menuLabels: ['NURBS Surface', 'Polygons'] }), P.int('lod', 'Level of Detail', 6, { min: 1, max: 32, ...hide('output', 'poly') })];
function emitSurface(spec: SurfSpec, grid: H[], p: Record<string, any>): Geometry {
  const out = new Geometry();
  if (p.output !== 'poly') return addSpline(out, spec, grid), out;
  const { pts, nu, nv } = sampleSurface(spec, grid, Math.max(1, Math.min(32, p.lod))), ids = pts.map((h) => addH(out, h, []));
  for (const q of gridQuads(ids, nu, nv, spec.uperiodic, spec.vperiodic)) out.addPrim(q);
  return out;
}

defineSop({
  type: 'skin', label: 'Skin', category: 'Curve', inputs: 1, minInputs: 1, icon: 'skin',
  parms: [
    P.group(), P.toggle('interp', 'Interpolate Through Curves', true), P.int('vorder', 'V Order', 4, { min: 2, max: 8 }),
    P.int('uorder', 'U Order (polylines)', 4, { min: 2, max: 8, help: 'Order along polyline inputs, whose points become hull points' }), ...surfOut(),
  ],
  help: 'Builds one surface across the input curves, in prim order. Spline curves with matching order, knots and point count are skinned exactly (their hulls become the surface rows); polylines use their points as hull points; other combinations are resampled to a common hull. Interpolate makes the surface pass through every curve (shared chord-length parameters across the curves); otherwise the curves are the V hull and only the first and last are touched. Two curves give a ruled (loft) surface.',
  cook([src], p, ctx) {
    const mask = primMask(src, p.group, ctx), r = curveRows(src, range(src.prims.length).filter((i) => mask[i]), p.uorder, ctx);
    if (!r) throw new Error('Skin needs at least two curves');
    const s = skinRows(r.rows.map((row) => row.map((h) => h.slice(0, 4))), r.u, p.vorder, p.interp);
    return emitSurface(s.spec, s.grid, p);
  },
});

/** Points and unit tangents at m arc-length stations along a polyline. */
function stations(C: V3[], m: number): { p: V3[]; t: V3[] } {
  const cum = [0], p: V3[] = [], t: V3[] = [];
  for (let i = 1; i < C.length; i++) cum.push(cum[i - 1] + dist(C[i - 1], C[i]));
  const L = cum[cum.length - 1];
  for (let j = 0; j < m; j++) {
    const s = (L * j) / Math.max(1, m - 1);
    let i = 0;
    while (i < C.length - 2 && cum[i + 1] < s) i++;
    const f = cum[i + 1] > cum[i] ? (s - cum[i]) / (cum[i + 1] - cum[i]) : 0;
    p.push(madd(C[i], sub(C[i + 1], C[i]), f)), t.push(norm(sub(C[i + 1], C[i])));
  }
  return { p, t };
}

defineSop({
  type: 'rails', label: 'Rails', category: 'Curve', inputs: 2, minInputs: 2, inputLabels: ['Cross Section', 'Rails (two curves)'], icon: 'rails',
  parms: [
    P.int('stations', 'Stations', 10, { min: 2, max: 500 }), P.toggle('scale', 'Scale to Rails', true, { help: 'Scale the section so its end points sit on both rails' }),
    P.int('vorder', 'V Order', 4, { min: 2, max: 8 }), P.int('uorder', 'U Order (polyline section)', 4, { min: 2, max: 8 }), ...surfOut(),
  ],
  help: 'Sweeps a cross-section between two rail curves: at each station the section is turned so its first and last points lie along the line from rail 1 to rail 2, its plane faces along the rails, and (optionally) it is scaled to their distance. The stations become the hull rows of a NURBS surface that interpolates them, or polygons. A closed section uses the point farthest from its first point as the second anchor.',
  cook([sec, rl], p) {
    const c = sec.prims.length ? curveOf(sec, 0, p.uorder) : null;
    if (!c) throw new Error('Connect a cross-section curve to the first input');
    const rp = splineToPoly(rl), R = rp.prims.filter((pr) => pr.pts.length >= 2).slice(0, 2).map((pr) => pr.pts.map((i) => v3(rp.P, i)));
    if (R.length < 2) throw new Error('The second input needs two rail curves');
    const m = Math.max(2, Math.min(500, p.stations)), A = stations(R[0], m), B = stations(R[1], m), pos = c.P.map(dehom);
    const a = pos[0], far = c.spec.periodic ? pos.reduce((f, q) => (dist(q, a) > dist(f, a) ? q : f)) : pos[pos.length - 1];
    const Ls = dist(far, a), xs = norm(sub(far, a)), nz = norm(newell(pos));
    if (!Ls) throw new Error('The cross section needs two distinct end points');
    const zs = len(nz) && Math.abs(dot(nz, xs)) < 0.999 ? norm(madd(nz, xs, -dot(nz, xs))) : perp(xs), ys = cross(zs, xs);
    const local = pos.map((q) => { const d = sub(q, a); return [dot(d, xs), dot(d, ys), dot(d, zs)] as V3; });
    const rows = range(m).map((j) => {
      const o = A.p[j], Xr = sub(B.p[j], o), xr = norm(Xr), T = add(A.t[j], B.t[j]), z0 = madd(T, xr, -dot(T, xr)), zr = len(z0) > 1e-9 ? norm(z0) : perp(xr), yr = cross(zr, xr);
      const k = p.scale ? len(Xr) / Ls : 1;
      return local.map((q, i) => h1(add(o, mul(add(add(mul(xr, q[0]), mul(yr, q[1])), mul(zr, q[2])), k)), c.P[i][3]));
    });
    const s = skinRows(rows, c.spec, p.vorder, true);
    return emitSurface(s.spec, s.grid, p);
  },
});

// ================================================================================ edge groups

defineSop({
  type: 'groupedges', label: 'Group Edges', category: 'Group', inputs: 1, minInputs: 1, icon: 'groupedges',
  parms: [
    P.string('groupname', 'Group Name', 'edges1'), P.string('basegroup', 'Base Edges', '', { help: 'Edge pattern: p3-4 p7-8 (pairs), p1-2-3 (paths), edge group names, * (all), ^ to remove. Empty = all edges' }),
    P.toggle('boundary', 'Keep Boundary Edges', false), P.toggle('feature', 'Keep Feature Edges', false), P.float('angle', 'Feature Angle', 30, { min: 0, max: 180, hideWhen: (p) => !p.feature }),
    P.toggle('bypoints', 'Keep by Point Group', false), P.string('pointgroup', 'Point Group', '', { hideWhen: (p) => !p.bypoints }),
    P.menu('mergeop', 'Merge Op', ['replace', 'union', 'intersect', 'subtract'], { menuLabels: ['Replace Existing', 'Union with Existing', 'Intersect with Existing', 'Subtract from Existing'] }),
  ],
  help: 'Creates an edge group (Group Create in edge mode). Edges start from the Base Edges pattern (all edges when empty) and are narrowed by each enabled filter: boundary edges (used by one polygon), feature edges (faces meet at more than the angle; non-manifold edges count too), or edges whose two points are in a point group. Edge groups are stored as the detail value "edgegroup:<name>" (point pairs, see the spreadsheet); edge fields of other nodes accept the group name.',
  cook([src], p, ctx) {
    if (!p.groupname) throw new Error('Group Name is empty');
    const g = src.clone(), ep = edgePrims(g), epc = edgePrims(g, true);
    let sel = String(p.basegroup).trim() ? edgeMask(g, p.basegroup, ep) : new Set(ep.keys());
    const keep = (ks: Iterable<number>) => { const s = new Set(ks); sel = new Set([...sel].filter((k) => s.has(k))); };
    if (p.boundary) keep(boundaryEdges(epc));
    if (p.feature) keep(featureEdges(g, p.angle, epc));
    if (p.bypoints) { const m = groupMask(g, 'point', p.pointgroup, ctx.frame, ctx.time); keep([...sel].filter((k) => kedge(k).every((v) => m[v]))); }
    const old = new Set((edgeGroup(g, p.groupname) ?? []).map(([a, b]) => ekey(a, b)));
    const res = p.mergeop === 'union' ? [...old, ...sel] : p.mergeop === 'intersect' ? [...sel].filter((k) => old.has(k)) : p.mergeop === 'subtract' ? [...old].filter((k) => !sel.has(k)) : sel;
    setEdgeGroup(g, p.groupname, new Set(res));
    return g;
  },
});

// ================================================================================ modeling

const edgeParm = (name: string, label: string, help = '') => P.string(name, label, '', { help: 'Edge pattern: p3-4 p7-8, p1-2-3, edge group names, *. ' + help });

defineSop({
  type: 'polysplit', label: 'PolySplit (Edge Loop)', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polysplit',
  parms: [edgeParm('splitloc', 'Start Edges', 'A loop is inserted across the quad strip of each edge.'), P.int('numloops', 'Number of Loops', 1, { min: 1, max: 64 }), P.float('edgepercentage', 'Edge Percentage', 0.5, { min: 0, max: 1, hideWhen: (p) => p.numloops > 1 })],
  help: 'Inserts edge loops: starting at each given edge, it walks across quads through their opposite edges in both directions (until a boundary, a non-quad, or back to the start) and splits every crossed quad. Edge Percentage places a single loop along the start edge (from its first point); several loops are spaced evenly. Polygons at the ends of the strip get the new points on their edges, so the mesh stays watertight.',
  cook([src], p, ctx) {
    const starts = [...edgeMask(src, p.splitloc, edgePrims(src, true))];
    if (!starts.length) { ctx.warn('No start edges: enter an edge such as p0-1'); return src; }
    const n = Math.max(1, p.numloops), t = Math.min(0.999, Math.max(0.001, p.edgepercentage));
    return edgeLoop(src, starts, n === 1 ? [t] : range(n).map((i) => (i + 1) / (n + 1))).geo;
  },
});

defineSop({
  type: 'edgedivide', label: 'Edge Divide', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'edgedivide',
  parms: [edgeParm('group', 'Edges', 'Empty divides all edges.'), P.int('numdivs', 'Divisions', 2, { min: 2, max: 256 })],
  help: 'Divides edges into equal segments by inserting points; every polygon or polyline using an edge gets the new points, so neighbouring faces stay connected. Point attributes are interpolated.',
  cook([src], p) {
    const ep = edgePrims(src), keys = String(p.group).trim() ? edgeMask(src, p.group, ep) : ep.keys();
    return edgeDivide(src, keys, Math.max(2, Math.min(256, p.numdivs)));
  },
});

defineSop({
  type: 'dissolve', label: 'Dissolve', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'dissolve',
  parms: [
    P.menu('grouptype', 'Group Type', ['edges', 'points'], { menuLabels: ['Edges', 'Points'] }),
    P.string('group', 'Group', '', { help: 'Edges: p3-4 pairs or edge groups. Points: a point group pattern' }),
    P.toggle('coline', 'Remove Inline Points', true, { help: 'Remove points left with two collinear edges' }),
  ],
  help: 'Removes edges and merges the polygons on both sides into one polygon. Dissolving points removes all their edges, so the faces around each point merge and the point disappears. Face sets that would enclose a hole are left alone (with a warning). Remove Inline Points also drops points of the dissolved edges left between two collinear edges.',
  cook([src], p, ctx) {
    const ep = edgePrims(src, true);
    let keys: Set<number>;
    if (p.grouptype === 'points') { const m = groupMask(src, 'point', p.group, ctx.frame, ctx.time); keys = new Set([...ep.keys()].filter((k) => kedge(k).some((v) => m[v]))); }
    else keys = edgeMask(src, p.group, ep);
    if (!keys.size) return src;
    const r = dissolve(src, keys, p.coline);
    if (r.failed) ctx.warn(`${r.failed} face set(s) not merged (they would enclose a hole or have inconsistent winding)`);
    return r.geo;
  },
});

/** The boundary loop through the first edge of a pattern, or null. */
function loopOf(g: Geometry, pattern: string, loops: number[][]): number[] | null {
  const k = [...edgeMask(g, pattern, edgePrims(g, true))][0];
  return k === undefined ? null : loops.find((l) => l.some((v, i) => ekey(v, l[(i + 1) % l.length]) === k)) ?? null;
}

defineSop({
  type: 'polybridge', label: 'PolyBridge', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polybridge',
  parms: [
    edgeParm('srcgroup', 'Source Loop', 'Any edge of the first boundary loop. Empty: pick automatically.'), edgeParm('dstgroup', 'Destination Loop', 'Any edge of the second boundary loop.'),
    P.int('divisions', 'Divisions', 1, { min: 1, max: 100 }), P.int('twist', 'Twist', 0, { help: 'Shifts which points are connected' }),
  ],
  help: 'Connects two boundary loops (holes or open ends) with a band of quads, wound consistently with the faces on both sides. Each loop is given by any of its edges; empty fields pick the closest loops on different pieces (or the two closest loops of one piece). The pairing starts at the closest alignment and can be shifted with Twist; Divisions adds rows in between. Loops with different point counts are joined with triangles.',
  cook([src], p, ctx) {
    const loops = boundaryLoops(src);
    const pick = (pat: string) => (String(pat).trim() ? loopOf(src, pat, loops) ?? (ctx.warn(`"${pat}" is not on a boundary loop`), null) : null);
    let A = pick(p.srcgroup), B = pick(p.dstgroup);
    if (!A || !B) {
      const comp = connectedComponents(src), piece = new Map<number, number>();
      src.prims.forEach((pr, pi) => pr.pts.forEach((v) => piece.set(v, comp[pi])));
      const cen = loops.map((l) => mul(l.reduce((s, v) => add(s, v3(src.P, v)), [0, 0, 0] as V3), 1 / l.length));
      let best: [number, number] | null = null, bd = Infinity;
      for (let i = 0; i < loops.length; i++)
        for (let j = 0; j < loops.length; j++) {
          if (i === j || (A && loops[i] !== A) || (B && loops[j] !== B)) continue;
          const d = dist(cen[i], cen[j]) + (piece.get(loops[i][0]) === piece.get(loops[j][0]) ? 1e9 : 0);
          if (d < bd) (bd = d), (best = [i, j]);
        }
      if (!best) { ctx.warn('Need two boundary loops to bridge'); return src; }
      (A = loops[best[0]]), (B = loops[best[1]]);
    }
    if (A === B) { ctx.warn('Source and destination are the same loop'); return src; }
    return bridge(src, A, B, Math.max(1, Math.min(100, p.divisions)), p.twist);
  },
});

defineSop({
  type: 'polyfill', label: 'PolyFill', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polyfill',
  parms: [
    P.menu('fillmode', 'Fill Mode', ['quads', 'single', 'fan'], { menuLabels: ['Quadrilaterals', 'Single Polygon', 'Triangle Fan'] }),
    edgeParm('group', 'Holes', 'Any edge of each hole to fill. Empty fills every hole.'),
  ],
  help: 'Fills holes (boundary loops) with polygons wound to match the surrounding faces: one polygon per hole, a fan of triangles around a new center point, or ladder quads across the hole (a triangle closes odd loops).',
  cook([src], p) {
    let loops = boundaryLoops(src);
    if (String(p.group).trim()) { const ks = edgeMask(src, p.group, edgePrims(src, true)); loops = loops.filter((l) => l.some((v, i) => ks.has(ekey(v, l[(i + 1) % l.length])))); }
    return loops.length ? fillHoles(src, loops, p.fillmode) : src;
  },
});

defineSop({
  type: 'polypath', label: 'PolyPath', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polypath',
  parms: [P.toggle('closeloops', 'Close Loops', true, { help: 'Paths that return to their start become closed polygons' })],
  help: 'Joins polylines that meet end to end into the longest possible paths, and breaks them where three or more meet. Closed polygons pass through unchanged.',
  cook: ([src], p) => polyPath(src, p.closeloops),
});

defineSop({
  type: 'polydoctor', label: 'PolyDoctor', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polydoctor',
  parms: [P.toggle('repair', 'Delete Degenerate Primitives', true), P.float('tol', 'Area Tolerance', 1e-10, { help: 'Polygons with twice this area or less are degenerate' })],
  help: 'Repairs and diagnoses meshes. Repeated consecutive vertices are removed; degenerate primitives (fewer than three distinct points, ~zero area, one-point polylines) are deleted or put in the "degenerate" prim group. Problems are reported as groups: non-manifold edges (edge group and prim group "nonmanifold"), non-manifold points whose faces form more than one fan (point group "nonmanifold"), and edges whose two faces wind the same way (edge group "badwinding"). The warning badge lists the counts.',
  cook([src], p, ctx) {
    const r = doctor(src, { repair: p.repair, eps: Math.max(0, p.tol) }), bad = Object.entries(r.report).filter(([, n]) => n);
    if (bad.length) ctx.warn(bad.map(([k, n]) => `${n} ${k}`).join(', '));
    return r.geo;
  },
});

defineSop({
  type: 'knife', label: 'Knife', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'knife',
  parms: [
    P.group(), P.menu('keep', 'Keep', ['both', 'above', 'below'], { menuLabels: ['Both Sides', 'Above the Plane', 'Below the Plane'] }),
    P.vec3('origin', 'Origin', [0, 0, 0]), P.vec3('dir', 'Direction', [0, 1, 0]), P.string('cutgroup', 'Cut Edge Group', 'cut', { help: 'Edge group of the new edges along the cut (empty: none)' }),
  ],
  help: 'Cuts polygons with a plane and keeps both halves (or one side), splitting faces exactly along the plane with shared new points (the Clip node does the cutting). The edges along the cut are written to an edge group for later nodes.',
  cook([src], p, ctx) {
    const clip = registry.get(defKey('sop', 'clip'));
    if (!clip?.cook) throw new Error('Knife needs the Clip node type');
    const g = clip.cook([src], { group: p.group, clipop: p.keep, origin: p.origin, dist: 0, dir: p.dir, newg: false, above: '', below: '' }, ctx) as Geometry;
    if (!p.cutgroup) return g;
    const n = norm(p.dir as V3), o = dot(p.origin as V3, n), eps = 1e-7 * Math.max(1, g.bbox().max.distanceTo(g.bbox().min));
    setEdgeGroup(g, p.cutgroup, [...edgePrims(g).keys()].filter((k) => kedge(k).every((v) => Math.abs(dot(v3(g.P, v), n) - o) <= eps)));
    return g;
  },
});

defineSop({
  type: 'remesh', label: 'Remesh', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'remesh',
  parms: [
    P.float('targetsize', 'Target Edge Length', 0.2, { min: 0 }), P.int('iterations', 'Iterations', 4, { min: 1, max: 20 }),
    P.toggle('usefeature', 'Keep Feature Edges', true), P.float('featureangle', 'Feature Angle', 40, { min: 0, max: 180, hideWhen: (p) => !p.usefeature }),
    edgeParm('hardedges', 'Hard Edges', 'Edges to keep as lines.'),
  ],
  help: 'Rebuilds polygon surfaces as evenly sized triangles (isotropic remeshing): each iteration splits edges longer than 4/3 of the target, collapses edges shorter than 4/5 of it (only where the mesh stays manifold and no triangle flips), flips edges toward valence 6, and relaxes points along the surface (projected back onto the input). Boundary edges, feature edges (faces meeting at more than the angle) and Hard Edges stay as fixed lines: they are split but not moved.',
  cook([src], p) {
    if (!(p.targetsize > 0)) throw new Error('Target Edge Length must be positive');
    const g = splineToPoly(src), keep = edgeMask(g, p.hardedges, edgePrims(g, true));
    if (p.usefeature) for (const k of featureEdges(g, p.featureangle)) keep.add(k);
    const area = g.prims.reduce((s, pr, i) => s + (pr.closed ? g.primNormal(i).length() / 2 : 0), 0);
    if (area / (p.targetsize * p.targetsize * 0.43) > 2e5) throw new Error('Target edge length too small (over 200k triangles)');
    return remesh(g, p.targetsize, Math.max(1, Math.min(20, p.iterations)), keep);
  },
});

defineSop({
  type: 'edgecusp', label: 'Edge Cusp', category: 'Attribute', inputs: 1, minInputs: 1, icon: 'edgecusp',
  parms: [P.float('cuspangle', 'Cusp Angle', 30, { min: 0, max: 180 }), edgeParm('group', 'Hard Edges', 'Always cusped, whatever the angle.')],
  help: 'Writes vertex normals (vertex attribute N) that are smooth across gentle edges and split at sharp ones: faces meeting at more than the cusp angle, and the Hard Edges, get separate normals on each side, so hard-surface models shade crisply without splitting points.',
  cook([src], p) {
    const g = src.clone();
    g.vertexAttribs.N = { size: 3, data: cuspNormals(g, p.cuspangle, edgeMask(g, p.group, edgePrims(g, true))) };
    return g;
  },
});

// ================================================================================ icons, shelf tools, examples

const GEO = '#8fc4ff', MOD = '#ffd27a', ATTR = '#9df0a6';
const ICONS: Record<string, [string, string]> = {
  nurbsprim: ['<circle cx="12" cy="12" r="7"/><path d="M5 5h14v14H5z" stroke-dasharray="2 2"/>', GEO],
  convert: ['<path d="M4 16c3-8 6-8 8-4s5 4 8-4"/><path d="M4 20h4l4-4 4 4h4" stroke-dasharray="2 1.5"/>', MOD],
  fit: ['<path d="M3 17C7 5 12 19 21 7"/><circle cx="5" cy="12" r="1.2"/><circle cx="10" cy="13" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="20" cy="9" r="1.2"/>', MOD],
  basis: ['<path d="M3 19c4 0 4-14 9-14s5 14 9 14"/><path d="M3 21h18M8 21v-2M12 21v-2M16 21v-2"/>', MOD],
  refine: ['<path d="M4 18C8 4 14 22 20 6"/><path d="M4 18L7 8l5 8 5-10h3" stroke-dasharray="2 1.5"/>', MOD],
  skin: ['<path d="M4 7c4-3 12-3 16 0M4 12c4-3 12-3 16 0M4 17c4-3 12-3 16 0"/><path d="M4 7v10M20 7v10" stroke-dasharray="2 2"/>', MOD],
  rails: ['<path d="M4 20C6 12 6 8 4 4M20 20c-2-8-2-12 0-16"/><path d="M5 16c4-3 10-3 14 0M5 9c4-3 10-3 14 0"/>', MOD],
  groupedges: ['<path d="M4 18l8-12 8 12z" stroke-dasharray="3 2"/><path d="M4 18h16" stroke-width="2.6"/>', ATTR],
  polysplit: ['<rect x="4" y="4" width="16" height="16"/><path d="M12 4v16" stroke-dasharray="3 2"/>', MOD],
  edgedivide: ['<path d="M4 18L20 6"/><circle cx="9.3" cy="14" r="1.4"/><circle cx="14.7" cy="10" r="1.4"/>', MOD],
  dissolve: ['<rect x="4" y="4" width="16" height="16"/><path d="M12 4v16" stroke-dasharray="1 3"/>', MOD],
  polybridge: ['<ellipse cx="6" cy="12" rx="2" ry="6"/><ellipse cx="18" cy="12" rx="2" ry="6"/><path d="M6 6h12M6 18h12"/>', MOD],
  polyfill: ['<path d="M5 8l7-4 7 4v8l-7 4-7-4z"/><path d="M5 8l7 4 7-4M12 12v8"/>', MOD],
  polypath: ['<path d="M4 18l5-8 5 6 6-10"/><circle cx="9" cy="10" r="1.3"/><circle cx="14" cy="16" r="1.3"/>', MOD],
  polydoctor: ['<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>', MOD],
  knife: ['<path d="M4 20L20 4"/><path d="M14 4l6 6-3 1z"/><path d="M3 12h18" stroke-dasharray="2 2"/>', MOD],
  remesh: ['<path d="M4 19l4-7 4 7 4-7 4 7zM8 12l4-7 4 7"/><path d="M8 12h8"/>', MOD],
  edgecusp: ['<path d="M4 18l8-12 8 12"/><path d="M8 12l-3-2M16 12l3-2"/>', ATTR],
};
for (const [name, [svg, color]] of Object.entries(ICONS)) registerIcon(name, svg, color);

const tool = (shelf: string, label: string, type: string) => registerShelfTool({ shelf, label, icon: type, requires: `sop/${type}`, run: (app) => void appendToObject(app, type) });
for (const t of ['circle', 'sphere', 'grid'])
  registerShelfTool({ shelf: 'Create', label: `NURBS ${t[0].toUpperCase() + t.slice(1)}`, icon: 'nurbsprim', requires: 'sop/nurbsprim', run: (app) => void createSop(app, 'nurbsprim', { primtype: t }) });
for (const [label, type] of [['Fit Curve', 'fit'], ['Skin', 'skin'], ['Rails', 'rails'], ['Convert', 'convert'], ['Refine', 'refine'], ['Remesh', 'remesh'], ['Knife', 'knife']]) tool('Model', label, type);
for (const [label, type] of [['Edge Loop', 'polysplit'], ['Edge Divide', 'edgedivide'], ['Dissolve', 'dissolve'], ['PolyBridge', 'polybridge'], ['PolyFill', 'polyfill'], ['PolyPath', 'polypath'], ['PolyDoctor', 'polydoctor'], ['Edge Cusp', 'edgecusp']]) tool('Polygon', label, type);

examples['NURBS surfaces'] = (s) =>
  buildObject(s, 'nurbs_surfaces', {
    profile1: { type: 'curve', x: 0, y: 0, parms: { coords: '-2,0,-1.5 -1,0.6,-1.5 0,0.1,-1.5 1,0.7,-1.5 2,0,-1.5' } },
    profile2: { type: 'curve', x: 160, y: 0, parms: { coords: '-2,0.5,0 -1,1.5,0 0,1,0 1,1.6,0 2,0.6,0' } },
    profile3: { type: 'curve', x: 320, y: 0, parms: { coords: '-2,0,1.5 -1,0.5,1.5 0,-0.2,1.5 1,0.6,1.5 2,0,1.5' } },
    merge1: { type: 'merge', x: 160, y: 70, inputs: ['profile1', 'profile2', 'profile3'] },
    fit1: { type: 'fit', x: 160, y: 140, parms: { order: 4 }, inputs: ['merge1'] },
    skin1: { type: 'skin', x: 160, y: 210, parms: { vorder: 3 }, inputs: ['fit1'] },
    sphere1: { type: 'nurbsprim', x: 400, y: 140, parms: { primtype: 'sphere', rad: 0.8, t: [0, 1.2, -3.5] } },
    convert1: { type: 'convert', x: 0, y: 280, parms: { totype: 'poly', lod: 6 }, inputs: ['skin1'] },
    xform1: { type: 'xform', x: 0, y: 350, parms: { t: [0, 0, 4] }, inputs: ['convert1'] },
    merge2: { type: 'merge', x: 200, y: 420, inputs: ['skin1', 'sphere1', 'xform1'] },
  });

examples['Remesh and bridge'] = (s) =>
  buildObject(s, 'remesh_bridge', {
    tube1: { type: 'tube', x: 0, y: 0, parms: { rad1: 0.6, rad2: 0.6, height: 1, rows: 2, cols: 16, cap: false } },
    tube2: { type: 'tube', x: 180, y: 0, parms: { rad1: 0.35, rad2: 0.35, height: 0.8, rows: 2, cols: 16, cap: false, t: [0.4, 2.2, 0] } },
    merge1: { type: 'merge', x: 90, y: 70, inputs: ['tube1', 'tube2'] },
    polybridge1: { type: 'polybridge', x: 90, y: 140, parms: { divisions: 6, twist: 2 }, inputs: ['merge1'] },
    polyfill1: { type: 'polyfill', x: 90, y: 210, parms: { fillmode: 'quads' }, inputs: ['polybridge1'] },
    remesh1: { type: 'remesh', x: 90, y: 280, parms: { targetsize: 0.12, iterations: 4 }, inputs: ['polyfill1'] },
    color1: { type: 'color', x: 90, y: 350, parms: { class: 'prim', colortype: 'random', seed: 3 }, inputs: ['remesh1'] },
  });
