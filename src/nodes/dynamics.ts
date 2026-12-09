// Dynamics: SOP-level solvers (Vellum, RBD, FLIP, Ocean) and their shelf tools. Solver math lives in src/sim/.
import { Geometry } from '../core/geometry.ts';
import { defineSop, P, type CookContext } from '../core/scene.ts';
import { groupMask } from '../core/groups.ts';
import { buildObject } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { registerShelfTool, appendToObject, currentObject } from '../ui/shelf_registry.ts';
import type { App } from '../app.ts';
import { connectedComponents } from './sop_core.ts';
import { TriMesh, triangulate } from '../sim/trimesh.ts';
import { buildConstraints, mergeConstraints, VellumSim, type VellumData } from '../sim/vellum.ts';
import { RbdSim, rot, type PieceDesc } from '../sim/rbd.ts';
import { FlipSim, sourcePoints } from '../sim/flip.ts';
import { polygonize, splat } from '../sim/surface.ts';
import { OceanEval, spectrum } from '../sim/ocean.ts';

/** Popnet-style sim state: reset on parm/scene edits or rewind, then step frame by frame. */
export function simState<S extends { key: string; frame: number }>(ctx: CookContext, p: Record<string, any>, init: () => Omit<S, 'key' | 'frame'>, valid = (_s: S) => true): S {
  const key = JSON.stringify(p) + '|' + ctx.scene.version;
  let s = ctx.node.state as S | undefined;
  if (!s || s.key !== key || ctx.frame < s.frame || !valid(s)) s = ctx.node.state = { ...init(), key, frame: p.startframe } as S;
  return s;
}

/** Input `i` at frame f: reuses the current-frame input when the upstream node isn't animated. */
export function inputAt(ctx: CookContext, i: number, f: number, cur: Geometry): Geometry {
  return f === ctx.frame || !ctx.node.inputConn(i)?.node.timeDep ? cur : (ctx.input(i, f) ?? cur);
}

const pointValues = (g: Geometry, name: string, def: number) => {
  const a = g.points[name];
  return Array.from({ length: g.numPoints }, (_, i) => (a ? +a.data[i * a.size] : def));
};

// ================================================================================ Vellum

const VELLUM_TYPES = ['cloth', 'hair', 'softbody', 'balloon', 'struts'];
const isPressure = (p: Record<string, any>) => p.type === 'softbody' || p.type === 'balloon';

defineSop({
  type: 'vellumconstraints', label: 'Vellum Constraints', category: 'Vellum', icon: 'vellum',
  inputs: 1, minInputs: 1, inputLabels: ['Geometry'],
  parms: [
    P.menu('type', 'Constraint Type', VELLUM_TYPES, { menuLabels: ['Cloth', 'Hair', 'Tetless Softbody', 'Balloon', 'Struts'] }),
    P.float('stretchstiffness', 'Stretch Stiffness', 1e10),
    P.float('bendstiffness', 'Bend Stiffness', 1, { help: 'Stiffness of the cross-joint distance constraints; 0 disables bending' }),
    P.float('mass', 'Mass (per point)', 1),
    P.float('thickness', 'Thickness', 0.02, { help: 'Collision radius, stored as pscale' }),
    P.group({ name: 'pingroup', label: 'Pin Points', help: 'Points (group pattern) pinned to the animated input; empty pins nothing' }),
    P.float('pressure', 'Rest Volume Scale', 1, { hideWhen: (p) => !isPressure(p), help: 'Target volume relative to the rest shape (>1 inflates)' }),
    P.float('pressurestiffness', 'Pressure Stiffness', 1e6, { hideWhen: (p) => !isPressure(p) }),
  ],
  help: 'Adds Vellum constraints for the Vellum Solver. Cloth and hair get stretch (edge) and bend (across-joint distance) constraints; Tetless Softbody and Balloon add a pressure (volume) constraint; Struts add links through the interior along inverted normals. Constraints are stored on the detail attribute "vellum" (point pairs, rest length, stiffness, kind) and chained constraints append. Sets point mass, pscale (thickness) and adds pinned points to the "pin" group.',
  cook([src], p, ctx) {
    const g = src.clone();
    const d = buildConstraints(g, { type: p.type, stretch: p.stretchstiffness, bend: p.bendstiffness, pressure: p.pressure, pressurestiff: p.pressurestiffness });
    g.detail.vellum = mergeConstraints(g.detail.vellum as VellumData | undefined, d);
    g.addAttrib('point', 'mass', 1).data.fill(p.mass);
    g.addAttrib('point', 'pscale', 1).data.fill(p.thickness);
    if (p.pingroup.trim()) {
      const m = groupMask(g, 'point', p.pingroup, ctx.frame, ctx.time), old = g.group('point', 'pin');
      g.setGroup('point', 'pin', m.map((v, i) => v || !!old?.[i]));
    }
    return g;
  },
});

