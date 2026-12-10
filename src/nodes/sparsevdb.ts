// Sparse VDB SOPs (grids are SparseVolume, src/vol/sparse.ts): VDB from Particles, VDB Smooth SDF, VDB Resample,
// VDB Prune, VDB Clip, VDB Segment by Connectivity and VDB Fracture, plus the 'Sparse VDB' and 'VDB from particles'
// examples. Dense volume inputs are converted to sparse. VDB from Polygons, Convert VDB, VDB Smooth, VDB Reshape SDF,
// VDB Combine and VDB Activate (volume.ts, vdb2.ts) use the same sparse algorithms for sparse grids.
import { Geometry, type Volume } from '../core/geometry.ts';
import { defineSop, P, type CookContext } from '../core/scene.ts';
import { buildObject, examples } from '../core/examples.ts';
import { bounds, isSdf, nameMatch } from '../vol/grid.ts';
import { asSparse, SparseVolume } from '../vol/sparse.ts';
import { clipSparse, filterSparse, fractureSparse, particlesToSparse, redistance, resampleSparse, sdfToFogSparse, segmentSparse, sparseToMesh, voronoiCells } from '../vol/levelset.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, registerShelfTool } from '../ui/shelf_registry.ts';

const CAT = 'Volume';
/** Leaves a sparse build may allocate (~2.4 KB each) before the voxel size is raised. */
export const MAX_LEAVES = 1.5e5;
const GROUP = (def = '') => P.string('group', 'Volumes', def, { help: 'Volume names (* wildcards, ^ excludes; empty = all scalar volumes)' });
const pick = (v: Volume, pat: string) => !/\.[xyz]$/.test(v.name) && nameMatch(v.name, pat);
/** Band width of a sparse distance grid, in voxels. */
export const bandOf = (sv: SparseVolume) => Math.max(1, Math.round(Math.abs(sv.background) / sv.vs));

/** Voxel size raised (with a warning) until the estimated leaf count `est(vs)` fits MAX_LEAVES. */
export function capVoxelSize(vs: number, est: (vs: number) => number, ctx: CookContext): number {
  const n = est(vs);
  if (n <= MAX_LEAVES) return vs;
  const v = vs * Math.sqrt(n / MAX_LEAVES) * 1.05;
  ctx.warn(`Voxel size raised to ${v.toPrecision(3)} to stay under ${MAX_LEAVES.toLocaleString()} leaf tiles`);
  return v;
}

/** Distance and/or fog outputs of a sparse distance grid, as the output/sdfname/fogname parms ask. */
export function sdfOutputs(sdf: SparseVolume, p: Record<string, any>): Volume[] {
  sdf.name = p.sdfname || 'surface';
  const out: Volume[] = [];
  if (p.output !== 'fog') out.push(sdf);
  if (p.output !== 'sdf') out.push(sdfToFogSparse(sdf, p.fogname || 'density'));
  return out;
}

/** Applies `fn` to the selected (sparse-converted) volumes of a copy of `src`; `fn` may return several grids. */
function eachVolume(src: Geometry, pat: string, fn: (sv: SparseVolume) => Volume | Volume[], filter: (v: Volume) => boolean = () => true): Geometry {
  const g = src.clone();
  g.volumes = g.volumes.flatMap((v) => (pick(v, pat) && filter(v) ? fn(asSparse(v)) : [v]));
  return g;
}

// ------------------------------------------------------------------------------------ VDB from Particles

