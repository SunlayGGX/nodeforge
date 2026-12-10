// More VDB-style operations: reshape SDF, combine, advect, analysis, slice and activate (bounds). Reshape, combine and
// activate run the sparse algorithms (src/vol/levelset.ts) when a grid is a SparseVolume and keep the dense ones for
// dense grids; advect, analysis and slice read sparse grids through their dense view (shortcut: dense results).
import { Geometry, Volume } from '../core/geometry.ts';
import { defineSop, evalRamp, P, type Ramp } from '../core/scene.ts';
import { gridVolume, isSdf, likeVolume, meshToSdf, nameMatch, resampleTo, volumeToMesh, type V3 } from '../vol/grid.ts';
import { asSparse, SparseVolume } from '../vol/sparse.ts';
import { activateBox, combineSparse, offsetSdf, resampleSparse } from '../vol/levelset.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, registerShelfTool } from '../ui/shelf_registry.ts';

const MAX_VOXELS = 8e6;
const CAT = 'Volume';
const isComponent = (name: string) => /\.[xyz]$/.test(name);
const GROUP = (def = '') => P.string('group', 'Volumes', def, { help: 'Volume names (* wildcards, ^ excludes; empty = all scalar volumes)' });
const pick = (g: Geometry, pat: string) => g.volumes.filter((v) => !isComponent(v.name) && nameMatch(v.name, pat));

/** Same voxel lattice, new index window: result voxel (i,j,k) = source voxel (i,j,k) + lo; new voxels get the background. */
export function regrid(v: Volume, lo: number[], res: V3): Volume {
  if (res.some((n) => n < 1) || res[0] * res[1] * res[2] > MAX_VOXELS) throw new Error(`Grid ${res.join(' x ')} is empty or too large`);
  const s = v.voxelSize, min = [0, 1, 2].map((a) => v.min[a] + lo[a] * s[a]) as V3;
  const out = new Volume(v.name, res, min, [0, 1, 2].map((a) => min[a] + res[a] * s[a]) as V3);
  out.background = v.background;
  for (let k = 0, id = 0; k < res[2]; k++) for (let j = 0; j < res[1]; j++) for (let i = 0; i < res[0]; i++, id++) out.data[id] = v.get(i + lo[0], j + lo[1], k + lo[2]);
  return out;
}

/**
 * Rebuilds a valid signed distance (exact within `band` voxels) from the zero iso surface.
 * shortcut: remesh + brute-force band (cost ~ triangles x band^3, seconds for large offsets); use fast sweeping if it drags.
 */
const redistance = (v: Volume, band: number) => meshToSdf(volumeToMesh(v, 0, true), likeVolume(v, v.name), band);

// ------------------------------------------------------------------------------------ reshape / combine

defineSop({
  type: 'vdbreshapesdf', label: 'VDB Reshape SDF', category: CAT, icon: 'vdbreshape', inputs: 1, minInputs: 1, inputLabels: ['SDF volumes'],
  parms: [GROUP(), P.menu('op', 'Operation', ['dilate', 'erode', 'open', 'close'], { menuLabels: ['Dilate', 'Erode', 'Open', 'Close'] }), P.float('offset', 'Offset', 0.1, { min: 0, help: 'World distance to grow or shrink by' })],
  help: 'Grows (dilate) or shrinks (erode) distance volumes by an offset. Open (erode then dilate) removes thin parts and small bumps; Close (dilate then erode) fills small gaps and dents. Each step rebuilds the distance field from the surface, and growing pads the grid so the surface stays inside it. Sparse VDBs are offset over their narrow band (Eikonal re-distancing) and stay sparse.',
  cook([src], p) {
    const g = src.clone(), o = Math.max(0, p.offset), steps = { dilate: [o], erode: [-o], open: [-o, o], close: [o, -o] }[p.op as 'dilate'] ?? [o];
    g.volumes = g.volumes.map((v) => {
      if (!isSdf(v) || !pick(g, p.group).includes(v) || !o) return v;
      if (v instanceof SparseVolume) return steps.reduce((sv, s) => offsetSdf(sv, s), v);
      const h = v.voxelSize[0], pad = Math.ceil(o / h) + 1, band = Math.ceil(o / h) + 2;
      if (steps.some((s) => s > 0)) v = regrid(v, [-pad, -pad, -pad], v.res.map((n) => n + 2 * pad) as V3);
      for (const s of steps) {
        v = redistance(v, band);
        for (let i = 0; i < v.data.length; i++) v.data[i] -= s;
        v.background -= s;
      }
      return v;
    });
    return g;
  },
});

