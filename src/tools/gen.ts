// Generator tools: trees (space colonization), rocks, buildings, lot subdivision, roads on terrain, cables.
import { Geometry } from '../core/geometry.ts';
import { defineSop, P } from '../core/scene.ts';
import { rng } from '../core/expr.ts';
import { PointIndex } from '../core/spatial.ts';
import { type SoupPoly, type V3, add, cross, dist, dot, len, lerp, madd, mul, newell, norm, perp, soupToGeometry, sub, triangulate } from '../geo/vec.ts';
import { convexHull, mergeCoplanar } from '../geo/hull.ts';
import { catmullClark } from '../nodes/sop_core.ts';
import { NOISE_LABELS, NOISE_MODES, ensureLayer, fractal, layer, sample2 } from '../hf/hf.ts';
import { BVH } from './bvh.ts';
import { CAT, DEG, columns, polylines, quiet, resamplePolyline, runSop, tube } from './common.ts';

const UP: V3 = [0, 1, 0];
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const randUnit = (r: () => number): V3 => {
  for (;;) {
    const q: V3 = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1], l = len(q);
    if (l > 1e-3 && l <= 1) return mul(q, 1 / l);
  }
};

// ================================================================================ tree

export type TreeOpts = { seed: number; height: number; crown: number[]; attractors: number; step: number; influence: number; kill: number; iterations: number; tropism: number; radius: number; exponent: number; tipradius: number };
export type Tree = { pos: V3[]; parent: number[]; kids: number[][]; weight: Float64Array; radius: Float64Array };

/**
 * Space colonization (Runions et al. 2007): attractor points fill an ellipsoid crown above a straight trunk; each
 * iteration every node grows one step toward the attractors closest to it, and attractors within the kill distance die.
 * Radii follow the pipe model: r = trunk radius · (tips below / all tips)^(1/exponent).
 */
export function growTree(o: TreeOpts): Tree {
  const r = rng(o.seed), step = Math.max(1e-3, o.step), cy = o.height + o.crown[1] / 2, A: V3[] = [];
  while (A.length < Math.max(1, Math.min(2e4, o.attractors))) {
    const q = randUnit(r), s = Math.cbrt(r()); // uniform in the ellipsoid
    A.push([(q[0] * s * o.crown[0]) / 2, cy + (q[1] * s * o.crown[1]) / 2, (q[2] * s * o.crown[2]) / 2]);
  }
  const pos: V3[] = [[0, 0, 0]], parent = [-1], kids: number[][] = [[]];
  const grow = (from: number, p: V3) => (pos.push(p), parent.push(from), kids.push([]), kids[from].push(pos.length - 1), pos.length - 1);
  let tip = 0; // trunk: straight up until an attractor is in reach
  while (pos[tip][1] < cy + o.crown[1] / 2 && !A.some((a) => dist(a, pos[tip]) < o.influence)) tip = grow(tip, [0, pos[tip][1] + step, 0]);
  const near = new Int32Array(A.length).fill(-1), nd = new Float64Array(A.length).fill(Infinity), alive = A.map(() => true);
  let seen = 0;
  for (let it = 0; it < o.iterations; it++) {
    for (let a = 0; a < A.length; a++) {
      if (!alive[a]) continue;
      for (let n = seen; n < pos.length; n++) {
        const d = dist(A[a], pos[n]);
        if (d < nd[a]) (nd[a] = d), (near[a] = n);
      }
      if (nd[a] < o.kill) alive[a] = false;
    }
    seen = pos.length;
    const pull = new Map<number, V3>();
    for (let a = 0; a < A.length; a++) {
      if (!alive[a] || nd[a] >= o.influence) continue;
      const v = norm(sub(A[a], pos[near[a]])), s = pull.get(near[a]);
      pull.set(near[a], s ? add(s, v) : v);
    }
    let grew = false;
    for (const [n, v] of pull) {
      const d = norm(add(norm(v), [0, o.tropism, 0]));
      if (!len(d)) continue;
      const p = madd(pos[n], d, step);
      if (kids[n].some((k) => dist(pos[k], p) < step * 0.2)) continue; // balanced between attractors: would regrow the same child
      grow(n, p);
      grew = true;
    }
    if (!grew) break;
  }
  const weight = new Float64Array(pos.length), radius = new Float64Array(pos.length);
  for (let n = pos.length - 1; n >= 0; n--) {
    if (!kids[n].length) weight[n] = 1;
    if (parent[n] >= 0) weight[parent[n]] += weight[n];
  }
  for (let n = 0; n < pos.length; n++) radius[n] = Math.max(o.tipradius, o.radius * (weight[n] / weight[0]) ** (1 / Math.max(1, o.exponent)));
  const heavy = (n: number) => kids[n].reduce((m, k) => (weight[k] > weight[m] ? k : m), kids[n][0]);
  for (let pass = 0; pass < 2; pass++) // relax the zig-zag of the growth steps
    for (let n = 1; n < pos.length; n++) if (kids[n].length) pos[n] = lerp(pos[n], mul(add(pos[parent[n]], pos[heavy(n)]), 0.5), 0.5);
  return { pos, parent, kids, weight, radius };
}

