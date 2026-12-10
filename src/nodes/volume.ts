// Volume SOPs (VDB-style tools) and the Pyro Solver.
// Conventions (see src/vol/grid.ts): fog volumes such as 'density', 'temperature', 'flame' are >= 0; SDF volumes
// are named 'surface' (negative inside); vector fields are three scalar volumes '<name>.x', '<name>.y', '<name>.z'
// (the pyro solver writes 'vel.x/.y/.z'). Display settings live in detail attributes 'vis_*' (Volume Visualization).
// VDB from Polygons builds sparse grids (src/vol/sparse.ts); Convert VDB and VDB Smooth keep sparse grids sparse;
// the other tools work on dense grids, reading sparse ones through their dense view.
import { Geometry, Volume } from '../core/geometry.ts';
import { defineSop, P, type CookContext } from '../core/scene.ts';
import { rng, runSnippet } from '../core/expr.ts';
import {
  bounds, convolve, gridVolume, isSdf, likeVolume, meshToSdf, metaballField, nameMatch, resampleTo, sameGrid, sdfToFog, splatSpheres, volumeToMesh, type V3,
} from '../vol/grid.ts';
import { PyroGrid } from '../vol/pyro.ts';
import { asDense, SparseVolume } from '../vol/sparse.ts';
import { filterSparse, fogToSdfSparse, meshToSparse, sdfToFogSparse, sparseToMesh } from '../vol/levelset.ts';
import { capVoxelSize, sdfOutputs } from './sparsevdb.ts';

const MAX_VOXELS = 4e6;
const usesTime = (code: string) => /@(Frame|Time)\b|\$F\b|\$T\b/.test(code);
const isComponent = (name: string) => /\.[xyz]$/.test(name);
const VS = (def = 0.1) => P.float('voxelsize', 'Voxel Size', def, { min: 0.001 });

/** Grid for [min,max] at the requested voxel size, warning when it had to be coarsened. */
function grid(name: string, min: number[], max: number[], vs: number, ctx: CookContext, maxVox = MAX_VOXELS, minRes = 1): Volume {
  const v = gridVolume(name, min, max, vs, maxVox, minRes);
  if (v.voxelSize[0] > vs * 1.001) ctx.warn(`Voxel size raised to ${v.voxelSize[0].toFixed(3)} to stay under ${maxVox.toLocaleString()} voxels`);
  return v;
}

function polygonsToVolumes(src: Geometry, p: Record<string, any>, ctx: CookContext): Volume[] {
  if (!src.prims.some((pr) => pr.closed && pr.pts.length >= 3)) throw new Error('Input has no closed polygons');
  const b = src.bbox(), off = p.offset ?? 0, vs = p.voxelsize, band = Math.max(1, Math.round(p.exband));
  const pad = (band + 1) * vs + Math.max(0, off);
  const sdf = grid(p.sdfname || 'surface', b.min.toArray().map((x) => x - pad), b.max.toArray().map((x) => x + pad), vs, ctx);
  meshToSdf(src, sdf, band + Math.ceil(Math.abs(off) / sdf.voxelSize[0]));
  if (off) for (let i = 0; i < sdf.data.length; i++) sdf.data[i] -= off;
  const out: Volume[] = [];
  if (p.output !== 'fog') out.push(sdf);
  if (p.output !== 'sdf') {
    const fog = likeVolume(sdf, p.fogname || 'density'), h = sdf.voxelSize[0];
    for (let i = 0; i < fog.data.length; i++) fog.data[i] = sdfToFog(sdf.data[i], h);
    out.push(fog);
  }
  return out;
}

/** Sparse narrow-band SDF (and/or fog) of the closed polygons, on a lattice anchored at the world origin. */
function polygonsToSparse(src: Geometry, p: Record<string, any>, ctx: CookContext): Volume[] {
  if (!src.prims.some((pr) => pr.closed && pr.pts.length >= 3)) throw new Error('Input has no closed polygons');
  const band = Math.max(1, Math.round(p.exband));
  let area = 0;
  src.prims.forEach((pr, i) => pr.closed && pr.pts.length >= 3 && (area += src.primNormal(i).length() / 2));
  const vs = capVoxelSize(p.voxelsize, (s) => (area / (64 * s * s)) * (1 + band / 4) + 1, ctx);
  return sdfOutputs(meshToSparse(src, p.sdfname || 'surface', vs, band), p);
}

const fromPolygonParms = () => [
  VS(), P.int('exband', 'Exterior Band Voxels', 3, { min: 1 }),
  P.menu('output', 'Output', ['sdf', 'fog', 'both'], { menuLabels: ['Distance VDB', 'Fog VDB', 'Distance and Fog'] }),
  P.string('sdfname', 'Distance VDB Name', 'surface'), P.string('fogname', 'Fog VDB Name', 'density'),
];