defineSop({
  type: 'vdbfromparticles', label: 'VDB from Particles', category: CAT, icon: 'vdbfromparticles', inputs: 1, minInputs: 1, inputLabels: ['Points'],
  parms: [
    P.float('voxelsize', 'Voxel Size', 0.05, { min: 0.0005 }), P.int('exband', 'Band Voxels', 3, { min: 1 }),
    P.menu('output', 'Output', ['sdf', 'fog', 'both'], { menuLabels: ['Distance VDB', 'Fog VDB', 'Distance and Fog'] }),
    P.string('sdfname', 'Distance VDB Name', 'surface'), P.string('fogname', 'Fog VDB Name', 'density'),
    P.float('radius', 'Particle Radius', 0.1, { help: 'Radius of points without a pscale attribute' }), P.float('radiusscale', 'Radius Scale', 1),
    P.float('minradius', 'Minimum Radius in Voxels', 1.5, { help: 'Smaller particles are skipped' }),
    P.toggle('trails', 'Velocity Trails', false, { help: 'Stretches each particle into a capsule back along its velocity (v)' }),
    P.float('trailscale', 'Velocity Scale', 0.1, { hideWhen: (p) => !p.trails, help: 'Trail length = |v| x this (seconds)' }),
  ],
  help: 'Builds a sparse narrow-band distance VDB (and/or fog) from points: the union of spheres of radius pscale (or Particle Radius) times Radius Scale. With Velocity Trails each sphere is swept back along -v into a capsule. Only tiles near the surface are stored; interior tiles are constant, so large high resolution grids stay small.',
  cook([src], p, ctx) {
    if (!src.numPoints) throw new Error('Input has no points');
    const ps = src.points.pscale?.size === 1 ? src.points.pscale.data : null, v = src.points.v?.size === 3 ? src.points.v.data : null;
    const rad = (i: number) => (ps ? ps[i] : p.radius) * p.radiusscale, band = Math.max(1, Math.round(p.exband));
    if (p.trails && !v) ctx.warn('No v attribute: trails need point velocities');
    const est = (vs: number) => {
      let n = 0;
      for (let i = 0; i < src.numPoints; i++) n += ((4 * Math.PI * (Math.max(0, rad(i)) + band * vs) ** 2) / (64 * vs * vs)) * 1.75 + 1;
      return n;
    };
    const vs = capVoxelSize(p.voxelsize, est, ctx), min = p.minradius * vs;
    let skipped = 0;
    const r = (i: number) => (rad(i) >= min ? rad(i) : (skipped++, 0));
    const trail = p.trails && v ? (i: number) => [v[i * 3] * p.trailscale, v[i * 3 + 1] * p.trailscale, v[i * 3 + 2] * p.trailscale] : null;
    const sdf = particlesToSparse(p.sdfname || 'surface', src.P, r, trail, vs, band);
    if (skipped) ctx.warn(`${skipped} particle(s) smaller than ${p.minradius} voxels were skipped`);
    const g = new Geometry();
    g.volumes = sdfOutputs(sdf, p);
    return g;
  },
});

// ------------------------------------------------------------------------------------ smooth / resample / prune / clip

defineSop({
  type: 'vdbsmoothsdf', label: 'VDB Smooth SDF', category: CAT, icon: 'vdbsmoothsdf', inputs: 1, minInputs: 1, inputLabels: ['SDF volumes'],
  parms: [
    GROUP('surface'), P.menu('operation', 'Operation', ['gaussian', 'mean'], { menuLabels: ['Gaussian', 'Mean Value'] }),
    P.int('radius', 'Filter Voxel Radius', 1, { min: 1, max: 8 }), P.int('iterations', 'Iterations', 1, { min: 1 }),
    P.toggle('renorm', 'Rebuild SDF', true, { help: 'Re-measure distances after filtering so the band stays a valid SDF' }),
  ],
  help: 'Smooths sparse distance VDBs over their narrow band (Gaussian: repeated [1 2 1] passes; Mean Value: a box of the given radius), then rebuilds the distance band from the new zero crossing. Rounds off sharp CSG edges and noise before Convert VDB.',
  cook([src], p) {
    const r = Math.min(8, Math.max(1, Math.round(p.radius))), it = Math.max(1, p.iterations);
    const [kernel, times] = p.operation === 'gaussian' ? [[1, 2, 1], r * it] : [new Array(2 * r + 1).fill(1), it];
    return eachVolume(src, p.group, (sv) => {
      const f = filterSparse(sv, kernel, times);
      return p.renorm ? redistance(f, bandOf(sv), false, 1) : f; // filtering keeps the band, so it needs little room
    }, isSdf);
  },
});

