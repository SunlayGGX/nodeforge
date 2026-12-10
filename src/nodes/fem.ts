// Node pack: fem. Tetrahedralize, FEM solids (Solid Configure + FEM Solver), muscles and tissue (Muscle Configure,
// Tissue Solve), wires (Wire Object + Wire Solver) and deformers (Point Deform, Lattice, Delta Mush, Path Deform,
// Wire Deform), plus their examples and shelf tools. Math lives in src/fem/*; the tet convention is in src/fem/tet.ts.
import type { Matrix4 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { defineSop, evalRamp, P, type CookContext } from '../core/scene.ts';
import { groupMask } from '../core/groups.ts';
import { buildObject, examples } from '../core/examples.ts';
import { registerIcon } from '../ui/icons.ts';
import { currentObject, registerShelfTool } from '../ui/shelf_registry.ts';
import type { App } from '../app.ts';
import { appendChain, inputAt, newObject, simState } from './dynamics.ts';
import { TriMesh, triangulate } from '../sim/trimesh.ts';
import { isSkeletonGeo, skelOf } from '../kinefx/skeleton.ts';
import { bindMatrices, captureProximity, deform, posedMatrices } from '../kinefx/skin.ts';
import { embed, embedded, surfaceOf, tetPrims, tetrahedralize, tetsOf } from '../fem/tet.ts';
import { SolidSim, type SolidProps } from '../fem/solid.ts';
import { WireSim, type WireCurve } from '../fem/wire.ts';
import { captureNearest, closestParam, curveFrames, deltaMush, frameAtParam, gridDisplacements, latticeDeform, latticeFrames, paramAtLength, pointDeform, type Capture } from '../fem/deform.ts';

const FX = '#ff9d6b', DEF = '#9fe0a0';
registerIcon('tet', '<path d="M12 3L3 18l9 3 9-3z"/><path d="M12 3v18M3 18h18"/>', FX);
registerIcon('fem', '<path d="M4 9l8-5 8 5v7l-8 5-8-5z"/><path d="M4 9l8 5 8-5M12 14v7"/>', FX);
registerIcon('muscle', '<path d="M3 14c3-8 15-8 18 0-3 5-15 5-18 0z"/><path d="M6 12.5c4-2 8-2 12 0M6 15.5c4 2 8 2 12 0"/>', FX);
registerIcon('wire', '<path d="M5 21c1-6-1-11 2-17M11 21c1-5 3-9 1-16M17 21c0-5 4-8 2-15"/>', FX);
registerIcon('lattice', '<path d="M4 5c5 2 11 2 16 0v14c-5-2-11-2-16 0z"/><path d="M4 12c5 2 11 2 16 0M10 5.6v13M15 5.6v13"/>', DEF);
registerIcon('pointdeform', '<circle cx="5" cy="6" r="1.6"/><circle cx="19" cy="6" r="1.6"/><circle cx="5" cy="18" r="1.6"/><circle cx="19" cy="18" r="1.6"/><path d="M7 13c3-5 7 3 10-2"/>', DEF);
registerIcon('deltamush', '<path d="M3 17c4-9 14-9 18 0"/><path d="M6 20c3-5 9-5 12 0" stroke-dasharray="2 2"/>', DEF);
registerIcon('pathdeform', '<path d="M3 19c6 0 4-13 9-13s3 13 9 13"/><path d="M9 4h6v4H9z"/>', DEF);

const DEG = Math.PI / 180;
const pointValues = (g: Geometry, name: string, def: number) => {
  const a = g.points[name];
  return Array.from({ length: g.numPoints }, (_, i) => (a && a.type !== 'string' ? +a.data[i * a.size] : def));
};
/** Recomputes N after a deform when the geometry has N and faces to take it from. */
const refreshN = (g: Geometry) => {
  if (g.points.N?.size === 3 && g.prims.some((p) => p.closed)) g.points.N.data = g.computePointNormals();
  return g;
};
/** Adds the points matching `pattern` (and `extra`) to the point group "pin". */
function addPins(g: Geometry, pattern: string, ctx: CookContext, extra?: ArrayLike<boolean>) {
  if (!pattern.trim() && !extra) return;
  const m = pattern.trim() ? groupMask(g, 'point', pattern, ctx.frame, ctx.time) : [], old = g.group('point', 'pin');
  g.setGroup('point', 'pin', Array.from({ length: g.numPoints }, (_, i) => !!(m[i] || old?.[i] || extra?.[i])));
}
/** Positions (flat xyz) of the first prim with 2+ points, or null. */
function firstCurve(g: Geometry): number[] | null {
  const c = g.prims.find((p) => !p.packed && p.pts.length >= 2);
  return c ? c.pts.flatMap((i) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]]) : null;
}

// ================================================================================ Tetrahedralize

defineSop({
  type: 'tetrahedralize', label: 'Tetrahedralize', category: 'FEM', icon: 'tet',
  inputs: 1, minInputs: 1, inputLabels: ['Closed surface'],
  parms: [
    P.float('spacing', 'Interior Spacing', 0, { help: 'Distance between interior points; 0 = the average surface edge length' }),
    P.toggle('interior', 'Add Interior Points', true, { help: 'Off: tets connect surface points only (fewer, flatter tets)' }),
    P.float('jitter', 'Jitter', 0.3, { min: 0, max: 1, hideWhen: (p) => !p.interior }),
    P.float('maxratio', 'Max Radius-Edge Ratio', 3, { help: 'Quality: boundary tets whose circumradius / shortest edge is above this are peeled off (0.61 = regular tet). Interior tets stay, so the solid has no voids' }),
    P.int('seed', 'Seed', 0),
  ],
  help: 'Fills a closed polygon surface with tetrahedra, like TetConform / TetEmbed: a 3D Delaunay triangulation (Bowyer–Watson) of the surface points plus jittered interior points, keeping the tets whose centroid is inside and peeling badly shaped boundary tets. Output convention (read by FEM Solver, Muscle Configure, Tissue Solve and Point Deform): each tet is an open 4-point prim with the int prim attribute "tet" = 1, its points ordered for positive volume. The input polygons stay as the render surface in prim group "surface" and share the points; point groups "surface" and "interior".',
  cook([src], p) {
    return tetrahedralize(src, { spacing: p.spacing, interior: p.interior, jitter: p.jitter, maxratio: p.maxratio, seed: p.seed });
  },
});

// ================================================================================ FEM solids

const SOLID: SolidProps = { stiffness: 1e5, poisson: 0.4, density: 1000, damping: 0.01 };
const solidParms = (folder?: string) => [
  P.float('stiffness', "Stiffness (Young's Modulus, Pa)", SOLID.stiffness, { folder }),
  P.float('poisson', 'Poisson Ratio', SOLID.poisson, { folder, min: 0, max: 0.499, help: 'How much the solid keeps its volume: 0 = none, 0.5 = incompressible' }),
  P.float('density', 'Density (kg/m³)', SOLID.density, { folder }),
  P.float('damping', 'Damping', SOLID.damping, { folder, help: 'Stiffness-proportional damping (seconds): calms wobble without slowing the motion as a whole' }),
];