defineSop({
  type: 'vdbfrompolygons', label: 'VDB from Polygons', category: 'Volume', icon: 'vdbfrompolygons',
  inputs: 1, minInputs: 1, inputLabels: ['Polygons'],
  parms: fromPolygonParms(),
  help: 'Converts a closed polygon mesh into sparse VDB volumes: a narrow-band signed distance field named "surface" (negative inside, exact within the band and clamped beyond it, interior stored as constant tiles) and/or a fog volume named "density" (1 inside, 0 outside, 0.5 at the surface). Distances come from the closest triangle; inside/outside from ray parity, so the mesh must be closed. Memory follows the surface area, not the bounding box. Output contains only the volumes.',
  cook([src], p, ctx) {
    const g = new Geometry();
    g.volumes = polygonsToSparse(src, p, ctx);
    return g;
  },
});

defineSop({
  type: 'isooffset', label: 'IsoOffset', category: 'Volume', icon: 'vdbfrompolygons',
  inputs: 1, minInputs: 1, inputLabels: ['Polygons'],
  parms: [...fromPolygonParms(), P.float('offset', 'Offset', 0, { help: 'Moves the surface outward (positive) or inward (negative)' })],
  help: 'Builds a signed distance (or fog) volume from a closed mesh, like VDB from Polygons, with an extra Offset that grows or shrinks the implied surface. Mesh the result with Convert VDB to get an offset shell.',
  cook([src], p, ctx) {
    const g = new Geometry();
    g.volumes = polygonsToVolumes(src, p, ctx);
    return g;
  },
});

defineSop({
  type: 'volume', label: 'Volume', category: 'Volume', icon: 'volume',
  inputs: 1, inputLabels: ['Bounds reference'],
  parms: [
    P.string('name', 'Name', 'density'), P.menu('rank', 'Rank', ['scalar', 'vector'], { menuLabels: ['Scalar', 'Vector (name.x/.y/.z)'] }),
    P.float('initval', 'Initial Value', 0, { hideWhen: (p) => p.rank !== 'scalar' }), P.vec3('initvec', 'Initial Value', [0, 0, 0], { hideWhen: (p) => p.rank !== 'vector' }),
    VS(), P.menu('boundsmode', 'Bounds', ['input', 'explicit'], { menuLabels: ['From Input Bounding Box', 'Explicit'] }),
    P.float('padding', 'Padding', 0, { hideWhen: (p) => p.boundsmode !== 'input' }),
    P.vec3('size', 'Size', [2, 2, 2], { hideWhen: (p) => p.boundsmode !== 'explicit' }), P.vec3('t', 'Center', [0, 0, 0], { hideWhen: (p) => p.boundsmode !== 'explicit' }),
  ],
  help: 'Creates an empty or constant volume. The bounds come from the input\'s bounding box (plus padding) or from an explicit size and center (also used when there is no input). A vector rank creates three volumes named <name>.x, <name>.y and <name>.z. Only the new volume is output.',
  cook([src = new Geometry()], p, ctx) {
    const b = p.boundsmode === 'input' ? bounds(src) : null;
    const lo = b ? b.min.map((x) => x - p.padding) : p.t.map((c: number, a: number) => c - p.size[a] / 2);
    const hi = b ? b.max.map((x) => x + p.padding) : p.t.map((c: number, a: number) => c + p.size[a] / 2);
    const ref = grid(p.name || 'density', lo, hi, p.voxelsize, ctx);
    const g = new Geometry();
    if (p.rank === 'vector') g.volumes = ['x', 'y', 'z'].map((c, a) => likeVolume(ref, `${ref.name}.${c}`, p.initvec[a]));
    else g.volumes = [likeVolume(ref, ref.name, p.initval)];
    return g;
  },
});

