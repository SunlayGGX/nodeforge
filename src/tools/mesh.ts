// Mesh tools: edge damage, thicken, curvature, occlusion, LODs, auto UV, voxel mesh, quadrangulate, color gradient,
// instancing by attribute, mesh tiling and scattering along curves.
import { Geometry, type Prim } from '../core/geometry.ts';
import { defineSop, evalRamp, P, type Ramp } from '../core/scene.ts';
import { noise3, rng } from '../core/expr.ts';
import { PointIndex } from '../core/spatial.ts';
import { type V3, add, bboxDiag, cross, dist, dot, fixTJunctions, len, madd, mul, newell, norm, perp, soupToGeometry, sub, triangulate, v3 } from '../geo/vec.ts';
import { cpoly, csg, type CPoly } from '../geo/csg.ts';
import { convexHull } from '../geo/hull.ts';
import { featureEdges, kedge } from '../geo2/topo.ts';
import { connectedComponents } from '../nodes/sop_core.ts';
import { islandPrims, packIslands, uvIslands, writeUV } from '../uv/uv.ts';
import { triangles } from '../vol/grid.ts';
import { BVH } from './bvh.ts';
import { CAT, TAU, polylines, quiet, runSop } from './common.ts';

const UP: V3 = [0, 1, 0];
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const pointNormals = (g: Geometry): ArrayLike<number> => (g.points.N?.size === 3 && g.points.N.type !== 'string' ? g.points.N.data : g.computePointNormals());
const live = (p: Prim) => p.closed && p.pts.length >= 3 && !p.packed;

/** Clone of `src` with new prims: prim attributes from prim `from`, vertex attributes from the flat source vertices `vs`. */
function rebuildV(src: Geometry, prims: { prim: Prim; from: number; vs: number[] }[]): Geometry {
  const g = src.clone();
  g.prims = prims.map((p) => p.prim);
  for (const [k, a] of Object.entries(src.primAttribs)) g.primAttribs[k] = { ...a, data: prims.flatMap((p) => a.data.slice(p.from * a.size, p.from * a.size + a.size)) };
  for (const [k, a] of Object.entries(src.vertexAttribs)) g.vertexAttribs[k] = { ...a, data: prims.flatMap((p) => p.vs.flatMap((v) => a.data.slice(v * a.size, v * a.size + a.size))) };
  return g;
}

// ================================================================================ edge damage

/** Closed polygons as convex planar pieces for CSG (non-convex or non-planar faces are triangulated). */
function toCPolys(g: Geometry, eps: number): CPoly[] {
  const out: CPoly[] = [];
  g.prims.forEach((pr, pi) => {
    if (!live(pr)) return;
    const v = pr.pts.map((i) => v3(g.P, i)), n = norm(newell(v));
    const convex = v.every((q, i) => Math.abs(dot(n, sub(q, v[0]))) <= eps && dot(cross(sub(q, v[(i + v.length - 1) % v.length]), sub(v[(i + 1) % v.length], q)), n) >= -eps * eps);
    for (const t of convex ? [v.map((_, i) => i)] : triangulate(v)) {
      const c = cpoly(t.map((i) => v[i]), pi * 2);
      if (c) out.push(c);
    }
  });
  return out;
}

