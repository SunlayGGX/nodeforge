// Node pack sop_model2: curve tools, generators and heavy modeling SOPs (boolean, voronoi fracture, reduce …).
import { Geometry } from '../core/geometry.ts';
import { composeSRT, defineSop, evalRamp, P, registry, type Ramp } from '../core/scene.ts';
import { groupMask } from '../core/groups.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, createSop, registerShelfTool } from '../ui/shelf_registry.ts';
import { copyPoint } from './sop_core.ts';
import { splineToPoly } from '../geo2/spline.ts';
import { type V3, add, bboxDiag, cross, dist, dot, fixTJunctions, len, lerpPoint, madd, mul, newell, norm, perp, rotate, soupToGeometry, sub, triangulate, v3, withPrims } from '../geo/vec.ts';
import { cpoly, csg, type CPoly, type CsgOp } from '../geo/csg.ts';
import { convexHull, mergeCoplanar } from '../geo/hull.ts';
import { delaunay } from '../geo/delaunay.ts';
import { qemReduce } from '../geo/qem.ts';
import { voronoiCells, type CellPoly } from '../geo/voronoi.ts';
import { glyph } from '../geo/font.ts';
import { TEAPOT_PATCHES, TEAPOT_VERTS } from '../geo/teapot.ts';

const TAU = Math.PI * 2, DEG = Math.PI / 180;
const flatRamp = (): Ramp => ({ color: false, keys: [{ t: 0, v: 1 }, { t: 1, v: 1 }] });
const primPts = (g: Geometry, pi: number) => g.prims[pi].pts.map((i) => v3(g.P, i));

/** Number of edges not shared by exactly two closed polygons. */
function openEdges(g: Geometry): number {
  const cnt = new Map<string, number>();
  for (const p of g.prims) {
    if (!p.closed) continue;
    p.pts.forEach((a, k) => { const b = p.pts[(k + 1) % p.pts.length], key = a < b ? a + ',' + b : b + ',' + a; cnt.set(key, (cnt.get(key) ?? 0) + 1); });
  }
  let n = 0;
  for (const c of cnt.values()) if (c !== 2) n++;
  return n;
}

// ================================================================================ curves

/** Arc-length sampler over a prim's vertices; `at(s)` adds an interpolated point (all attributes) at arc length s. */
function sampler(g: Geometry, pts0: number[], closed: boolean) {
  const pts = closed ? [...pts0, pts0[0]] : pts0, cum = [0];
  for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + dist(v3(g.P, pts[k - 1]), v3(g.P, pts[k])));
  const L = cum[cum.length - 1];
  const at = (s: number) => {
    if (closed && L > 0) s = ((s % L) + L) % L;
    s = Math.min(L, Math.max(0, s));
    let lo = 0, hi = pts.length - 2;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1; }
    const seg = cum[lo + 1] - cum[lo];
    return lerpPoint(g, pts[lo], pts[lo + 1], seg > 0 ? (s - cum[lo]) / seg : 0);
  };
  return { cum, L, at };
}