defineSop({
  type: 'vdbresample', label: 'VDB Resample', category: CAT, icon: 'vdbresample', inputs: 2, minInputs: 1, inputLabels: ['Volumes', 'Reference VDB'],
  parms: [
    GROUP(), P.menu('mode', 'Define Transform', ['voxelsize', 'reference'], { menuLabels: ['Using Voxel Size Only', 'To Match Reference VDB'] }),
    P.float('voxelsize', 'Voxel Size', 0.1, { min: 0.0005, hideWhen: (p) => p.mode !== 'voxelsize' }),
    P.toggle('rebuild', 'Rebuild SDF', true, { help: 'Re-measure distance VDBs on the new lattice, keeping their band in voxels' }),
  ],
  help: 'Resamples VDBs (trilinear) onto a new lattice: a new voxel size (lattice anchored at the world origin) or the voxel size and origin of the first volume of the second input. Distance VDBs are rebuilt afterwards so the band keeps its width in voxels.',
  cook([src, ref], p) {
    let vs = p.voxelsize, origin: [number, number, number] = [0, 0, 0];
    if (p.mode === 'reference') {
      if (!ref.volumes.length) throw new Error('Reference input has no volumes');
      const r = asSparse(ref.volumes[0]);
      (vs = r.vs), (origin = [...r.origin]);
    }
    return eachVolume(src, p.group, (sv) => {
      const r = resampleSparse(sv, vs, origin);
      return isSdf(sv) && p.rebuild ? redistance(r, bandOf(sv)) : r; // the band in voxels changed: full room
    });
  },
});

defineSop({
  type: 'vdbprune', label: 'VDB Prune', category: CAT, icon: 'vdbprune', inputs: 1, minInputs: 1, inputLabels: ['VDBs'],
  parms: [
    GROUP(), P.menu('mode', 'Mode', ['value', 'inactive', 'levelset'], { menuLabels: ['Value', 'Inactive', 'Level Set'] }),
    P.float('tolerance', 'Tolerance', 0, { min: 0, hideWhen: (p) => p.mode !== 'value' }),
  ],
  help: 'Collapses leaf tiles without active voxels into constant tiles (removed when equal to the background). Value merges tiles whose values agree within the tolerance; Inactive first resets inactive voxels to the background; Level Set resets them to plus or minus the background by sign (inside stays inside).',
  cook([src], p) {
    return eachVolume(src, p.group, (sv) => sv.clone().prune(p.mode, p.mode === 'value' ? p.tolerance : 0));
  },
});

defineSop({
  type: 'vdbclip', label: 'VDB Clip', category: CAT, icon: 'vdbclip', inputs: 2, minInputs: 2, inputLabels: ['VDBs', 'Clip bounds'],
  parms: [GROUP(), P.float('padding', 'Padding', 0), P.toggle('invert', 'Keep Outside', false)],
  help: 'Clips VDBs to the bounding box of the second input (its points and volumes, plus padding): voxels outside become inactive background. With Keep Outside the box is cut away instead. Clipped distance VDBs stay closed: the cut gets a flat cap.',
  cook([src, ref], p) {
    const b = bounds(ref);
    if (!b) throw new Error('Clip bounds input is empty');
    return eachVolume(src, p.group, (sv) => clipSparse(sv, b.min.map((x) => x - p.padding), b.max.map((x) => x + p.padding), p.invert));
  },
});

// ------------------------------------------------------------------------------------ segment / fracture

defineSop({
  type: 'vdbsegmentbyconnectivity', label: 'VDB Segment by Connectivity', category: CAT, icon: 'vdbsegment', inputs: 1, minInputs: 1, inputLabels: ['VDBs'],
  parms: [GROUP()],
  help: 'Splits each VDB into one VDB per connected piece (face neighbors), largest first, keeping the name. Distance VDBs are split by their interiors, each piece keeping the band around its own surface; fog VDBs by their non-background voxels.',
  cook([src], p) {
    return eachVolume(src, p.group, (sv) => segmentSparse(sv));
  },
});