defineSop({
  type: 'edgedamage', label: 'Edge Damage', category: CAT, icon: 'edgedamage', inputs: 1, minInputs: 1,
  parms: [
    P.menu('mode', 'Method', ['boolean', 'displace'], { menuLabels: ['Boolean Chips', 'Displace Points'] }),
    P.int('seed', 'Seed', 1), P.float('angle', 'Sharp Edge Angle', 40, { help: 'Edges whose faces meet at more than this angle get damaged' }),
    P.float('size', 'Chip Size', 0.08), P.float('density', 'Density', 0.6, { min: 0, max: 1 }), P.float('noisefreq', 'Noise Frequency', 3, { help: 'Noise that clusters the damage and varies its size' }),
    P.int('chippoints', 'Chip Points', 10, { min: 4, hideWhen: (p) => p.mode !== 'boolean' }),
    P.float('depth', 'Depth', 0.04, { hideWhen: (p) => p.mode !== 'displace' }),
  ],
  help: 'Chips the sharp edges of a mesh (edges whose faces meet at more than the angle). Boolean Chips subtracts small random convex chunks placed along the edges, sized and clustered by noise: the cut faces go in the prim group "damage" (point attributes other than P are not kept, so run it before UV tools). Displace Points pushes points near sharp edges inward with noise and writes a point "damage" mask; it needs a dense mesh (after Subdivide or Remesh).',
  cook([src], p, ctx) {
    const g = src.unpack(), diag = Math.max(1e-9, bboxDiag(g.P)), r = rng(p.seed), size = Math.max(1e-6, p.size), o = [r() * 100, r() * 100, r() * 100];
    const sharp = featureEdges(g, p.angle).map(kedge);
    if (!sharp.length) { ctx.warn('No sharp edges at this angle'); return src; }
    const noise = (q: V3) => 0.5 + 0.5 * noise3(q[0] * p.noisefreq + o[0], q[1] * p.noisefreq + o[1], q[2] * p.noisefreq + o[2]);
    if (p.mode === 'displace') {
      const out = g.clone(), N = pointNormals(g), dmg = out.addAttrib('point', 'damage', 1), mids = new PointIndex(sharp.flatMap(([a, b]) => mul(add(v3(g.P, a), v3(g.P, b)), 0.5)));
      const half = sharp.reduce((m, [a, b]) => Math.max(m, dist(v3(g.P, a), v3(g.P, b))), 0) / 2;
      for (let i = 0; i < g.numPoints; i++) {
        const q = v3(g.P, i);
        let d = Infinity;
        for (const e of mids.within(q[0], q[1], q[2], half + size)) {
          const A = v3(g.P, sharp[e][0]), D = sub(v3(g.P, sharp[e][1]), A), L2 = dot(D, D), t = L2 > 0 ? clamp(dot(sub(q, A), D) / L2, 0, 1) : 0;
          d = Math.min(d, dist(q, madd(A, D, t)));
        }
        if (d >= size) continue;
        const k = (1 - d / size) ** 2 * clamp(noise(q) * 2 - 1 + p.density, 0, 1);
        dmg.data[i] = k;
        for (let c = 0; c < 3; c++) out.P[i * 3 + c] -= N[i * 3 + c] * k * p.depth;
      }
      return out;
    }
    // chips: non-overlapping convex chunks along the sharp edges, subtracted in one CSG pass
    const chips: { c: V3; rad: number }[] = [];
    for (const [a, b] of sharp) {
      const A = v3(g.P, a), B = v3(g.P, b), L = dist(A, B), n = Math.max(1, Math.floor(L / (size * 1.5)));
      for (let k = 0; k < n; k++) {
        const c = madd(A, sub(B, A), (k + 0.2 + 0.6 * r()) / n), w = noise(c);
        if (r() > p.density * (0.3 + 1.4 * w)) continue;
        const rad = size * (0.5 + 0.7 * w) * (0.8 + 0.4 * r());
        if (chips.every((q) => dist(q.c, c) > q.rad + rad)) chips.push({ c, rad });
      }
    }
    if (!chips.length) return src;
    const B: CPoly[] = [];
    chips.forEach(({ c, rad }, ci) => {
      const V = Array.from({ length: Math.max(4, p.chippoints) }, (): V3 => {
        const u = norm([r() * 2 - 1, r() * 2 - 1, r() * 2 - 1]);
        return madd(c, len(u) ? u : UP, rad * (0.6 + 0.4 * r()));
      });
      for (const t of convexHull(V) ?? []) {
        const cp = cpoly(t.map((i) => V[i]), ci * 2 + 1);
        if (cp) B.push(cp);
      }
    });
    const A = toCPolys(g, 1e-7 * diag);
    if (!A.length) throw new Error('Input has no closed polygons');
    const res = csg(A, B, 'subtract', 1e-7 * diag), { geo, src: from } = soupToGeometry(res.map((c) => ({ v: c.v, src: c.src })), 1e-6 * diag);
    fixTJunctions(geo, 1e-6 * diag);
    for (const [k, a] of Object.entries(g.primAttribs)) {
      if (k.startsWith('group:')) continue;
      const d = a.type === 'string' ? geo.addStringAttrib('prim', k) : geo.addAttrib('prim', k, a.size, [], a.type as 'int' | 'float' | undefined);
      from.forEach((s, i) => { if (s % 2 === 0) for (let t = 0; t < a.size; t++) d.data[i * a.size + t] = a.data[(s >> 1) * a.size + t]; });
    }
    geo.setGroup('prim', 'damage', from.map((s) => s % 2 === 1));
    return geo;
  },
});

// ================================================================================ thicken

/** Reverses the winding of every prim, keeping vertex attributes on their vertices. */
function reversePrims(g: Geometry): void {
  const off = g.vertexOffsets();
  g.prims.forEach((pr, i) => {
    pr.pts.reverse();
    for (const a of Object.values(g.vertexAttribs))
      for (let lo = off[i], hi = off[i + 1] - 1; lo < hi; lo++, hi--)
        for (let k = 0; k < a.size; k++) [a.data[lo * a.size + k], a.data[hi * a.size + k]] = [a.data[hi * a.size + k], a.data[lo * a.size + k]];
  });
}

defineSop({
  type: 'thicken', label: 'Thicken', category: CAT, icon: 'thicken', inputs: 1, minInputs: 1,
  parms: [P.float('thickness', 'Thickness', 0.1), P.menu('side', 'Grow', ['front', 'back', 'both'], { menuLabels: ['Along Normals', 'Against Normals', 'Both Sides (centered)'] })],
  help: 'Turns a surface into a solid shell: the polygons are offset along their smooth point normals (or N), a reversed copy closes the back, and side walls bridge every open boundary edge, so a closed input gives a hollow shell and an open one a closed slab. Vertex and prim attributes are kept on both shells.',
  cook([src], p) {
    const g = src.unpack().clone(), N = Array.from(pointNormals(g)), n0 = g.numPoints, t = p.thickness, f = p.side === 'front' ? 1 : p.side === 'back' ? 0 : 0.5;
    const back = g.clone().keepPrimsOnly(g.prims.map(live));
    for (let i = 0; i < n0 * 3; i++) (back.P[i] -= N[i] * t * (1 - f)), (g.P[i] += N[i] * t * f);
    reversePrims(back);
    if (back.points.N?.size === 3) back.points.N.data = back.points.N.data.map((x: number) => -x);
    const used = new Set<number>();
    for (const pr of back.prims) pr.pts.forEach((a, k) => used.add(pr.pts[(k + 1) % pr.pts.length] * n0 + a)); // forward edges of the front shell
    const walls: number[][] = [];
    for (const pr of g.prims) if (live(pr)) pr.pts.forEach((a, k) => { const b = pr.pts[(k + 1) % pr.pts.length]; if (!used.has(b * n0 + a)) walls.push([b, a, a + n0, b + n0]); });
    g.append(back);
    for (const w of walls) g.addPrim(w);
    return g;
  },
});

// ================================================================================ curvature