defineSop({
  type: 'volumerasterizeattributes', label: 'Volume Rasterize Attributes', category: 'Volume', icon: 'rasterize',
  inputs: 1, minInputs: 1, inputLabels: ['Points'],
  parms: [
    P.string('attributes', 'Attributes', 'density', { help: 'Point attributes to rasterize. density is summed (1 when missing); others are averaged; vectors become name.x/.y/.z' }),
    VS(), P.float('pscale', 'Default Particle Scale', 0.1, { help: 'Radius used when points have no pscale attribute' }), P.float('pscalemult', 'Particle Scale Multiplier', 1),
  ],
  help: 'Splats points into volumes. Each point covers a sphere of radius pscale (or the default) with a soft one-voxel edge. density accumulates (overlapping points add up); other float attributes are averaged by coverage. Output contains the input points plus the new volumes.',
  cook([src], p, ctx) {
    const g = src.clone();
    if (!g.numPoints) return g;
    const ps = src.points.pscale?.size === 1 ? src.points.pscale.data : null;
    const rad = (i: number) => (ps ? ps[i] : p.pscale) * p.pscalemult;
    let maxR = 0;
    for (let i = 0; i < g.numPoints; i++) maxR = Math.max(maxR, rad(i));
    const b = src.bbox(), pad = maxR + p.voxelsize;
    const ref = grid('density', b.min.toArray().map((x) => x - pad), b.max.toArray().map((x) => x + pad), p.voxelsize, ctx);
    let weight: Volume | null = null;
    for (const name of String(p.attributes).split(/\s+/).filter(Boolean)) {
      const a = src.points[name];
      if (name === 'density' && !a) {
        const v = likeVolume(ref, 'density');
        splatSpheres(v, src.P, rad, () => 1);
        g.volumes.push(v);
        continue;
      }
      if (!a || a.type === 'string' || (a.size !== 1 && a.size !== 3)) { ctx.warn(`Skipped attribute "${name}" (missing or not a float/vector)`); continue; }
      if (name !== 'density' && !weight) splatSpheres((weight = likeVolume(ref, 'weight')), src.P, rad, () => 1);
      for (let c = 0; c < a.size; c++) {
        const v = likeVolume(ref, a.size === 3 ? `${name}.${'xyz'[c]}` : name);
        splatSpheres(v, src.P, rad, (i) => a.data[i * a.size + c]);
        if (name !== 'density') for (let i = 0; i < v.data.length; i++) v.data[i] = weight!.data[i] > 1e-6 ? v.data[i] / weight!.data[i] : 0;
        g.volumes.push(v);
      }
    }
    return g;
  },
});

defineSop({
  type: 'convertvdb', label: 'Convert VDB', category: 'Volume', icon: 'convertvdb',
  inputs: 1, minInputs: 1, inputLabels: ['Volumes or polygons'],
  parms: [
    P.menu('conversion', 'Convert To', ['polygons', 'sdf', 'fog'], { menuLabels: ['Polygons', 'VDB (Distance)', 'Fog VDB'] }),
    P.string('group', 'Volumes', '', { help: 'Volume names to convert (* wildcards, empty = all scalar volumes)' }),
    P.float('isovalue', 'Isovalue', 0, { help: 'Surface level: 0 for distance volumes, around 0.5 for fog' }),
    P.float('adaptivity', 'Adaptivity', 0, { hideWhen: (p) => p.conversion !== 'polygons', help: 'Not supported yet; the mesh is always uniform' }),
    { ...VS(), hideWhen: (p) => p.conversion === 'polygons' }, P.int('exband', 'Exterior Band Voxels', 3, { hideWhen: (p) => p.conversion === 'polygons' }),
  ],
  help: 'Converts between volumes and polygons. To Polygons meshes each selected volume at the isovalue (quads with smooth normals; distance volumes are inside below the isovalue, fog volumes above it) and keeps the rest of the input. To VDB/Fog turns closed polygons into a distance or fog volume (like VDB from Polygons), or converts existing volumes between distance and fog.',
  cook([src], p, ctx) {
    const g = src.clone();
    const sel = (v: Volume) => !isComponent(v.name) && nameMatch(v.name, p.group);
    if (p.conversion === 'polygons') {
      const conv = g.volumes.filter(sel);
      if (!conv.length) ctx.warn('No volumes to convert');
      g.volumes = g.volumes.filter((v) => !sel(v));
      for (const v of conv) g.append(v instanceof SparseVolume ? sparseToMesh(v, p.isovalue) : volumeToMesh(v, p.isovalue));
      return g;
    }
    const toSdf = p.conversion === 'sdf';
    if (src.prims.some((pr) => pr.closed && pr.pts.length >= 3)) {
      const out = new Geometry();
      out.volumes = [...polygonsToSparse(src, { ...p, output: p.conversion }, ctx), ...g.volumes];
      return out;
    }
    g.volumes = g.volumes.map((v) => {
      if (!sel(v) || isSdf(v) === toSdf) return v;
      if (v instanceof SparseVolume) return toSdf ? fogToSdfSparse(v, p.isovalue, Math.max(1, p.exband)) : sdfToFogSparse(v, 'density', p.isovalue);
      const h = v.voxelSize[0];
      if (!toSdf) {
        const fog = likeVolume(v, 'density');
        for (let i = 0; i < v.data.length; i++) fog.data[i] = sdfToFog(v.data[i] - p.isovalue, h);
        return fog;
      }
      // fog -> distance: mesh the iso surface and measure distances to it
      return meshToSdf(volumeToMesh(v, p.isovalue, false), likeVolume(v, 'surface'), Math.max(1, p.exband));
    });
    return g;
  },
});