defineSop({
  type: 'solidconfigure', label: 'Solid Configure', category: 'FEM', icon: 'fem',
  inputs: 1, minInputs: 1, inputLabels: ['Tet mesh'],
  parms: [
    P.group({ help: 'Prims (tets) to configure; the others keep their values' }),
    ...solidParms(),
    P.group({ name: 'pingroup', label: 'Pin Points', help: 'Points (group pattern) pinned to the animated input or the FEM Solver target; empty pins nothing' }),
  ],
  help: 'Sets the material of tets for the FEM Solver as prim attributes: stiffness (Young\'s modulus), poisson, density and damping. Adds pinned points to the point group "pin".',
  cook([src], p, ctx) {
    const g = src.clone(), tp = tetPrims(g);
    if (!tp.length) throw new Error('Input has no tets: use Tetrahedralize first');
    const m = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    for (const k of Object.keys(SOLID) as (keyof SolidProps)[]) {
      const a = g.addAttrib('prim', k, 1, [SOLID[k]]);
      for (const i of tp) if (m[i]) a.data[i] = p[k];
    }
    addPins(g, p.pingroup, ctx);
    return g;
  },
});

type SolidCore = { sim: SolidSim; T: Int32Array; tp: number[]; orphans: Int32Array; emb: { tet: Int32Array; w: Float64Array }; collUid: number };
type Bones = { cap: Geometry; bind: Matrix4[] } | null;
type SolidState = SolidCore & { key: string; frame: number; bones: Bones };

/** Simulation of a tet geometry: per-tet material from prim attributes (else the parms); points outside every tet are embedded. */
function solidCore(g: Geometry, p: Record<string, any>, pin: ArrayLike<boolean>): SolidCore {
  const tp = tetPrims(g);
  if (!tp.length) throw new Error('Input 1 has no tets: use Tetrahedralize first');
  const T = tetsOf(g, tp), A = g.primAttribs;
  const val = (k: keyof SolidProps, t: number) => (A[k]?.size === 1 && A[k].type !== 'string' ? +A[k].data[tp[t]] : p[k]);
  const sim = new SolidSim(g.P, T, (t) => ({ stiffness: val('stiffness', t), poisson: val('poisson', t), density: val('density', t), damping: val('damping', t) }), pin, new Array(g.numPoints).fill(p.thickness));
  const used = new Uint8Array(g.numPoints);
  for (const i of T) used[i] = 1;
  const orphans = Int32Array.from(Array.from({ length: g.numPoints }, (_, i) => i).filter((i) => !used[i]));
  const emb = embed(g.P, T, Array.from(orphans).flatMap((i) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]]));
  return { sim, T, tp, orphans, emb, collUid: -1 };
}

/** Muscle activation from the frame's input: prim fiber / activation / contraction on the tets. */
function activate(s: SolidCore, g: Geometry) {
  const A = g.primAttribs, F = A.fiber, act = A.activation, con = A.contraction;
  if (F?.size !== 3 || !act || g.prims.length <= s.tp[s.tp.length - 1]) return;
  const n = s.tp.length, f = new Float64Array(n * 3), a = new Float64Array(n), c = new Float64Array(n);
  s.tp.forEach((pi, t) => {
    for (let k = 0; k < 3; k++) f[t * 3 + k] = +F.data[pi * 3 + k];
    (a[t] = +act.data[pi]), (c[t] = con ? +con.data[pi] : 0.3);
  });
  s.sim.activate(f, a, c);
}

function updateCollider(s: SolidCore | WireState, c: Geometry) {
  if (c.uid === s.collUid || (!c.numPoints && !s.sim.collider)) return;
  const t = triangulate(c);
  (s.collUid = c.uid), (s.sim.collider = t.length ? new TriMesh(c.P, t) : null);
}

/** Pins that ride a skeleton: each point rigidly captured to its nearest bone at the start frame. */
function boneCapture(g: Geometry, skel: Geometry | null): Bones {
  if (!skel || !isSkeletonGeo(skel)) return null;
  const cap = captureProximity(g, skel, 1, 0);
  return { cap, bind: bindMatrices(cap) };
}
const bonePositions = (b: NonNullable<Bones>, skel: Geometry) => deform(b.cap, b.bind, posedMatrices(b.cap, skel)).P;

const stepOpts = (p: Record<string, any>) => ({ substeps: p.substeps, iterations: p.iterations, gravity: p.gravity, ground: p.ground, groundY: p.groundpos, friction: p.friction });

function solidOutput(s: SolidCore, g: Geometry): Geometry[] {
  const out = g.clone();
  out.points.P.data = Array.from(s.sim.x);
  embedded(s.sim.x, s.T, s.emb, out.P, (q) => s.orphans[q]);
  out.points.v = { size: 3, data: Array.from(s.sim.v) };
  // muscle fibers follow the deformation (for display and downstream use)
  const fib = out.primAttribs.fiber;
  if (fib?.size === 3 && out.prims.length > s.tp[s.tp.length - 1]) {
    const d = s.sim.deformedDirs(Float64Array.from(s.tp.flatMap((pi) => fib.data.slice(pi * 3, pi * 3 + 3))));
    s.tp.forEach((pi, t) => { for (let k = 0; k < 3; k++) fib.data[pi * 3 + k] = d[t * 3 + k]; });
  }
  refreshN(out);
  return [out, surfaceOf(out)];
}

const SOLVER_PARMS = (ground: boolean) => [
  P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
  P.int('substeps', 'Substeps', 10, { folder: 'Solver', min: 1 }),
  P.int('iterations', 'Constraint Iterations', 2, { folder: 'Solver', min: 1 }),
  P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Solver' }),
  P.toggle('ground', 'Ground Plane', ground, { folder: 'Collisions' }),
  P.float('groundpos', 'Ground Height', 0, { folder: 'Collisions', hideWhen: (p) => !p.ground }),
  P.float('friction', 'Friction', 0.5, { folder: 'Collisions' }),
  P.float('thickness', 'Collision Thickness', 0.005, { folder: 'Collisions' }),
  ...solidParms('Default Material'),
];

defineSop({
  type: 'femsolver', label: 'FEM Solver', category: 'FEM', icon: 'fem',
  inputs: 3, minInputs: 1, inputLabels: ['Solid (tet mesh)', 'Collision geometry', 'Pin target: animated geometry with the same points, or a KineFX skeleton'],
  outputs: 2, outputLabels: ['Solid', 'Surface'],
  parms: SOLVER_PARMS(true),
  timeDependent: () => true,
  help: 'Finite-element solid solver (XPBD, small substeps): each tet keeps its rest shape with a co-rotational constraint ||F − R|| and its volume with det F = 1, weighted by Young\'s modulus and Poisson ratio, so large steps and inverted tets stay stable. Material comes from Solid Configure (else the Default Material parms). Muscles from Muscle Configure contract along their fibers as their activation changes. Points in the "pin" group follow the animated input, or input 3: geometry with the same points, or an animated KineFX skeleton (pinned points ride their nearest bone, captured at the start frame). Collides with a ground plane and input 2 (static or animated polygons). Points outside every tet ride along by barycentric embedding. Output 1 is the whole solid with P and v; output 2 the render surface (the non-tet polygons, or the tet boundary).',
  cook([src, coll = new Geometry(), target = new Geometry()], p, ctx) {
    if (ctx.frame < p.startframe) return [src, surfaceOf(src)];
    const hasTarget = !!ctx.node.inputConn(2);
    const s = simState<SolidState>(ctx, p, () => {
      const g0 = inputAt(ctx, 0, p.startframe, src);
      return { ...solidCore(g0, p, g0.group('point', 'pin') ?? []), bones: boneCapture(g0, hasTarget ? inputAt(ctx, 2, p.startframe, target) : null) };
    }, (s) => s.sim.n === src.numPoints);
    while (s.frame < ctx.frame) {
      s.frame++;
      const g = inputAt(ctx, 0, s.frame, src);
      if (g.numPoints !== s.sim.n) continue;
      activate(s, g);
      let pins: ArrayLike<number> = g.P;
      if (hasTarget) {
        const t = inputAt(ctx, 2, s.frame, target);
        if (s.bones) pins = bonePositions(s.bones, t);
        else if (t.numPoints === s.sim.n) pins = t.P;
        else ctx.warn('The pin target has a different point count: pins follow input 1');
      }
      s.sim.setPinTargets(pins);
      updateCollider(s, inputAt(ctx, 1, s.frame, coll));
      s.sim.step(1 / ctx.fps, stepOpts(p));
    }
    return solidOutput(s, src);
  },
});