/**
 * Per-point curvature of the closed polygons: mean (cotangent Laplacian, positive on convex areas), gaussian (angle
 * deficit over a third of the incident area) or convexity (mean of -N·edge direction over the point's edges, -1..1).
 * Boundary points get 0 for mean and gaussian.
 */
export function curvature(g: Geometry, kind: string): Float64Array {
  const n = g.numPoints, P = g.P, N = pointNormals(g), area = new Float64Array(n), ang = new Float64Array(n), lap = new Float64Array(n * 3);
  const conv = new Float64Array(n), cnt = new Float64Array(n), use = new Map<number, number>();
  for (const pr of g.prims) {
    if (!live(pr)) continue;
    for (const t of triangulate(pr.pts.map((i) => v3(P, i)))) {
      const id = t.map((i) => pr.pts[i]);
      for (let k = 0; k < 3; k++) {
        const a = id[k], b = id[(k + 1) % 3], c = id[(k + 2) % 3], u = sub(v3(P, b), v3(P, a)), w = sub(v3(P, c), v3(P, a)), cr = len(cross(u, w));
        ang[a] += Math.atan2(cr, dot(u, w));
        area[a] += cr / 6;
        const cot = cr > 1e-20 ? dot(u, w) / cr : 0;
        for (let j = 0; j < 3; j++) (lap[b * 3 + j] += cot * (P[c * 3 + j] - P[b * 3 + j])), (lap[c * 3 + j] += cot * (P[b * 3 + j] - P[c * 3 + j]));
      }
    }
    pr.pts.forEach((a, k) => {
      const b = pr.pts[(k + 1) % pr.pts.length], d = norm(sub(v3(P, b), v3(P, a)));
      conv[a] -= N[a * 3] * d[0] + N[a * 3 + 1] * d[1] + N[a * 3 + 2] * d[2];
      conv[b] += N[b * 3] * d[0] + N[b * 3 + 1] * d[1] + N[b * 3 + 2] * d[2];
      (cnt[a] += 1), (cnt[b] += 1);
      const key = Math.min(a, b) * n + Math.max(a, b);
      use.set(key, (use.get(key) ?? 0) + 1);
    });
  }
  const border = new Uint8Array(n);
  for (const [key, c] of use) if (c === 1) (border[Math.floor(key / n)] = 1), (border[key % n] = 1);
  return Float64Array.from({ length: n }, (_, i) => {
    if (kind === 'convexity') return cnt[i] ? conv[i] / cnt[i] : 0;
    if (border[i] || area[i] <= 0) return 0;
    if (kind === 'gaussian') return (TAU - ang[i]) / area[i];
    return -(lap[i * 3] * N[i * 3] + lap[i * 3 + 1] * N[i * 3 + 1] + lap[i * 3 + 2] * N[i * 3 + 2]) / (4 * area[i]);
  });
}

/** Blue (-1) → white (0) → red (+1). */
const diverging = (x: number) => (x < 0 ? [1 + x * 0.85, 1 + x * 0.6, 1] : [1, 1 - x * 0.75, 1 - x * 0.85]);

defineSop({
  type: 'curvature', label: 'Curvature', category: CAT, icon: 'curvature', inputs: 1, minInputs: 1,
  parms: [
    P.menu('type', 'Curvature Type', ['mean', 'gaussian', 'convexity'], { menuLabels: ['Mean', 'Gaussian', 'Convexity (-1 concave .. 1 convex)'] }),
    P.string('attrib', 'Attribute', 'curvature'), P.toggle('visualize', 'Visualize as Color', false), P.float('range', 'Color Range', 1, { hideWhen: (p) => !p.visualize }),
  ],
  help: 'Measures surface curvature per point into a float attribute: Mean (1/radius on a sphere; positive where convex, negative in cavities), Gaussian (1/radius² on a sphere; negative on saddles) or Convexity, a scale-free -1..1 value from how the neighbouring points fall away from the normal (good for edge-wear and cavity masks). Visualize writes Cd from blue (concave) through white to red (convex) over ±range.',
  cook([src], p) {
    const g = src.clone(), c = curvature(g, p.type);
    g.addAttrib('point', p.attrib || 'curvature', 1).data = Array.from(c);
    if (p.visualize) {
      const Cd = g.addAttrib('point', 'Cd', 3);
      c.forEach((x, i) => diverging(clamp(x / (p.range || 1), -1, 1)).forEach((v, k) => (Cd.data[i * 3 + k] = v)));
    }
    return g;
  },
});

// ================================================================================ occlusion

/** Ambient occlusion per point (smooth normals) or per vertex (face normals): fraction of cosine-weighted rays that escape. */
export function occlusion(g: Geometry, bvh: BVH, o: { samples: number; maxdist: number; seed: number; vertex: boolean }): Float64Array {
  const r = rng(o.seed), bias = 1e-4 * Math.max(1e-9, bboxDiag(g.P)), ns = Math.max(1, Math.min(1024, o.samples)), far = o.maxdist > 0 ? o.maxdist : Infinity;
  const N = o.vertex ? null : pointNormals(g), elems: [number, V3][] = [];
  if (N) for (let i = 0; i < g.numPoints; i++) elems.push([i, [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]]]);
  else g.prims.forEach((pr, pi) => { const n = norm(g.primNormal(pi).toArray() as V3); for (const pt of pr.pts) elems.push([pt, n]); });
  return Float64Array.from(elems, ([pt, n0]) => {
    const n = len(n0) ? norm(n0) : UP, t = perp(n), b = cross(n, t), q = madd(v3(g.P, pt), n, bias);
    let hit = 0;
    for (let s = 0; s < ns; s++) {
      const u = r(), ph = TAU * r(), rr = Math.sqrt(u), d = add(add(mul(t, rr * Math.cos(ph)), mul(b, rr * Math.sin(ph))), mul(n, Math.sqrt(1 - u)));
      if (bvh.cast(q[0], q[1], q[2], d[0], d[1], d[2], far, true) < Infinity) hit++;
    }
    return 1 - hit / ns;
  });
}