const blurDef = (type: string, label: string, modes: string[], modeLabels: string[], help: string) =>
  defineSop({
    type, label, category: 'Volume', icon: 'volumeblur', inputs: 1, minInputs: 1, inputLabels: ['Volumes'],
    parms: [P.string('group', 'Volumes', ''), P.menu('mode', 'Filter', modes, { menuLabels: modeLabels }), P.int('radius', 'Radius (voxels)', 1, { min: 1 }), P.int('iterations', 'Iterations', 1, { min: 1 })],
    help,
    cook([src], p) {
      const g = src.clone();
      const r = Math.max(1, Math.round(p.radius));
      // gaussian: r passes of the binomial [1 2 1] kernel (variance r/2 per axis); box/mean: one box of radius r
      const [kernel, times] = p.mode === 'gaussian' ? [[1, 2, 1], r] : [new Array(2 * r + 1).fill(1), 1];
      const n = times * Math.max(1, p.iterations);
      g.volumes = g.volumes.map((v) => (!nameMatch(v.name, p.group) ? v : v instanceof SparseVolume ? filterSparse(v, kernel, n) : (convolve(v, kernel, n), v)));
      return g;
    },
  });
blurDef('volumeblur', 'Volume Blur', ['gaussian', 'box'], ['Gaussian', 'Box'], 'Blurs volumes with a separable gaussian or box filter, repeated for the given iterations. The filter radius is in voxels. Values near the grid edge are averaged over the voxels that exist, so totals are kept except where content touches the boundary. Sparse VDBs are filtered over their active voxels and stay sparse.');
blurDef('vdbsmooth', 'VDB Smooth', ['gaussian', 'mean'], ['Gaussian', 'Mean Value'], 'Smooths volumes (distance or fog) with a gaussian or mean-value filter of the given width in voxels, repeated for the given iterations. Smoothing a distance volume before Convert VDB rounds off sharp edges and noise. Sparse VDBs are filtered over their active voxels and stay sparse (VDB Smooth SDF also rebuilds the distances).');

defineSop({
  type: 'volumewrangle', label: 'Volume Wrangle', category: 'Volume', icon: 'volumewrangle',
  inputs: 4, minInputs: 1, inputLabels: ['Volumes', 'Input 2', 'Input 3', 'Input 4'],
  parms: [P.string('group', 'Volumes', '', { help: 'Volumes bound as @attributes (empty = all)' }), P.code('snippet', 'VEXpression', '@density *= 0.5 + 0.5 * sin(@P.x * 6);')],
  timeDependent: (p) => usesTime(p.snippet),
  help: 'Runs a VEX snippet once per voxel of the first selected volume. Volumes are bound by name (@density, @temperature); vector volumes name.x/.y/.z appear as one vector (@vel). @P is the voxel center and @ix/@iy/@iz its index. Writing a new attribute (f@mask = ...) creates a volume on the same grid. Volumes on other grids are readable (resampled) but not written.',
  cook(inputs, p, ctx) {
    const g = inputs[0].clone();
    g.volumes = g.volumes.map((v) => (nameMatch(v.name, p.group) ? asDense(v) : v)); // shortcut: sparse grids are written densely
    const bound = g.volumes.filter((v) => nameMatch(v.name, p.group));
    if (!bound.length) { ctx.warn('No volumes to process'); return g; }
    const ref = bound[0], [nx, ny, nz] = ref.res, n = ref.data.length;
    const tmp = new Geometry(), Pd = new Array<number>(n * 3), ix = new Array<number>(n), iy = new Array<number>(n), iz = new Array<number>(n);
    let id = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
      const q = ref.pos(i, j, k);
      Pd[id * 3] = q[0], Pd[id * 3 + 1] = q[1], Pd[id * 3 + 2] = q[2], ix[id] = i, iy[id] = j, iz[id] = k;
    }
    tmp.points.P.data = Pd;
    tmp.points.ix = { size: 1, data: ix, type: 'int' };
    tmp.points.iy = { size: 1, data: iy, type: 'int' };
    tmp.points.iz = { size: 1, data: iz, type: 'int' };
    const reserved = new Set(Object.keys(tmp.points));
    const vec = new Map<string, Volume[]>();
    for (const v of bound) {
      const m = /^(.*)\.([xyz])$/.exec(v.name);
      if (m) { if (!vec.has(m[1])) vec.set(m[1], []); vec.get(m[1])!['xyz'.indexOf(m[2])] = v; }
      else if (!reserved.has(v.name)) tmp.points[v.name] = { size: 1, data: Array.from(resampleTo(v, ref)) };
    }
    for (const [name, c] of vec) {
      if (!c[0] || !c[1] || !c[2] || reserved.has(name)) continue;
      const d = c.map((v) => resampleTo(v, ref)), data = new Array<number>(n * 3);
      for (let i = 0; i < n; i++) data[i * 3] = d[0][i], data[i * 3 + 1] = d[1][i], data[i * 3 + 2] = d[2][i];
      tmp.points[name] = { size: 3, data };
    }
    runSnippet(tmp, 'point', p.snippet, 'stmt', ctx.frame, ctx.time, { inputs: [tmp, ...inputs.slice(1)], ch: (name) => ctx.parm(name), dt: 1 / ctx.fps, warn: (m) => ctx.warn(m) });
    if (tmp.numPoints !== n) throw new Error('Volume Wrangle cannot add or remove voxels');
    const write = (name: string, a: { size: number; data: any[] }, c: number) => {
      let v = g.volumes.find((x) => x.name === name);
      if (v && !sameGrid(v, ref)) return; // shortcut: other grids are read-only; resample them first with Volume Mix
      if (!v) g.volumes.push((v = likeVolume(ref, name)));
      for (let i = 0; i < n; i++) v.data[i] = +a.data[i * a.size + c] || 0;
    };
    for (const [name, a] of Object.entries(tmp.points)) {
      if (reserved.has(name) || a.type === 'string' || name.startsWith('group:')) continue;
      if (a.size === 1) write(name, a, 0);
      else if (a.size === 3) for (let c = 0; c < 3; c++) write(`${name}.${'xyz'[c]}`, a, c);
    }
    return g;
  },
});