const OPS = ['copya', 'copyb', 'add', 'sub', 'mul', 'max', 'min', 'sdfunion', 'sdfintersect', 'sdfdifference'];
const OP_LABELS = ['Copy A', 'Copy B', 'Add', 'Subtract', 'Multiply', 'Maximum', 'Minimum', 'SDF Union', 'SDF Intersection', 'SDF Difference (A - B)'];
const combineOp = (op: string): ((a: number, b: number) => number) =>
  ({
    copya: (a: number) => a, copyb: (_: number, b: number) => b, add: (a: number, b: number) => a + b, sub: (a: number, b: number) => a - b, mul: (a: number, b: number) => a * b,
    max: Math.max, min: Math.min, sdfunion: Math.min, sdfintersect: Math.max, sdfdifference: (a: number, b: number) => Math.max(a, -b),
  })[op] ?? ((a: number) => a);

defineSop({
  type: 'vdbcombine', label: 'VDB Combine', category: CAT, icon: 'vdbcombine', inputs: 2, minInputs: 2, inputLabels: ['A volumes', 'B volumes'],
  parms: [
    P.string('agroup', 'A Volumes', ''), P.string('bgroup', 'B Volumes', ''), P.menu('op', 'Operation', OPS, { menuLabels: OP_LABELS, default: 'sdfunion' }),
    P.menu('resample', 'Resample', ['btoa', 'atob', 'union'], { menuLabels: ['B to Match A', 'A to Match B', 'Union of Both Bounds (A voxel size)'] }),
    P.float('ascale', 'A Multiplier', 1), P.float('bscale', 'B Multiplier', 1),
  ],
  help: 'Combines each selected A volume with the B volume of the same name (else the first selected B volume), voxel by voxel. When the grids differ, one is resampled (trilinear) onto the other, or both onto a grid covering both. SDF union/intersection/difference are min, max and max(A, -B) of the distances. When either grid is a sparse VDB the result is sparse: tiles are combined over the union of both trees (B resampled when the voxel sizes or origins differ). Output is the first input with the combined volumes.',
  cook([a, b], p) {
    const g = a.clone(), f = combineOp(p.op), bs = pick(b, p.bgroup);
    if (!bs.length) throw new Error('No B volumes');
    g.volumes = g.volumes.map((A) => {
      if (isComponent(A.name) || !nameMatch(A.name, p.agroup)) return A;
      const B = bs.find((v) => v.name === A.name) ?? bs[0];
      if (A instanceof SparseVolume || B instanceof SparseVolume) {
        // sparse grids are unbounded, so 'union' is B to A; 'atob' moves A onto B's lattice first
        const sb = asSparse(B), sa = p.resample === 'atob' ? resampleSparse(asSparse(A), sb.vs, sb.origin) : asSparse(A);
        return combineSparse(sa, sb, (a, b) => f(a * p.ascale, b * p.bscale), p.op.startsWith('sdf'), p.op === 'sdfintersect' || p.op === 'sdfdifference');
      }
      const ref = p.resample === 'atob' ? B : p.resample === 'union'
        ? gridVolume(A.name, [0, 1, 2].map((i) => Math.min(A.min[i], B.min[i])), [0, 1, 2].map((i) => Math.max(A.max[i], B.max[i])), A.voxelSize[0], MAX_VOXELS) : A;
      const ad = resampleTo(A, ref), bd = resampleTo(B, ref), r = likeVolume(ref, A.name);
      for (let i = 0; i < r.data.length; i++) r.data[i] = f(ad[i] * p.ascale, bd[i] * p.bscale);
      r.background = f(A.background * p.ascale, B.background * p.bscale);
      return r;
    });
    return g;
  },
});

// ------------------------------------------------------------------------------------ advect