defineSop({
  type: 'occlusion', label: 'Occlusion', category: CAT, icon: 'occlusion', inputs: 2, minInputs: 1, inputLabels: ['Geometry', 'Extra Occluders'],
  parms: [
    P.menu('class', 'Class', ['point', 'vertex'], { menuLabels: ['Points (smooth normals)', 'Vertices (face normals)'] }), P.int('samples', 'Samples', 32, { min: 1, max: 1024 }),
    P.float('maxdist', 'Max Distance', 0, { help: '0 = unlimited' }), P.int('seed', 'Seed', 0), P.string('attrib', 'Attribute', 'occlusion'),
    P.toggle('tocd', 'Multiply Cd', false),
  ],
  help: 'Bakes ambient occlusion into a float attribute (1 = open sky, 0 = fully occluded): from every point (or vertex) it casts cosine-weighted rays over the hemisphere around the normal against a BVH of the geometry plus the optional second input, and stores the fraction that escape within the max distance. Multiply Cd darkens the colors for a quick bake preview.',
  cook([src, extra = new Geometry()], p) {
    const g = src.unpack().clone(), vertex = p.class === 'vertex', a = triangles(g), b = triangles(extra.unpack()), T = new Float64Array(a.length + b.length);
    T.set(a), T.set(b, a.length);
    const bvh = new BVH(T);
    const ao = occlusion(g, bvh, { samples: p.samples, maxdist: p.maxdist, seed: p.seed, vertex }), cls = vertex ? 'vertex' : 'point';
    g.addAttrib(cls, p.attrib || 'occlusion', 1).data = Array.from(ao);
    if (p.tocd) {
      // vertex colors start from the vertex Cd, else the point Cd (read before the vertex attribute shadows it)
      const look = vertex ? g.vertexOrPoint('Cd') : null, vp = vertex ? g.prims.flatMap((pr) => pr.pts) : [], Cd = g.addAttrib(cls, 'Cd', 3, [1, 1, 1]);
      ao.forEach((a, i) => {
        const c = look ? look(vp[i], i) : Cd.data.slice(i * 3, i * 3 + 3);
        for (let k = 0; k < 3; k++) Cd.data[i * 3 + k] = (c[k] ?? 1) * a;
      });
    }
    return g;
  },
});

// ================================================================================ LODs

const triCount = (g: Geometry) => g.prims.reduce((s, p) => s + (live(p) ? p.pts.length - 2 : 0), 0);

defineSop({
  type: 'lodcreate', label: 'LOD Create', category: CAT, icon: 'lodcreate', inputs: 1, minInputs: 1,
  parms: [
    P.int('levels', 'LOD Levels', 3, { min: 1, max: 8, help: 'Including LOD 0, the input itself' }), P.float('ratio', 'Keep per Level', 0.5, { min: 0.01, max: 1, help: 'Fraction of the triangles of the previous level that each LOD keeps' }),
    P.toggle('keepborder', 'Keep Boundaries', true), P.toggle('pack', 'Pack LODs', true),
    P.float('spacing', 'Preview Spacing', 1.25, { help: 'LOD n sits n × spacing × the input width along X; 0 stacks them' }),
  ],
  help: 'Builds levels of detail with a PolyReduce chain: each LOD keeps the given fraction of the previous one\'s triangles (quadric error collapse). Each LOD is a packed primitive (or unpacked pieces) with prim attributes "lod" (0 = full detail), "name" (lod0, lod1 …) and "polycount" (triangles), spread along X for preview.',
  cook([src], p, ctx) {
    const out = new Geometry(), b = src.bbox(), w = b.max.x > b.min.x ? b.max.x - b.min.x : 1;
    let cur = src;
    for (let l = 0; l < Math.max(1, Math.min(8, p.levels)); l++) {
      if (l) cur = runSop('polyreduce', [cur], { percentage: p.ratio * 100, keepborder: p.keepborder }, quiet(ctx));
      const x = l * p.spacing * w, piece = new Geometry();
      if (p.pack) piece.addPacked(cur, x, 0, 0);
      else piece.append(cur).P.forEach((_, i, P) => i % 3 === 0 && (P[i] += x));
      piece.addAttrib('prim', 'lod', 1, [l], 'int');
      piece.addAttrib('prim', 'polycount', 1, [triCount(cur)], 'int');
      piece.addStringAttrib('prim', 'name', 'lod' + l);
      out.append(piece);
    }
    return out;
  },
});

// ================================================================================ auto UV

/** Box projection: each face takes the plane of its dominant normal axis (unmirrored as seen from outside). 2 floats per vertex. */
export function boxUV(g: Geometry): Float64Array {
  const uv = new Float64Array(g.numVertices * 2);
  let v = 0;
  g.prims.forEach((pr, pi) => {
    const n = g.primNormal(pi), a = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)], ax = a[0] >= a[1] && a[0] >= a[2] ? 0 : a[1] >= a[2] ? 1 : 2, s = Math.sign([n.x, n.y, n.z][ax]) || 1;
    for (const pt of pr.pts) {
      const [x, y, z] = v3(g.P, pt);
      [uv[v * 2], uv[v * 2 + 1]] = ax === 0 ? [-s * z, y] : ax === 1 ? [x, -s * z] : [s * x, y];
      v++;
    }
  });
  return uv;
}