defineSop({
  type: 'volumemix', label: 'Volume Mix', category: 'Volume', icon: 'volumemix',
  inputs: 2, minInputs: 1, inputLabels: ['Volumes', 'Volumes to mix in'],
  parms: [
    P.string('group', 'Volumes', ''), P.menu('method', 'Mix Method', ['add', 'subtract', 'multiply', 'max', 'min', 'blend', 'copy'], { menuLabels: ['Add', 'Subtract', 'Multiply', 'Maximum', 'Minimum', 'Blend', 'Copy'] }),
    P.float('scale', 'Second Input Scale', 1), P.float('blend', 'Blend', 0.5, { hideWhen: (p) => p.method !== 'blend' }),
  ],
  help: 'Combines each selected volume of the first input with the same-named volume of the second input (or its first volume). Volumes on different grids are resampled trilinearly onto the first input\'s grid. The second input is multiplied by Scale before mixing.',
  cook([a, b], p, ctx) {
    const g = a.clone();
    if (!b.volumes.length) { ctx.warn('Second input has no volumes'); return g; }
    g.volumes = g.volumes.map((v) => (nameMatch(v.name, p.group) ? asDense(v) : v)); // shortcut: sparse grids are mixed densely
    for (const v of g.volumes) {
      if (!nameMatch(v.name, p.group)) continue;
      const bd = resampleTo(b.volumes.find((x) => x.name === v.name) ?? b.volumes[0], v), d = v.data, s = p.scale, t = p.blend, m = p.method;
      for (let i = 0; i < d.length; i++) {
        const y = bd[i] * s, x = d[i];
        d[i] = m === 'add' ? x + y : m === 'subtract' ? x - y : m === 'multiply' ? x * y : m === 'max' ? Math.max(x, y) : m === 'min' ? Math.min(x, y) : m === 'blend' ? x + (y - x) * t : y;
      }
    }
    return g;
  },
});