/** Unit leaf card (XY plane, stem at the origin, +Z normal) with vertex uv. */
function leafCard(): Geometry {
  const g = new Geometry(), uv = g.addAttrib('vertex', 'uv', 3);
  for (const [x, y] of [[-0.3, 0], [0.3, 0], [0.3, 1], [-0.3, 1]]) g.addPoint(x, y, 0);
  g.addPrim([0, 1, 2, 3]);
  uv.data = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  return g;
}

defineSop({
  type: 'treegen', label: 'Tree Generator', category: CAT, icon: 'treegen', inputs: 0,
  parms: [
    P.int('seed', 'Seed', 1), P.float('height', 'Trunk Height', 2.2), P.vec3('crown', 'Crown Size', [4, 3.5, 4]),
    P.int('attractors', 'Attraction Points', 500, { min: 1 }), P.float('step', 'Segment Length', 0.16), P.float('influence', 'Influence Radius', 1.2),
    P.float('kill', 'Kill Distance', 0.35), P.int('iterations', 'Max Iterations', 120), P.float('tropism', 'Tropism (Up)', 0.15, { help: 'Bias of every growth step: positive grows up, negative droops' }),
    P.float('radius', 'Trunk Radius', 0.14, { folder: 'Bark' }), P.float('exponent', 'Pipe Exponent', 2.3, { folder: 'Bark', help: 'Higher keeps branches thicker toward the tips' }),
    P.float('tipradius', 'Tip Radius', 0.008, { folder: 'Bark' }), P.int('cols', 'Tube Sides', 6, { folder: 'Bark', min: 3 }),
    P.toggle('leaves', 'Leaves', true, { folder: 'Leaves' }), P.int('leafcount', 'Leaves per Node', 2, { folder: 'Leaves' }),
    P.float('leafsize', 'Leaf Size', 0.28, { folder: 'Leaves' }), P.int('leafzone', 'Leaf Zone (tips)', 1, { folder: 'Leaves', help: 'Nodes carrying at most this many branch tips get leaves (1 = twigs only)' }),
    P.toggle('pack', 'Pack Leaves', true, { folder: 'Leaves', help: 'Leaves become packed prims sharing one card' }),
  ],
  help: 'Grows a tree by space colonization: attraction points fill an ellipsoid crown above a trunk, and branches grow step by step toward the points near them (Runions et al.). Branch radii follow the pipe model (thick trunk, thin twigs). Branches are swept into tubes with vertex uv (bark, prim group "bark"); leaf cards with uvs sit on the twigs (prim group "leaves"), as packed prims sharing one card unless Pack Leaves is off. The same seed always gives the same tree.',
  cook(_, p) {
    const t = growTree(p as TreeOpts), { pos, kids, weight, radius } = t, r = rng(p.seed + 7919);
    const bark = new Geometry(), uv = bark.addAttrib('vertex', 'uv', 3);
    // chains follow the heaviest child; every other child starts a new chain at its parent node
    const stack: number[][] = [[0]];
    while (stack.length) {
      const chain = stack.pop()!;
      for (let n = chain[chain.length - 1]; kids[n].length; ) {
        const ks = kids[n].slice().sort((a, b) => weight[b] - weight[a] || a - b);
        for (const k of ks.slice(1)) stack.push([n, k]);
        chain.push((n = ks[0]));
      }
      if (chain.length < 2) continue;
      const rad = chain.map((n, i) => radius[i === 0 && t.parent[chain[1]] === n && n !== 0 ? chain[1] : n]);
      tube(bark, chain.map((n) => pos[n]), rad, p.cols, uv);
    }
    bark.addAttrib('point', 'Cd', 3, [0.33, 0.22, 0.13]);
    const nb = bark.prims.length, leaves = new Geometry(), card = leafCard();
    if (p.leaves)
      for (let n = 1; n < pos.length; n++) {
        if (weight[n] > p.leafzone) continue;
        for (let c = 0; c < p.leafcount; c++) {
          const d = norm(add(randUnit(r), [0, 0.4, 0])), x0 = cross(d, randUnit(r)), x = len(x0) > 1e-3 ? norm(x0) : perp(d), z = cross(x, d);
          const s = p.leafsize * (0.7 + 0.5 * r()), m = columns(mul(x, s), mul(d, s), mul(z, s)), cd = [0.16 + 0.12 * r(), 0.42 + 0.2 * r(), 0.1];
          const piece = new Geometry();
          if (p.pack) piece.addPacked(card, pos[n][0], pos[n][1], pos[n][2], m);
          else {
            piece.append(card);
            for (let i = 0; i < 4; i++) {
              const q = piece.P.slice(i * 3, i * 3 + 3);
              for (let k = 0; k < 3; k++) piece.P[i * 3 + k] = pos[n][k] + m[k * 3] * q[0] + m[k * 3 + 1] * q[1] + m[k * 3 + 2] * q[2];
            }
          }
          piece.addAttrib('point', 'Cd', 3, cd);
          leaves.append(piece);
        }
      }
    const out = bark.append(leaves);
    out.setGroup('prim', 'bark', out.prims.map((_, i) => i < nb));
    out.setGroup('prim', 'leaves', out.prims.map((_, i) => i >= nb));
    return out;
  },
});

// ================================================================================ rock