defineSop({
  type: 'autouv', label: 'Auto UV', category: CAT, icon: 'autouv', inputs: 1, minInputs: 1,
  parms: [P.float('padding', 'Padding', 0.01, { min: 0, max: 0.2 }), P.toggle('rotate', 'Rotate Islands', true)],
  help: 'One-click UVs for hard-surface models: every face is box-projected along its dominant normal axis (so texel density stays uniform and nothing is mirrored), connected faces sharing a projection form islands, and the islands are packed into the 0–1 square with the UV Layout packer. Writes a vertex uv.',
  cook([src], p) {
    const g = src.clone(), uv = boxUV(g);
    packIslands(g, uv, islandPrims(uvIslands(g, uv, 1e-9 * Math.max(1, bboxDiag(g.P)))), { padding: p.padding, rotate: p.rotate, scale3d: false });
    writeUV(g, uv);
    return g;
  },
});

// ================================================================================ voxel mesh

const FACES: [number[], number[][]][] = [
  [[1, 0, 0], [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]]], [[-1, 0, 0], [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]]],
  [[0, 1, 0], [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]]], [[0, -1, 0], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]]],
  [[0, 0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]], [[0, 0, -1], [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]]],
];

/** Occupancy of a voxel grid over the triangles: solid (inside by ray parity along X, needs a closed mesh) or the voxels the surface passes through. */
export function voxelize(T: Float64Array, min: V3, vs: number, res: number[], solid: boolean): Uint8Array {
  const [nx, ny, nz] = res, occ = new Uint8Array(nx * ny * nz), at = (i: number, j: number, k: number) => (k * ny + j) * nx + i;
  if (solid) {
    // rows sit slightly off-center, by different amounts in y and z (so also off y = ±z diagonals), and never hit shared edges exactly
    const rows: number[][] = Array.from({ length: ny * nz }, () => []), jy = 1.2345e-4, jz = 3.1416e-5;
    for (let o = 0; o < T.length; o += 9) {
      const ys = [T[o + 1], T[o + 4], T[o + 7]], zs = [T[o + 2], T[o + 5], T[o + 8]];
      const by = ys[1] - ys[0], bz = zs[1] - zs[0], cy = ys[2] - ys[0], cz = zs[2] - zs[0], den = by * cz - bz * cy;
      if (Math.abs(den) < 1e-18) continue;
      const j0 = Math.max(0, Math.ceil((Math.min(...ys) - min[1]) / vs - 0.5 - jy)), j1 = Math.min(ny - 1, Math.floor((Math.max(...ys) - min[1]) / vs - 0.5 - jy));
      const k0 = Math.max(0, Math.ceil((Math.min(...zs) - min[2]) / vs - 0.5 - jz)), k1 = Math.min(nz - 1, Math.floor((Math.max(...zs) - min[2]) / vs - 0.5 - jz));
      for (let k = k0; k <= k1; k++)
        for (let j = j0; j <= j1; j++) {
          const qy = min[1] + (j + 0.5 + jy) * vs - ys[0], qz = min[2] + (k + 0.5 + jz) * vs - zs[0], u = (qy * cz - qz * cy) / den, v = (by * qz - bz * qy) / den;
          if (u >= 0 && v >= 0 && u + v <= 1) rows[k * ny + j].push(T[o] + u * (T[o + 3] - T[o]) + v * (T[o + 6] - T[o]));
        }
    }
    rows.forEach((xs, r) => {
      xs.sort((a, b) => a - b);
      for (let s = 0; s + 1 < xs.length; s += 2)
        for (let i = Math.max(0, Math.ceil((xs[s] - min[0]) / vs - 0.5)); i <= Math.min(nx - 1, Math.floor((xs[s + 1] - min[0]) / vs - 0.5)); i++) occ[at(i, r % ny, Math.floor(r / ny))] = 1;
    });
    return occ;
  }
  const cell = (x: number, a: number, n: number) => clamp(Math.floor((x - min[a]) / vs), 0, n - 1);
  for (let o = 0; o < T.length; o += 9) {
    const A = v3(T, o / 3), B = v3(T, o / 3 + 1), C = v3(T, o / 3 + 2), m = Math.max(1, Math.ceil((2 * Math.max(dist(A, B), dist(B, C), dist(C, A))) / vs));
    for (let a = 0; a <= m; a++)
      for (let b = 0; a + b <= m; b++) {
        const q = add(madd(A, sub(B, A), a / m), mul(sub(C, A), b / m));
        occ[at(cell(q[0], 0, nx), cell(q[1], 1, ny), cell(q[2], 2, nz))] = 1;
      }
  }
  return occ;
}

defineSop({
  type: 'voxelmesh', label: 'Voxel Mesh', category: CAT, icon: 'voxelmesh', inputs: 1, minInputs: 1,
  parms: [P.float('voxelsize', 'Voxel Size', 0.1, { min: 0.001 }), P.menu('fill', 'Fill', ['solid', 'surface'], { menuLabels: ['Solid (closed input)', 'Surface Shell'] })],
  help: 'Blocky remesh: voxelizes the input on a grid of the given voxel size, either filling the inside of a closed mesh (ray parity along X) or only the voxels the surface passes through, and outputs the outer faces of the filled voxels as quads with shared corners, a closed cube-built surface.',
  cook([src], p) {
    const T = triangles(src.unpack()), b = src.bbox(), vs = Math.max(1e-4, p.voxelsize), min: V3 = [b.min.x, b.min.y, b.min.z];
    if (!T.length) throw new Error('Input has no polygons');
    const res = [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z].map((e) => Math.max(1, Math.ceil(e / vs - 1e-9)));
    if (res[0] * res[1] * res[2] > 8e6) throw new Error(`${res.join(' x ')} voxels is too many; raise the voxel size`);
    const occ = voxelize(T, min, vs, res, p.fill === 'solid'), [nx, ny, nz] = res, g = new Geometry(), corner = new Map<number, number>();
    const filled = (i: number, j: number, k: number) => i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz && occ[(k * ny + j) * nx + i] === 1;
    const pt = (i: number, j: number, k: number) => {
      const key = (k * (ny + 1) + j) * (nx + 1) + i;
      let id = corner.get(key);
      if (id === undefined) corner.set(key, (id = g.addPoint(min[0] + i * vs, min[1] + j * vs, min[2] + k * vs)));
      return id;
    };
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++)
          if (filled(i, j, k)) for (const [d, quad] of FACES) if (!filled(i + d[0], j + d[1], k + d[2])) g.addPrim(quad.map((c) => pt(i + c[0], j + c[1], k + c[2])));
    return g;
  },
});