defineSop({
  type: 'metaball', label: 'Metaball', category: 'Volume', icon: 'metaball',
  inputs: 1, inputLabels: ['Points (one ball each)'],
  parms: [
    P.float('radius', 'Radius', 1), P.float('weight', 'Weight', 1), P.vec3('t', 'Center', [0, 0, 0], { help: 'Used when there is no input' }),
    P.float('threshold', 'Surface Threshold', 0.25, { help: 'Field value of the displayed surface' }),
    P.menu('output', 'Output', ['surface', 'volume', 'both'], { menuLabels: ['Polygon Surface', 'Field Volume', 'Surface and Volume'] }), VS(0.05),
  ],
  help: 'Blobby implicit surfaces. Each ball adds weight * (1 - (d/radius)^2)^3 to a field; overlapping balls blend. With an input, a ball is placed on every point (radius scaled by pscale, weight by the weight attribute). Outputs the iso surface at the threshold as polygons and/or the field as a "density" volume (mesh it later with Convert VDB at the same isovalue).',
  cook([src = new Geometry()], p, ctx) {
    const pts: number[] = src.numPoints ? src.P : p.t, np = pts.length / 3;
    const ps = src.points.pscale?.size === 1 ? src.points.pscale.data : null, wt = src.points.weight?.size === 1 ? src.points.weight.data : null;
    const rad = (i: number) => p.radius * (ps ? ps[i] : 1), w = (i: number) => p.weight * (wt ? wt[i] : 1);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < np; i++) for (let a = 0; a < 3; a++) (lo[a] = Math.min(lo[a], pts[i * 3 + a] - rad(i))), (hi[a] = Math.max(hi[a], pts[i * 3 + a] + rad(i)));
    const pad = p.voxelsize * 2, vol = grid('density', lo.map((x) => x - pad), hi.map((x) => x + pad), p.voxelsize, ctx);
    metaballField(vol, pts, rad, w);
    const g = p.output === 'volume' ? new Geometry() : volumeToMesh(vol, p.threshold, false);
    if (p.output !== 'surface') g.volumes.push(vol);
    return g;
  },
});

defineSop({
  type: 'pointsfromvolume', label: 'Points from Volume', category: 'Volume', icon: 'pointsfromvolume',
  inputs: 1, minInputs: 1, inputLabels: ['Volume'],
  parms: [
    P.string('group', 'Volume', '', { help: 'Volume name (empty = first scalar volume)' }), P.float('threshold', 'Density Threshold', 0.1),
    P.float('sep', 'Point Separation', 0, { help: '0 = the voxel size' }), P.float('jitter', 'Jitter Scale', 0.5, { min: 0, max: 1 }), P.int('seed', 'Jitter Seed', 0),
  ],
  help: 'Fills a volume with points on a regular grid, optionally jittered, keeping those where the density is above the threshold (or, for a distance volume, deeper inside than the threshold). Points carry the sampled value in a density attribute.',
  cook([src], p) {
    const vol = src.volumes.find((v) => !isComponent(v.name) && nameMatch(v.name, p.group));
    if (!vol) throw new Error('No matching volume');
    const sep = p.sep > 0 ? p.sep : vol.voxelSize[0], sdf = isSdf(vol), r = rng(p.seed);
    const n = [0, 1, 2].map((a) => Math.max(1, Math.floor((vol.max[a] - vol.min[a]) / sep)));
    if (n[0] * n[1] * n[2] > 4e6) throw new Error('Point separation is too small');
    const P_: number[] = [], D: number[] = [];
    for (let k = 0; k < n[2]; k++) for (let j = 0; j < n[1]; j++) for (let i = 0; i < n[0]; i++) {
      const x = vol.min[0] + (i + 0.5 + (r() - 0.5) * p.jitter) * sep, y = vol.min[1] + (j + 0.5 + (r() - 0.5) * p.jitter) * sep, z = vol.min[2] + (k + 0.5 + (r() - 0.5) * p.jitter) * sep;
      const d = sdf ? -vol.sample(x, y, z) : vol.sample(x, y, z);
      if (d > p.threshold) P_.push(x, y, z), D.push(d);
    }
    const g = new Geometry();
    g.points.P.data = P_;
    g.points.density = { size: 1, data: D };
    return g;
  },
});

defineSop({
  type: 'volumevisualization', label: 'Volume Visualization', category: 'Volume', icon: 'volumevis',
  inputs: 1, minInputs: 1, inputLabels: ['Volumes'],
  parms: [
    P.menu('mode', 'Mode', ['smoke', 'heat', 'iso', 'off'], { menuLabels: ['Smoke', 'Heat (color by temperature)', 'Iso Surface', 'Invisible'] }),
    P.string('densityfield', 'Density Field', 'density'), P.float('densityscale', 'Density Scale', 1), P.color('color', 'Smoke Color', [0.85, 0.85, 0.85]),
    P.float('emitscale', 'Emission Scale', 1), P.float('iso', 'Iso Value', 0.5, { hideWhen: (p) => p.mode !== 'iso' }),
  ],
  help: 'Sets how the Scene View draws volumes by writing detail attributes (vis_mode, vis_density_field, vis_density_scale, vis_color, vis_emission_scale, vis_iso). Smoke raymarches density with self-shadowing and flame glow; Heat colors smoke by temperature; Iso Surface shows the fog at the iso value as a lit surface; Invisible hides the volumes.',
  cook([src], p) {
    const g = src.clone();
    Object.assign(g.detail, { vis_mode: p.mode, vis_density_field: p.densityfield, vis_density_scale: p.densityscale, vis_color: [...p.color], vis_emission_scale: p.emitscale, vis_iso: p.iso });
    return g;
  },
});