defineSop({
  type: 'vdbadvect', label: 'VDB Advect', category: CAT, icon: 'vdbadvect', inputs: 2, minInputs: 2, inputLabels: ['Volumes to advect', 'Velocity'],
  parms: [
    GROUP(), P.string('velfield', 'Velocity Field', 'vel', { help: 'Vector field stored as <name>.x/.y/.z' }), P.float('timestep', 'Time Step', '1/$FPS'),
    P.int('substeps', 'Substeps', 1, { min: 1 }), P.toggle('renorm', 'Rebuild SDF Distances', true, { help: 'Re-measure distance volumes after advecting' }),
  ],
  help: 'Moves volumes through a velocity field for one time step (semi-Lagrangian, midpoint backtrace, trilinear sampling). Fields and distance volumes are carried along; distance volumes are rebuilt from their surface afterwards so they stay valid. Velocity volumes are not advected.',
  cook([src, velg], p) {
    const vel = ['x', 'y', 'z'].map((c) => velg.volumes.find((v) => v.name === `${p.velfield}.${c}`));
    if (!vel.every(Boolean)) throw new Error(`Input 2 has no ${p.velfield}.x/.y/.z volumes`);
    const [vx, vy, vz] = vel as Volume[], n = Math.max(1, p.substeps), dt = p.timestep / n, g = src.clone();
    const V = (x: number, y: number, z: number) => [vx.sample(x, y, z), vy.sample(x, y, z), vz.sample(x, y, z)];
    g.volumes = g.volumes.map((v) => {
      if (!pick(g, p.group).includes(v) || v.name.startsWith(p.velfield + '.')) return v;
      for (let s = 0; s < n; s++) {
        const out = likeVolume(v, v.name), [nx, ny, nz] = v.res;
        out.background = v.background;
        for (let k = 0, id = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
          const [x, y, z] = v.pos(i, j, k), a = V(x, y, z), m = V(x - 0.5 * dt * a[0], y - 0.5 * dt * a[1], z - 0.5 * dt * a[2]);
          out.data[id] = v.sample(x - dt * m[0], y - dt * m[1], z - dt * m[2]);
        }
        v = out;
      }
      return isSdf(v) && p.renorm ? redistance(v, 3) : v;
    });
    return g;
  },
});

// ------------------------------------------------------------------------------------ analysis

/** Central difference of `d` along axis `a` at voxel (i,j,k), one-sided at the borders. */
function diff(v: Volume, d: Float32Array, i: number, j: number, k: number, a: number): number {
  const p = [i, j, k], n = v.res[a];
  if (n < 2) return 0;
  const lo = Math.max(0, p[a] - 1), hi = Math.min(n - 1, p[a] + 1), q = [i, j, k], r = [i, j, k];
  q[a] = lo, r[a] = hi;
  return (d[v.index(r[0], r[1], r[2])] - d[v.index(q[0], q[1], q[2])]) / ((hi - lo) * v.voxelSize[a]);
}

function gradientOf(v: Volume, d = v.data): Float32Array[] {
  const out = [0, 1, 2].map(() => new Float32Array(d.length)), [nx, ny, nz] = v.res;
  for (let k = 0, id = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) for (let a = 0; a < 3; a++) out[a][id] = diff(v, d, i, j, k, a);
  return out;
}

defineSop({
  type: 'vdbanalysis', label: 'VDB Analysis', category: CAT, icon: 'vdbanalysis', inputs: 1, minInputs: 1, inputLabels: ['Volumes (and points)'],
  parms: [
    P.string('source', 'Source Volume', 'surface', { help: 'Scalar volume name, or the vector name (vel for vel.x/.y/.z) for Magnitude' }),
    P.menu('op', 'Operator', ['gradient', 'curvature', 'laplacian', 'length'], { menuLabels: ['Gradient', 'Mean Curvature', 'Laplacian', 'Magnitude (vector length)'] }),
    P.string('outname', 'Output Name', '', { help: 'Empty = the operator name (gradient, curvature, laplacian, magnitude)' }),
    P.menu('output', 'Output To', ['volume', 'points'], { menuLabels: ['Volumes', 'Point Attribute (sampled at the input points)'] }),
  ],
  help: 'Computes a differential property of a volume with central differences: Gradient (a vector, as <name>.x/.y/.z volumes or a vector point attribute), Mean Curvature of a distance field (1/r on a sphere), Laplacian, or the Magnitude of a vector field. With Point Attribute the result is sampled at each input point instead of being added as volumes.',
  cook([src], p, ctx) {
    const g = src.clone(), vec = p.op === 'length', name = p.outname || (vec ? 'magnitude' : p.op);
    const comps = vec ? ['x', 'y', 'z'].map((c) => g.volumes.find((v) => v.name === `${p.source}.${c}`)) : [];
    const s = vec ? comps[0] : g.volumes.find((v) => v.name === p.source);
    if (!s || (vec && !comps.every(Boolean))) throw new Error(`No volume "${p.source}${vec ? '.x/.y/.z' : ''}"`);
    let res: Volume[];
    if (p.op === 'gradient') res = gradientOf(s).map((d, a) => Object.assign(likeVolume(s, `${name}.${'xyz'[a]}`), { data: d }));
    else {
      const r = likeVolume(s, name), [nx, ny, nz] = s.res;
      if (vec) {
        const d = comps.map((c) => resampleTo(c!, s));
        for (let i = 0; i < r.data.length; i++) r.data[i] = Math.hypot(d[0][i], d[1][i], d[2][i]);
      } else if (p.op === 'laplacian') {
        const gr = gradientOf(s);
        for (let k = 0, id = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) r.data[id] = diff(s, gr[0], i, j, k, 0) + diff(s, gr[1], i, j, k, 1) + diff(s, gr[2], i, j, k, 2);
      } else {
        // mean curvature = div(grad / |grad|) / 2
        const gr = gradientOf(s);
        for (let i = 0; i < r.data.length; i++) {
          const l = Math.hypot(gr[0][i], gr[1][i], gr[2][i]) || 1;
          gr[0][i] /= l, gr[1][i] /= l, gr[2][i] /= l;
        }
        for (let k = 0, id = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) r.data[id] = 0.5 * (diff(s, gr[0], i, j, k, 0) + diff(s, gr[1], i, j, k, 1) + diff(s, gr[2], i, j, k, 2));
      }
      res = [r];
    }
    if (p.output === 'volume') return g.volumes.push(...res), g;
    if (!g.numPoints) ctx.warn('No points to sample onto');
    const a = g.addAttrib('point', name, res.length);
    for (let i = 0; i < g.numPoints; i++) res.forEach((v, c) => (a.data[i * res.length + c] = v.sample(g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2])));
    return g;
  },
});