defineSop({
  type: 'rockgen', label: 'Rock Generator', category: CAT, icon: 'rockgen', inputs: 0,
  parms: [
    P.int('seed', 'Seed', 1), P.vec3('size', 'Size', [1.2, 0.8, 1]), P.vec3('t', 'Center', [0, 0, 0]),
    P.int('points', 'Chunk Points', 14, { min: 4, help: 'Random points whose convex hull is the base chunk: fewer points give bigger facets' }),
    P.float('bevel', 'Bevel', 0.06), P.int('smooth', 'Subdivisions', 2, { min: 0, max: 4 }),
    P.menu('noisetype', 'Noise Type', NOISE_MODES, { menuLabels: NOISE_LABELS, default: 'ridged' }), P.float('noiseamp', 'Noise Amplitude', 0.05),
    P.float('noisefreq', 'Noise Frequency', 3), P.int('octaves', 'Octaves', 4, { min: 1, max: 8 }),
  ],
  help: 'A closed rock mesh: the convex hull of random points on an ellipsoid of the given size (a faceted chunk), bevelled with PolyBevel, rounded by Catmull-Clark subdivisions, then displaced along its normals with fractal noise. Each seed gives another rock; Subdivisions 0 keeps the hard facets (good before Edge Damage).',
  cook(_, p, ctx) {
    const r = rng(p.seed), V: V3[] = [];
    while (V.length < Math.max(4, Math.min(500, p.points))) {
      const q = mul(randUnit(r), 0.8 + 0.2 * r());
      V.push([(q[0] * p.size[0]) / 2, (q[1] * p.size[1]) / 2, (q[2] * p.size[2]) / 2]);
    }
    const tris = convexHull(V);
    if (!tris) throw new Error('Size must not be zero');
    let g = new Geometry();
    for (const v of V) g.addPoint(v[0], v[1], v[2]);
    for (const f of mergeCoplanar(V, tris)) g.addPrim(f);
    g.keepPrims(g.prims.map(() => true));
    if (p.bevel > 0) g = runSop('polybevel', [g], { offset: p.bevel }, quiet(ctx));
    for (let k = 0; k < Math.min(4, p.smooth); k++) g = catmullClark(g);
    const N = g.computePointNormals(), o = [r() * 100, r() * 100, r() * 100], f = p.noisefreq / Math.max(1e-6, ...p.size.map(Math.abs));
    for (let i = 0; i < g.numPoints; i++) {
      const n = fractal(p.noisetype, g.P[i * 3] * f + o[0], g.P[i * 3 + 1] * f + o[1], g.P[i * 3 + 2] * f + o[2], p.octaves, 0.5, 2.03) * p.noiseamp;
      for (let k = 0; k < 3; k++) g.P[i * 3 + k] += N[i * 3 + k] * n + p.t[k];
    }
    return g;
  },
});

// ================================================================================ lots

const areaXZ = (v: V3[]) => newell(v)[1] / 2;
/** Part of polygon v with dot(x, e) <= c (Sutherland–Hodgman). */
function clipHalf(v: V3[], e: V3, c: number): V3[] {
  const out: V3[] = [];
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length], da = dot(a, e) - c, db = dot(b, e) - c;
    if (da <= 0) out.push(a);
    if ((da < 0 && db > 0) || (da > 0 && db < 0)) out.push(lerp(a, b, da / (da - db)));
  }
  return out;
}

/**
 * Recursively splits a +Y-facing polygon across its longest (principal) XZ axis, at the middle ± jitter, leaving a road
 * gap that shrinks by `gapdecay` per level, until parcels are under twice `minarea` or `maxdepth` is reached.
 */
// shortcut: a cut through a concave polygon that leaves two pieces on one side keeps them as one bridged polygon; split concave blocks first if that matters
export function subdivideLots(poly: V3[], o: { minarea: number; maxdepth: number; gap: number; gapdecay: number; jitter: number }, r: () => number): { v: V3[]; depth: number }[] {
  const out: { v: V3[]; depth: number }[] = [];
  const rec = (v: V3[], depth: number) => {
    const A = areaXZ(v);
    if (A < 2 * o.minarea || depth >= o.maxdepth) return void out.push({ v, depth });
    let mx = 0, mz = 0, sxx = 0, sxz = 0, szz = 0;
    for (const q of v) (mx += q[0] / v.length), (mz += q[2] / v.length);
    for (const q of v) (sxx += (q[0] - mx) ** 2), (sxz += (q[0] - mx) * (q[2] - mz)), (szz += (q[2] - mz) ** 2);
    const th = 0.5 * Math.atan2(2 * sxz, sxx - szz), e: V3 = [Math.cos(th), 0, Math.sin(th)];
    let lo = Infinity, hi = -Infinity;
    for (const q of v) (lo = Math.min(lo, dot(q, e))), (hi = Math.max(hi, dot(q, e)));
    const c = lo + (hi - lo) * (0.5 + clamp(o.jitter, 0, 0.9) * (r() - 0.5)), g = (Math.max(0, o.gap) * o.gapdecay ** depth) / 2;
    for (const piece of [clipHalf(v, e, c - g), clipHalf(v, mul(e, -1), -(c + g))]) if (piece.length >= 3 && areaXZ(piece) > 1e-9 * A) rec(piece, depth + 1);
  };
  rec(poly, 0);
  return out;
}