function catmullRom(pts: V3[], closed: boolean, divs: number): V3[] {
  const n = pts.length, out: V3[] = [];
  const at = (i: number) => (closed ? pts[((i % n) + n) % n] : pts[Math.min(n - 1, Math.max(0, i))]);
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    for (let k = 0; k < divs; k++) {
      const t = k / divs, t2 = t * t, t3 = t2 * t;
      out.push([0, 1, 2].map((c) => 0.5 * (2 * p1[c] + (p2[c] - p0[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (3 * p1[c] - p0[c] - 3 * p2[c] + p3[c]) * t3)) as V3);
    }
  }
  if (!closed) out.push(pts[n - 1]);
  return out;
}

/** Parallel-transport frames along a polyline: unit tangents T, normals N, arc length s per vertex, total length L. Null when degenerate. */
export function curveFrames(C: V3[], closed: boolean, up?: V3): { T: V3[]; N: V3[]; s: number[]; L: number } | null {
  const n = C.length, segs = closed ? n : n - 1;
  if (n < 2) return null;
  const d: V3[] = [];
  for (let i = 0; i < segs; i++) d.push(norm(sub(C[(i + 1) % n], C[i])));
  for (let i = 1; i < segs; i++) if (!len(d[i])) d[i] = d[i - 1];
  for (let i = segs - 2; i >= 0; i--) if (!len(d[i])) d[i] = d[i + 1];
  if (!len(d[0])) return null;
  const T = C.map((_, i) => {
    const a = closed ? d[(i - 1 + n) % n] : d[Math.max(0, i - 1)], b = closed ? d[i] : d[Math.min(segs - 1, i)];
    return len(add(a, b)) > 1e-9 ? norm(add(a, b)) : b;
  });
  const s = [0];
  for (let i = 1; i < n; i++) s.push(s[i - 1] + dist(C[i - 1], C[i]));
  const L = s[n - 1] + (closed ? dist(C[n - 1], C[0]) : 0);
  const transport = (r: V3, t0: V3, t1: V3): V3 => {
    const ax = cross(t0, t1), sn = len(ax), out = sn < 1e-12 ? r : rotate(r, mul(ax, 1 / sn), Math.atan2(sn, dot(t0, t1)));
    const o = norm(madd(out, t1, -dot(out, t1)));
    return len(o) ? o : perp(t1);
  };
  const N: V3[] = [perp(T[0], up)];
  for (let i = 1; i < n; i++) N.push(transport(N[i - 1], T[i - 1], T[i]));
  if (closed && L > 0) {
    // spread the holonomy mismatch along the loop so the seam doesn't twist
    const w = transport(N[n - 1], T[n - 1], T[0]), phi = Math.atan2(dot(cross(w, N[0]), T[0]), dot(w, N[0]));
    for (let i = 1; i < n; i++) N[i] = rotate(N[i], T[i], (phi * s[i]) / L);
  }
  return { T, N, s, L };
}

type Section = { pts: V3[]; closed: boolean };
function section(shape: string, r: number, cols: number): Section {
  if (shape === 'ribbon') { const m = Math.max(2, cols); return { pts: Array.from({ length: m }, (_, j) => [r - (2 * r * j) / (m - 1), 0, 0] as V3), closed: false }; }
  if (shape === 'square') return { pts: [[r, -r, 0], [r, r, 0], [-r, r, 0], [-r, -r, 0]], closed: true };
  const m = Math.max(3, cols);
  return { pts: Array.from({ length: m }, (_, j) => [r * Math.cos((TAU * j) / m), r * Math.sin((TAU * j) / m), 0] as V3), closed: true };
}

/**
 * Sweeps a cross-section (XY plane, +Z along the curve) along polyline C. Corners are mitered so tubes keep their thickness.
 * Returns the end-cap prim indices, or null when the curve is degenerate.
 */
function sweepAlong(g: Geometry, C: V3[], closedC: boolean, sec: Section, o: { scale: (i: number, u: number) => number; roll: (u: number) => number; caps: boolean; uv: boolean }): number[] | null {
  const fr = curveFrames(C, closedC);
  if (!fr) return null;
  const n = C.length, m = sec.pts.length, base = g.numPoints, uv = o.uv ? g.addAttrib('point', 'uv', 3) : null;
  for (let i = 0; i < n; i++) {
    const u = fr.L > 0 ? fr.s[i] / fr.L : 0, T = fr.T[i], N = fr.N[i], S = cross(N, T);
    const a = o.roll(u), ca = Math.cos(a), sa = Math.sin(a), sc = o.scale(i, u);
    let k: V3 | null = null, f = 1;
    if (closedC || (i > 0 && i < n - 1)) {
      const din = norm(sub(C[i], C[(i - 1 + n) % n])), dout = norm(sub(C[(i + 1) % n], C[i])), bend = sub(dout, din);
      k = norm(madd(bend, T, -dot(bend, T)));
      f = 1 / Math.max(0.25, dot(T, dout));
      if (!len(k)) k = null;
    }
    for (let j = 0; j < m; j++) {
      const [x, y, z] = sec.pts[j];
      let off = add(mul(S, (x * ca - y * sa) * sc), mul(N, (x * sa + y * ca) * sc));
      if (k) off = madd(off, k, dot(off, k) * (f - 1));
      const p = madd(add(C[i], off), T, z * sc), id = g.addPoint(p[0], p[1], p[2]);
      // shortcut: point uv, so the closing column of a round section interpolates u back to 0; split the seam once vertex attributes exist
      if (uv) uv.data[id * 3] = sec.closed ? j / m : j / Math.max(1, m - 1), uv.data[id * 3 + 1] = u;
    }
  }
  const at = (i: number, j: number) => base + (i % n) * m + (j % m);
  for (let i = 0; i < (closedC ? n : n - 1); i++)
    for (let j = 0; j < (sec.closed ? m : m - 1); j++) g.addPrim([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
  if (!o.caps || !sec.closed || closedC || m < 3) return [];
  return [g.addPrim(Array.from({ length: m }, (_, j) => at(0, m - 1 - j))), g.addPrim(Array.from({ length: m }, (_, j) => at(n - 1, j)))];
}

defineSop({
  type: 'curve', label: 'Curve', category: 'Primitive', inputs: 0, icon: 'curve',
  parms: [
    P.menu('type', 'Primitive Type', ['poly', 'catmullrom'], { menuLabels: ['Polygon', 'Smooth (Catmull-Rom)'] }),
    P.string('coords', 'Coordinates', '0,0,0 1,0.5,0 2,0,0.5 3,1,0', { help: 'Space-separated x,y,z points' }),
    P.toggle('close', 'Close Curve', false),
    P.int('divs', 'Divisions per Segment', 8, { min: 1, hideWhen: (p) => p.type !== 'catmullrom' }),
  ],
  help: 'Creates a curve from a list of point coordinates ("x,y,z x,y,z …"). As a Polygon it connects the points directly; Smooth passes a Catmull-Rom spline through them with the given divisions per segment. Close Curve makes a closed polygon instead of an open polyline.',
  cook(_, p) {
    const pts = String(p.coords).trim().split(/\s+/).filter(Boolean).map((tok) => {
      const c = tok.split(',').map(Number);
      if (c.length < 2 || c.length > 3 || c.some((x) => !Number.isFinite(x))) throw new Error(`Bad coordinate "${tok}" (use x,y,z)`);
      return [c[0], c[1], c[2] ?? 0] as V3;
    });
    if (pts.length < 2) throw new Error('A curve needs at least 2 points');
    const g = new Geometry();
    const sm = p.type === 'catmullrom' ? catmullRom(pts, p.close, Math.max(1, Math.min(256, p.divs))) : pts;
    g.addPrim(sm.map((v) => g.addPoint(v[0], v[1], v[2])), p.close);
    return g;
  },
});

defineSop({
  type: 'resample', label: 'Resample', category: 'Curve', inputs: 1, minInputs: 1, icon: 'resample',
  parms: [
    P.group(), P.toggle('dolength', 'Maximum Segment Length', true), P.float('length', 'Length', 0.1, { hideWhen: (p) => !p.dolength }),
    P.toggle('dosegs', 'Maximum Segments', false), P.int('segs', 'Segments', 10, { hideWhen: (p) => !p.dosegs }),
    P.toggle('docurveuattr', 'Curve U Attribute', false), P.string('curveuattr', 'Curve U Name', 'curveu', { hideWhen: (p) => !p.docurveuattr }),
  ],
  help: 'Rebuilds polylines and polygons with evenly spaced points: segments no longer than Length, and/or at most the given number of segments. Point attributes are interpolated along the curve; optionally writes the normalized arc length (0 at the start, 1 at the end) to a "curveu" point attribute. Polygons are resampled along their closed perimeter with straight segments.',
  cook([spl], p, ctx) {
    const src = splineToPoly(spl);
    const g = src.clone(), mask = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    if (!p.dolength && !p.dosegs) return g;
    const cu = p.docurveuattr ? g.addAttrib('point', p.curveuattr || 'curveu', 1) : null;
    const old = new Set<number>();
    let clamped = false;
    g.prims.forEach((prim, pi) => {
      if (!mask[pi] || prim.pts.length < 2) return;
      const c = sampler(g, prim.pts, prim.closed);
      if (c.L <= 0) return;
      let nseg = p.dolength ? Math.ceil(c.L / Math.max(1e-9, p.length) - 1e-9) : Infinity;
      if (p.dosegs) nseg = Math.min(nseg, p.segs);
      if (nseg > 1e5) (nseg = 1e5), (clamped = true);
      nseg = Math.max(1, nseg);
      prim.pts.forEach((i) => old.add(i));
      prim.pts = Array.from({ length: prim.closed ? nseg : nseg + 1 }, (_, k) => {
        const i = c.at((k / nseg) * c.L);
        if (cu) cu.data[i] = k / nseg;
        return i;
      });
    });
    if (clamped) ctx.warn('Too many segments: clamped to 100000 per curve');
    const used = new Array<boolean>(g.numPoints).fill(false);
    for (const pr of g.prims) for (const i of pr.pts) used[i] = true;
    return g.keepPoints(used.map((u, i) => u || !old.has(i)));
  },
});

defineSop({
  type: 'carve', label: 'Carve', category: 'Curve', inputs: 1, minInputs: 1, icon: 'carve',
  parms: [
    P.group(), P.float('domainu1', 'First U', 0, { min: 0, max: 1 }), P.float('domainu2', 'Second U', 0.5, { min: 0, max: 1 }),
    P.toggle('keepin', 'Keep Inside', true), P.toggle('keepout', 'Keep Outside', false),
  ],
  help: 'Cuts curves at two positions along their length (U from 0 to 1, by arc length). Keep Inside keeps the part between First U and Second U; Keep Outside keeps the parts before and after. Closed polygons are opened; their outside part wraps around the start. Point attributes are interpolated at the cuts.',
  cook([spl], p, ctx) {
    const src = splineToPoly(spl);
    const g = src.clone(), mask = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    const clamp = (x: number) => Math.min(1, Math.max(0, x)), lo = clamp(Math.min(p.domainu1, p.domainu2)), hi = clamp(Math.max(p.domainu1, p.domainu2));
    const out: { pts: number[]; closed: boolean; from: number }[] = [];
    g.prims.forEach((prim, pi) => {
      const c = mask[pi] && prim.pts.length >= 2 ? sampler(g, prim.pts, prim.closed) : null;
      if (!c || c.L <= 0) return void out.push({ pts: prim.pts, closed: prim.closed, from: pi });
      const piece = (a: number, b: number) => {
        if (b - a <= 1e-9 * c.L) return;
        const pts = [c.at(a)];
        for (const m of prim.closed ? [0, 1] : [0])
          prim.pts.forEach((v, k) => { const s = c.cum[k] + m * c.L; if (s > a + 1e-9 * c.L && s < b - 1e-9 * c.L) pts.push(v); });
        pts.push(c.at(b));
        out.push({ pts, closed: false, from: pi });
      };
      if (p.keepin) piece(lo * c.L, hi * c.L);
      if (p.keepout && prim.closed) piece(hi * c.L, (1 + lo) * c.L);
      else if (p.keepout) piece(0, lo * c.L), piece(hi * c.L, c.L);
    });
    return withPrims(g, out);
  },
});

defineSop({
  type: 'sweep', label: 'Sweep', category: 'Curve', inputs: 2, minInputs: 1, inputLabels: ['Backbone Curves', 'Cross Section'], icon: 'sweep',
  parms: [
    P.group({ help: 'Backbone curves to sweep' }),
    P.menu('surfaceshape', 'Surface Shape', ['tube', 'ribbon', 'square', 'input'], { menuLabels: ['Round Tube', 'Ribbon', 'Square Tube', 'Second Input Cross Section'] }),
    P.float('radius', 'Radius', 0.1, { hideWhen: (p) => p.surfaceshape === 'input' }),
    P.int('cols', 'Columns', 8, { hideWhen: (p) => p.surfaceshape === 'input' || p.surfaceshape === 'square' }),
    P.float('scale', 'Scale', 1),
    P.toggle('applyscale', 'Apply Scale Along Curve', false),
    P.ramp('scaleramp', 'Scale Ramp', false, { default: flatRamp(), hideWhen: (p) => !p.applyscale }),
    P.float('roll', 'Roll', 0), P.float('twist', 'Twist', 0, { help: 'Degrees of extra rotation from the start to the end of each curve' }),
    P.menu('endcaptype', 'End Caps', ['none', 'single'], { menuLabels: ['None', 'Single Polygon'] }),
    P.toggle('computeuvs', 'Compute UVs', true),
  ],
  help: 'Sweeps a cross-section along backbone curves to build surfaces: a round tube, ribbon or square tube, or the first curve of the second input (drawn in the XY plane; +Z follows the curve). Frames are computed by parallel transport (minimal twist; closed backbones are seam-corrected). Scale Ramp scales the section along the curve, Roll/Twist rotate it, end caps close open tubes, and Compute UVs writes a point uv (u around, v along).',
  cook([splc, splx], p, ctx) {
    const curves = splineToPoly(splc), xsec = splx && splineToPoly(splx); // the cross section input is optional
    let sec: Section;
    if (p.surfaceshape === 'input') {
      if (!xsec.numPoints) throw new Error('Connect a cross-section curve to the second input');
      const pr = xsec.prims[0];
      sec = { pts: (pr ? pr.pts : Array.from({ length: xsec.numPoints }, (_, i) => i)).map((i) => v3(xsec.P, i)), closed: !!pr?.closed };
    } else sec = section(p.surfaceshape, p.radius, p.cols);
    const out = new Geometry(), mask = groupMask(curves, 'prim', p.group, ctx.frame, ctx.time);
    let swept = 0;
    curves.prims.forEach((prim, pi) => {
      if (!mask[pi] || prim.pts.length < 2) return;
      const r = sweepAlong(out, primPts(curves, pi), prim.closed, sec, {
        scale: (_, u) => p.scale * (p.applyscale ? Number(evalRamp(p.scaleramp, u)) : 1),
        roll: (u) => (p.roll + p.twist * u) * DEG,
        caps: p.endcaptype === 'single', uv: p.computeuvs,
      });
      if (r) swept++;
    });
    if (!swept) ctx.warn('No curves to sweep (need polylines with 2+ distinct points)');
    return out;
  },
});

defineSop({
  type: 'polywire', label: 'PolyWire', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polywire',
  parms: [P.group(), P.float('radius', 'Wire Radius', 0.05), P.int('div', 'Divisions', 8), P.toggle('usewidth', 'Use width Attribute', true, { help: 'Where a point attribute "width" exists, the radius is width/2' })],
  help: 'Builds tubes around the edges of polylines and polygons, with mitered joints so the wire keeps its thickness at corners. The radius can vary per point through the "width" attribute (as written by L-System).',
  cook([spl], p, ctx) {
    const src = splineToPoly(spl);
    const out = new Geometry(), mask = groupMask(src, 'prim', p.group, ctx.frame, ctx.time), W = p.usewidth ? src.points.width : undefined;
    const sec = section('tube', 1, p.div);
    src.prims.forEach((prim, pi) => {
      if (!mask[pi] || prim.pts.length < 2) return;
      sweepAlong(out, primPts(src, pi), prim.closed, sec, { scale: (i) => (W?.size === 1 ? W.data[prim.pts[i]] / 2 : p.radius), roll: () => 0, caps: false, uv: false });
    });
    return out;
  },
});

defineSop({
  type: 'revolve', label: 'Revolve', category: 'Curve', inputs: 1, minInputs: 1, icon: 'revolve',
  parms: [
    P.group(), P.vec3('origin', 'Origin', [0, 0, 0]), P.vec3('dir', 'Direction', [0, 1, 0]), P.int('divs', 'Divisions', 12),
    P.vec2('angle', 'Start/End Angle', [0, 360]), P.toggle('endcaps', 'End Caps', true, { help: 'Close partial revolves of closed profiles' }),
  ],
  help: 'Spins profile curves around an axis (Origin + Direction) to build a surface of revolution. A full 360° sweep wraps around; profile points on the axis are shared, so a profile that starts and ends on the axis makes a closed surface. Partial sweeps of closed profiles can get end caps.',
  cook([spl], p, ctx) {
    const src = splineToPoly(spl);
    const axis = norm(p.dir as V3), o = p.origin as V3;
    if (!len(axis)) throw new Error('Direction must not be zero');
    const a0 = p.angle[0] * DEG, span = (p.angle[1] - p.angle[0]) * DEG, full = Math.abs(span) >= TAU - 1e-6;
    const divs = Math.max(full ? 3 : 1, Math.round(p.divs)), rings = full ? divs : divs + 1;
    const eps = 1e-7 * Math.max(1, bboxDiag(src.P)), out = new Geometry(), mask = groupMask(src, 'prim', p.group, ctx.frame, ctx.time);
    src.prims.forEach((prim, pi) => {
      if (!mask[pi] || prim.pts.length < 2) return;
      const ids = primPts(src, pi).map((pt) => {
        const r = sub(pt, o), h = dot(r, axis);
        if (len(madd(r, axis, -h)) <= eps) { const id = out.addPoint(pt[0], pt[1], pt[2]); return Array(rings).fill(id) as number[]; }
        return Array.from({ length: rings }, (_, j) => { const q = add(o, rotate(r, axis, a0 + (span * j) / divs)); return out.addPoint(q[0], q[1], q[2]); });
      });
      const m = ids.length;
      for (let k = 0; k < (prim.closed ? m : m - 1); k++)
        for (let j = 0; j < divs; j++) {
          const k1 = (k + 1) % m, j1 = (j + 1) % rings;
          const q = [ids[k][j], ids[k][j1], ids[k1][j1], ids[k1][j]].filter((v, i, a) => v !== a[(i + 1) % a.length]);
          if (new Set(q).size >= 3) out.addPrim(q);
        }
      if (!full && p.endcaps && prim.closed && m >= 3)
        for (const j of [0, divs]) {
          const cap = ids.map((r) => r[j]), c = cap.reduce((s, i) => add(s, v3(out.P, i)), [0, 0, 0] as V3).map((x) => x / m) as V3;
          const along = mul(cross(axis, sub(c, o)), Math.sign(span) * (j ? 1 : -1)); // cap must face away from the solid
          out.addPrim(dot(newell(cap.map((i) => v3(out.P, i))), along) < 0 ? cap.reverse() : cap);
        }
    });
    return out;
  },
});

defineSop({
  type: 'polyframe', label: 'PolyFrame', category: 'Attribute', inputs: 1, minInputs: 1, icon: 'polyframe',
  parms: [
    P.group(), P.menu('style', 'Frame Style', ['curve', 'prim'], { menuLabels: ['Parallel Transport (curve points)', 'Primitive Normal + First Edge (prims)'] }),
    P.toggle('Non', 'Normal', true), P.string('N', 'Normal Name', 'N', { hideWhen: (p) => !p.Non }),
    P.toggle('tangentuon', 'Tangent', true), P.string('tangentu', 'Tangent Name', 'tangentu', { hideWhen: (p) => !p.tangentuon }),
    P.toggle('tangentvon', 'Bitangent', false), P.string('tangentv', 'Bitangent Name', 'tangentv', { hideWhen: (p) => !p.tangentvon }),
  ],
  help: 'Computes coordinate frames. Parallel Transport writes point attributes along each curve: the tangent (tangentu), a minimally twisting normal (N) and the bitangent N × T. Primitive mode writes prim attributes: the face normal, the first edge direction as tangent, and their cross product.',
  cook([spl], p, ctx) {
    const src = splineToPoly(spl);
    const g = src.clone(), mask = groupMask(g, 'prim', p.group, ctx.frame, ctx.time), cls = p.style === 'curve' ? 'point' : 'prim';
    const A = (on: boolean, name: string) => (on && name ? g.addAttrib(cls, name, 3) : null);
    const aN = A(p.Non, p.N), aT = A(p.tangentuon, p.tangentu), aB = A(p.tangentvon, p.tangentv);
    const put = (i: number, n: V3, t: V3) => { aN && aN.data.splice(i * 3, 3, ...n); aT && aT.data.splice(i * 3, 3, ...t); aB && aB.data.splice(i * 3, 3, ...cross(n, t)); };
    g.prims.forEach((prim, pi) => {
      if (!mask[pi] || prim.pts.length < 2) return;
      const C = primPts(g, pi);
      if (cls === 'prim') {
        const n = norm(newell(C)), e = sub(C[1], C[0]);
        return put(pi, n, norm(madd(e, n, -dot(e, n))));
      }
      const fr = curveFrames(C, prim.closed);
      if (fr) prim.pts.forEach((pt, k) => put(pt, fr.N[k], fr.T[k]));
    });
    return g;
  },
});

defineSop({
  type: 'helix', label: 'Helix', category: 'Primitive', inputs: 0, icon: 'helix',
  parms: [
    P.float('radius', 'Start Radius', 1), P.float('radiusend', 'End Radius', 1), P.float('height', 'Height', 2), P.float('turns', 'Turns', 3),
    P.int('points', 'Points', 120), P.menu('dir', 'Direction', ['ccw', 'cw'], { menuLabels: ['Counter-Clockwise', 'Clockwise'] }), P.vec3('t', 'Center', [0, 0, 0]),
  ],
  help: 'A spiral polyline rising along +Y from the center: the radius blends from Start to End Radius over the given number of turns (a conical spiral when they differ, a flat one with zero height).',
  cook(_, p) {
    const g = new Geometry(), n = Math.max(2, Math.min(1e6, p.points)), sgn = p.dir === 'cw' ? -1 : 1;
    const ids = Array.from({ length: n }, (_, i) => {
      const u = i / (n - 1), a = TAU * p.turns * u * sgn, r = p.radius + (p.radiusend - p.radius) * u;
      return g.addPoint(p.t[0] + r * Math.cos(a), p.t[1] + p.height * u, p.t[2] - r * Math.sin(a));
    });
    g.addPrim(ids, false);
    return g;
  },
});

defineSop({
  type: 'lsystem', label: 'L-System', category: 'Primitive', inputs: 0, icon: 'lsystem',
  parms: [
    P.int('generations', 'Generations', 7, { min: 0, max: 12 }),
    P.float('stepsize', 'Step Size', 0.25), P.float('stepscale', 'Step Size Scale', 0.9),
    P.float('angle', 'Angle', 28), P.float('thickness', 'Thickness', 0.05), P.float('thickscale', 'Thickness Scale', 0.8),
    P.string('premise', 'Premise', 'FFFA'),
    P.code('rules', 'Rules', 'A=!"[B]////[B]////B\nB=&FFFA', { help: 'One rule per line: A=replacement' }),
  ],
  help: 'Grows branching structures by rewriting the Premise with the Rules for a number of Generations, then drawing the string with a 3D turtle that starts at the origin heading +Y. F draws a step, f moves without drawing, + - turn, & ^ pitch, \\ / roll, | turns around, [ ] push/pop a branch, ! scales thickness and " scales the step. Outputs polylines with a point "width" attribute.',
  cook(_, p, ctx) {
    const rules = new Map<string, string>();
    for (const line of String(p.rules).split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const m = /^(\S)\s*(?:=|->)\s*(.*)$/.exec(t);
      if (!m) throw new Error(`Bad rule "${t}" (use A=replacement)`);
      rules.set(m[1], m[2].replace(/\s+/g, ''));
    }
    let s = String(p.premise).replace(/\s+/g, '');
    for (let gen = 0; gen < Math.max(0, p.generations); gen++) {
      let nx = '';
      for (const ch of s) nx += rules.get(ch) ?? ch;
      if (nx.length > 2e6) { ctx.warn(`String too long after ${gen} generations; stopped there`); break; }
      s = nx;
    }
    const g = new Geometry(), W = g.addAttrib('point', 'width', 1), a = p.angle * DEG;
    let pos: V3 = [0, 0, 0], H: V3 = [0, 1, 0], L: V3 = [-1, 0, 0], U: V3 = [0, 0, 1], step = p.stepsize, width = p.thickness, cur: number[] | null = null;
    const stack: { pos: V3; H: V3; L: V3; U: V3; step: number; width: number; cur: number[] | null }[] = [];
    const pt = () => { const i = g.addPoint(pos[0], pos[1], pos[2]); W.data[i] = width; return i; };
    for (const ch of s) {
      if (ch === 'F') {
        if (!cur) g.addPrim((cur = [pt()]), false);
        pos = madd(pos, H, step);
        cur.push(pt());
      } else if (ch === 'f' || ch === 'G') (pos = madd(pos, H, step)), (cur = null);
      else if (ch === '+' || ch === '-' || ch === '|') { const t = ch === '|' ? Math.PI : ch === '+' ? a : -a; H = rotate(H, U, t); L = rotate(L, U, t); }
      else if (ch === '&' || ch === '^') { const t = ch === '&' ? a : -a; H = rotate(H, L, t); U = rotate(U, L, t); }
      else if (ch === '\\' || ch === '/') { const t = ch === '\\' ? a : -a; L = rotate(L, H, t); U = rotate(U, H, t); }
      else if (ch === '!') width *= p.thickscale;
      else if (ch === '"') step *= p.stepscale;
      else if (ch === '[') stack.push({ pos, H, L, U, step, width, cur }), (cur = null);
      else if (ch === ']' && stack.length) ({ pos, H, L, U, step, width, cur } = stack.pop()!);
    }
    if (!g.prims.length) ctx.warn('Nothing drawn: the string has no F');
    return g;
  },
});

// ================================================================================ generators

const PHI = (1 + Math.sqrt(5)) / 2;
function solidVerts(type: string): V3[] {
  const sgn = [-1, 1], out: V3[] = [];
  const each = (f: (a: number, b: number, c: number) => void) => { for (const a of sgn) for (const b of sgn) for (const c of sgn) f(a, b, c); };
  if (type === 'tetra') return [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]];
  if (type === 'octa') return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  if (type === 'cube') each((a, b, c) => out.push([a, b, c]));
  if (type === 'icosa') for (const a of sgn) for (const b of sgn) out.push([0, a, b * PHI], [a, b * PHI, 0], [a * PHI, 0, b]);
  if (type === 'dodeca') {
    each((a, b, c) => out.push([a, b, c]));
    for (const a of sgn) for (const b of sgn) out.push([0, a / PHI, b * PHI], [a / PHI, b * PHI, 0], [a * PHI, 0, b / PHI]);
  }
  return out;
}

defineSop({
  type: 'platonic', label: 'Platonic Solids', category: 'Primitive', inputs: 0, icon: 'platonic',
  parms: [
    P.menu('type', 'Solid Type', ['tetra', 'cube', 'octa', 'icosa', 'dodeca'], { menuLabels: ['Tetrahedron', 'Cube', 'Octahedron', 'Icosahedron', 'Dodecahedron'] }),
    P.float('rad', 'Radius', 1), P.vec3('t', 'Center', [0, 0, 0]),
  ],
  help: 'The five regular polyhedra (4, 6, 8, 20 and 12 faces), with all vertices on a sphere of the given radius around the center.',
  cook(_, p) {
    const V = solidVerts(p.type).map((v) => madd(p.t as V3, norm(v), p.rad));
    const tris = convexHull(V);
    if (!tris) throw new Error('Radius must not be zero');
    const faces = mergeCoplanar(V, tris);
    const g = new Geometry();
    for (const v of V) g.addPoint(v[0], v[1], v[2]);
    for (const f of faces) g.addPrim(p.rad < 0 ? f.reverse() : f);
    return g;
  },
});

defineSop({
  type: 'font', label: 'Font', category: 'Primitive', inputs: 0, icon: 'font',
  parms: [
    P.string('text', 'Text', 'Nodeforge', { help: 'Use \\n for a new line' }), P.float('fontsize', 'Font Size', 1), P.float('tracking', 'Tracking', 0, { help: 'Extra letter spacing, as a fraction of the font size' }),
    P.menu('halign', 'Horizontal Alignment', ['left', 'center', 'right'], { menuLabels: ['Left', 'Center', 'Right'] }),
    P.menu('valign', 'Vertical Alignment', ['baseline', 'top', 'center', 'bottom'], { menuLabels: ['Baseline', 'Top', 'Center', 'Bottom'] }),
    P.vec3('t', 'Translate', [0, 0, 0]),
  ],
  help: 'Vector text in the XY plane from a built-in single-stroke font (A–Z, a–z, 0–9 and basic punctuation). Each stroke is an open polyline, ready for PolyWire or Sweep. Capitals are 0.75 × Font Size tall; Tracking adds letter spacing.',
  cook(_, p, ctx) {
    const g = new Geometry(), u = p.fontsize / 8, lines = String(p.text).split(/\r?\n|\\n/), missing = new Set<string>();
    const shiftY = { baseline: 0, top: -6, center: ((lines.length - 1) * 10 - 6) / 2, bottom: (lines.length - 1) * 10 }[p.valign as string] ?? 0;
    lines.forEach((line, li) => {
      const gl = [...line].map((ch) => glyph(ch) ?? (missing.add(ch), glyph(' ')!));
      const adv = gl.map((x) => x.advance + p.tracking * 8), w = adv.reduce((s, x) => s + x, 0) - (adv.length ? 1.5 + p.tracking * 8 : 0);
      let x = p.halign === 'center' ? -w / 2 : p.halign === 'right' ? -w : 0;
      gl.forEach((G, k) => {
        for (const st of G.strokes) g.addPrim(st.map(([sx, sy]) => g.addPoint(p.t[0] + (x + sx) * u, p.t[1] + (sy - li * 10 + shiftY) * u, p.t[2])), false);
        x += adv[k];
      });
    });
    if (missing.size) ctx.warn(`No glyph for: ${[...missing].join(' ')}`);
    return g;
  },
});

defineSop({
  type: 'testgeometry_teapot', label: 'Test Geometry: Teapot', category: 'Primitive', inputs: 0, icon: 'teapot',
  parms: [P.int('divs', 'Divisions', 6, { min: 1, max: 32 }), P.float('scale', 'Uniform Scale', 1), P.vec3('t', 'Center', [0, 0, 0])],
  help: 'The Utah teapot: Martin Newell\'s 32 bicubic Bezier patches, tessellated into quads (Divisions per patch edge) and welded. It sits on the ground plane at the center, spout towards +X, about one unit tall.',
  cook(_, p) {
    const d = Math.max(1, Math.min(32, Math.round(p.divs))), k = p.scale / 3, polys: { v: V3[]; src: number }[] = [];
    const B = (t: number) => [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
    for (let pa = 0; pa < 32; pa++) {
      const grid: V3[][] = [];
      for (let i = 0; i <= d; i++) {
        const bu = B(i / d), row: V3[] = [];
        for (let j = 0; j <= d; j++) {
          const bv = B(j / d), q: V3 = [0, 0, 0];
          for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
            const w = bu[r] * bv[c], vi = TEAPOT_PATCHES[pa * 16 + r * 4 + c] * 3;
            q[0] += w * TEAPOT_VERTS[vi], q[1] += w * TEAPOT_VERTS[vi + 1], q[2] += w * TEAPOT_VERTS[vi + 2];
          }
          row.push([p.t[0] + q[0] * k, p.t[1] + q[2] * k, p.t[2] - q[1] * k]); // Z-up data to Y-up
        }
        grid.push(row);
      }
      for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) polys.push({ v: [grid[i][j], grid[i][j + 1], grid[i + 1][j + 1], grid[i + 1][j]], src: pa });
    }
    return soupToGeometry(polys, 1e-6 * Math.max(1e-6, Math.abs(k))).geo;
  },
});

// ================================================================================ modeling

/** Closed polygons as convex planar pieces (triangulating non-convex / non-planar faces). */
function toPolys(g: Geometry, tag: (pi: number) => number, eps: number): CPoly[] {
  const out: CPoly[] = [];
  g.prims.forEach((prim, pi) => {
    if (!prim.closed || prim.pts.length < 3) return;
    const v = primPts(g, pi), n = norm(newell(v));
    const convexPlanar = v.every((q, i) => Math.abs(dot(n, sub(q, v[0]))) <= eps && dot(cross(sub(q, v[(i + v.length - 1) % v.length]), sub(v[(i + 1) % v.length], q)), n) >= -eps * eps);
    for (const t of convexPlanar ? [v.map((_, i) => i)] : triangulate(v)) {
      const c = cpoly(t.map((i) => v[i]), tag(pi));
      if (c) out.push(c);
    }
  });
  return out;
}

/** Copies prim attributes of `srcs[k]` prims (picked by `which`) onto geo prims. */
function copyPrimAttribsFrom(geo: Geometry, srcs: Geometry[], which: (k: number) => [number, number]): void {
  const names = new Map<string, { size: number; type?: string }>();
  for (const s of srcs) for (const [k, a] of Object.entries(s.primAttribs)) if (!names.has(k)) names.set(k, a);
  for (const [k, a] of names) {
    const d = a.type === 'string' ? geo.addStringAttrib('prim', k) : geo.addAttrib('prim', k, a.size, [], a.type as 'int' | 'float' | undefined);
    for (let i = 0; i < geo.prims.length; i++) {
      const [gi, pi] = which(i), sa = srcs[gi]?.primAttribs[k];
      if (pi >= 0 && sa && sa.size === a.size) for (let t = 0; t < a.size; t++) d.data[i * a.size + t] = sa.data[pi * a.size + t];
    }
  }
}

defineSop({
  type: 'boolean', label: 'Boolean', category: 'Polygon', inputs: 2, minInputs: 2, inputLabels: ['A', 'B'], icon: 'boolean',
  parms: [
    P.menu('booleanop', 'Operation', ['union', 'intersect', 'subtract'], { menuLabels: ['Union', 'Intersect', 'Subtract'] }),
    P.menu('subtractchoices', 'Subtract', ['aminusb', 'bminusa'], { menuLabels: ['A - B', 'B - A'], hideWhen: (p) => p.booleanop !== 'subtract' }),
    P.toggle('creategroups', 'Create Output Groups', true, { help: 'Prim groups Aonly / Bonly: result faces that came from A / from B' }),
  ],
  help: 'Union, intersection or difference of two closed polygon meshes, using BSP-tree CSG. Faces are split along the other solid, kept or discarded, then welded and stitched (no T-junctions) so closed inputs give a closed result. Primitive attributes such as Cd carry over from the face each piece came from; point attributes other than P are not kept.',
  cook([a, b], p, ctx) {
    const diag = Math.max(1e-9, bboxDiag([...a.P, ...b.P])), planeEps = 1e-7 * diag, weld = 1e-6 * diag;
    const open = [openEdges(a), openEdges(b)];
    if (open[0] || open[1]) ctx.warn(`Inputs should be closed: ${open[0]} open edges on A, ${open[1]} on B`);
    const A = toPolys(a, (pi) => pi * 2, planeEps), B = toPolys(b, (pi) => pi * 2 + 1, planeEps);
    if (!A.length || !B.length) throw new Error('Both inputs need closed polygons');
    const swap = p.booleanop === 'subtract' && p.subtractchoices === 'bminusa';
    const res = csg(swap ? B : A, swap ? A : B, p.booleanop as CsgOp, planeEps);
    const { geo, src } = soupToGeometry(res.map((c) => ({ v: c.v, src: c.src })), weld);
    fixTJunctions(geo, weld);
    copyPrimAttribsFrom(geo, [a, b], (k) => [src[k] % 2, src[k] >> 1]);
    if (p.creategroups) for (const [name, gi] of [['Aonly', 0], ['Bonly', 1]] as const) geo.setGroup('prim', name, src.map((s) => s % 2 === gi));
    return geo;
  },
});

defineSop({
  type: 'voronoifracture', label: 'Voronoi Fracture', category: 'Polygon', inputs: 2, minInputs: 2, inputLabels: ['Geometry to Fracture', 'Cell Points'], icon: 'voronoi',
  parms: [P.string('nameprefix', 'Piece Name Prefix', 'piece'), P.string('insidegroup', 'Inside Group', 'inside'), P.string('outsidegroup', 'Outside Group', 'outside')],
  help: 'Breaks a closed mesh into pieces, one per Voronoi cell of the second input\'s points (e.g. from Scatter). Each cell is the mesh clipped by the bisector planes to neighbouring points, with the cuts capped. Pieces get a prim "name" (piece0, piece1 …); cut faces go in the inside group, original faces in the outside group. Limits: cut loops are capped independently, so a cut through a hole in a non-convex mesh caps across the hole; point attributes other than P are not kept.',
  cook([src, cells], p, ctx) {
    if (!cells.numPoints) throw new Error('Connect cell points to the second input');
    const diag = Math.max(1e-9, bboxDiag(src.P)), eps = 1e-9 * diag;
    if (openEdges(src)) ctx.warn('Input is not closed: pieces may have holes');
    const polys: CellPoly[] = [];
    src.prims.forEach((pr, pi) => { if (pr.closed && pr.pts.length >= 3) polys.push({ v: primPts(src, pi), src: pi, cap: false }); });
    if (!polys.length) throw new Error('Nothing to fracture: the first input has no polygons');
    const sites = Array.from({ length: cells.numPoints }, (_, i) => v3(cells.P, i));
    const out = new Geometry();
    let piece = 0;
    for (const cell of voronoiCells(polys, sites, eps)) {
      if (!cell.length) continue;
      const { geo, src: from, tag } = soupToGeometry(cell.map((c) => ({ v: c.v, src: c.src, tag: c.cap ? 1 : 0 })), 1e-7 * diag);
      if (!geo.prims.length) continue;
      copyPrimAttribsFrom(geo, [src], (k) => [0, from[k]]);
      geo.addStringAttrib('prim', 'name', p.nameprefix + piece++);
      if (p.insidegroup) geo.setGroup('prim', p.insidegroup, tag.map((t) => t === 1));
      if (p.outsidegroup) geo.setGroup('prim', p.outsidegroup, tag.map((t) => t === 0));
      out.append(geo);
    }
    if (!piece) ctx.warn('No cell intersects the geometry');
    return out;
  },
});

defineSop({
  type: 'polybevel', label: 'PolyBevel', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polybevel',
  parms: [P.float('offset', 'Distance', 0.1)],
  help: 'Chamfers every edge and corner of a closed polygon mesh: each face is inset by Distance within its own plane, the insets of neighbouring faces are bridged by edge faces, and the corners are closed by one polygon each. Works best on convex meshes; the distance is clamped to half the shortest edge, and open edges are not bevelled.',
  // shortcut: bevels all edges with one division; no edge/point group or rounded profiles, add when a half-edge mesh exists
  cook([src], p, ctx) {
    const g = src.clone();
    const faces = g.prims.map((pr, i) => (pr.closed && pr.pts.length >= 3 ? i : -1)).filter((i) => i >= 0);
    if (p.offset <= 0 || !faces.length) return g;
    const edge = new Map<string, [number, number]>(); // directed edge "a,b" -> [face, corner index of a]
    let minEdge = Infinity;
    for (const f of faces) g.prims[f].pts.forEach((a, k, pts) => { const b = pts[(k + 1) % pts.length]; edge.set(a + ',' + b, [f, k]); minEdge = Math.min(minEdge, dist(v3(g.P, a), v3(g.P, b))); });
    let d = p.offset;
    if (d > minEdge * 0.499) (d = minEdge * 0.499), ctx.warn(`Distance clamped to ${d.toPrecision(3)} (half the shortest edge)`);
    const inset = new Map<number, number[]>();
    for (const f of faces) {
      const pts = g.prims[f].pts, v = pts.map((i) => v3(g.P, i)), n = norm(newell(v)), m = v.length;
      inset.set(f, pts.map((id, k) => {
        const a = v[(k + m - 1) % m], b = v[k], c = v[(k + 1) % m];
        const m1 = norm(cross(n, sub(b, a))), m2 = norm(cross(n, sub(c, b))), den = 1 + dot(m1, m2);
        const q = madd(b, den > 1e-6 ? add(m1, m2) : m1, den > 1e-6 ? d / den : d);
        return copyPoint(g, id, q[0], q[1], q[2]);
      }));
    }
    const out: { pts: number[]; from: number }[] = faces.map((f) => ({ pts: inset.get(f)!, from: f }));
    let open = 0;
    for (const [key, [f, k]] of edge) {
      const [a, b] = key.split(',').map(Number), tw = edge.get(b + ',' + a);
      if (!tw) { open++; continue; }
      if (a > b) continue;
      const [h, kk] = tw, fi = inset.get(f)!, hi = inset.get(h)!;
      out.push({ pts: [fi[(k + 1) % fi.length], fi[k], hi[(kk + 1) % hi.length], hi[kk]], from: f });
    }
    const seen = new Set<number>();
    for (const [key, [f0, k0]] of edge) {
      const v = +key.split(',')[0];
      if (seen.has(v)) continue;
      seen.add(v);
      const ring: number[] = [];
      let f = f0, k = k0, ok = true;
      do {
        ring.push(inset.get(f)![k]);
        const pts = g.prims[f].pts, prev = pts[(k + pts.length - 1) % pts.length], nx = edge.get(v + ',' + prev);
        if (!nx || ring.length > faces.length) { ok = false; break; }
        [f, k] = nx;
      } while (f !== f0 || k !== k0);
      if (ok && ring.length >= 3) out.push({ pts: ring, from: f0 });
    }
    if (open) ctx.warn(`${open} open edges were not bevelled`);
    return withPrims(g, out);
  },
});

defineSop({
  type: 'polyreduce', label: 'PolyReduce', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polyreduce',
  parms: [P.float('percentage', 'Percent To Keep', 25, { min: 0, max: 100 }), P.toggle('keepborder', 'Keep Boundaries', true, { help: 'Points on open boundaries never move' })],
  help: 'Reduces the polygon count by collapsing edges in order of least quadric error (Garland-Heckbert), placing each merged point where it best preserves the surface and rejecting collapses that would fold triangles. The result is triangles; point attributes stay with the surviving points and prim attributes with their faces.',
  cook([src], p, ctx) {
    const g = src.clone(), tris: number[][] = [], from: number[] = [], rest: { pts: number[]; closed: boolean; from: number }[] = [];
    g.prims.forEach((pr, pi) => {
      if (!pr.closed || pr.pts.length < 3) return void rest.push({ pts: pr.pts, closed: pr.closed, from: pi });
      for (const t of triangulate(primPts(g, pi))) tris.push(t.map((i) => pr.pts[i])), from.push(pi);
    });
    if (!tris.length) { ctx.warn('No polygons to reduce'); return g; }
    const target = Math.round((tris.length * Math.min(100, Math.max(0, p.percentage))) / 100);
    const kept = qemReduce(g.P, tris, target, p.keepborder);
    const out = kept.map((t, i) => (t ? { pts: t, from: from[i] } : null)).filter((x) => x !== null);
    if (out.length > target * 1.05 + 4) ctx.warn(`Stopped at ${out.length} triangles (no more safe collapses)`);
    return withPrims(g, [...out, ...rest]);
  },
});

/** Unit normal of the best-fit plane (smallest covariance direction, by power iteration). */
function fitNormal(V: V3[]): V3 {
  const c = V.reduce((s, v) => add(s, v), [0, 0, 0] as V3).map((x) => x / V.length) as V3, C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const v of V) { const q = sub(v, c); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i * 3 + j] += q[i] * q[j]; }
  const tr = C[0] + C[4] + C[8] || 1;
  let n: V3 = [0.3, 0.9, 0.2];
  for (let it = 0; it < 200; it++) {
    const m = [0, 1, 2].map((i) => tr * n[i] - (C[i * 3] * n[0] + C[i * 3 + 1] * n[1] + C[i * 3 + 2] * n[2])) as V3;
    n = norm(m);
    if (!len(n)) return [0, 1, 0];
  }
  const big = n.reduce((bi, x, i) => (Math.abs(x) > Math.abs(n[bi]) ? i : bi), 0);
  return n[big] < 0 ? mul(n, -1) : n;
}