// ================================================================================ Pyro

/** Per-voxel emission on the sim grid from polygons (filled), points (spheres) or source volumes. */
function buildEmitter(g: Geometry, ref: Volume, ptRadius: number) {
  const n = ref.data.length, h = ref.voxelSize[0], mask = new Float32Array(n), vol = (name: string) => g.volumes.find((v) => v.name === name);
  const dv = vol('density'), sv = g.volumes.find(isSdf), tv = vol('temperature'), fv = vol('flame'), vel = ['x', 'y', 'z'].map((c) => vol('vel.' + c));
  if (dv) mask.set(resampleTo(dv, ref));
  else if (sv) { const a = resampleTo(sv, ref); for (let i = 0; i < n; i++) mask[i] = sdfToFog(a[i], h); }
  if (g.prims.some((pr) => pr.closed && pr.pts.length >= 3)) {
    const s = meshToSdf(g, likeVolume(ref, 'surface'), 2);
    for (let i = 0; i < n; i++) mask[i] = Math.max(mask[i], sdfToFog(s.data[i], h));
  } else if (g.numPoints) {
    const ps = g.points.pscale?.size === 1 ? g.points.pscale.data : null, tmp = likeVolume(ref, 'mask');
    tmp.data = mask;
    splatSpheres(tmp, g.P, (i) => (ps ? ps[i] : ptRadius), () => 1, false);
  }
  for (let i = 0; i < n; i++) mask[i] = Math.min(1, Math.max(0, mask[i]));
  return { mask, srcT: tv && resampleTo(tv, ref), srcF: fv && resampleTo(fv, ref), srcV: vel.every(Boolean) ? vel.map((v) => resampleTo(v!, ref)) : undefined };
}