defineSop({
  type: 'vdbfracture', label: 'VDB Fracture', category: CAT, icon: 'vdbfracture', inputs: 2, minInputs: 1, inputLabels: ['SDF VDBs', 'Voronoi points'],
  parms: [
    GROUP('surface'), P.menu('mode', 'Cut With', ['voronoi', 'plane'], { menuLabels: ['Voronoi Cells of Input 2 Points', 'Plane'] }),
    P.vec3('origin', 'Plane Origin', [0, 0, 0], { hideWhen: (p) => p.mode !== 'plane' }), P.vec3('dir', 'Plane Normal', [0, 1, 0], { hideWhen: (p) => p.mode !== 'plane' }),
    P.menu('outputmode', 'Output', ['polygons', 'volumes'], { menuLabels: ['Polygon Pieces (name = piece#)', 'VDB Pieces'] }),
  ],
  help: 'Cuts distance VDBs into pieces by CSG intersection with the Voronoi cells of the second input\'s points, or with both sides of a plane. Each piece gets a fresh narrow band along its cut faces. Outputs closed polygon pieces with a "name" primitive attribute (piece0, piece1, ...) ready for RBD, or the piece VDBs.',
  cook([src, pts], p) {
    let cells: ((x: number, y: number, z: number) => number)[];
    if (p.mode === 'plane') {
      const n = p.dir as number[], l = Math.hypot(n[0], n[1], n[2]) || 1, o = p.origin as number[];
      const f = (x: number, y: number, z: number) => ((x - o[0]) * n[0] + (y - o[1]) * n[1] + (z - o[2]) * n[2]) / l;
      cells = [f, (x, y, z) => -f(x, y, z)];
    } else {
      if (!pts.numPoints) throw new Error('Connect Voronoi points to the second input');
      cells = voronoiCells(pts.P);
    }
    const pieces: SparseVolume[] = [];
    const g = eachVolume(src, p.group, (sv) => {
      const f = fractureSparse(sv, cells);
      pieces.push(...f);
      return f;
    }, isSdf);
    if (p.outputmode === 'volumes') return g;
    const out = new Geometry();
    out.volumes = g.volumes.filter((v) => !pieces.includes(v as SparseVolume));
    pieces.forEach((v, i) => {
      const m = sparseToMesh(v, 0);
      m.addStringAttrib('prim', 'name').data.fill(`piece${i}`);
      out.append(m);
    });
    return out;
  },
});

// ------------------------------------------------------------------------------------ icons, shelf, examples

const VOL = '#c7a6ff';
registerIcon('vdbfromparticles', '<circle cx="7" cy="15" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="17" cy="14" r="2"/><path d="M3 20c4-9 14-9 18 0" stroke-dasharray="2 2"/>', VOL);
registerIcon('vdbsmoothsdf', '<path d="M3 16c3-8 6 0 9-6s6 2 9-4"/><path d="M3 20h18" stroke-dasharray="2 2"/>', VOL);
registerIcon('vdbresample', '<path d="M4 4h16v16H4z"/><path d="M4 12h16M12 4v16" stroke-dasharray="2 2"/>', VOL);
registerIcon('vdbprune', '<path d="M12 21V9M12 9l-6-5M12 9l6-5M12 14l-4-3"/><path d="M15 14l4 3" stroke-dasharray="1.5 1.5"/>', VOL);
registerIcon('vdbclip', '<circle cx="12" cy="12" r="7"/><path d="M14 3v18" stroke-dasharray="2 2"/>', VOL);
registerIcon('vdbsegment', '<circle cx="7" cy="12" r="4"/><circle cx="17" cy="12" r="4"/><path d="M12 6v12" stroke-dasharray="1.5 2"/>', VOL);
registerIcon('vdbfracture', '<path d="M5 5h14v14H5z"/><path d="M5 12l6-2 3 9M11 10l4-5"/>', VOL);
for (const [label, type, icon] of [
  ['VDB from Particles', 'vdbfromparticles', 'vdbfromparticles'], ['VDB Smooth SDF', 'vdbsmoothsdf', 'vdbsmoothsdf'], ['VDB Resample', 'vdbresample', 'vdbresample'],
  ['VDB Prune', 'vdbprune', 'vdbprune'], ['VDB Clip', 'vdbclip', 'vdbclip'], ['VDB Segment by Connectivity', 'vdbsegmentbyconnectivity', 'vdbsegment'], ['VDB Fracture', 'vdbfracture', 'vdbfracture'],
])
  registerShelfTool({ shelf: 'Volume', label, icon, requires: 'sop/' + type, run: (app) => void appendToObject(app, type) });