// ================================================================================ muscles and tissue

/** Unit principal axis (largest covariance eigenvector) of points, by power iteration. */
function principalAxis(P: ArrayLike<number>, idx: number[]): number[] {
  const c = [0, 0, 0], C = new Float64Array(9);
  for (const i of idx) for (let a = 0; a < 3; a++) c[a] += P[i * 3 + a] / idx.length;
  for (const i of idx) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a * 3 + b] += (P[i * 3 + a] - c[a]) * (P[i * 3 + b] - c[b]);
  let v = [0.577, 0.578, 0.576];
  for (let it = 0; it < 50; it++) {
    const w = [0, 1, 2].map((a) => C[a * 3] * v[0] + C[a * 3 + 1] * v[1] + C[a * 3 + 2] * v[2]), l = Math.hypot(w[0], w[1], w[2]);
    if (l < 1e-12) break;
    v = w.map((x) => x / l);
  }
  return v;
}

defineSop({
  type: 'muscleconfigure', label: 'Muscle Configure', category: 'Muscles', icon: 'muscle',
  inputs: 2, minInputs: 1, inputLabels: ['Muscle tet mesh', 'Fiber curve (optional)'],
  parms: [
    P.float('activation', 'Activation', 1, { min: 0, max: 1, help: 'Animate it (keys or an expression) to flex the muscle' }),
    P.toggle('useramp', 'Activation Ramp over Time', false),
    P.ramp('actramp', 'Activation Ramp', false, { hideWhen: (p) => !p.useramp, help: 'Multiplies Activation from Ramp Start to Ramp End' }),
    P.int('rampstart', 'Ramp Start Frame', 1, { hideWhen: (p) => !p.useramp }),
    P.int('rampend', 'Ramp End Frame', 48, { hideWhen: (p) => !p.useramp }),
    P.float('contraction', 'Max Contraction', 0.35, { min: 0, max: 0.8, help: 'Fiber shortening at full activation; the cross-section widens to keep the volume' }),
    P.float('attach', 'Attach Ends', 0.1, { min: 0, max: 0.5, help: 'Points within this fraction of the muscle length from either end (origin and insertion) join the "pin" and "attach" groups' }),
  ],
  timeDependent: (p) => p.useramp,
  help: 'Turns a tet mesh into a muscle for the FEM Solver: prim attributes "fiber" (unit direction: tangent of the closest point on the fiber curve of input 2, else the principal axis of the mesh), "activation" and "contraction". An active muscle shortens along its fibers and bulges across them with its volume preserved. The end points along the fibers become pins (groups "attach" and "pin"): give the FEM Solver an animated skeleton as its pin target and they ride the bones.',
  cook([src, curve = new Geometry()], p, ctx) {
    const g = src.clone(), tp = tetPrims(g);
    if (!tp.length) throw new Error('Input 1 has no tets: use Tetrahedralize first');
    const T = tetsOf(g, tp), Pp = g.P, pts = [...new Set(T)];
    const cp = firstCurve(curve), cf = cp ? curveFrames(cp, [0, 1, 0]) : null, axis = principalAxis(Pp, pts), F = new Float64Array(12);
    const fib = g.addAttrib('prim', 'fiber', 3).data, act = g.addAttrib('prim', 'activation', 1).data, con = g.addAttrib('prim', 'contraction', 1).data;
    const a = p.activation * (p.useramp ? +evalRamp(p.actramp, (ctx.frame - p.rampstart) / Math.max(1, p.rampend - p.rampstart)) : 1);
    tp.forEach((pi, t) => {
      let d = axis;
      if (cf) {
        const c = [0, 1, 2].map((k) => (Pp[T[t * 4] * 3 + k] + Pp[T[t * 4 + 1] * 3 + k] + Pp[T[t * 4 + 2] * 3 + k] + Pp[T[t * 4 + 3] * 3 + k]) / 4);
        frameAtParam(cf, closestParam(cf, c[0], c[1], c[2])[0], F);
        d = [F[3], F[4], F[5]];
      }
      for (let k = 0; k < 3; k++) fib[pi * 3 + k] = d[k];
      (act[pi] = a), (con[pi] = p.contraction);
    });
    // position along the muscle: curve parameter, else the projection on the axis
    const along = new Float64Array(g.numPoints);
    let lo = Infinity, hi = -Infinity;
    for (const i of pts) {
      const x = Pp[i * 3], y = Pp[i * 3 + 1], z = Pp[i * 3 + 2], u = cf ? closestParam(cf, x, y, z)[0] : x * axis[0] + y * axis[1] + z * axis[2];
      (along[i] = u), (lo = Math.min(lo, u)), (hi = Math.max(hi, u));
    }
    const cut = (hi - lo) * p.attach, ends = new Array<boolean>(g.numPoints).fill(false);
    if (p.attach > 0) for (const i of pts) ends[i] = along[i] <= lo + cut || along[i] >= hi - cut;
    g.setGroup('point', 'attach', ends);
    addPins(g, '', ctx, ends);
    return g;
  },
});

/** Distance from each point to the nearest bone (parent → child segment) of a skeleton. */
function boneDistances(P: ArrayLike<number>, skel: Geometry): Float64Array {
  const sk = skelOf(skel), S = skel.P, out = new Float64Array(P.length / 3).fill(Infinity);
  for (let j = 0; j < sk.n; j++) {
    const pa = sk.parent[j];
    if (pa < 0) continue;
    const ax = S[pa * 3], ay = S[pa * 3 + 1], az = S[pa * 3 + 2], dx = S[j * 3] - ax, dy = S[j * 3 + 1] - ay, dz = S[j * 3 + 2] - az, l2 = dx * dx + dy * dy + dz * dz;
    for (let i = 0; i < out.length; i++) {
      const t = l2 > 0 ? Math.min(1, Math.max(0, ((P[i * 3] - ax) * dx + (P[i * 3 + 1] - ay) * dy + (P[i * 3 + 2] - az) * dz) / l2)) : 0;
      out[i] = Math.min(out[i], Math.hypot(P[i * 3] - ax - dx * t, P[i * 3 + 1] - ay - dy * t, P[i * 3 + 2] - az - dz * t));
    }
  }
  return out;
}

type TissueState = SolidState & { MT: Int32Array; mN: number; onMuscle: Int32Array; mEmb: { tet: Int32Array; w: Float64Array }; onBone: Int32Array };