defineSop({
  type: 'triangulate2d', label: 'Triangulate 2D', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'triangulate2d',
  parms: [
    P.group({ help: 'Points to triangulate' }),
    P.menu('plane', 'Projection Plane', ['fit', 'xy', 'yz', 'zx'], { menuLabels: ['Best Fit Plane', 'XY Plane', 'YZ Plane', 'ZX Plane'] }),
    P.toggle('keepprims', 'Keep Existing Primitives', false),
  ],
  help: 'Connects points into a Delaunay triangulation (Bowyer-Watson) after projecting them onto a plane: the best-fit plane or one of the axis planes. Triangles face the plane normal. All points are kept; coincident points are used once.',
  cook([src], p, ctx) {
    const g = src.clone(), mask = groupMask(g, 'point', p.group, ctx.frame, ctx.time);
    const ids = mask.map((m, i) => (m ? i : -1)).filter((i) => i >= 0), V = ids.map((i) => v3(g.P, i));
    if (!p.keepprims) g.keepPrimsOnly(g.prims.map(() => false));
    if (V.length < 3) { ctx.warn('Need at least 3 points'); return g; }
    const n: V3 = p.plane === 'xy' ? [0, 0, 1] : p.plane === 'yz' ? [1, 0, 0] : p.plane === 'zx' ? [0, 1, 0] : fitNormal(V);
    const e1 = p.plane === 'xy' ? ([1, 0, 0] as V3) : p.plane === 'yz' ? ([0, 1, 0] as V3) : p.plane === 'zx' ? ([0, 0, 1] as V3) : perp(n, [1, 0, 0]), e2 = cross(n, e1);
    const tris = delaunay(V.map((v) => [dot(v, e1), dot(v, e2)] as [number, number]), 1e-9 * Math.max(1e-9, bboxDiag(V.flat())));
    for (const t of tris) g.addPrim(t.map((i) => ids[i]));
    return g;
  },
});