// ================================================================================ quadrangulate

/** Pairs edge-adjacent triangles into quads, best (most rectangular) pairs first, if near coplanar and convex. */
export function quadrangulate(src: Geometry, maxAngle: number): Geometry {
  const g = src, np = g.numPoints, off = g.vertexOffsets(), owner = new Map<number, [number, number]>(), cos = Math.cos(maxAngle * (Math.PI / 180));
  const tri = (i: number) => live(g.prims[i]) && g.prims[i].pts.length === 3;
  g.prims.forEach((pr, i) => tri(i) && pr.pts.forEach((a, k) => owner.set(a * np + pr.pts[(k + 1) % 3], [i, k])));
  const cands: { i: number; j: number; q: number[]; vs: number[]; score: number }[] = [];
  g.prims.forEach((pr, i) => {
    if (!tri(i)) return;
    for (let k = 0; k < 3; k++) {
      const [a, b, c] = [pr.pts[k], pr.pts[(k + 1) % 3], pr.pts[(k + 2) % 3]], tw = owner.get(b * np + a);
      if (!tw || tw[0] <= i) continue;
      const [j, kk] = tw, d = g.prims[j].pts[(kk + 2) % 3], q = [a, d, b, c], V = q.map((x) => v3(g.P, x));
      const n1 = norm(g.primNormal(i).toArray() as V3), n2 = norm(g.primNormal(j).toArray() as V3), n = norm(add(n1, n2));
      if (dot(n1, n2) < cos || new Set(q).size < 4) continue;
      let score = 0, convex = true;
      for (let m = 0; m < 4; m++) {
        const e0 = sub(V[(m + 3) % 4], V[m]), e1 = sub(V[(m + 1) % 4], V[m]);
        if (dot(cross(e1, e0), n) <= 0) convex = false;
        score += Math.abs(Math.acos(clamp(dot(norm(e0), norm(e1)), -1, 1)) - Math.PI / 2);
      }
      if (convex) cands.push({ i, j, q, vs: [off[i] + k, off[j] + ((kk + 2) % 3), off[i] + ((k + 1) % 3), off[i] + ((k + 2) % 3)], score });
    }
  });
  cands.sort((x, y) => x.score - y.score || x.i - y.i || x.j - y.j);
  const quad = new Map<number, (typeof cands)[number]>(), taken = new Uint8Array(g.prims.length);
  for (const c of cands) if (!taken[c.i] && !taken[c.j]) (taken[c.i] = taken[c.j] = 1), quad.set(c.i, c);
  const prims: { prim: Prim; from: number; vs: number[] }[] = [];
  g.prims.forEach((pr, i) => {
    const c = quad.get(i);
    if (c) prims.push({ prim: { pts: c.q, closed: true }, from: i, vs: c.vs });
    else if (!taken[i]) prims.push({ prim: pr.packed ? { ...pr, pts: pr.pts.slice() } : { pts: pr.pts.slice(), closed: pr.closed }, from: i, vs: pr.pts.map((_, k) => off[i] + k) });
  });
  return rebuildV(g, prims);
}

defineSop({
  type: 'quadrangulate', label: 'Quadrangulate', category: CAT, icon: 'quadrangulate', inputs: 1, minInputs: 1,
  parms: [P.float('maxangle', 'Max Fold Angle', 20, { min: 0, max: 90, help: 'Two triangles merge only if their normals differ by less than this' })],
  help: 'Turns a triangle mesh back into quads: every pair of edge-adjacent triangles that is nearly coplanar and forms a convex quad is a candidate, and the most rectangular pairs are merged first (greedy). Unpaired triangles and other polygons are kept; prim and vertex attributes carry over.',
  cook: ([src], p) => quadrangulate(src, p.maxangle),
});

// ================================================================================ color gradient

const GRADIENT: Ramp = { color: true, keys: [{ t: 0, v: [0.1, 0.2, 0.55] }, { t: 0.5, v: [0.25, 0.7, 0.45] }, { t: 1, v: [1, 0.85, 0.3] }] };
function hsv(h: number, s: number, v: number): number[] {
  const f = (n: number) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}

/** Piece id per prim: by a prim attribute's values (first-seen order) or by connectivity. */
function pieces(g: Geometry, attrib: string): number[] {
  const a = attrib ? g.primAttribs[attrib] : undefined;
  if (!a) return connectedComponents(g);
  const ids = new Map<string, number>();
  return g.prims.map((_, i) => {
    const k = String(a.data.slice(i * a.size, i * a.size + a.size));
    if (!ids.has(k)) ids.set(k, ids.size);
    return ids.get(k)!;
  });
}