defineSop({
  type: 'tissuesolve', label: 'Tissue Solve', category: 'Muscles', icon: 'muscle',
  inputs: 3, minInputs: 2, inputLabels: ['Tissue (tet mesh with its skin surface)', 'Muscles (animated tet mesh, e.g. FEM Solver output 1)', 'Skeleton (animated, optional)'],
  outputs: 2, outputLabels: ['Tissue', 'Skin'],
  parms: [
    ...SOLVER_PARMS(false),
    P.float('attachdist', 'Muscle Attach Distance', 0.02, { folder: 'Attach', help: 'Tissue points inside a muscle, or this close to its surface, are carried by it' }),
    P.float('bonedist', 'Bone Attach Distance', 0.05, { folder: 'Attach', help: 'Tissue points this close to a bone ride it rigidly' }),
  ],
  timeDependent: () => true,
  help: 'Soft-tissue layer over muscles, after the layering of muscle and tissue systems: tissue points inside a muscle (or within Muscle Attach Distance of it) are carried by the animated muscles through barycentric embedding; points near the bones of the skeleton ride them; the rest is solved as an FEM solid, so the skin bulges and jiggles over flexing muscles. Muscle and skeleton rest shapes are read at the start frame. Output 2 is the skin (the tissue\'s render surface).',
  cook([src, mus, skel = new Geometry()], p, ctx) {
    if (ctx.frame < p.startframe) return [src, surfaceOf(src)];
    const hasSkel = !!ctx.node.inputConn(2);
    const s = simState<TissueState>(ctx, p, () => {
      const g0 = inputAt(ctx, 0, p.startframe, src), m0 = inputAt(ctx, 1, p.startframe, mus), MT = tetsOf(m0), n = g0.numPoints;
      if (!MT.length) throw new Error('Input 2 has no muscle tets (use Tetrahedralize and the FEM Solver)');
      const all = embed(m0.P, MT, g0.P), surf = surfaceOf(m0), tris = triangulate(surf), mesh = tris.length ? new TriMesh(surf.P, tris) : null;
      const onMuscle: number[] = [], onBone: number[] = [], pin = Array.from(g0.group('point', 'pin') ?? new Array<boolean>(n).fill(false));
      for (let i = 0; i < n; i++) {
        const inside = Math.min(all.w[i * 4], all.w[i * 4 + 1], all.w[i * 4 + 2], all.w[i * 4 + 3]) >= -1e-6;
        if (!pin[i] && (inside || (mesh && mesh.closest(g0.P[i * 3], g0.P[i * 3 + 1], g0.P[i * 3 + 2], p.attachdist) >= 0))) onMuscle.push(i), (pin[i] = true);
      }
      const k0 = hasSkel ? inputAt(ctx, 2, p.startframe, skel) : null, bones = boneCapture(g0, k0);
      if (bones && k0) boneDistances(g0.P, k0).forEach((d, i) => !pin[i] && d < p.bonedist && (onBone.push(i), (pin[i] = true)));
      const mEmb = { tet: Int32Array.from(onMuscle, (i) => all.tet[i]), w: Float64Array.from(onMuscle.flatMap((i) => Array.from(all.w.subarray(i * 4, i * 4 + 4)))) };
      return { ...solidCore(g0, p, pin), bones, MT, mN: m0.numPoints, onMuscle: Int32Array.from(onMuscle), mEmb, onBone: Int32Array.from(onBone) };
    }, (s) => s.sim.n === src.numPoints);
    while (s.frame < ctx.frame) {
      s.frame++;
      const g = inputAt(ctx, 0, s.frame, src), m = inputAt(ctx, 1, s.frame, mus);
      if (g.numPoints !== s.sim.n) continue;
      const pins = g.P.slice();
      if (m.numPoints === s.mN) embedded(m.P, s.MT, s.mEmb, pins, (q) => s.onMuscle[q]);
      else ctx.warn('The muscles changed point count since the start frame');
      if (s.bones) {
        const B = bonePositions(s.bones, inputAt(ctx, 2, s.frame, skel));
        for (const i of s.onBone) for (let c = 0; c < 3; c++) pins[i * 3 + c] = B[i * 3 + c];
      }
      s.sim.setPinTargets(pins);
      s.sim.step(1 / ctx.fps, stepOpts(p));
    }
    return solidOutput(s, src);
  },
});

// ================================================================================ wires

/** Open polylines of a geometry (prim indices). */
const curvePrims = (g: Geometry) => g.prims.flatMap((p, i) => (!p.closed && !p.packed && p.pts.length >= 2 ? [i] : []));

/** Point masses from a linear density: each point gets half of its adjacent segment lengths. */
function wireMass(g: Geometry, density: number): number[] {
  const m = new Array<number>(g.numPoints).fill(0), Q = g.P;
  for (const pi of curvePrims(g)) {
    const pts = g.prims[pi].pts;
    for (let k = 0; k + 1 < pts.length; k++) {
      const a = pts[k] * 3, b = pts[k + 1] * 3, l = Math.hypot(Q[a] - Q[b], Q[a + 1] - Q[b + 1], Q[a + 2] - Q[b + 2]);
      (m[pts[k]] += (density * l) / 2), (m[pts[k + 1]] += (density * l) / 2);
    }
  }
  return m;
}

const WIRE = { stretch: 1, bend: 0.02, twist: 0.02 };

defineSop({
  type: 'wireobject', label: 'Wire Object', category: 'Wires', icon: 'wire',
  inputs: 1, minInputs: 1, inputLabels: ['Curves (polylines)'],
  parms: [
    P.float('thickness', 'Thickness', 0.01, { help: 'Collision radius, stored as pscale' }),
    P.float('density', 'Linear Density (kg/m)', 0.05),
    P.float('stretch', 'Stretch Stiffness', WIRE.stretch, { min: 0, max: 1, help: 'Fraction of the stretch error removed per iteration: 1 = inextensible' }),
    P.float('bend', 'Bend Stiffness', WIRE.bend, { help: 'Bending stiffness EI (N·m²), independent of the point count' }),
    P.float('twist', 'Twist Stiffness', WIRE.twist, { help: 'Torsional stiffness GJ (N·m²) about the wire' }),
    P.toggle('pinroots', 'Pin Roots', true, { help: 'The first point of each curve joins the "pin" group' }),
    P.group({ name: 'pingroup', label: 'Pin Points', help: 'More points (group pattern) to pin to the animated input' }),
  ],
  help: 'Configures polylines as elastic wires (cables, hair, grass) for the Wire Solver: point mass from the linear density, pscale thickness, prim attributes wire_stretch / wire_bend / wire_twist, and the point group "pin" (roots and the Pin Points pattern).',
  cook([src], p, ctx) {
    const g = src.clone(), curves = curvePrims(g);
    if (!curves.length) throw new Error('Input needs polylines (open curves)');
    g.addAttrib('point', 'mass', 1).data = wireMass(g, p.density);
    g.addAttrib('point', 'pscale', 1).data.fill(p.thickness);
    for (const k of ['stretch', 'bend', 'twist']) g.addAttrib('prim', 'wire_' + k, 1).data.fill(p[k]);
    const roots = new Array<boolean>(g.numPoints).fill(false);
    if (p.pinroots) for (const pi of curves) roots[g.prims[pi].pts[0]] = true;
    addPins(g, p.pingroup, ctx, roots);
    return g;
  },
});

type WireState = { key: string; frame: number; sim: WireSim; collUid: number };