defineSop({
  type: 'convexhull', label: 'Convex Hull', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'convexhull',
  parms: [P.group({ help: 'Points to wrap' }), P.toggle('mergefaces', 'Merge Coplanar Faces', true)],
  help: 'The smallest convex polyhedron around the points (incremental 3D hull). Coplanar hull triangles are merged into single polygons unless turned off. Only hull points are kept, with their attributes.',
  cook([src], p, ctx) {
    const mask = groupMask(src, 'point', p.group, ctx.frame, ctx.time), ids = mask.map((m, i) => (m ? i : -1)).filter((i) => i >= 0);
    const V = ids.map((i) => v3(src.P, i)), tris = convexHull(V);
    if (!tris) throw new Error('Need at least 4 points that are not coplanar');
    const faces = p.mergefaces ? mergeCoplanar(V, tris) : tris;
    const g = src.clone();
    g.primAttribs = {};
    return withPrims(g, faces.map((f) => ({ pts: f.map((i) => ids[i]), from: -1 })));
  },
});

/**
 * Writes uv from a projection; `axis` is the projection (ortho) or symmetry (cylinder/sphere) axis. Vertex uv (Houdini's
 * default class) also fixes the wrap seam: a face straddling u = 0/1 gets u + 1 on its low side.
 */
function projectUV(src: Geometry, p: Record<string, any>, kind: string, axis: string, frame: number, time: number): Geometry {
  const g = src.clone(), mask = groupMask(g, 'point', p.group, frame, time), vtx = p.class !== 'point', uv = g.addAttrib(vtx ? 'vertex' : 'point', 'uv', 3);
  const inv = composeSRT(p.t, p.r, p.s.map((x: number) => (Math.abs(x) < 1e-9 ? 1e-9 : x))).invert().elements;
  const at = (i: number) => {
    const [x, y, z] = v3(g.P, i), q = [0, 1, 2].map((r) => inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r]);
    const [a, b, h] = axis === 'z' ? [q[0], q[1], q[2]] : axis === 'x' ? [q[2], q[1], q[0]] : [q[0], q[2], q[1]];
    const ang = Math.atan2(a, b) / TAU + 0.5;
    return kind === 'ortho' ? [a + 0.5, b + 0.5] : kind === 'cylin' ? [ang, h + 0.5] : [ang, Math.atan2(h, Math.hypot(a, b)) / Math.PI + 0.5];
  };
  const set = (e: number, c: number[]) => ((uv.data[e * 3] = c[0]), (uv.data[e * 3 + 1] = c[1]), (uv.data[e * 3 + 2] = 0));
  if (!vtx) {
    for (let i = 0; i < g.numPoints; i++) if (mask[i]) set(i, at(i));
    return g;
  }
  let v = 0;
  for (const pr of g.prims) {
    const c = pr.pts.map(at);
    if (kind !== 'ortho' && Math.max(...c.map((t) => t[0])) - Math.min(...c.map((t) => t[0])) > 0.5) for (const t of c) if (t[0] < 0.5) t[0] += 1;
    c.forEach((t, k) => mask[pr.pts[k]] && set(v + k, t));
    v += pr.pts.length;
  }
  return g;
}
const projParms = [P.vec3('t', 'Center', [0, 0, 0]), P.vec3('r', 'Rotate', [0, 0, 0]), P.vec3('s', 'Scale', [1, 1, 1]), P.menu('class', 'Attribute Class', ['vertex', 'point'], { menuLabels: ['Vertex', 'Point'], default: 'vertex' })];