defineSop({
  type: 'colorgradient', label: 'Color Gradient', category: CAT, icon: 'colorgradient', inputs: 1, minInputs: 1,
  parms: [
    P.menu('mode', 'Mode', ['axis', 'piece', 'random'], { menuLabels: ['Bounding Box Axis', 'Piece Index (ramp)', 'Random per Piece'] }),
    P.menu('class', 'Class', ['point', 'prim'], { menuLabels: ['Points', 'Primitives'] }),
    P.menu('axis', 'Axis', ['x', 'y', 'z'], { default: 'y', hideWhen: (p) => p.mode !== 'axis' }),
    P.string('pieceattrib', 'Piece Attribute', '', { help: 'Prim attribute that names pieces (e.g. name); empty = connected pieces', hideWhen: (p) => p.mode === 'axis' }),
    P.ramp('ramp', 'Color Ramp', true, { default: GRADIENT, hideWhen: (p) => p.mode === 'random' }), P.int('seed', 'Seed', 0, { hideWhen: (p) => p.mode !== 'random' }),
  ],
  help: 'Colors geometry (Cd) for look development and debugging: along a bounding box axis through a color ramp, by piece number through the ramp, or with a random color per piece. Pieces are connected parts, or groups of prims sharing a value of the piece attribute (e.g. name from Voronoi Fracture).',
  cook([src], p) {
    const g = src.clone(), prim = p.class === 'prim', Cd = g.addAttrib(prim ? 'prim' : 'point', 'Cd', 3, [1, 1, 1]);
    const put = (i: number, c: number[]) => { for (let k = 0; k < 3; k++) Cd.data[i * 3 + k] = c[k]; };
    if (p.mode === 'axis') {
      const ax = 'xyz'.indexOf(p.axis), b = g.bbox(), lo = b.min.getComponent(ax), span = b.max.getComponent(ax) - lo || 1;
      const n = prim ? g.prims.length : g.numPoints;
      for (let i = 0; i < n; i++) put(i, evalRamp(p.ramp, ((prim ? g.primCentroid(i).getComponent(ax) : g.P[i * 3 + ax]) - lo) / span) as number[]);
      return g;
    }
    const id = pieces(g, p.pieceattrib), count = id.reduce((m, x) => Math.max(m, x + 1), 1);
    const color = (k: number) => {
      if (p.mode === 'piece') return evalRamp(p.ramp, count > 1 ? k / (count - 1) : 0) as number[];
      const r = rng(p.seed * 7919 + k + 1);
      return hsv(r(), 0.45 + 0.4 * r(), 0.65 + 0.35 * r());
    };
    g.prims.forEach((pr, i) => (prim ? put(i, color(id[i])) : pr.pts.forEach((pt) => put(pt, color(id[i])))));
    return g;
  },
});

// ================================================================================ instance by attribute

defineSop({
  type: 'instancebyattrib', label: 'Instance by Attribute', category: CAT, icon: 'instancebyattrib', inputs: Infinity, minInputs: 2,
  inputLabels: ['Points', 'Variant 0', 'Variant 1', 'Variant 2', 'Variant 3', 'Variant 4'],
  parms: [
    P.string('attrib', 'Variant Attribute', 'instance', { help: 'Point attribute choosing the variant: an index, or a string (distinct values in sorted order)' }),
    P.toggle('pack', 'Pack and Instance', true), P.int('seed', 'Seed', 0, { help: 'Random variants when the points have no such attribute' }),
  ],
  help: 'Copies a different geometry onto each point: the inputs after the first are the variants, and the point attribute (instance by default) picks one per point by index (wrapped to the variant count) or, for string values, by their sorted order. Copies use Copy to Points (N/up/orient/pscale/scale); prims get an int "variant" attribute. Without the attribute, variants are picked at random by seed.',
  cook([pts, ...variants], p, ctx) {
    const a = pts.points[p.attrib], n = variants.length, r = rng(p.seed);
    if (!a) ctx.warn(`No point attribute "${p.attrib}": variants picked at random`);
    const keys = a?.type === 'string' ? [...new Set(a.data as string[])].sort() : null;
    const pick = Array.from({ length: pts.numPoints }, (_, i) => {
      const v = !a ? Math.floor(r() * n) : keys ? keys.indexOf(a.data[i]) : Math.round(+a.data[i * a.size]) || 0;
      return ((v % n) + n) % n;
    });
    const out = new Geometry();
    variants.forEach((v, k) => {
      const mask = pick.map((x) => x === k);
      if (!mask.includes(true)) return;
      const sub = pts.clone().keepPrimsOnly(pts.prims.map(() => false)).keepPoints(mask), piece = runSop('copytopoints', [v, sub], { pack: p.pack }, ctx);
      piece.addAttrib('prim', 'variant', 1, [k], 'int');
      out.append(piece);
    });
    return out;
  },
});

// ================================================================================ along curves

/** Arc-length lookup on a polyline: position and smoothed unit tangent at distance s. */
function curveSampler(C0: V3[], closed: boolean) {
  const C = closed ? [...C0, C0[0]] : C0, n = C.length, m = n - 1, cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + dist(C[i - 1], C[i]));
  const T = C.map((_, i) => norm(closed ? sub(C[(i + 1) % m], C[(i - 1 + m) % m]) : sub(C[Math.min(m, i + 1)], C[Math.max(0, i - 1)])));
  const L = cum[n - 1];
  return {
    L,
    at(s: number): { p: V3; t: V3 } {
      s = closed && L > 0 ? ((s % L) + L) % L : clamp(s, 0, L);
      let lo = 0, hi = n - 2;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1; }
      const seg = cum[lo + 1] - cum[lo], u = seg > 0 ? (s - cum[lo]) / seg : 0, t = norm(madd(T[lo], sub(T[lo + 1], T[lo]), u));
      return { p: madd(C[lo], sub(C[lo + 1], C[lo]), u), t: len(t) ? t : norm(sub(C[lo + 1], C[lo])) };
    },
  };
}
/** Horizontal side vector (tangent × up) and the up vector perpendicular to the tangent. */
function sideUp(t: V3): [V3, V3] {
  const s0 = cross(t, UP), s = len(s0) > 1e-6 ? norm(s0) : perp(t, [1, 0, 0]);
  return [s, cross(s, t)];
}