defineSop({
  type: 'wiresolver', label: 'Wire Solver', category: 'Wires', icon: 'wire',
  inputs: 2, minInputs: 1, inputLabels: ['Wires (polylines, from Wire Object)', 'Collision geometry'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.int('substeps', 'Substeps', 10, { folder: 'Solver', min: 1 }),
    P.int('iterations', 'Constraint Iterations', 4, { folder: 'Solver', min: 1 }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Solver' }),
    P.toggle('clamproots', 'Clamp Root Orientation', true, { folder: 'Solver', help: 'Pinned roots also hold the direction of their first segment (grass stands up); off: they act as hinges (hanging cables)' }),
    P.float('angdamp', 'Angular Damping', 2, { folder: 'Solver' }),
    P.float('drag', 'Air Drag', 1.5, { folder: 'Forces', help: 'How fast wire velocity follows the wind (1/s)' }),
    P.vec3('wind', 'Wind Velocity', [0, 0, 0], { folder: 'Forces' }),
    P.float('noiseamp', 'Wind Noise Amplitude', 0, { folder: 'Forces', help: 'Turbulent gusts (velocity) added to the wind' }),
    P.float('noisefreq', 'Wind Noise Frequency', 1, { folder: 'Forces' }),
    P.float('noisespeed', 'Wind Noise Speed', 1, { folder: 'Forces' }),
    P.toggle('ground', 'Ground Plane', true, { folder: 'Collisions' }),
    P.float('groundpos', 'Ground Height', 0, { folder: 'Collisions', hideWhen: (p) => !p.ground }),
    P.float('friction', 'Friction', 0.3, { folder: 'Collisions' }),
    P.float('thickness', 'Thickness', 0.01, { folder: 'Defaults', help: 'Used for points without pscale' }),
    P.float('density', 'Linear Density (kg/m)', 0.05, { folder: 'Defaults', help: 'Used when points have no mass' }),
    P.float('stretch', 'Stretch Stiffness', WIRE.stretch, { folder: 'Defaults' }),
    P.float('bend', 'Bend Stiffness', WIRE.bend, { folder: 'Defaults' }),
    P.float('twist', 'Twist Stiffness', WIRE.twist, { folder: 'Defaults' }),
    P.toggle('pinroots', 'Pin Roots without a pin Group', true, { folder: 'Defaults' }),
  ],
  timeDependent: () => true,
  help: 'Elastic rod solver for wires, cables and grass (Cosserat rods with XPBD): each segment carries an orientation, a stretch-shear constraint ties it to the segment and a bend-twist constraint keeps the rest curvature and twist between neighbors. Pinned points (group "pin") follow the animated input, and clamped roots keep their direction. Forces: gravity, air drag toward the wind velocity plus noise gusts. Collides with a ground plane and input 2. Outputs the curves with P, v and orient (segment frame, +Z along the wire).',
  cook([src, coll = new Geometry()], p, ctx) {
    if (ctx.frame < p.startframe) return src;
    const s = simState<WireState>(ctx, p, () => {
      const g0 = inputAt(ctx, 0, p.startframe, src), A = g0.primAttribs;
      const pa = (k: string, pi: number, def: number) => (A[k]?.size === 1 && A[k].type !== 'string' ? +A[k].data[pi] : def);
      const curves: WireCurve[] = curvePrims(g0).map((pi) => ({ pts: g0.prims[pi].pts, stretch: pa('wire_stretch', pi, p.stretch), bend: pa('wire_bend', pi, p.bend), twist: pa('wire_twist', pi, p.twist) }));
      if (!curves.length) throw new Error('Input needs polylines (open curves)');
      let pin = g0.group('point', 'pin');
      if (!pin) {
        pin = new Array<boolean>(g0.numPoints).fill(false);
        if (p.pinroots) for (const c of curves) pin[c.pts[0]] = true;
      }
      const mass = g0.points.mass ? pointValues(g0, 'mass', 0) : wireMass(g0, p.density);
      return { sim: new WireSim(g0.P, curves, mass, pointValues(g0, 'pscale', p.thickness), pin, p.clamproots), collUid: -1 };
    }, (s) => s.sim.n === src.numPoints);
    while (s.frame < ctx.frame) {
      s.frame++;
      const g = inputAt(ctx, 0, s.frame, src);
      if (g.numPoints === s.sim.n) s.sim.setPinTargets(g.P);
      updateCollider(s, inputAt(ctx, 1, s.frame, coll));
      s.sim.step(1 / ctx.fps, {
        substeps: p.substeps, iterations: p.iterations, gravity: p.gravity, drag: p.drag, wind: p.wind, noiseAmp: p.noiseamp, noiseFreq: p.noisefreq, noiseSpeed: p.noisespeed,
        time: s.frame / ctx.fps, ground: p.ground, groundY: p.groundpos, friction: p.friction, angDamp: p.angdamp,
      });
    }
    const out = src.clone(), { sim } = s, orient = new Array<number>(out.numPoints * 4).fill(0);
    for (let i = 0; i < out.numPoints; i++) orient[i * 4 + 3] = 1;
    // each point takes its outgoing segment's frame (the last point of a curve its incoming one)
    for (const ends of [sim.sb, sim.sa]) for (let k = 0; k < ends.length; k++) for (let c = 0; c < 4; c++) orient[ends[k] * 4 + c] = sim.q[k * 4 + c];
    out.points.P.data = Array.from(sim.x);
    out.points.v = { size: 3, data: Array.from(sim.v) };
    out.points.orient = { size: 4, data: orient };
    return out;
  },
});

// ================================================================================ deformers

type PdState = { key: string; cap: Capture | null; emb: { tet: Int32Array; w: Float64Array } | null; T: Int32Array };

defineSop({
  type: 'pointdeform', label: 'Point Deform', category: 'Deform', icon: 'pointdeform',
  inputs: 3, minInputs: 2, inputLabels: ['Geometry to deform (rest)', 'Rest point lattice', 'Deformed point lattice'],
  parms: [
    P.group(),
    P.int('maxpts', 'Max Points', 8, { min: 1, help: 'Lattice points each point is captured to' }),
    P.float('radius', 'Radius', 0, { help: 'Capture radius; 0 = always the nearest Max Points' }),
    P.toggle('rotate', 'Deform with Local Frames', true, { help: 'Lattice points also rotate the offsets (best-fit rotation of their neighborhood); off: translation only' }),
    P.toggle('usetets', 'Use Tets', true, { help: 'When the rest lattice has tets (Tetrahedralize), points are embedded in them with barycentric weights instead' }),
  ],
  help: 'Deforms geometry by an animated point lattice: each point is captured to its nearest rest-lattice points (smooth weights) and follows them, rotated with their local frames. With a tet lattice (e.g. FEM Solver input and output) points are embedded in the tets with barycentric weights, the tet-embed way of carrying a render surface on a simulated tet mesh. An unchanged lattice leaves the geometry unchanged. The capture is cached until the geometry or the rest lattice change.',
  cook([src, rest = new Geometry(), def = new Geometry()], p, ctx) {
    if (!ctx.node.inputConn(2)) {
      ctx.warn('No deformed lattice (input 3): the geometry is unchanged');
      return src;
    }
    if (def.numPoints !== rest.numPoints) throw new Error(`The rest and deformed lattices differ in point count (${rest.numPoints} / ${def.numPoints})`);
    const T = p.usetets ? tetsOf(rest) : new Int32Array(0), key = `${src.uid}|${rest.uid}|${p.maxpts}|${p.radius}|${T.length}`;
    let st = ctx.node.state as PdState | undefined;
    if (st?.key !== key) st = ctx.node.state = { key, T, cap: T.length ? null : captureNearest(src.P, rest.P, Math.max(1, p.maxpts), p.radius), emb: T.length ? embed(rest.P, T, src.P) : null };
    const out = src.clone(), mask = groupMask(out, 'point', p.group, ctx.frame, ctx.time);
    if (st.emb) {
      const Q = out.P.slice();
      embedded(def.P, st.T, st.emb, Q);
      for (let i = 0; i < out.numPoints; i++) if (mask[i]) for (let c = 0; c < 3; c++) out.P[i * 3 + c] = Q[i * 3 + c];
    } else pointDeform(out.P, st.cap!, rest.P, def.P, p.rotate ? latticeFrames(rest.P, def.P, Math.max(3, p.maxpts)) : null, mask);
    return refreshN(out);
  },
});

defineSop({
  type: 'lattice', label: 'Lattice', category: 'Deform', icon: 'lattice',
  inputs: 3, minInputs: 1, inputLabels: ['Geometry to deform', 'Rest lattice (optional)', 'Deformed lattice'],
  parms: [
    P.group(),
    P.vec3('divs', 'Axis Divisions', [3, 3, 3], { help: 'Lattice points along each axis (match the Box used as the cage)' }),
    P.menu('interp', 'Interpolation', ['bezier', 'linear'], { menuLabels: ['Bezier (smooth, global)', 'Trilinear (local)'] }),
    P.float('padding', 'Padding', 0.05, { help: 'Margin around the geometry for the generated rest lattice' }),
  ],
  help: 'Free-form deformation by a box lattice: the control grid (Axis Divisions points per axis) spans the rest lattice, and the geometry moves with the displacements of the deformed lattice, blended with Bernstein polynomials (smooth) or trilinearly. The rest lattice is input 2, e.g. a Box SOP with the same Axis Divisions (its points sit on the grid; interior grid points follow their neighbors), or, without input 2, a full grid around the geometry (x fastest). The deformed lattice (input 3) is the rest lattice with moved points.',
  cook([src, rest = new Geometry(), def = new Geometry()], p, ctx) {
    const divs = p.divs.map((v: number) => Math.max(1, Math.round(v)));
    let restL = rest;
    if (!ctx.node.inputConn(1)) {
      const b = src.bbox(), lo = b.min.toArray(), hi = b.max.toArray(), pad = Math.max(...hi.map((v, a) => v - lo[a])) * p.padding;
      restL = new Geometry();
      for (let k = 0; k < divs[2]; k++)
        for (let j = 0; j < divs[1]; j++)
          for (let i = 0; i < divs[0]; i++) restL.addPoint(...([i, j, k].map((c, a) => lo[a] - pad + ((hi[a] - lo[a] + 2 * pad) * c) / Math.max(1, divs[a] - 1)) as [number, number, number]));
    }
    if (!ctx.node.inputConn(2)) {
      ctx.warn('No deformed lattice (input 3): the geometry is unchanged');
      return src;
    }
    if (def.numPoints !== restL.numPoints) throw new Error(`The deformed lattice needs the rest lattice's ${restL.numPoints} points (it has ${def.numPoints})`);
    const b = restL.bbox(), lo = b.min.toArray(), hi = b.max.toArray();
    const { disp, matched } = gridDisplacements(restL.P, def.P, lo, hi, divs);
    if (!matched) throw new Error('No rest lattice point sits on the Axis Divisions grid: match the divisions of the cage');
    const out = src.clone();
    latticeDeform(out.P, lo, hi, divs, disp, p.interp === 'bezier', groupMask(out, 'point', p.group, ctx.frame, ctx.time));
    return refreshN(out);
  },
});

defineSop({
  type: 'deltamush', label: 'Delta Mush', category: 'Deform', icon: 'deltamush',
  inputs: 2, minInputs: 1, inputLabels: ['Deformed geometry (e.g. Bone Deform)', 'Rest geometry (optional)'],
  parms: [
    P.group(),
    P.int('iterations', 'Smoothing Iterations', 10, { min: 0 }),
    P.float('step', 'Step Size', 0.5, { min: 0, max: 1 }),
    P.int('restframe', 'Rest Frame', 1, { help: 'Without input 2, input 1 at this frame is the rest shape' }),
  ],
  help: 'Delta Mush: smooths the rest and the deformed mesh the same way, stores each rest point\'s offset from its smoothed position in a local frame (smoothed normal and first edge) and re-applies it on the smoothed deformed mesh. Removes skinning artifacts (collapsing joints, candy-wrapping) while keeping surface detail. Identity on the rest shape.',
  cook([src, rest = new Geometry()], p, ctx) {
    const r = ctx.node.inputConn(1) ? rest : inputAt(ctx, 0, p.restframe, src);
    if (r.numPoints !== src.numPoints) throw new Error(`Rest and deformed geometry differ in point count (${r.numPoints} / ${src.numPoints})`);
    const out = src.clone(), P2 = deltaMush(r, src.P, Math.max(0, p.iterations), p.step), mask = groupMask(out, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < out.numPoints; i++) if (mask[i]) for (let c = 0; c < 3; c++) out.P[i * 3 + c] = P2[i * 3 + c];
    return refreshN(out);
  },
});

const AXES = ['x', 'y', 'z'];
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

defineSop({
  type: 'pathdeform', label: 'Path Deform', category: 'Deform', icon: 'pathdeform',
  inputs: 2, minInputs: 2, inputLabels: ['Geometry (modeled along an axis)', 'Curve'],
  parms: [
    P.group(),
    P.menu('axis', 'Deform Axis', AXES, { default: 'z', menuLabels: ['X', 'Y', 'Z'], help: 'The geometry runs along this axis from the start of its bounding box' }),
    P.vec3('up', 'Up Vector', [0, 1, 0], { help: 'Up of the curve frames: where the geometry\'s Y (Z for the Y axis) goes' }),
    P.toggle('fit', 'Stretch to Fit', false, { help: 'Scale the geometry to the curve length' }),
    P.float('stretch', 'Stretch', 1, { hideWhen: (p) => p.fit }),
    P.float('offset', 'Offset', 0, { help: 'Start position as a fraction of the curve length (animate it to slide along)' }),
    P.float('roll', 'Roll', 0, { help: 'Degrees about the curve' }),
    P.float('twist', 'Twist', 0, { help: 'Extra degrees of roll over the curve length' }),
  ],
  help: 'Bends geometry along a curve: distance along the deform axis becomes arc length on the curve (with stretch and offset), and the cross-section is placed in the curve\'s rotation-minimizing frame, with roll and twist. Past the ends the curve continues straight.',
  cook([src, curve = new Geometry()], p, ctx) {
    const cp = firstCurve(curve);
    if (!cp) throw new Error('Input 2 needs a curve');
    const cf = curveFrames(cp, p.up), L = cf.length || 1, a = AXES.indexOf(p.axis), e = [0, 1, 2].map((k) => [0, 1, 2].map((c) => +(c === k)));
    const eu = e[a === 1 ? 2 : 1], es = cross(eu, e[a]), b = src.bbox(), lo = b.min.getComponent(a), len = b.max.getComponent(a) - lo || 1;
    const out = src.clone(), Q = out.P, F = new Float64Array(12), mask = groupMask(out, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < out.numPoints; i++) {
      if (!mask[i]) continue;
      const x = [Q[i * 3], Q[i * 3 + 1], Q[i * 3 + 2]], s = p.offset * L + (x[a] - lo) * (p.fit ? L / len : p.stretch);
      const pu = x[0] * eu[0] + x[1] * eu[1] + x[2] * eu[2], ps = x[0] * es[0] + x[1] * es[1] + x[2] * es[2];
      frameAtParam(cf, paramAtLength(cf, s), F);
      const ang = (p.roll + (p.twist * s) / L) * DEG, c = Math.cos(ang), sn = Math.sin(ang);
      // cross-section rotated about the tangent: U' = c U − s S, S' = c S + s U
      for (let k = 0; k < 3; k++) Q[i * 3 + k] = F[k] + pu * (c * F[6 + k] - sn * F[9 + k]) + ps * (c * F[9 + k] + sn * F[6 + k]);
    }
    return refreshN(out);
  },
});

/** v rotated by the shortest rotation taking unit a to unit b. */
function rotateFromTo(a: number[], b: number[], v: number[]): number[] {
  const c = cross(a, b), d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (d < -0.9999) return v.map((x) => -x);
  const cv = cross(c, v), ccv = cross(c, cv);
  return v.map((x, k) => x + cv[k] + ccv[k] / (1 + d));
}

defineSop({
  type: 'wiredeform', label: 'Wire Deform', category: 'Deform', icon: 'pathdeform',
  inputs: 3, minInputs: 2, inputLabels: ['Geometry', 'Rest curve', 'Deformed curve'],
  parms: [
    P.group(),
    P.float('radius', 'Radius', 0, { help: 'Points farther than this from the rest curve stay put (smooth falloff); 0 = every point follows' }),
    P.vec3('up', 'Up Vector', [0, 1, 0], { help: 'Up of the rest curve frames' }),
  ],
  help: 'Deforms geometry with a curve: each point is captured to the closest point of the rest curve (parameter and offset in its local frame) and moved with the same point of the deformed curve (same point count), so bending, stretching and twisting the curve carries the geometry. The deformed frames start from the rest frame turned onto the deformed tangent.',
  cook([src, restc, defc = new Geometry()], p, ctx) {
    const rp = firstCurve(restc), dp = firstCurve(defc);
    if (!rp) throw new Error('Input 2 needs a curve');
    if (!dp) {
      ctx.warn('No deformed curve (input 3): the geometry is unchanged');
      return src;
    }
    if (rp.length !== dp.length) throw new Error('The rest and deformed curves differ in point count');
    // shortcut: brute-force closest point over all segments per point; add a segment grid for long curves and dense meshes
    const cr = curveFrames(rp, p.up), td = curveFrames(dp, [0, 1, 0]).T;
    const cd = curveFrames(dp, rotateFromTo(Array.from(cr.T.subarray(0, 3)), Array.from(td.subarray(0, 3)), Array.from(cr.U.subarray(0, 3))));
    const out = src.clone(), Q = out.P, R = new Float64Array(12), D = new Float64Array(12), mask = groupMask(out, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < out.numPoints; i++) {
      if (!mask[i]) continue;
      const [u, d] = closestParam(cr, Q[i * 3], Q[i * 3 + 1], Q[i * 3 + 2]), w = p.radius > 0 ? Math.max(0, 1 - d / p.radius) ** 2 : 1;
      if (!w) continue;
      frameAtParam(cr, u, R), frameAtParam(cd, u, D);
      const ex = Q[i * 3] - R[0], ey = Q[i * 3 + 1] - R[1], ez = Q[i * 3 + 2] - R[2];
      const l = [3, 6, 9].map((o) => ex * R[o] + ey * R[o + 1] + ez * R[o + 2]);
      for (let k = 0; k < 3; k++) Q[i * 3 + k] += w * (D[k] + l[0] * D[3 + k] + l[1] * D[6 + k] + l[2] * D[9 + k] - Q[i * 3 + k]);
    }
    return refreshN(out);
  },
});

// ================================================================================ examples

examples['FEM jelly'] = (s) =>
  buildObject(s, 'fem_jelly', {
    cube: { type: 'box', x: 0, y: 0, parms: { size: [0.8, 0.8, 0.8], divs: [5, 5, 5] } },
    tilt: { type: 'xform', x: 0, y: 70, parms: { t: [0, 1.5, 0], r: [25, 35, 15] }, inputs: ['cube'] },
    tetrahedralize1: { type: 'tetrahedralize', x: 0, y: 140, inputs: ['tilt'] },
    jelly: { type: 'solidconfigure', x: 0, y: 210, parms: { stiffness: 4e4, poisson: 0.45, damping: 0.02 }, inputs: ['tetrahedralize1'] },
    femsolver1: { type: 'femsolver', x: 0, y: 280, inputs: ['jelly'] },
    color1: { type: 'color', x: 0, y: 350, parms: { color: [0.95, 0.3, 0.42] }, inputs: ['femsolver1:1'] },
    ground: { type: 'grid', x: 220, y: 280, parms: { size: [5, 5], rows: 2, cols: 2 } },
    ground_color: { type: 'color', x: 220, y: 350, parms: { color: [0.5, 0.5, 0.53] }, inputs: ['ground'] },
    merge1: { type: 'merge', x: 100, y: 420, inputs: ['color1', 'ground_color'] },
  });

examples['Muscle flex'] = (s) =>
  buildObject(s, 'muscle_flex', {
    arm: { type: 'skeleton', x: 300, y: 0, parms: { kind: 'chain', segments: 2, length: 1.6, dir: [1, 0, 0], t: [-0.8, 1.2, 0] } },
    flex: { type: 'rigpose', x: 300, y: 70, parms: { joints: 1, joint1: 'joint1', r1: [0, 0, '45 - 45 * cos($F * 0.12)'] }, inputs: ['arm'] },
    belly: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.42, 0.13, 0.14], rows: 10, cols: 16 } },
    // the insertion end dips to the forearm just past the elbow
    bicep: { type: 'xform', x: 0, y: 70, parms: { t: [-0.3, 1.32, 0], r: [0, 0, -9] }, inputs: ['belly'] },
    tetrahedralize1: { type: 'tetrahedralize', x: 0, y: 140, inputs: ['bicep'] },
    muscle: { type: 'muscleconfigure', x: 0, y: 210, parms: { activation: '0.5 - 0.5 * cos($F * 0.12)', contraction: 0.35, attach: 0.08 }, inputs: ['tetrahedralize1'] },
    femsolver1: { type: 'femsolver', x: 0, y: 280, parms: { gravity: [0, -2, 0], ground: false, stiffness: 6e4, poisson: 0.45, density: 1060, damping: 0.03 }, inputs: ['muscle', '', 'flex'] },
    // a smooth skin inside the coarse tets, carried by barycentric point deform
    skin_surface: { type: 'subdivide', x: -200, y: 140, parms: { iterations: 2 }, inputs: ['bicep'] },
    skin: { type: 'pointdeform', x: -100, y: 350, inputs: ['skin_surface', 'tetrahedralize1', 'femsolver1'] },
    skin_color: { type: 'color', x: -100, y: 420, parms: { color: [0.85, 0.32, 0.3] }, inputs: ['skin'] },
    bones: { type: 'polywire', x: 300, y: 140, parms: { radius: 0.045, div: 8 }, inputs: ['flex'] },
    bone_color: { type: 'color', x: 300, y: 210, parms: { color: [0.9, 0.88, 0.8] }, inputs: ['bones'] },
    merge1: { type: 'merge', x: 100, y: 490, inputs: ['skin_color', 'bone_color'] },
  });