defineSop({
  type: 'uvproject', label: 'UV Project', category: 'Texture', inputs: 1, minInputs: 1, icon: 'uvproject',
  parms: [P.group(), P.menu('projection', 'Projection', ['ortho', 'cylin', 'polar'], { menuLabels: ['Orthographic', 'Cylindrical', 'Polar (Spherical)'] }), ...projParms],
  help: 'Writes vertex (or point) texture coordinates (uv) by projecting through a placeable frame (Center, Rotate, Scale): orthographic along Z, cylindrical around Y, or polar (spherical) around Y. A unit of the scaled frame spans one texture tile.',
  cook: ([src], p, ctx) => projectUV(src, p, p.projection, p.projection === 'ortho' ? 'z' : 'y', ctx.frame, ctx.time),
});

defineSop({
  type: 'uvtexture', label: 'UV Texture', category: 'Texture', inputs: 1, minInputs: 1, icon: 'uvproject',
  parms: [P.group(), P.menu('type', 'Texture Type', ['ortho', 'polar', 'cylin'], { menuLabels: ['Orthographic', 'Polar', 'Cylindrical'] }), P.menu('axis', 'Axis', ['z', 'y', 'x'], { menuLabels: ['Z Axis', 'Y Axis', 'X Axis'] }), ...projParms],
  help: 'Assigns vertex (or point) uv with an orthographic, polar or cylindrical projection along the chosen axis, placed by Center, Rotate and Scale. Same projections as UV Project with an explicit axis.',
  cook: ([src], p, ctx) => projectUV(src, p, p.type, p.axis, ctx.frame, ctx.time),
});