defineSop({
  type: 'meshtiler', label: 'Mesh Tiler', category: CAT, icon: 'meshtiler', inputs: 2, minInputs: 2, inputLabels: ['Curves', 'Module'],
  parms: [
    P.menu('axis', 'Module Length Axis', ['x', 'z'], { menuLabels: ['X', 'Z'] }), P.toggle('stretch', 'Stretch to Fit', true, { help: 'Scale the modules so a whole number of them fills each curve' }),
    P.float('gap', 'Gap', 0),
  ],
  help: 'Repeats a module (fence, wall, rail, pipe segment …) along curves and bends every copy to follow them: the module\'s length axis runs along the curve, +Y stays up (frames keep the world up vector) and the other axis goes sideways. Stretch to Fit fits a whole number of modules; otherwise they keep their length and the rest of the curve stays empty. Prims get a "tile" number.',
  cook([curves, mod], p) {
    const b = mod.bbox(), zAxis = p.axis === 'z', lo = zAxis ? b.min.z : b.min.x, Lm = (zAxis ? b.max.z : b.max.x) - lo, out = new Geometry();
    if (!(Lm > 1e-9)) throw new Error('The module has no length along the chosen axis');
    const tile = mod.clone();
    delete tile.points.N, delete tile.vertexAttribs.N; // stale after bending
    for (const pl of polylines(curves)) {
      const c = curveSampler(pl.pts, pl.closed), step = Lm + Math.max(0, p.gap);
      const count = p.stretch ? Math.max(1, Math.round(c.L / step)) : Math.floor((c.L + Math.max(0, p.gap)) / step), sc = p.stretch ? c.L / (count * step) : 1;
      for (let k = 0; k < count; k++) {
        const g = tile.clone();
        for (let i = 0; i < g.numPoints; i++) {
          const [x, y, z] = v3(g.P, i), { p: q, t } = c.at((k * step + (zAxis ? z : x) - lo) * sc), [s, u] = sideUp(t), side = zAxis ? -x : z;
          const w = add(madd(q, u, y), mul(s, side));
          (g.P[i * 3] = w[0]), (g.P[i * 3 + 1] = w[1]), (g.P[i * 3 + 2] = w[2]);
        }
        g.addAttrib('prim', 'tile', 1, [k], 'int');
        out.append(g);
      }
    }
    return out;
  },
});

defineSop({
  type: 'scatteralongcurve', label: 'Scatter Along Curve', category: CAT, icon: 'scatteralongcurve', inputs: 1, minInputs: 1, inputLabels: ['Curves'],
  parms: [
    P.menu('mode', 'Placement', ['spacing', 'count'], { menuLabels: ['By Spacing', 'By Count'] }), P.float('spacing', 'Spacing', 0.5, { hideWhen: (p) => p.mode !== 'spacing' }),
    P.int('count', 'Count', 10, { min: 1, hideWhen: (p) => p.mode !== 'count' }), P.float('jitter', 'Jitter Along', 0, { min: 0, max: 1, help: 'Random shift along the curve, as a fraction of the spacing' }),
    P.float('offset', 'Side Offset', 0, { help: 'Random sideways offset up to this distance' }), P.vec2('scale', 'Scale Range', [1, 1]), P.int('seed', 'Seed', 0),
  ],
  help: 'Places points along curves at a regular spacing or a fixed count per curve, optionally jittered along the curve and offset sideways. Each point gets N (the curve tangent), up (+Y), a random pscale in the scale range, curveu (0..1 along its curve) and id, ready for Copy to Points or Instance by Attribute.',
  cook([curves], p) {
    const out = new Geometry(), N = out.addAttrib('point', 'N', 3), up = out.addAttrib('point', 'up', 3), ps = out.addAttrib('point', 'pscale', 1, [1]);
    const cu = out.addAttrib('point', 'curveu', 1), id = out.addAttrib('point', 'id', 1, [], 'int'), r = rng(p.seed);
    for (const pl of polylines(curves)) {
      const c = curveSampler(pl.pts, pl.closed);
      if (!(c.L > 0)) continue;
      const n = p.mode === 'count' ? Math.max(1, p.count) : Math.floor(c.L / Math.max(1e-6, p.spacing) + 1e-9) + (pl.closed ? 0 : 1);
      const step = p.mode === 'count' ? (pl.closed ? c.L / n : n > 1 ? c.L / (n - 1) : 0) : p.spacing;
      for (let k = 0; k < Math.min(n, 1e6); k++) {
        const s0 = n === 1 && p.mode === 'count' && !pl.closed ? c.L / 2 : k * step, s = pl.closed ? s0 + p.jitter * step * (r() - 0.5) : clamp(s0 + p.jitter * step * (r() - 0.5), 0, c.L);
        const { p: q, t } = c.at(s), [side] = sideUp(t), w = madd(q, side, p.offset * (2 * r() - 1)), i = out.addPoint(w[0], w[1], w[2]);
        N.data.splice(i * 3, 3, ...t), up.data.splice(i * 3, 3, ...UP);
        (ps.data[i] = p.scale[0] + (p.scale[1] - p.scale[0]) * r()), (cu.data[i] = pl.closed ? (((s % c.L) + c.L) % c.L) / c.L : s / c.L), (id.data[i] = i);
      }
    }
    return out;
  },
});