examples['Wires in wind'] = (s) =>
  buildObject(s, 'wires_wind', {
    field: { type: 'grid', x: 0, y: 0, parms: { size: [2.4, 2.4], rows: 14, cols: 14 } },
    blade: { type: 'line', x: 200, y: 0, parms: { dir: [0, 1, 0], dist: 0.6, points: 8 } },
    copytopoints1: { type: 'copytopoints', x: 100, y: 70, parms: { usenormal: false }, inputs: ['blade', 'field'] },
    wireobject1: { type: 'wireobject', x: 100, y: 140, parms: { thickness: 0.01 }, inputs: ['copytopoints1'] },
    wiresolver1: { type: 'wiresolver', x: 100, y: 210, parms: { wind: [1.5, 0, 0.4], noiseamp: 2.5, noisefreq: 1.2 }, inputs: ['wireobject1'] },
    blades: { type: 'polywire', x: 100, y: 280, parms: { radius: 0.008, div: 4 }, inputs: ['wiresolver1'] },
    green: { type: 'color', x: 100, y: 350, parms: { color: [0.35, 0.68, 0.22] }, inputs: ['blades'] },
    ground: { type: 'grid', x: 300, y: 280, parms: { size: [3, 3], rows: 2, cols: 2 } },
    ground_color: { type: 'color', x: 300, y: 350, parms: { color: [0.36, 0.28, 0.2] }, inputs: ['ground'] },
    merge1: { type: 'merge', x: 200, y: 420, inputs: ['green', 'ground_color'] },
  });