// ================================================================================ icons and shelf tools

const GEO = '#8fc4ff', MOD = '#ffd27a', ATTR = '#9df0a6';
registerIcon('resample', '<path d="M4 18C8 4 14 22 20 6"/><circle cx="4" cy="18" r="1.3"/><circle cx="8.5" cy="11" r="1.3"/><circle cx="13" cy="13.5" r="1.3"/><circle cx="17" cy="11" r="1.3"/><circle cx="20" cy="6" r="1.3"/>', MOD);
registerIcon('carve', '<path d="M4 18C8 4 14 22 20 6" stroke-dasharray="2 2"/><path d="M8 11c2-3 4 0 5 3"/><path d="M7 8l2 2M12 16l2-2"/>', MOD);
registerIcon('sweep', '<path d="M4 18C9 18 9 6 20 6"/><ellipse cx="5" cy="18" rx="1.5" ry="3"/><ellipse cx="19" cy="6" rx="1.5" ry="3"/><path d="M5 15C10 15 9 3 19 3M5 21c5 0 6-12 14-12"/>', MOD);
registerIcon('revolve', '<path d="M12 3v18"/><path d="M12 6c5 0 6 4 4 6s-1 6-4 6"/><ellipse cx="12" cy="12" rx="8" ry="2.5" stroke-dasharray="2 2"/>', MOD);
registerIcon('polyframe', '<path d="M4 19c6 0 8-8 16-12"/><path d="M11 14l5-2M11 14l-1-6M11 14l2 4"/>', ATTR);
registerIcon('polywire', '<path d="M4 18l6-10 10 4"/><path d="M2.5 16.5l6-10M5.5 19.5l6-10M10 6.5l10.5 4M9.5 10l10 4"/>', MOD);
registerIcon('helix', '<path d="M6 20c8 0 12-2 6-3s-6-3 0-4 6-3 0-4-2-3 6-4"/>', GEO);
registerIcon('boolean', '<circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6"/><path d="M12 7.2a6 6 0 0 1 0 9.6a6 6 0 0 1 0-9.6z" fill="#ffd27a" fill-opacity=".35"/>', MOD);
registerIcon('voronoi', '<path d="M4 4h16v16H4z"/><path d="M4 11l6-2 3-5M10 9l2 6 8-2M12 15l-3 5M12 15l-8 1"/>', MOD);
registerIcon('polybevel', '<path d="M4 9l5-5h11v11l-5 5H4z"/><path d="M4 9h11v11M15 9l5-5"/>', MOD);
registerIcon('polyreduce', '<path d="M3 19l4-12 5 7 4-9 5 14z"/><path d="M7 7l5 12M12 14l4-9"/>', MOD);
registerIcon('triangulate2d', '<path d="M4 18l5-12 11 4-6 9z"/><path d="M9 6l5 13M4 18l10 1M9 6l11 4"/>', MOD);
registerIcon('convexhull', '<path d="M5 15l3-9 9-2 4 9-6 7z"/><circle cx="10" cy="12" r="1"/><circle cx="14" cy="10" r="1"/><circle cx="13" cy="15" r="1"/>', MOD);
registerIcon('uvproject', '<rect x="4" y="4" width="10" height="10"/><path d="M4 9h10M9 4v10"/><path d="M14 14l6 6M16 20h4v-4"/>', ATTR);