type VellumState = { key: string; frame: number; sim: VellumSim; collUid: number };

defineSop({
  type: 'vellumsolver', label: 'Vellum Solver', category: 'Vellum', icon: 'vellum',
  inputs: 2, minInputs: 1, inputLabels: ['Geometry (with Vellum constraints)', 'Collision Geometry'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.int('substeps', 'Substeps', 10, { folder: 'Solver' }),
    P.int('iterations', 'Constraint Iterations', 10, { folder: 'Solver' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Forces' }),
    P.float('drag', 'Drag', 0.1, { folder: 'Forces' }),
    P.vec3('wind', 'Wind Velocity', [0, 0, 0], { folder: 'Forces' }),
    P.toggle('ground', 'Ground Plane', true, { folder: 'Collisions' }),
    P.float('groundpos', 'Ground Height', 0, { folder: 'Collisions', hideWhen: (p) => !p.ground }),
    P.float('friction', 'Friction', 0.5, { folder: 'Collisions' }),
    P.float('thickness', 'Default Thickness', 0.02, { folder: 'Collisions', help: 'Collision radius for points without pscale' }),
    P.float('stretchstiffness', 'Stretch Stiffness', 1e10, { folder: 'Auto Cloth', help: 'Used when the input has no Vellum constraints' }),
    P.float('bendstiffness', 'Bend Stiffness', 1, { folder: 'Auto Cloth' }),
  ],
  timeDependent: () => true,
  help: 'XPBD cloth / hair / softbody solver (small substeps, Gauss-Seidel constraint iterations). Uses the constraints from Vellum Constraints, or builds cloth constraints from polygon edges when there are none. Points in the "pin" group follow the animated input. The second input is collision geometry (static or animated polygons) kept at each point\'s pscale thickness, with Coulomb friction; an optional ground plane too. Outputs the input geometry with simulated P and v. Resets on any edit or when stepping back in time.',
  cook([src, coll], p, ctx) {
    if (ctx.frame < p.startframe) return src;
    const s = simState<VellumState>(ctx, p, () => {
      const g0 = inputAt(ctx, 0, p.startframe, src);
      const d = (g0.detail.vellum as VellumData | undefined) ?? buildConstraints(g0, { type: 'cloth', stretch: p.stretchstiffness, bend: p.bendstiffness, pressure: 1, pressurestiff: 0 });
      return { sim: new VellumSim(g0, d, pointValues(g0, 'mass', 1), pointValues(g0, 'pscale', p.thickness), g0.group('point', 'pin') ?? []), collUid: -1 };
    }, (s) => s.sim.n === src.numPoints);
    while (s.frame < ctx.frame) {
      s.frame++;
      const g = inputAt(ctx, 0, s.frame, src), c = coll ? inputAt(ctx, 1, s.frame, coll) : new Geometry();
      if (g.numPoints === s.sim.n) s.sim.setPinTargets(g.P);
      if (c.uid !== s.collUid && (c.numPoints || s.sim.collider)) {
        const t = triangulate(c);
        s.collUid = c.uid, (s.sim.collider = t.length ? new TriMesh(c.P, t) : null);
      }
      s.sim.step(1 / ctx.fps, { substeps: p.substeps, iterations: p.iterations, gravity: p.gravity, drag: p.drag, wind: p.wind, ground: p.ground, groundY: p.groundpos, friction: p.friction });
    }
    const out = src.clone();
    delete out.detail.vellum;
    out.points.P.data = Array.from(s.sim.x);
    out.points.v = { size: 3, data: Array.from(s.sim.v) };
    if (out.points.N?.size === 3) out.points.N.data = out.computePointNormals();
    return out;
  },
});

// ================================================================================ RBD

const RBD_DEFAULTS = { density: 1000, bounce: 0.3, friction: 0.5, active: 1 };

defineSop({
  type: 'rbdconfigure', label: 'RBD Configure', category: 'RBD', icon: 'rbd',
  inputs: 1, minInputs: 1, inputLabels: ['Pieces'],
  parms: [P.group(), P.float('density', 'Density', RBD_DEFAULTS.density), P.float('bounce', 'Bounce', RBD_DEFAULTS.bounce), P.float('friction', 'Friction', RBD_DEFAULTS.friction), P.toggle('active', 'Active', true)],
  help: 'Sets per-primitive rigid body properties read by the RBD Bullet Solver: density (mass = density x volume), bounce (restitution), friction, and active (inactive pieces are static colliders). Prims outside the group keep their values (solver defaults when the attribute is new).',
  cook([src], p, ctx) {
    const g = src.clone(), m = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    for (const [k, def] of Object.entries(RBD_DEFAULTS)) {
      const a = g.addAttrib('prim', k, 1, [def], k === 'active' ? 'int' : undefined), v = k === 'active' ? (p.active ? 1 : 0) : p[k];
      m.forEach((on, i) => on && (a.data[i] = v));
    }
    return g;
  },
});

type RbdState = { key: string; frame: number; sim: RbdSim; rest: Geometry; ptBody: Int32Array };

/** Splits prims into rigid pieces by the prim string attribute 'name' (else connectivity). */
function rbdPieces(g: Geometry, p: Record<string, any>): { pieces: PieceDesc[]; ptBody: Int32Array } {
  const name = g.primAttribs.name;
  const labels: (string | number)[] = name?.type === 'string' ? name.data : connectedComponents(g);
  const ids = new Map<string | number, number>(), primsOf: number[][] = [];
  labels.forEach((l, i) => {
    if (!ids.has(l)) ids.set(l, primsOf.push([]) - 1);
    primsOf[ids.get(l)!].push(i);
  });
  const ptBody = new Int32Array(g.numPoints).fill(-1), V = g.points.v;
  const attr = (k: keyof typeof RBD_DEFAULTS, prim: number, pt: number) => {
    const a = g.primAttribs[k] ?? g.points[k], i = g.primAttribs[k] ? prim : pt;
    return a && a.type !== 'string' ? +a.data[i * a.size] : (p[k] ?? RBD_DEFAULTS[k]);
  };
  const pieces = primsOf.map((prims, b) => {
    const local = new Map<number, number>(), P: number[] = [], vsum = [0, 0, 0];
    const faces = prims.map((pr) => g.prims[pr].pts.map((pt) => {
      let li = local.get(pt);
      if (li === undefined) {
        local.set(pt, (li = local.size)), (ptBody[pt] = b), P.push(g.P[pt * 3], g.P[pt * 3 + 1], g.P[pt * 3 + 2]);
        if (V?.size === 3) for (let c = 0; c < 3; c++) vsum[c] += V.data[pt * 3 + c];
      }
      return li;
    }));
    const v = p.v.map((c: number, k: number) => c + vsum[k] / Math.max(1, local.size));
    const first = g.prims[prims[0]].pts[0] ?? 0;
    return { P, faces, density: attr('density', prims[0], first), bounce: attr('bounce', prims[0], first), friction: attr('friction', prims[0], first), active: attr('active', prims[0], first) !== 0, v, w: p.w } as PieceDesc;
  });
  return { pieces, ptBody };
}

defineSop({
  type: 'rbdbulletsolver', label: 'RBD Bullet Solver', category: 'RBD', icon: 'rbd',
  inputs: 1, minInputs: 1, inputLabels: ['Pieces'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.int('substeps', 'Substeps', 10, { folder: 'Solver' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Solver' }),
    P.toggle('ground', 'Ground Plane', true, { folder: 'Collisions' }),
    P.float('groundpos', 'Ground Height', 0, { folder: 'Collisions', hideWhen: (p) => !p.ground }),
    P.float('density', 'Density', RBD_DEFAULTS.density, { folder: 'Properties', help: 'Default when pieces have no density attribute' }),
    P.float('bounce', 'Bounce', RBD_DEFAULTS.bounce, { folder: 'Properties' }),
    P.float('friction', 'Friction', RBD_DEFAULTS.friction, { folder: 'Properties' }),
    P.vec3('v', 'Initial Velocity', [0, 0, 0], { folder: 'Properties' }),
    P.vec3('w', 'Initial Angular Velocity (rad/s)', [0, 0, 0], { folder: 'Properties' }),
    P.float('lindamp', 'Linear Damping', 0, { folder: 'Properties' }),
    P.float('angdamp', 'Angular Damping', 0.1, { folder: 'Properties' }),
    P.toggle('sleep', 'Allow Sleeping', true, { folder: 'Properties' }),
  ],
  timeDependent: () => true,
  help: 'Rigid body solver. Pieces come from the prim string attribute "name" (else connectivity); each is a rigid body with mass = density x volume (closed meshes; bounding box otherwise) and box inertia. Collision shapes are the piece\'s points tested against the other piece\'s face planes (when convex) or a 26-sided hull; contacts, static and dynamic friction and bounce are solved with XPBD substeps. Reads density/bounce/friction/active from RBD Configure, plus point v. Outputs the transformed pieces with point v and w. Bodies at rest fall asleep until hit.',
  cook([src], p, ctx) {
    if (ctx.frame < p.startframe) return src;
    const s = simState<RbdState>(ctx, p, () => {
      const rest = inputAt(ctx, 0, p.startframe, src), { pieces, ptBody } = rbdPieces(rest, p);
      return { sim: new RbdSim(pieces), rest, ptBody };
    });
    while (s.frame < ctx.frame) {
      s.frame++;
      s.sim.step(1 / ctx.fps, { substeps: p.substeps, gravity: p.gravity, ground: p.ground, groundY: p.groundpos, lindamp: p.lindamp, angdamp: p.angdamp, sleep: p.sleep });
    }
    const out = s.rest.clone(), { x, q, v, w, com } = s.sim, n = out.numPoints, Pd = out.P, R = new Float64Array(3);
    const V = new Array<number>(n * 3).fill(0), W = new Array<number>(n * 3).fill(0);
    for (let i = 0; i < n; i++) {
      const b = s.ptBody[i];
      if (b < 0) continue;
      rot(q, b * 4, Pd[i * 3] - com[b * 3], Pd[i * 3 + 1] - com[b * 3 + 1], Pd[i * 3 + 2] - com[b * 3 + 2], R);
      for (let c = 0; c < 3; c++) (Pd[i * 3 + c] = x[b * 3 + c] + R[c]), (W[i * 3 + c] = w[b * 3 + c]);
      V[i * 3] = v[b * 3] + w[b * 3 + 1] * R[2] - w[b * 3 + 2] * R[1];
      V[i * 3 + 1] = v[b * 3 + 1] + w[b * 3 + 2] * R[0] - w[b * 3] * R[2];
      V[i * 3 + 2] = v[b * 3 + 2] + w[b * 3] * R[1] - w[b * 3 + 1] * R[0];
    }
    out.points.v = { size: 3, data: V };
    out.points.w = { size: 3, data: W };
    if (out.points.N?.size === 3) out.points.N.data = out.computePointNormals();
    return out;
  },
});

// ================================================================================ FLIP

type FlipState = { key: string; frame: number; sim: FlipSim; source: number[] };

defineSop({
  type: 'flipsolver', label: 'FLIP Solver', category: 'Particle Fluids', icon: 'flip',
  inputs: 1, minInputs: 1, inputLabels: ['Source (closed geometry, volume or points)'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.float('particlesep', 'Particle Separation', 0.05, { folder: 'Solver' }),
    P.float('gridscale', 'Grid Scale', 2, { folder: 'Solver', help: 'Voxel size = particle separation x grid scale' }),
    P.int('substeps', 'Min Substeps', 1, { folder: 'Solver' }),
    P.int('maxsubsteps', 'Max Substeps', 4, { folder: 'Solver', help: 'Upper limit for CFL substepping' }),
    P.int('iterations', 'Pressure Iterations', 40, { folder: 'Solver' }),
    P.float('flipratio', 'FLIP Ratio', 0.95, { folder: 'Solver', help: '1 = pure FLIP (lively, noisy), 0 = PIC (smooth, damped)' }),
    P.toggle('separate', 'Particle Separation Pass', true, { folder: 'Solver' }),
    P.toggle('compensate', 'Volume Drift Compensation', true, { folder: 'Solver' }),
    P.vec3('t', 'Container Center', [0, 1, 0], { folder: 'Container' }),
    P.vec3('size', 'Container Size', [2, 2, 2], { folder: 'Container' }),
    P.menu('emission', 'Emission', ['once', 'continuous'], { folder: 'Source', menuLabels: ['Once (at start frame)', 'Continuous (refill source)'] }),
    P.vec3('initvel', 'Initial Velocity', [0, 0, 0], { folder: 'Source' }),
    P.int('seed', 'Jitter Seed', 0, { folder: 'Source' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Forces' }),
    P.float('viscosity', 'Viscosity', 0, { folder: 'Forces' }),
  ],
  timeDependent: () => true,
  help: 'FLIP fluid in a box container: particles carry velocity, a MAC grid (voxel = separation x grid scale) makes the flow divergence-free with over-relaxed Gauss-Seidel, and particles take a FLIP/PIC blend of the grid change. A separation pass and density drift compensation keep volume. Source: closed geometry (filled with jittered particles), a volume, or points; emitted once or continuously into empty source cells. Outputs points with v, id and pscale; detail particlesep feeds Particle Fluid Surface.',
  cook([src], p, ctx) {
    const sep = Math.max(1e-3, p.particlesep), lo = p.t.map((c: number, i: number) => c - p.size[i] / 2), hi = p.t.map((c: number, i: number) => c + p.size[i] / 2);
    if (ctx.frame < p.startframe) return new Geometry();
    const s = simState<FlipState>(ctx, p, () => {
      const cells = p.size.reduce((a: number, v: number) => a * Math.ceil(v / (sep * p.gridscale) + 2), 1);
      if (cells > 4e6) throw new Error('Container too large for this separation (over 4M voxels)');
      const sim = new FlipSim(lo, hi, sep, Math.max(1, p.gridscale));
      const source = sourcePoints(inputAt(ctx, 0, p.startframe, src), sep, sim.lo, sim.hi, p.seed);
      if (source.length > 6e6) throw new Error('Source produces over 2M particles; increase Particle Separation');
      sim.emit(source, p.initvel, false);
      return { sim, source };
    });
    const opts = { gravity: p.gravity, flipratio: p.flipratio, viscosity: p.viscosity, iterations: p.iterations, minsubsteps: p.substeps, maxsubsteps: p.maxsubsteps, separate: p.separate, compensate: p.compensate };
    while (s.frame < ctx.frame) {
      s.frame++;
      if (p.emission === 'continuous') s.sim.emit(s.source, p.initvel, true);
      s.sim.step(1 / ctx.fps, opts);
    }
    const g = new Geometry(), n = s.sim.n;
    g.points.P.data = Array.from(s.sim.x.subarray(0, n * 3));
    g.points.v = { size: 3, data: Array.from(s.sim.v.subarray(0, n * 3)) };
    g.points.id = { size: 1, data: Array.from(s.sim.id.subarray(0, n)), type: 'int' };
    g.points.pscale = { size: 1, data: new Array(n).fill(sep / 2) };
    g.detail.particlesep = sep;
    return g;
  },
});

defineSop({
  type: 'particlefluidsurface', label: 'Particle Fluid Surface', category: 'Particle Fluids', icon: 'flip',
  inputs: 1, minInputs: 1, inputLabels: ['Particles'],
  parms: [
    P.float('particlesep', 'Particle Separation', 0, { help: '0 = from the particles (detail particlesep, else 2 x pscale)' }),
    P.float('voxelscale', 'Voxel Scale', 1, { help: 'Voxel size relative to the particle separation' }),
    P.float('influencescale', 'Influence Scale', 2, { help: 'Kernel radius relative to the particle separation' }),
    P.float('iso', 'Surface Threshold', 0.5, { help: 'Fraction of the filled-fluid density where the surface sits' }),
  ],
  help: 'Turns fluid particles into a polygon surface: particles are splatted into a density grid with a smooth kernel normalized so filled fluid reads 1, then the threshold isosurface is extracted with marching tetrahedra (welded, outward-facing triangles with smooth normals).',
  cook([src], p) {
    if (!src.numPoints) return new Geometry();
    const ps = src.points.pscale;
    const sep = p.particlesep > 0 ? p.particlesep : typeof src.detail.particlesep === 'number' ? src.detail.particlesep : ps ? 2 * +ps.data[0] : 0.05;
    const g = polygonize(splat(src.P, sep * Math.max(0.5, p.influencescale), sep * Math.max(0.1, p.voxelscale), sep), p.iso);
    g.points.N = { size: 3, data: g.computePointNormals() };
    return g;
  },
});

// ================================================================================ Ocean

defineSop({
  type: 'oceanspectrum', label: 'Ocean Spectrum', category: 'Ocean', icon: 'ocean', inputs: 0,
  parms: [
    P.int('resolution', 'Resolution Exponent', 7, { help: 'FFT grid is 2^n x 2^n', min: 3, max: 10 }),
    P.float('gridsize', 'Grid Size', 50, { help: 'Size of the repeating ocean tile (m)' }),
    P.menu('spectrum', 'Spectrum', ['phillips', 'jonswap'], { menuLabels: ['Phillips', 'JONSWAP'] }),
    P.float('windspeed', 'Wind Speed', 10, { folder: 'Wind' }),
    P.float('winddir', 'Wind Direction', 0, { folder: 'Wind', help: 'Degrees from +X toward +Z' }),
    P.float('dirbias', 'Directional Bias', 1, { folder: 'Wind', help: 'Exponent on cos(angle to wind); higher = waves aligned with the wind' }),
    P.float('dirmove', 'Directional Movement', 0.5, { folder: 'Wind', help: 'Suppresses waves travelling against the wind' }),
    P.float('fetch', 'Fetch (km)', 100, { folder: 'Wind', hideWhen: (p) => p.spectrum !== 'jonswap' }),
    P.float('amplitude', 'Amplitude Scale', 1, { folder: 'Waves' }),
    P.float('chop', 'Chop', 0.8, { folder: 'Waves' }),
    P.float('depth', 'Depth', 200, { folder: 'Waves' }),
    P.float('cutoff', 'Short Wavelength Cutoff', 0.05, { folder: 'Waves' }),
    P.float('timescale', 'Time Scale', 1, { folder: 'Waves' }),
    P.int('seed', 'Seed', 0, { folder: 'Waves' }),
  ],
  help: 'Builds a statistical ocean wave spectrum (Phillips, or JONSWAP with fetch) for a repeating tile. The random initial amplitudes h0(k) and settings are stored as detail attributes (ocean_h0, ocean_res, ocean_size, ocean_chop, ocean_depth, ocean_timescale) for Ocean Evaluate. Phillips heights are scaled to a fully developed sea for the wind speed.',
  cook(_, p) {
    const res = 1 << Math.min(10, Math.max(3, Math.round(p.resolution)));
    const g = new Geometry();
    Object.assign(g.detail, {
      ocean_h0: spectrum({ res, size: p.gridsize, type: p.spectrum, windspeed: p.windspeed, winddir: p.winddir, dirbias: p.dirbias, dirmove: p.dirmove, amplitude: p.amplitude, depth: p.depth, cutoff: p.cutoff, fetch: p.fetch, seed: p.seed }),
      ocean_res: res, ocean_size: p.gridsize, ocean_chop: p.chop, ocean_depth: p.depth, ocean_timescale: p.timescale,
    });
    return g;
  },
});

defineSop({
  type: 'oceanevaluate', label: 'Ocean Evaluate', category: 'Ocean', icon: 'ocean',
  inputs: 2, minInputs: 2, inputLabels: ['Geometry to deform', 'Ocean Spectrum'],
  parms: [P.float('time', 'Time', '$T'), P.float('scale', 'Displacement Scale', 1), P.toggle('donormal', 'Compute Normals', true), P.toggle('docusp', 'Cusp Attribute', true)],
  help: 'Deforms points by the ocean spectrum at the given time with a Tessendorf FFT: height plus horizontal chop displacement (sampled periodically at each point\'s rest x/z). Adds N from the height slopes and "cusp" = max(0, 1 - Jacobian), which grows where the chop folds the surface (use it for foam).',
  cook([src, spec], p, ctx) {
    const d = spec.detail, h0 = d.ocean_h0 as number[] | undefined, n = d.ocean_res as number, L = d.ocean_size as number;
    if (!h0 || !n) throw new Error('Input 2 has no ocean spectrum (use Ocean Spectrum)');
    const ev: OceanEval = ctx.node.state?.n === n ? ctx.node.state : (ctx.node.state = new OceanEval(n));
    ev.compute(h0, L, d.ocean_depth as number, p.time * (d.ocean_timescale as number));
    const g = src.clone(), P_ = g.P, np = g.numPoints, chop = (d.ocean_chop as number) * p.scale;
    const N = p.donormal ? g.addAttrib('point', 'N', 3).data : null, cusp = p.docusp ? g.addAttrib('point', 'cusp', 1).data : null;
    for (let i = 0; i < np; i++) {
      const x = P_[i * 3], z = P_[i * 3 + 2], f = (k: number) => ev.sample(k, x, z, L);
      P_[i * 3] = x - chop * f(1), P_[i * 3 + 1] += p.scale * f(0), P_[i * 3 + 2] = z - chop * f(2);
      if (N) {
        const sx = p.scale * f(3), sz = p.scale * f(4), l = Math.hypot(sx, 1, sz);
        N[i * 3] = -sx / l, N[i * 3 + 1] = 1 / l, N[i * 3 + 2] = -sz / l;
      }
      if (cusp) cusp[i] = Math.max(0, 1 - ((1 - chop * f(5)) * (1 - chop * f(6)) - (chop * f(7)) ** 2));
    }
    return g;
  },
});

// ================================================================================ shelf tools

registerIcon('ocean', '<path d="M2 14c3-4 5-4 7 0s4 4 6 0 4-4 7 0"/><path d="M2 19c3-3 5-3 7 0s4 3 6 0 4-3 7 0"/><path d="M14 9c1-3 4-4 6-2"/>', '#ff9d6b');

/** Appends SOPs one after another to the current object (re-selecting it at object level). */
export function appendChain(app: App, ...steps: [string, Record<string, any>?][]) {
  const obj = currentObject(app);
  if (!obj) throw new Error('Select a geometry object first');
  for (const [type, parms] of steps) {
    if (app.cwd.context !== 'sop') app.select([obj]);
    appendToObject(app, type, parms ?? {});
  }
}

export function newObject(app: App, name: string, specs: Parameters<typeof buildObject>[2]) {
  const obj = buildObject(app.scene, name, specs, {}, { x: app.scene.obj.list().length * 30, y: app.scene.obj.list().length * 50 });
  if (app.cwd !== app.scene.obj) app.setCwd(app.scene.obj);
  app.select([obj]);
  app.changed();
}

const tool = (shelf: string, label: string, icon: string, requires: string, run: (app: App) => void) => registerShelfTool({ shelf, label, icon, requires: 'sop/' + requires, run });
tool('Vellum', 'Vellum Cloth', 'vellum', 'vellumsolver', (app) => appendChain(app, ['vellumconstraints', { type: 'cloth' }], ['vellumsolver']));
tool('Vellum', 'Vellum Hair', 'vellum', 'vellumsolver', (app) => appendChain(app, ['vellumconstraints', { type: 'hair', bendstiffness: 100 }], ['vellumsolver']));
tool('Vellum', 'Vellum Balloon', 'vellum', 'vellumsolver', (app) => appendChain(app, ['vellumconstraints', { type: 'balloon', pressure: 1.2 }], ['vellumsolver']));
tool('Rigid Bodies', 'RBD Objects', 'rbd', 'rbdbulletsolver', (app) => appendChain(app, ['rbdbulletsolver']));
tool('Rigid Bodies', 'RBD Configure', 'rbd', 'rbdconfigure', (app) => appendChain(app, ['rbdconfigure']));
tool('Particle Fluids', 'FLIP Tank', 'flip', 'flipsolver', (app) => newObject(app, 'fliptank', {
  source: { type: 'box', x: 0, y: 0, parms: { size: [0.8, 1.2, 1.6], t: [-0.55, 0.65, 0] } },
  flipsolver1: { type: 'flipsolver', x: 0, y: 70, parms: { size: [2, 2, 1.6], particlesep: 0.06 }, inputs: ['source'] },
  surface: { type: 'particlefluidsurface', x: 0, y: 140, inputs: ['flipsolver1'] },
}));
tool('Particle Fluids', 'FLIP Fluid from Object', 'flip', 'flipsolver', (app) => appendChain(app, ['flipsolver']));
tool('Particle Fluids', 'Particle Fluid Surface', 'flip', 'particlefluidsurface', (app) => appendChain(app, ['particlefluidsurface']));
tool('Oceans', 'Ocean Waves', 'ocean', 'oceanevaluate', (app) => newObject(app, 'ocean', {
  grid: { type: 'grid', x: 0, y: 0, parms: { size: [50, 50], rows: 120, cols: 120 } },
  spectrum: { type: 'oceanspectrum', x: 180, y: 0 },
  evaluate: { type: 'oceanevaluate', x: 0, y: 70, inputs: ['grid', 'spectrum'] },
}));
tool('Collisions', 'Ground Plane', 'grid', 'grid', (app) => newObject(app, 'groundplane', { grid: { type: 'grid', x: 0, y: 0, parms: { size: [20, 20], rows: 2, cols: 2 } } }));