// ------------------------------------------------------------------------------------ slice / activate

const HEAT: Ramp = { color: true, keys: [{ t: 0, v: [0.05, 0.05, 0.4] }, { t: 0.35, v: [0.1, 0.6, 0.9] }, { t: 0.65, v: [0.95, 0.9, 0.2] }, { t: 1, v: [0.9, 0.15, 0.1] }] };
defineSop({
  type: 'volumeslice', label: 'Volume Slice', category: CAT, icon: 'volumeslice', inputs: 1, minInputs: 1, inputLabels: ['Volumes'],
  parms: [
    P.string('source', 'Volume', 'density'), P.menu('plane', 'Plane', ['xy', 'yz', 'zx'], { menuLabels: ['XY', 'YZ', 'ZX'] }), P.float('offset', 'Offset', 0, { help: 'Position of the plane along its normal axis' }),
    P.toggle('autorange', 'Auto Range', true), P.vec2('range', 'Range', [0, 1], { hideWhen: (p) => p.autorange }), P.ramp('ramp', 'Color Ramp', true, { default: HEAT }),
  ],
  help: 'Cuts a volume with an axis-aligned plane and outputs the cross-section as a polygon grid through the voxel centers, with the sampled value as a point attribute (named after the volume) and Cd from the color ramp over the value range.',
  cook([src], p) {
    const v = src.volumes.find((x) => x.name === p.source);
    if (!v) throw new Error(`No volume "${p.source}"`);
    const [a, b, n] = { xy: [0, 1, 2], yz: [1, 2, 0], zx: [2, 0, 1] }[p.plane as 'xy'] ?? [0, 1, 2], na = v.res[a], nb = v.res[b], s = v.voxelSize;
    const g = new Geometry(), P_ = g.P, val: number[] = [], q = [0, 0, 0];
    for (let jb = 0; jb < nb; jb++) for (let ia = 0; ia < na; ia++) {
      q[a] = v.min[a] + (ia + 0.5) * s[a], q[b] = v.min[b] + (jb + 0.5) * s[b], q[n] = p.offset;
      P_.push(q[0], q[1], q[2]), val.push(v.sample(q[0], q[1], q[2]));
    }
    // (a,b,n) is a cyclic axis order, so +a then +b winds CCW around +n
    for (let jb = 0; jb + 1 < nb; jb++) for (let ia = 0; ia + 1 < na; ia++) g.prims.push({ pts: [jb * na + ia, jb * na + ia + 1, (jb + 1) * na + ia + 1, (jb + 1) * na + ia], closed: true });
    const [lo, hi] = p.autorange ? [val.reduce((m, x) => Math.min(m, x), Infinity), val.reduce((m, x) => Math.max(m, x), -Infinity)] : p.range;
    g.points[v.name] = { size: 1, data: val };
    g.points.Cd = { size: 3, data: val.flatMap((x) => evalRamp(p.ramp as Ramp, (x - lo) / (hi - lo || 1)) as number[]) };
    return g;
  },
});