examples['Point deform and lattice'] = (s) =>
  buildObject(s, 'deformers', {
    donut: { type: 'torus', x: 0, y: 0, parms: { rad: [0.5, 0.18], t: [-1.1, 0.8, 0], rows: 24, cols: 48 } },
    cage1: { type: 'box', x: 200, y: 0, parms: { size: [1.5, 0.6, 1.5], t: [-1.1, 0.8, 0], divs: [5, 2, 5] } },
    wave: { type: 'attribwrangle', x: 200, y: 70, inputs: ['cage1'], parms: { snippet: '// ripple the lattice\n@P.y += 0.22 * sin(@P.x * 4 + @Frame * 0.2) * cos(@P.z * 3);' } },
    pointdeform1: { type: 'pointdeform', x: 0, y: 140, inputs: ['donut', 'cage1', 'wave'] },
    donut_color: { type: 'color', x: 0, y: 210, parms: { color: [0.95, 0.6, 0.25] }, inputs: ['pointdeform1'] },
    column: { type: 'tube', x: 400, y: 0, parms: { rad1: 0.3, rad2: 0.3, height: 1.6, t: [1.1, 0.8, 0], rows: 17, cols: 24 } },
    cage2: { type: 'box', x: 600, y: 0, parms: { size: [0.8, 1.8, 0.8], t: [1.1, 0.8, 0], divs: [3, 5, 3] } },
    sway: { type: 'attribwrangle', x: 600, y: 70, inputs: ['cage2'], parms: { snippet: '// bend the cage, more toward the top\nfloat h = (@P.y + 0.1) / 1.8;\n@P.x += 0.6 * sin(@Frame * 0.1) * h * h;' } },
    lattice1: { type: 'lattice', x: 400, y: 140, parms: { divs: [3, 5, 3] }, inputs: ['column', 'cage2', 'sway'] },
    column_color: { type: 'color', x: 400, y: 210, parms: { color: [0.3, 0.6, 0.95] }, inputs: ['lattice1'] },
    cages: { type: 'merge', x: 600, y: 140, inputs: ['wave', 'sway'] },
    cage_wire: { type: 'polywire', x: 600, y: 210, parms: { radius: 0.006, div: 4 }, inputs: ['cages'] },
    merge1: { type: 'merge', x: 300, y: 290, inputs: ['donut_color', 'column_color', 'cage_wire'] },
  });