registerShelfTool({ shelf: 'Create', label: 'Helix', icon: 'helix', requires: 'sop/helix', run: (app) => void createSop(app, 'helix') });
const tool = (shelf: string, label: string, type: string, icon: string) => registerShelfTool({ shelf, label, icon, requires: `sop/${type}`, run: (app) => void appendToObject(app, type) });
tool('Model', 'Boolean', 'boolean', 'boolean');
tool('Model', 'Sweep', 'sweep', 'sweep');
tool('Model', 'Revolve', 'revolve', 'revolve');
tool('Polygon', 'PolyBevel', 'polybevel', 'polybevel');
tool('Polygon', 'PolyReduce', 'polyreduce', 'polyreduce');
tool('Polygon', 'PolyWire', 'polywire', 'polywire');
registerShelfTool({
  shelf: 'Model', label: 'Voronoi Fracture', icon: 'voronoi', requires: 'sop/voronoifracture',
  run: (app) => {
    const n = appendToObject(app, 'voronoifracture'), net = n.parent!, srcConn = n.inputConn(0);
    if (!srcConn || !registry.has('sop/scatter')) return;
    const sc = net.add('scatter', { x: n.x + 180, y: n.y - 35, parms: { npts: 20 } });
    net.connect(srcConn.node, sc, 0);
    net.connect(sc, n, 1);
    app.changed();
  },
});