defineSop({
  type: 'vdbactivate', label: 'VDB Activate', category: CAT, icon: 'vdbactivate', inputs: 2, minInputs: 1, inputLabels: ['Volumes', 'Bounds reference'],
  parms: [
    GROUP(), P.menu('mode', 'Operation', ['expand', 'bounds', 'reference'], { menuLabels: ['Expand / Shrink by Voxels', 'Explicit Bounds', 'Bounds of Reference Input'] }),
    P.int('voxels', 'Voxels', 2, { hideWhen: (p) => p.mode !== 'expand', help: 'Positive grows the grid, negative crops it' }),
    P.vec3('size', 'Size', [2, 2, 2], { hideWhen: (p) => p.mode !== 'bounds' }), P.vec3('t', 'Center', [0, 0, 0], { hideWhen: (p) => p.mode !== 'bounds' }),
    P.float('padding', 'Padding', 0, { hideWhen: (p) => p.mode !== 'reference' }),
  ],
  help: 'Changes the region a volume covers while keeping its voxel lattice: expand or crop by a number of voxels, or set the bounds explicitly or from the second input\'s bounding box. Existing values are kept; new voxels get the background value (outside for distance volumes). Flat axes (one voxel) are left alone. On sparse VDBs it changes the active voxels instead: Expand dilates (or with negative voxels erodes) them, the box modes activate every voxel inside the box.',
  cook([src, ref], p) {
    const g = src.clone();
    let lo: number[], hi: number[];
    if (p.mode === 'reference') {
      const bb = ref.bbox(), b0 = bb.min.toArray(), b1 = bb.max.toArray();
      for (const v of ref.volumes) for (let a = 0; a < 3; a++) (b0[a] = Math.min(b0[a], v.min[a])), (b1[a] = Math.max(b1[a], v.max[a]));
      if (!(b0[0] <= b1[0])) throw new Error('Reference input is empty');
      (lo = b0.map((x) => x - p.padding)), (hi = b1.map((x) => x + p.padding));
    } else (lo = p.t.map((c: number, a: number) => c - p.size[a] / 2)), (hi = p.t.map((c: number, a: number) => c + p.size[a] / 2));
    g.volumes = g.volumes.map((v) => {
      if (!nameMatch(v.name, p.group)) return v;
      // sparse grids: grow or shrink the active voxels, or activate the box (values are kept)
      if (v instanceof SparseVolume) return p.mode === 'expand' ? (p.voxels >= 0 ? v.clone().dilate(p.voxels) : v.clone().erode(-p.voxels)) : activateBox(v, lo, hi);
      const s = v.voxelSize, flat = (a: number) => v.res[a] === 1;
      if (p.mode === 'expand') return regrid(v, [0, 1, 2].map((a) => (flat(a) ? 0 : -p.voxels)), v.res.map((n, a) => (flat(a) ? n : n + 2 * p.voxels)) as V3);
      const i0 = [0, 1, 2].map((a) => (flat(a) ? 0 : Math.floor((lo[a] - v.min[a]) / s[a] + 1e-6)));
      const i1 = [0, 1, 2].map((a) => (flat(a) ? 1 : Math.ceil((hi[a] - v.min[a]) / s[a] - 1e-6)));
      return regrid(v, i0, [0, 1, 2].map((a) => i1[a] - i0[a]) as V3);
    });
    return g;
  },
});

// ------------------------------------------------------------------------------------ icons and shelf

const VOL = '#c7a6ff';
registerIcon('vdbreshape', '<circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="9" stroke-dasharray="2 2"/>', VOL);
registerIcon('vdbcombine', '<circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6" stroke-dasharray="2 1.5"/>', VOL);
registerIcon('vdbadvect', '<path d="M3 8c4-3 7 3 11 0s5-2 7 0M3 15c4-3 7 3 11 0s5-2 7 0"/><path d="M18 5l3 3-3 3"/>', VOL);
registerIcon('vdbanalysis', '<path d="M4 20L20 4M20 4h-5M20 4v5"/><circle cx="8" cy="16" r="2"/>', VOL);
registerIcon('volumeslice', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z" stroke-dasharray="2 2"/><path d="M4 12l8 4 8-4-8-4z"/>', VOL);
registerIcon('vdbactivate', '<path d="M6 6h12v12H6z" stroke-dasharray="2 2"/><path d="M2 2h5M2 2v5M22 22h-5M22 22v-5"/>', VOL);
for (const [label, type, icon] of [
  ['VDB Reshape SDF', 'vdbreshapesdf', 'vdbreshape'], ['VDB Combine', 'vdbcombine', 'vdbcombine'], ['VDB Advect', 'vdbadvect', 'vdbadvect'],
  ['VDB Analysis', 'vdbanalysis', 'vdbanalysis'], ['Volume Slice', 'volumeslice', 'volumeslice'], ['VDB Activate', 'vdbactivate', 'vdbactivate'],
])
  registerShelfTool({ shelf: 'Volume', label, icon, requires: 'sop/' + type, run: (app) => void appendToObject(app, type) });