defineSop({
  type: 'lotsubdivision', label: 'Lot Subdivision', category: CAT, icon: 'lotsubdivision', inputs: 1, minInputs: 1, inputLabels: ['Blocks (polygons)'],
  parms: [
    P.int('seed', 'Seed', 1), P.float('minarea', 'Minimum Lot Area', 120), P.int('maxdepth', 'Max Splits', 8, { min: 0 }),
    P.float('gap', 'Road Width', 4, { help: 'Gap left by the first split; later splits use smaller gaps (Gap Decay)' }), P.float('gapdecay', 'Gap Decay', 0.5, { min: 0, max: 1 }),
    P.float('jitter', 'Split Jitter', 0.3, { min: 0, max: 0.9 }),
  ],
  help: 'Splits each closed polygon (a city block in the XZ ground plane) into parcels: recursively cut across the longest axis near the middle (± Split Jitter), leaving a road gap that narrows by Gap Decay at every level, until lots are smaller than twice the minimum area. Outputs one polygon per lot with prim attributes "lot" (id), "area" and "depth" (split level); feed them to Building Generator.',
  cook([src], p, ctx) {
    const out = new Geometry(), r = rng(p.seed), lot = out.addAttrib('prim', 'lot', 1, [], 'int'), area = out.addAttrib('prim', 'area', 1), depth = out.addAttrib('prim', 'depth', 1, [], 'int');
    let flat = 0;
    for (const pl of polylines(src)) {
      if (!pl.closed || pl.pts.length < 3) continue;
      const v = areaXZ(pl.pts) < 0 ? pl.pts.slice().reverse() : pl.pts;
      if (Math.abs(areaXZ(v)) < 1e-12) { flat++; continue; }
      for (const l of subdivideLots(v, p as any, r)) {
        const pi = out.addPrim(l.v.map((q) => out.addPoint(q[0], q[1], q[2])));
        (lot.data[pi] = pi), (area.data[pi] = areaXZ(l.v)), (depth.data[pi] = l.depth);
      }
    }
    if (flat) ctx.warn(`${flat} polygons have no area in the XZ plane`);
    return out;
  },
});

// ================================================================================ building

const WALLS: V3[] = [[0.76, 0.64, 0.52], [0.63, 0.38, 0.3], [0.82, 0.8, 0.72], [0.56, 0.59, 0.62], [0.72, 0.56, 0.38]];
const PART_CD: Record<string, V3> = { window: [0.15, 0.21, 0.3], door: [0.33, 0.2, 0.12], ledge: [0.8, 0.78, 0.74], roof: [0.3, 0.29, 0.29] };
export const PARTS = ['wall', 'frame', 'window', 'door', 'ledge', 'roof'];

/** Miter offset of a +Y-facing XZ polygon; positive moves the edges outward. */
function offsetPoly(v: V3[], d: number): V3[] {
  const n = v.length;
  return v.map((q, i) => {
    const n1 = norm(cross(sub(q, v[(i + n - 1) % n]), UP)), n2 = norm(cross(sub(v[(i + 1) % n], q), UP)), k = 1 + dot(n1, n2);
    return k > 1e-6 ? madd(q, add(n1, n2), d / k) : madd(q, n1, d);
  });
}