const F = (folder: string) => ({ folder });
defineSop({
  type: 'pyrosolver', label: 'Pyro Solver', category: 'Volume', icon: 'pyro',
  inputs: 1, minInputs: 1, inputLabels: ['Source (polygons, points or volumes)'],
  parms: [
    P.int('startframe', 'Start Frame', 1, F('Simulation')), P.int('substeps', 'Substeps', 1, { min: 1, ...F('Simulation') }),
    P.int('iterations', 'Pressure Iterations', 20, { min: 1, ...F('Simulation') }),
    P.toggle('closed', 'Closed Boundaries', false, F('Simulation')), P.toggle('ground', 'Ground Plane', false, F('Simulation')),
    P.float('groundy', 'Ground Height', 0, { ...F('Simulation'), hideWhen: (p) => !p.ground }),
    { ...VS(0.1), folder: 'Bounds' }, P.menu('boundsmode', 'Bounds', ['auto', 'explicit'], { menuLabels: ['Source Bounds + Padding', 'Explicit'], folder: 'Bounds' }),
    P.vec3('padneg', 'Padding Below', [1, 0.25, 1], { ...F('Bounds'), hideWhen: (p) => p.boundsmode !== 'auto' }),
    P.vec3('padpos', 'Padding Above', [1, 4, 1], { ...F('Bounds'), hideWhen: (p) => p.boundsmode !== 'auto' }),
    P.vec3('size', 'Size', [4, 6, 4], { ...F('Bounds'), hideWhen: (p) => p.boundsmode !== 'explicit' }),
    P.vec3('t', 'Center', [0, 2.5, 0], { ...F('Bounds'), hideWhen: (p) => p.boundsmode !== 'explicit' }),
    P.float('srcdensity', 'Source Density', 1, F('Source')), P.float('srctemp', 'Source Temperature', 1, F('Source')), P.float('srcflame', 'Source Flame', 0, F('Source')),
    P.vec3('srcvel', 'Source Velocity', [0, 0, 0], F('Source')), P.float('expansion', 'Expansion', 0, { ...F('Source'), help: 'Gas release: the source and burning flame push gas outward (explosions)' }),
    P.int('emitframes', 'Emit for Frames', 0, { ...F('Source'), help: '0 = emit every frame' }), P.float('ptradius', 'Point Source Radius', 0.2, F('Source')),
    P.float('buoyancy', 'Buoyancy Lift', 5, F('Shape')), P.float('weight', 'Smoke Weight', 0, F('Shape')),
    P.float('vort', 'Vorticity Confinement', 1, F('Shape')), P.float('turb', 'Turbulence', 0, F('Shape')), P.float('turbsize', 'Turbulence Swirl Size', 0.5, F('Shape')),
    P.float('dissipation', 'Dissipation', 0.05, F('Shape')), P.float('cooling', 'Cooling Rate', 0.3, F('Shape')),
    P.float('burnrate', 'Flame Burn Rate', 3, F('Combustion')), P.float('heat', 'Heat Output', 1, F('Combustion')), P.float('soot', 'Soot (Smoke) Output', 0.4, F('Combustion')),
  ],
  timeDependent: () => true,
  help: 'A smoke and fire solver on a dense grid. Each frame the source (closed polygons are filled, points become spheres, or density/temperature/flame/vel.x/y/z volumes are used directly) emits density, temperature and flame. The gas rises with temperature (buoyancy), swirls (vorticity confinement, turbulence), is advected semi-Lagrangian, made incompressible by a Gauss-Seidel pressure solve, dissipates and cools; flame burns into heat and soot. The grid covers the source bounds plus padding at the voxel size. Outputs volumes density, temperature, flame, vel.x, vel.y, vel.z. Resimulates from the start frame when parameters change or time goes backwards.',
  cook([src], p, ctx) {
    const key = JSON.stringify(p) + '|' + ctx.scene.version;
    let s = ctx.node.state;
    if (!s || s.key !== key || ctx.frame < s.frame) {
      let lo: number[], hi: number[];
      if (p.boundsmode === 'explicit') (lo = p.t.map((c: number, a: number) => c - p.size[a] / 2)), (hi = p.t.map((c: number, a: number) => c + p.size[a] / 2));
      else {
        const b = bounds(ctx.input(0, p.startframe) ?? src) ?? bounds(src);
        if (!b) throw new Error('Source is empty');
        if (!src.volumes.length && !src.prims.length) for (let a = 0; a < 3; a++) (b.min[a] -= p.ptradius), (b.max[a] += p.ptradius);
        (lo = b.min.map((x, a) => x - p.padneg[a])), (hi = b.max.map((x, a) => x + p.padpos[a]));
      }
      if (p.ground) lo[1] = Math.max(lo[1], p.groundy - 2 * p.voxelsize);
      // shortcut: fixed grid sized once at the start frame; moving sources can leave it (no dynamic resizing)
      const ref = grid('density', lo, hi, p.voxelsize, ctx, 3e5, 4);
      s = ctx.node.state = { key, frame: p.startframe - 1, ref, sim: new PyroGrid(ref.res, ref.min, ref.voxelSize[0], p.ground ? p.groundy : null, p.closed), emitUid: -1, emit: null };
    }
    const sim: PyroGrid = s.sim, sub = Math.max(1, p.substeps), dt = 1 / ctx.fps / sub;
    // shortcut: no frame cache, so scrubbing backwards resimulates from the start frame
    while (s.frame < ctx.frame) {
      s.frame++;
      const k = s.frame - p.startframe, emitting = !p.emitframes || k < p.emitframes;
      if (emitting) {
        const g = s.frame === ctx.frame ? src : ctx.input(0, s.frame) ?? src;
        if (g.uid !== s.emitUid) (s.emit = buildEmitter(g, s.ref, p.ptradius)), (s.emitUid = g.uid);
      }
      const e = emitting ? s.emit : null;
      for (let st = 0; st < sub; st++)
        sim.step({
          dt, mask: e?.mask ?? null, srcT: e?.srcT, srcF: e?.srcF, srcV: e?.srcV, srcd: p.srcdensity, srct: p.srctemp, srcf: p.srcflame, srcv: p.srcvel, expansion: p.expansion,
          buoyancy: p.buoyancy, weight: p.weight, vort: p.vort, turb: p.turb, turbsize: p.turbsize, time: (s.frame - 1 + st / sub) / ctx.fps,
          dissipation: p.dissipation, cooling: p.cooling, burnrate: p.burnrate, heat: p.heat, soot: p.soot, iterations: p.iterations, closed: p.closed,
        });
    }
    const ref: Volume = s.ref, g = new Geometry();
    const out = (name: string, d: Float32Array) => new Volume(name, [...ref.res] as V3, [...ref.min] as V3, [...ref.max] as V3, d.slice());
    g.volumes = [out('density', sim.d), out('temperature', sim.T), out('flame', sim.F), out('vel.x', sim.u), out('vel.y', sim.v), out('vel.z', sim.w)];
    return g;
  },
});