examples['Sparse VDB'] = (s) =>
  buildObject(s, 'sparse_vdb', {
    torus1: { type: 'torus', x: 0, y: 0, parms: { rad: [0.8, 0.3], rows: 32, cols: 64 } },
    torus_sdf: { type: 'vdbfrompolygons', x: 0, y: 70, parms: { voxelsize: 0.01 }, inputs: ['torus1'] },
    sphere1: { type: 'sphere', x: 200, y: 0, parms: { rad: [0.55, 0.55, 0.55], t: [0.8, 0, 0], rows: 32, cols: 64 } },
    sphere_sdf: { type: 'vdbfrompolygons', x: 200, y: 70, parms: { voxelsize: 0.01 }, inputs: ['sphere1'] },
    union: { type: 'vdbcombine', x: 100, y: 140, parms: { op: 'sdfunion' }, inputs: ['torus_sdf', 'sphere_sdf'] },
    drill: { type: 'tube', x: 400, y: 0, parms: { rad1: 0.22, rad2: 0.22, height: 2, t: [0.8, 0, 0], cols: 48 } },
    drill_sdf: { type: 'vdbfrompolygons', x: 400, y: 70, parms: { voxelsize: 0.02 }, inputs: ['drill'] },
    cut: { type: 'vdbcombine', x: 200, y: 210, parms: { op: 'sdfdifference' }, inputs: ['union', 'drill_sdf'] },
    smooth: { type: 'vdbsmoothsdf', x: 200, y: 280, inputs: ['cut'] },
    mesh: { type: 'convertvdb', x: 200, y: 350, inputs: ['smooth'] },
    color1: { type: 'color', x: 200, y: 420, parms: { color: [0.9, 0.55, 0.25] }, inputs: ['mesh'] },
  });

examples['VDB from particles'] = (s) =>
  buildObject(s, 'vdb_particles', {
    sphere1: { type: 'sphere', x: 0, y: 0, parms: { rad: [1, 1, 1], rows: 24, cols: 48 } },
    scatter1: { type: 'scatter', x: 0, y: 70, parms: { npts: 300, seed: 3 }, inputs: ['sphere1'] },
    swirl: {
      type: 'attribwrangle', x: 0, y: 140, inputs: ['scatter1'],
      parms: { snippet: '// random sizes, velocity swirling around Y\nf@pscale = fit(rand(@ptnum), 0, 1, 0.04, 0.12);\nv@v = cross(@N, {0, 1, 0}) * 2;' },
    },
    particles_sdf: { type: 'vdbfromparticles', x: 0, y: 210, parms: { voxelsize: 0.015, trails: true, trailscale: 0.15 }, inputs: ['swirl'] },
    smooth: { type: 'vdbsmoothsdf', x: 0, y: 280, inputs: ['particles_sdf'] },
    mesh: { type: 'convertvdb', x: 0, y: 350, inputs: ['smooth'] },
    color1: { type: 'color', x: 0, y: 420, parms: { color: [0.3, 0.6, 0.95] }, inputs: ['mesh'] },
  });