defineSop({
  type: 'buildinggen', label: 'Building Generator', category: CAT, icon: 'buildinggen', inputs: 1, inputLabels: ['Footprints (optional)'],
  parms: [
    P.int('seed', 'Seed', 1), P.vec2('size', 'Footprint Size', [10, 6], { help: 'Used when no footprint polygons are connected' }),
    P.int('minfloors', 'Min Floors', 2, { min: 1 }), P.int('maxfloors', 'Max Floors', 5, { min: 1 }), P.float('floorheight', 'Floor Height', 3),
    P.float('modulewidth', 'Module Width', 2), P.float('inset', 'Footprint Inset', 0),
    P.float('winwidth', 'Window Width', 0.5, { folder: 'Facade', min: 0.05, max: 0.95 }), P.float('winheight', 'Window Height', 0.5, { folder: 'Facade', min: 0.05, max: 0.9 }),
    P.float('variation', 'Per-Floor Variation', 0.3, { folder: 'Facade', min: 0, max: 1 }), P.float('blank', 'Blank Wall Chance', 0.1, { folder: 'Facade', min: 0, max: 1 }),
    P.float('depth', 'Window Depth', 0.15, { folder: 'Facade' }), P.float('ledge', 'Ledge Depth', 0.15, { folder: 'Facade' }), P.float('ledgeheight', 'Ledge Height', 0.2, { folder: 'Facade' }),
    P.menu('roof', 'Roof', ['flat', 'hip'], { folder: 'Roof', menuLabels: ['Flat', 'Hip (pyramid)'] }), P.float('roofheight', 'Roof Height', 2, { folder: 'Roof', hideWhen: (p) => p.roof !== 'hip' }),
  ],
  help: 'Builds one building per closed footprint polygon of the input (or a rectangle of the given size): a random number of floors, each facade edge split into modules of about the module width. Modules are windows (recessed panes with reveals), blank walls or, in the middle of the longest ground-floor edge, a door; window size varies per floor. Ledges run around each floor line, and the roof is flat or a hip pyramid. Faces get prim groups wall, frame, window, door, ledge and roof, prim colors (Cd), and "floor" / "building" prim attributes. Pairs with Lot Subdivision.',
  // shortcut: hip roofs are pyramids to the footprint centroid (right for convex footprints), add a straight-skeleton roof for concave ones
  cook([src = new Geometry()], p) {
    const foots = polylines(src).filter((l) => l.closed && l.pts.length >= 3).map((l) => {
      const y = Math.min(...l.pts.map((q) => q[1])), v = l.pts.map((q): V3 => [q[0], y, q[2]]);
      return areaXZ(v) < 0 ? v.reverse() : v;
    });
    if (!src.prims.length) { const [w, d] = p.size.map((x: number) => x / 2); foots.push([[-w, 0, -d], [-w, 0, d], [w, 0, d], [w, 0, -d]]); }
    const polys: SoupPoly[] = [], meta: { part: string; floor: number; b: number; wall: V3 }[] = [], fh = Math.max(1e-3, p.floorheight);
    foots.forEach((foot0, b) => {
      const r = rng(p.seed * 7919 + b), foot = p.inset > 0 ? offsetPoly(foot0, -p.inset) : foot0;
      if (areaXZ(foot) <= 1e-9) return;
      const lo = Math.min(p.minfloors, p.maxfloors), floors = Math.max(1, Math.round(lo + (Math.max(p.minfloors, p.maxfloors) - lo) * r()));
      const wall = WALLS[Math.floor(r() * WALLS.length)], y0 = foot[0][1], n = foot.length;
      const emit = (v: V3[], want: V3, part: string, floor: number) => {
        if (dot(newell(v), want) < 0) v.reverse();
        polys.push({ v, src: meta.push({ part, floor, b, wall }) - 1 });
      };
      let doorEdge = 0;
      for (let e = 1; e < n; e++) if (dist(foot[e], foot[(e + 1) % n]) > dist(foot[doorEdge], foot[(doorEdge + 1) % n])) doorEdge = e;
      for (let f = 0; f < floors; f++) {
        const vary = () => 1 + p.variation * (2 * r() - 1), ww = clamp(p.winwidth * vary(), 0.05, 0.95), wh = clamp(p.winheight * vary(), 0.05, 0.9);
        const [wy0, wy1] = f === 0 ? [fh * 0.12, fh * 0.8] : [fh * (1 - wh) * 0.55, fh * (1 - wh) * 0.55 + fh * wh];
        for (let e = 0; e < n; e++) {
          const A = foot[e], B = foot[(e + 1) % n], L = dist(A, B), cnt = Math.max(1, Math.round(L / Math.max(1e-3, p.modulewidth))), mw = L / cnt;
          if (L < 1e-9) continue;
          const d = norm(sub(B, A)), out = cross(d, UP), base = f * fh; // A already sits at the footprint height
          const X = (u: number, v: number, z: number): V3 => madd(madd(A, d, u), [-out[0] * z, base + v, -out[2] * z], 1);
          const cell = (ua: number, ub: number, va: number, vb: number, z: number) => [X(ua, va, z), X(ub, va, z), X(ub, vb, z), X(ua, vb, z)];
          for (let m = 0; m < cnt; m++) {
            const u0 = m * mw, door = f === 0 && e === doorEdge && m === cnt >> 1;
            if (!door && r() < p.blank) { emit(cell(u0, u0 + mw, 0, fh, 0), out, 'wall', f); continue; }
            const hw = (mw * (door ? 0.45 : ww)) / 2, x0 = u0 + mw / 2 - hw, x1 = u0 + mw / 2 + hw, ya = door ? 0 : wy0, yb = door ? fh * 0.78 : wy1;
            const us = [u0, x0, x1, u0 + mw], vs = door ? [0, yb, fh] : [0, ya, yb, fh];
            for (let i = 0; i < 3; i++) for (let j = 0; j + 1 < vs.length; j++) if (!(i === 1 && j === (door ? 0 : 1))) emit(cell(us[i], us[i + 1], vs[j], vs[j + 1], 0), out, 'wall', f);
            const z = Math.max(0, p.depth);
            emit(cell(x0, x1, ya, yb, z), out, door ? 'door' : 'window', f);
            if (z <= 0) continue;
            emit([X(x0, ya, 0), X(x0, yb, 0), X(x0, yb, z), X(x0, ya, z)], d, 'frame', f);
            emit([X(x1, ya, 0), X(x1, yb, 0), X(x1, yb, z), X(x1, ya, z)], mul(d, -1), 'frame', f);
            emit([X(x0, yb, 0), X(x1, yb, 0), X(x1, yb, z), X(x0, yb, z)], [0, -1, 0], 'frame', f);
            if (!door) emit([X(x0, ya, 0), X(x1, ya, 0), X(x1, ya, z), X(x0, ya, z)], UP, 'frame', f);
          }
        }
        if (p.ledge > 0 && p.ledgeheight > 0) {
          const O = offsetPoly(foot, p.ledge), top = f === floors - 1, yl = (f + 1) * fh - (top ? p.ledgeheight : p.ledgeheight / 2), yh = yl + p.ledgeheight;
          const at = (q: V3, y: number): V3 => [q[0], y0 + y, q[2]];
          for (let e = 0; e < n; e++) {
            const a = foot[e], b = foot[(e + 1) % n], oa = O[e], ob = O[(e + 1) % n], out = cross(norm(sub(b, a)), UP);
            emit([at(a, yl), at(b, yl), at(ob, yl), at(oa, yl)], [0, -1, 0], 'ledge', f);
            emit([at(oa, yl), at(ob, yl), at(ob, yh), at(oa, yh)], out, 'ledge', f);
            emit([at(a, yh), at(b, yh), at(ob, yh), at(oa, yh)], UP, 'ledge', f);
          }
        }
      }
      const top = foot.map((q): V3 => [q[0], y0 + floors * fh, q[2]]);
      if (p.roof === 'hip') {
        const c = mul(top.reduce((s, q) => add(s, q), [0, 0, 0] as V3), 1 / n), apex: V3 = [c[0], c[1] + p.roofheight, c[2]];
        for (let e = 0; e < n; e++) emit([top[e], top[(e + 1) % n], apex], add(cross(norm(sub(top[(e + 1) % n], top[e])), UP), UP), 'roof', floors);
      } else for (const t of triangulate(top)) emit(t.map((i) => top[i]), UP, 'roof', floors);
    });
    const diag = foots.flat().reduce((m, q) => Math.max(m, Math.abs(q[0]) + Math.abs(q[2])), 1);
    const { geo, src: from } = soupToGeometry(polys, 1e-6 * diag);
    const Cd = geo.addAttrib('prim', 'Cd', 3), fl = geo.addAttrib('prim', 'floor', 1, [], 'int'), bi = geo.addAttrib('prim', 'building', 1, [], 'int');
    from.forEach((s, i) => {
      const m = meta[s], c = PART_CD[m.part] ?? (m.part === 'frame' ? mul(m.wall, 0.8) : m.wall);
      for (let k = 0; k < 3; k++) Cd.data[i * 3 + k] = c[k];
      (fl.data[i] = m.floor), (bi.data[i] = m.b);
    });
    for (const part of PARTS) geo.setGroup('prim', part, from.map((s) => meta[s].part === part));
    return geo;
  },
});