// ================================================================================ shelf tools

const tool = (shelf: string, label: string, icon: string, requires: string, run: (app: App) => void) => registerShelfTool({ shelf, label, icon, requires: 'sop/' + requires, run });
tool('FEM', 'Tetrahedralize', 'tet', 'tetrahedralize', (app) => appendChain(app, ['tetrahedralize']));
tool('FEM', 'Solid Object', 'fem', 'femsolver', (app) => appendChain(app, ['tetrahedralize'], ['solidconfigure'], ['femsolver']));
tool('FEM', 'Muscle', 'muscle', 'muscleconfigure', (app) => appendChain(app, ['tetrahedralize'], ['muscleconfigure'], ['femsolver', { ground: false }]));
tool('FEM', 'Tissue Solve', 'muscle', 'tissuesolve', (app) => appendChain(app, ['tissuesolve']));
tool('FEM', 'Jelly Cube', 'fem', 'femsolver', (app) => newObject(app, 'jelly', {
  cube: { type: 'box', x: 0, y: 0, parms: { size: [0.8, 0.8, 0.8], divs: [5, 5, 5], t: [0, 1.5, 0] } },
  tetrahedralize1: { type: 'tetrahedralize', x: 0, y: 70, inputs: ['cube'] },
  jelly: { type: 'solidconfigure', x: 0, y: 140, parms: { stiffness: 4e4, poisson: 0.45, damping: 0.02 }, inputs: ['tetrahedralize1'] },
  femsolver1: { type: 'femsolver', x: 0, y: 210, inputs: ['jelly'] },
  surface: { type: 'null', x: 0, y: 280, inputs: ['femsolver1:1'] },
}));
tool('Wires', 'Wire Object', 'wire', 'wiresolver', (app) => appendChain(app, ['wireobject'], ['wiresolver']));
tool('Wires', 'Grass Field', 'wire', 'wiresolver', (app) => newObject(app, 'grass', {
  field: { type: 'grid', x: 0, y: 0, parms: { size: [2, 2], rows: 12, cols: 12 } },
  blade: { type: 'line', x: 200, y: 0, parms: { dir: [0, 1, 0], dist: 0.5, points: 7 } },
  copytopoints1: { type: 'copytopoints', x: 100, y: 70, parms: { usenormal: false }, inputs: ['blade', 'field'] },
  wireobject1: { type: 'wireobject', x: 100, y: 140, inputs: ['copytopoints1'] },
  wiresolver1: { type: 'wiresolver', x: 100, y: 210, parms: { wind: [1.5, 0, 0], noiseamp: 2 }, inputs: ['wireobject1'] },
}));
for (const [label, type, icon] of [['Point Deform', 'pointdeform', 'pointdeform'], ['Lattice', 'lattice', 'lattice'], ['Delta Mush', 'deltamush', 'deltamush'], ['Wire Deform', 'wiredeform', 'pathdeform']])
  tool('Deform', label, icon, type, (app) => appendChain(app, [type]));
tool('Deform', 'Path Deform', 'pathdeform', 'pathdeform', (app) => {
  const obj = currentObject(app), last = obj?.net?.displayNode(), b = last ? app.scene.cook(last).bbox() : null;
  // deform along the geometry's longest axis
  const ext = b ? b.max.clone().sub(b.min).toArray() : [0, 0, 1];
  appendChain(app, ['pathdeform', { axis: AXES[ext.indexOf(Math.max(...ext))] }]);
  // a half-circle path to start from (edit or replace it)
  const net = obj!.net!, n = net.displayNode()!;
  net.connect(net.add('circle', { x: n.x + 180, y: n.y - 70, parms: { type: 'polyline', orient: 'zx', rad: [1, 1], arc: true, angle: [0, 180], divs: 32 } }), n, 1);
  app.changed();
});