// ================================================================================ road

const smoothstep = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
function smooth1(y: number[], passes: number, closed: boolean): void {
  const n = y.length;
  for (let it = 0; it < passes; it++) {
    const o = y.slice();
    for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) y[i] = (o[(i + n - 1) % n] + 2 * o[i] + o[(i + 1) % n]) / 4;
  }
}

defineSop({
  type: 'roadgen', label: 'Road Generator', category: CAT, icon: 'roadgen', inputs: 2, minInputs: 1, inputLabels: ['Road Curves', 'Terrain (HeightField or Mesh)'],
  outputs: 2, outputLabels: ['Road', 'Terrain'],
  parms: [
    P.float('width', 'Road Width', 4), P.float('shoulder', 'Shoulder Width', 1), P.float('shoulderdrop', 'Shoulder Drop', 0.25),
    P.float('step', 'Segment Length', 1), P.float('offset', 'Height Offset', 0.05, { help: 'Road surface height above the (flattened) terrain' }),
    P.int('smooth', 'Height Smoothing', 8, { min: 0, help: 'Smoothing passes over the projected heights (and banking)' }),
    P.float('bankscale', 'Banking', 40, { help: 'Bank angle in degrees = Banking × curvature (1 / turn radius); the outer edge rises' }), P.float('maxbank', 'Max Bank Angle', 10),
    P.toggle('flatten', 'Flatten Terrain', true, { folder: 'Terrain' }), P.float('falloff', 'Flatten Falloff', 3, { folder: 'Terrain' }),
    P.string('masklayer', 'Mask Name', 'roadmask', { folder: 'Terrain', help: 'Heightfield layer (or mesh point attribute) set to 1 on the road, fading over the falloff' }),
  ],
  help: 'Lays roads along curves on a terrain (a heightfield or a polygon mesh in the second input): the curves are resampled, projected onto the terrain, their heights smoothed, and a road profile (road plus sloping shoulders) is swept along them with banking in turns. Road faces get vertex uv (u across, v along in road widths) and prim groups road / shoulder. The second output is the terrain, flattened to the road (blending out over the falloff), with a road mask layer or point attribute.',
  // shortcut: terrain samples take the height of the nearest road segment, so crossings resolve to one road; blend crossings with a priority attribute if needed
  cook([curves, terrain = new Geometry()], p, ctx) {
    const hf = layer(terrain, 'height'), bvh = !hf && terrain.prims.length ? BVH.of(terrain) : null, top = terrain.numPoints ? terrain.bbox().max.y + 1 : 0;
    const ground = (x: number, z: number, y: number) => {
      if (hf) return sample2(hf, x, z);
      const t = bvh ? bvh.cast(x, top, z, 0, -1, 0) : Infinity;
      return t < Infinity ? top - t : y;
    };
    const W = Math.max(0, p.width) / 2, S = Math.max(0, p.shoulder), prof = [...(S > 0 ? [[-W - S, -p.shoulderdrop]] : []), [-W, 0], [W, 0], ...(S > 0 ? [[W + S, -p.shoulderdrop]] : [])];
    const road = new Geometry(), uv = road.addAttrib('vertex', 'uv', 3), isRoad: boolean[] = [], lines: { C: V3[]; closed: boolean }[] = [];
    for (const pl of polylines(curves)) {
      const C = resamplePolyline(pl.pts, pl.closed, p.step), n = C.length, closed = pl.closed && n > 2;
      if (n < 2) continue;
      const y = C.map((c) => ground(c[0], c[2], c[1]) + p.offset);
      smooth1(y, p.smooth, closed);
      C.forEach((c, i) => (c[1] = y[i]));
      const at = (i: number) => C[closed ? (i + n) % n : clamp(i, 0, n - 1)];
      const bank = C.map((_, i) => {
        if (!closed && (i === 0 || i === n - 1)) return 0;
        const d0 = norm([at(i)[0] - at(i - 1)[0], 0, at(i)[2] - at(i - 1)[2]]), d1 = norm([at(i + 1)[0] - at(i)[0], 0, at(i + 1)[2] - at(i)[2]]);
        const k = Math.atan2(dot(cross(d0, d1), UP), dot(d0, d1)) / Math.max(1e-9, (dist(at(i), at(i - 1)) + dist(at(i + 1), at(i))) / 2);
        return clamp(p.bankscale * k, -p.maxbank, p.maxbank) * DEG;
      });
      smooth1(bank, p.smooth, closed);
      let s = 0;
      const rows = C.map((c, i) => {
        if (i) s += dist(c, C[i - 1]);
        const T = norm(sub(at(i + 1), at(i - 1))), R0 = norm(cross(T, UP)), Rv = len(R0) ? R0 : perp(T, [1, 0, 0]), U0 = cross(Rv, T);
        const R = add(mul(Rv, Math.cos(bank[i])), mul(U0, Math.sin(bank[i]))), U = cross(R, T);
        return { s, ids: prof.map(([o, h]) => { const q = add(madd(c, R, o), mul(U, h)); return road.addPoint(q[0], q[1], q[2]); }) };
      });
      for (let i = 0; i < (closed ? n : n - 1); i++) {
        const a = rows[i], b = rows[(i + 1) % n], sb = i + 1 < n ? b.s : a.s + dist(C[n - 1], C[0]);
        for (let k = 0; k + 1 < prof.length; k++) {
          road.addPrim([a.ids[k], a.ids[k + 1], b.ids[k + 1], b.ids[k]]);
          const o = uv.data.length - 12, u0 = (prof[k][0] + W + S) / (2 * (W + S) || 1), u1 = (prof[k + 1][0] + W + S) / (2 * (W + S) || 1), w = 2 * W || 1;
          [[u0, a.s / w], [u1, a.s / w], [u1, sb / w], [u0, sb / w]].forEach(([u, v], j) => ((uv.data[o + j * 3] = u), (uv.data[o + j * 3 + 1] = v)));
          isRoad.push(prof[k][0] >= -W - 1e-9 && prof[k + 1][0] <= W + 1e-9);
        }
      }
      lines.push({ C, closed });
    }
    if (!lines.length) ctx.warn('No road curves (need polylines with 2+ points)');
    road.setGroup('prim', 'road', isRoad);
    road.setGroup('prim', 'shoulder', isRoad.map((x) => !x));

    // terrain: per sample, the height of the nearest road segment, blended in by distance
    const ter = terrain.clone(), reach = W + S + Math.max(0, p.falloff), name = p.masklayer || 'roadmask';
    const h = hf ? layer(ter, 'height')! : null, mask = h ? ensureLayer(ter, name, h, 0).data : ter.numPoints ? ter.addAttrib('point', name, 1).data : null;
    if (!lines.length || !mask) return [road, ter];
    const nx = h ? h.res[0] : 0, cs = h ? h.voxelSize[0] : 0, N = h ? h.data.length : ter.numPoints;
    const sx = (i: number) => (h ? h.min[0] + ((i % nx) + 0.5) * cs : ter.P[i * 3]), sz = (i: number) => (h ? h.min[2] + (Math.floor(i / nx) + 0.5) * cs : ter.P[i * 3 + 2]);
    const flat = h ? null : new PointIndex(ter.P.map((v, i) => (i % 3 === 1 ? 0 : v)));
    const best = new Float64Array(N).fill(Infinity), target = new Float64Array(N);
    for (const { C, closed } of lines)
      for (let i = 0; i < (closed ? C.length : C.length - 1); i++) {
        const a = C[i], b = C[(i + 1) % C.length], dx = b[0] - a[0], dz = b[2] - a[2], L2 = dx * dx + dz * dz;
        let cand: number[] = [];
        if (h) {
          const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - reach - h.min[0]) / cs)), i1 = Math.min(nx - 1, Math.floor((Math.max(a[0], b[0]) + reach - h.min[0]) / cs));
          const k0 = Math.max(0, Math.floor((Math.min(a[2], b[2]) - reach - h.min[2]) / cs)), k1 = Math.min(h.res[2] - 1, Math.floor((Math.max(a[2], b[2]) + reach - h.min[2]) / cs));
          for (let k = k0; k <= k1; k++) for (let j = i0; j <= i1; j++) cand.push(k * nx + j);
        } else cand = flat!.within((a[0] + b[0]) / 2, 0, (a[2] + b[2]) / 2, Math.sqrt(L2) / 2 + reach);
        for (const c of cand) {
          const px = sx(c), pz = sz(c), t = L2 > 0 ? clamp(((px - a[0]) * dx + (pz - a[2]) * dz) / L2, 0, 1) : 0, d = Math.hypot(px - a[0] - dx * t, pz - a[2] - dz * t);
          if (d > reach || d >= best[c]) continue;
          best[c] = d;
          target[c] = a[1] + (b[1] - a[1]) * t - p.offset - (d > W && S > 0 ? p.shoulderdrop * Math.min(1, (d - W) / S) : 0);
        }
      }
    for (let c = 0; c < N; c++) {
      if (best[c] === Infinity) continue;
      const w = best[c] <= W + S ? 1 : 1 - smoothstep((best[c] - W - S) / Math.max(1e-9, p.falloff));
      mask[c] = Math.max(mask[c], w);
      if (!p.flatten) continue;
      if (h) h.data[c] += (target[c] - h.data[c]) * w;
      else ter.P[c * 3 + 1] += (target[c] - ter.P[c * 3 + 1]) * w;
    }
    return [road, ter];
  },
});

// ================================================================================ cables

/** Catenary y(x) on [0, d] through (0, 0) and (d, h) that hangs `sag` below the chord at mid-span. */
export function catenary(d: number, h: number, sag: number): (x: number) => number {
  if (!(sag > 0) || !(d > 1e-9)) return (x) => (d > 1e-9 ? (h * x) / d : 0);
  const shape = (a: number) => {
    const x0 = d / 2 - a * Math.asinh(h / (2 * a * Math.sinh(d / (2 * a)))), c = -a * Math.cosh(x0 / a);
    return (x: number) => a * Math.cosh((x - x0) / a) + c;
  };
  let lo = Math.log(d / 1400), hi = Math.log(d * 1e6); // a in [d/1400, 1e6 d] keeps sinh/cosh finite
  for (let it = 0; it < 100; it++) {
    const mid = (lo + hi) / 2;
    if (h / 2 - shape(Math.exp(mid))(d / 2) > sag) lo = mid; // smaller a hangs deeper
    else hi = mid;
  }
  return shape(Math.exp((lo + hi) / 2));
}

defineSop({
  type: 'cablegen', label: 'Cable Generator', category: CAT, icon: 'cablegen', inputs: 1, minInputs: 1, inputLabels: ['Attach Points or Curves'],
  parms: [
    P.int('seed', 'Seed', 1), P.float('sag', 'Sag', 0.5, { help: 'Drop below the straight line at mid-span (world units)' }), P.float('sagvar', 'Sag Variation', 0.2, { min: 0, max: 1 }),
    P.int('segments', 'Segments', 24, { min: 1 }), P.float('radius', 'Thickness (Radius)', 0.02, { help: '0 outputs curves only' }), P.int('cols', 'Tube Sides', 6, { min: 3 }),
  ],
  help: 'Hangs a cable between each pair of attach points: every segment of the input polylines (or point pairs 0-1, 2-3 … when there are no prims). Each cable is an exact catenary in the vertical plane through its ends, solved to sag the given distance below the straight line (± Sag Variation, seeded). With a thickness the cables become tubes with vertex uv; prim attribute "cable" numbers them.',
  cook([src], p) {
    const pairs: [V3, V3][] = [], pt = (i: number): V3 => [src.P[i * 3], src.P[i * 3 + 1], src.P[i * 3 + 2]];
    for (const pl of polylines(src)) for (let k = 0; k < (pl.closed ? pl.pts.length : pl.pts.length - 1); k++) pairs.push([pl.pts[k], pl.pts[(k + 1) % pl.pts.length]]);
    if (!src.prims.length) for (let i = 0; i + 1 < src.numPoints; i += 2) pairs.push([pt(i), pt(i + 1)]);
    const r = rng(p.seed), out = new Geometry(), uv = p.radius > 0 ? out.addAttrib('vertex', 'uv', 3) : null, cable = out.addAttrib('prim', 'cable', 1, [], 'int');
    const segs = Math.max(1, Math.min(1000, p.segments));
    pairs.forEach(([A, B], ci) => {
      const H = [B[0] - A[0], 0, B[2] - A[2]] as V3, d = len(H), dir = d > 1e-9 ? mul(H, 1 / d) : ([0, 0, 0] as V3);
      const y = catenary(d, B[1] - A[1], p.sag * (1 + clamp(p.sagvar, 0, 1) * (2 * r() - 1)));
      const C = Array.from({ length: segs + 1 }, (_, k): V3 => (k === 0 ? A : k === segs ? B : d > 1e-9 ? add(madd(A, dir, (d * k) / segs), [0, y((d * k) / segs), 0]) : lerp(A, B, k / segs)));
      const n0 = out.prims.length;
      if (uv) tube(out, C, C.map(() => p.radius), p.cols, uv);
      else out.addPrim(C.map((q) => out.addPoint(q[0], q[1], q[2])), false);
      for (let i = n0; i < out.prims.length; i++) cable.data[i] = ci;
    });
    return out;
  },
});
