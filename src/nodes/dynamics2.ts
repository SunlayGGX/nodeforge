// Node pack: dynamics2. DOP networks for particles (dopnet SOP + POP/DOP nodes), the MPM solver SOPs and Vellum grains.
// Solver math lives in src/sim2/.
import { Geometry } from '../core/geometry.ts';
import { defineNode, defineSop, P, type CookContext, type Network, type Node, type ParmDef, type ParmValue, type Scene } from '../core/scene.ts';
import { buildObject, examples } from '../core/examples.ts';
import { PointIndex } from '../core/spatial.ts';
import { registerIcon } from '../ui/icons.ts';
import { registerShelfTool, appendToObject } from '../ui/shelf_registry.ts';
import type { App } from '../app.ts';
import { objectOf } from './sop_core.ts';
import { appendChain, inputAt, newObject, simState } from './dynamics.ts';
import { sourcePoints } from '../sim/flip.ts';
import { polygonize, splat } from '../sim/surface.ts';
import { PopSim, type PopCollider, type PopOp } from '../sim2/pop.ts';
import { MPM_MATERIALS, MPM_PRESETS, MpmSim, WATER, type MpmBoundary, type MpmCollider } from '../sim2/mpm.ts';
import { WhitewaterSim, SPRAY, FOAM, BUBBLE } from '../sim2/whitewater.ts';

registerIcon('dopnet', '<circle cx="6" cy="17" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="18" cy="15" r="2"/><path d="M4 6l3-3M17 4l3 3M12 2v3"/>', '#ff9d6b');
registerIcon('force', '<path d="M4 12h13"/><path d="M13 7l5 5-5 5"/><circle cx="4" cy="12" r="1.5"/>', '#ff9d6b');
registerIcon('ground', '<path d="M2 16h20"/><path d="M4 20l3-4M9 20l3-4M14 20l3-4M19 20l3-4"/><circle cx="12" cy="9" r="3"/>', '#ff9d6b');
registerIcon('mpm', '<circle cx="7" cy="8" r="1.6"/><circle cx="12" cy="6" r="1.6"/><circle cx="17" cy="9" r="1.6"/><circle cx="9" cy="13" r="1.6"/><circle cx="15" cy="14" r="1.6"/><path d="M3 19h18"/>', '#9fd6ff');
registerIcon('grains', '<circle cx="8" cy="17" r="2.5"/><circle cx="13" cy="17" r="2.5"/><circle cx="18" cy="17" r="2.5"/><circle cx="10.5" cy="12.5" r="2.5"/><circle cx="15.5" cy="12.5" r="2.5"/><circle cx="13" cy="8" r="2.5"/>', '#e0c080');

// ================================================================================ DOP data

/**
 * What DOP nodes cook to: simulation objects plus loose microsolvers. POP nodes append their op to every POP object
 * in their input (or to the loose list when there is none); the POP Solver collects them.
 */
type DopObject = { name: string; kind: 'pop' | 'ground' | 'static'; id: string; pre: PopOp[]; post: PopOp[]; solved: boolean; p: Record<string, any>; geo?: Geometry | null };
type DopStream = { objects: DopObject[]; ops: PopOp[] };

function attach(s: DopStream | null, op: PopOp): DopStream {
  if (!s) return { objects: [], ops: [op] };
  if (s.objects.some((o) => o.kind === 'pop')) return { objects: s.objects.map((o) => (o.kind === 'pop' ? { ...o, pre: [...o.pre, op] } : o)), ops: s.ops };
  return { objects: s.objects, ops: [...s.ops, op] };
}

const GEO_SOURCES = ['input0', 'input1', 'input2', 'input3', 'soppath'];
const geoParms = (def = 'input0', hide: (p: Record<string, any>) => boolean = () => false): ParmDef[] => [
  P.menu('geosource', 'Geometry Source', GEO_SOURCES, { default: def, hideWhen: hide, menuLabels: ['First Context Geometry', 'Second Context Geometry', 'Third Context Geometry', 'Fourth Context Geometry', 'Use SOP Path'] }),
  P.path('soppath', 'SOP Path', '', { hideWhen: (p) => hide(p) || p.geosource !== 'soppath', help: 'A SOP or geometry object; other objects are moved into this object\'s space' }),
];

/** Geometry a DOP node reads: one of the DOP Network SOP's inputs, or a SOP/object path. */
function dopGeo(ctx: CookContext, p: Record<string, any>): Geometry | null {
  const sc = ctx.scene, net = ctx.node.parent!;
  if (p.geosource !== 'soppath') return sc.cookOwnerInput(net, +String(p.geosource).slice(5) || 0, ctx.frame);
  if (!p.soppath) return null;
  const n = sc.node(p.soppath, ctx.node);
  if (!n || (n.context !== 'sop' && n.context !== 'obj')) throw new Error(`No SOP or object at "${p.soppath}"`);
  const g = n.context === 'obj' ? sc.objectGeometry(n, ctx.frame) : sc.cook(n, ctx.frame);
  const src = n.context === 'obj' ? n : objectOf(n), me = objectOf(net.owner);
  if (!g || !src || !me || src === me) return g;
  return g.clone().transform(sc.worldTransform(me, ctx.frame).invert().multiply(sc.worldTransform(src, ctx.frame)));
}

/** A POP microsolver node: appends its op (parms + fetched geometry) to the stream. */
function popNode(type: string, label: string, parms: ParmDef[], help: string, o: { icon?: string; geo?: (p: Record<string, any>) => boolean } = {}) {
  defineNode({
    context: 'dop', type, label, category: 'Particles', icon: o.icon ?? 'pop', inputs: 1, inputLabels: ['Objects / Microsolvers'], parms, help, noCache: true,
    cook: ([s], p, ctx) => attach(s, { type, id: ctx.node.id, name: ctx.node.name, p, geo: o.geo?.(p) ? dopGeo(ctx, p) : null }),
  });
}

const NOISE: ParmDef[] = [
  P.float('amp', 'Amplitude', 0, { folder: 'Noise' }), P.float('swirlsize', 'Swirl Size', 1, { folder: 'Noise' }),
  P.float('pulselength', 'Pulse Length', 1, { folder: 'Noise', help: 'Seconds for the noise to evolve' }),
];

// ================================================================================ DOP nodes

defineNode({
  context: 'dop', type: 'popobject', label: 'POP Object', category: 'Objects', icon: 'pop', inputs: 0, noCache: true,
  parms: [P.string('objname', 'Object Name', '$OS')],
  help: 'Creates an empty particle object. Wire it into the first input of a POP Solver; POP nodes wired after it attach to it.',
  cook: (_i, p, ctx) => ({ objects: [{ name: p.objname || ctx.node.name, kind: 'pop', id: ctx.node.id, pre: [], post: [], solved: false, p: {} }], ops: [] }) as DopStream,
});

defineNode({
  context: 'dop', type: 'popsolver', label: 'POP Solver', category: 'Solvers', icon: 'solver', inputs: 3, noCache: true,
  inputLabels: ['Objects', 'Pre-Solve', 'Post-Solve'],
  parms: [P.toggle('reap', 'Reap Particles at End of Life', true)],
  help: 'Solves the POP objects of its first input. Microsolvers in the Pre-Solve input run before the integration of each timestep, Post-Solve ones after it (sources there emit at the end of the step, so newborn particles sit on the emitter). Integration: v += force/mass*dt, then the drag toward targetv by airresist; speed limits; swept collisions with the static objects and ground planes in the same stream; age; reap dead particles and age >= life.',
  cook([objs, pre, post]: (DopStream | null)[], p) {
    const add = (o: DopObject): DopObject => ({ ...o, pre: [...o.pre, ...(objs?.ops ?? []), ...(pre?.ops ?? [])], post: [...o.post, ...(post?.ops ?? [])], solved: true, p: { ...o.p, reap: p.reap } });
    return { objects: (objs?.objects ?? []).map((o) => (o.kind === 'pop' ? add(o) : o)), ops: [] } as DopStream;
  },
});

const COLLIDE = (bounce: number, friction: number): ParmDef[] => [P.float('bounce', 'Bounce', bounce, { folder: 'Collisions' }), P.float('friction', 'Friction', friction, { folder: 'Collisions' })];

defineNode({
  context: 'dop', type: 'staticobject', label: 'Static Object', category: 'Objects', icon: 'ground', inputs: 0, noCache: true,
  parms: [...geoParms('input1'), ...COLLIDE(0.4, 0.2)],
  help: 'A collision object from SOP geometry (polygons, open or closed, may animate). Merge it with the POP Solver output: particles collide with it along their path each timestep (no tunneling), bounce, and lose tangential speed by friction.',
  cook: (_i, p, ctx) => ({ objects: [{ name: ctx.node.name, kind: 'static', id: ctx.node.id, pre: [], post: [], solved: true, p, geo: dopGeo(ctx, p) }], ops: [] }) as DopStream,
});

defineNode({
  context: 'dop', type: 'groundplane', label: 'Ground Plane', category: 'Objects', icon: 'ground', inputs: 0, noCache: true,
  parms: [P.vec3('t', 'Position', [0, 0, 0]), ...COLLIDE(0.4, 0.2)],
  help: 'An infinite ground plane (normal +Y through the position) for particles to collide with. Merge it with the POP Solver output.',
  cook: (_i, p, ctx) => ({ objects: [{ name: ctx.node.name, kind: 'ground', id: ctx.node.id, pre: [], post: [], solved: true, p }], ops: [] }) as DopStream,
});

defineNode({
  context: 'dop', type: 'merge', label: 'Merge', category: 'Utility', icon: 'merge', inputs: Infinity, noCache: true, parms: [],
  help: 'Combines the objects (and loose microsolvers) of all inputs. Particles collide with every static object and ground plane in the final stream.',
  cook: (ins: DopStream[]) => ({ objects: ins.flatMap((s) => s.objects), ops: ins.flatMap((s) => s.ops) }) as DopStream,
});

defineNode({
  context: 'dop', type: 'output', label: 'Output', category: 'Utility', icon: 'output', inputs: 1, noCache: true,
  parms: [P.int('outputidx', 'Output Index', 0)], cook: ([s]) => s,
  help: 'The result of the DOP network (else the display node).',
});

defineNode({
  context: 'dop', type: 'gravity', label: 'Gravity Force', category: 'Forces', icon: 'force', inputs: 1, noCache: true,
  parms: [P.vec3('force', 'Force', [0, -9.80665, 0])],
  help: 'Adds gravity (force = acceleration x mass) to the particle objects in its input.',
  cook: ([s], p, ctx) => attach(s, { type: 'gravity', id: ctx.node.id, name: ctx.node.name, p }),
});

popNode('popsource', 'POP Source', [
  P.menu('emittype', 'Emission Type', ['surface', 'points', 'allpoints'], { menuLabels: ['Surfaces (Random)', 'Points (Random)', 'All Points'], folder: 'Source' }),
  ...geoParms('input0').map((d) => ({ ...d, folder: 'Source' })),
  P.float('constantrate', 'Const. Birth Rate (per second)', 500, { folder: 'Birth', hideWhen: (p) => p.emittype === 'allpoints' }),
  P.int('impulsecount', 'Impulse Count (per timestep)', 0, { folder: 'Birth', help: 'All Points: any value above 0 emits one particle per point every timestep' }),
  P.float('life', 'Life Expectancy', 3, { folder: 'Birth' }), P.float('lifevar', 'Life Variance', 0.5, { folder: 'Birth' }),
  P.menu('initvel', 'Initial Velocity', ['inherit', 'set', 'add'], { menuLabels: ['Use Inherited Velocity', 'Set Initial Velocity', 'Add to Inherited Velocity'], folder: 'Attributes' }),
  P.float('inheritvel', 'Inherit Velocity', 1, { folder: 'Attributes', hideWhen: (p) => p.initvel === 'set' }),
  P.vec3('v', 'Velocity', [0, 0, 0], { folder: 'Attributes', hideWhen: (p) => p.initvel === 'inherit' }),
  P.vec3('variance', 'Variance', [0, 0, 0], { folder: 'Attributes' }),
  P.int('seed', 'Seed', 0, { folder: 'Attributes' }),
], 'Emits particles from SOP geometry (by default the DOP Network\'s first input): random positions on its surfaces or points, or every point. The constant birth rate is spread over the timesteps; the impulse count adds births every timestep. New particles get P, v (set / inherited from point v / both, plus random variance), age 0, life (+- variance), a unique id and the source\'s Cd.', { geo: () => true });

popNode('popforce', 'POP Force', [P.vec3('force', 'Force', [0, 0, 0]), ...NOISE],
  'Adds a uniform force plus optional Perlin noise (amplitude, swirl size, evolving over the pulse length) to force.', { icon: 'force' });

popNode('popwind', 'POP Wind', [P.vec3('wind', 'Wind Velocity', [1, 0, 0]), P.float('airresist', 'Air Resistance', 1), ...NOISE],
  'Drags particles toward the wind velocity (plus noise) by setting targetv and airresist; the solver blends v toward targetv by exp(-airresist dt).', { icon: 'force' });

popNode('popdrag', 'POP Drag', [P.float('airresist', 'Air Resistance', 1)],
  'Slows particles down: a drag toward zero velocity through targetv/airresist.', { icon: 'force' });

popNode('popattract', 'POP Attract', [
  P.menu('goaltype', 'Goal', ['position', 'points'], { menuLabels: ['Position', 'Points'] }),
  P.vec3('goal', 'Goal Position', [0, 1, 0], { hideWhen: (p) => p.goaltype !== 'position' }),
  ...geoParms('input1', (p) => p.goaltype !== 'points'),
  P.menu('matchby', 'Match Goal Point', ['nearest', 'id'], { menuLabels: ['Nearest Point', 'Point id % count'], hideWhen: (p) => p.goaltype !== 'points' }),
  P.float('strength', 'Force Scale', 5), P.float('radius', 'Falloff Radius', 0.5, { help: 'Inside this distance the force fades linearly to zero at the goal' }),
], 'Pulls particles toward a goal position, or toward goal points (nearest, or matched by id), with a constant force that fades inside the falloff radius.', { icon: 'force', geo: (p) => p.goaltype === 'points' });

popNode('popaxisforce', 'POP Axis Force', [
  P.vec3('center', 'Center', [0, 0, 0]), P.vec3('axis', 'Axis', [0, 1, 0]), P.float('radius', 'Radius', 1), P.float('height', 'Height', 2),
  P.float('falloff', 'Falloff', 0.5, { help: 'Soft edge width relative to the radius' }),
  P.float('orbitspeed', 'Orbit Speed', 2, { folder: 'Speeds' }), P.float('liftspeed', 'Lift Speed', 0, { folder: 'Speeds' }), P.float('suctionspeed', 'Suction Speed', 0, { folder: 'Speeds' }),
  P.float('airresist', 'Air Resistance', 1, { folder: 'Speeds' }),
], 'Vortex: inside a cylinder around the axis, particles are dragged toward a target velocity made of orbit (around the axis), lift (along it) and suction (toward it), fading out over the falloff band.', { icon: 'force' });

popNode('popcurveforce', 'POP Curve Force', [
  ...geoParms('input1'), P.float('maxradius', 'Max Influence Radius', 0.5),
  P.float('follow', 'Follow Speed', 2), P.float('suction', 'Suction Speed', 1), P.float('orbit', 'Orbit Speed', 0), P.float('airresist', 'Air Resistance', 1),
], 'Makes particles flow along polylines: near a curve (within the max radius, fading out) they are dragged toward a velocity along the curve direction, toward the curve and around it.', { icon: 'force', geo: () => true });

popNode('popkill', 'POP Kill', [
  P.menu('rule', 'Rule', ['expression', 'age', 'bbox', 'random'], { menuLabels: ['Expression', 'Age', 'Bounding Box', 'Random Chance'] }),
  P.string('expr', 'Kill When', '@P.y < -1', { hideWhen: (p) => p.rule !== 'expression', help: 'Wrangle-style expression per particle (@P, @v, @age, @life, @id …)' }),
  P.float('maxage', 'Max Age', 2, { hideWhen: (p) => p.rule !== 'age' }),
  P.vec3('center', 'Box Center', [0, 0, 0], { hideWhen: (p) => p.rule !== 'bbox' }), P.vec3('size', 'Box Size', [10, 10, 10], { hideWhen: (p) => p.rule !== 'bbox' }),
  P.toggle('outside', 'Kill Outside the Box', true, { hideWhen: (p) => p.rule !== 'bbox' }),
  P.float('chance', 'Chance per Second', 0.5, { hideWhen: (p) => p.rule !== 'random' }), P.int('seed', 'Seed', 0, { hideWhen: (p) => p.rule !== 'random' }),
], 'Marks particles dead (i@dead) by an expression, an age limit, a bounding box (inside or outside) or a random chance per second. The solver removes them at the end of the timestep.', { icon: 'delete' });

popNode('popcolor', 'POP Color', [
  P.menu('colortype', 'Color', ['ramp', 'constant', 'random'], { menuLabels: ['Ramp', 'Constant', 'Random'] }),
  P.color('color', 'Color', [1, 1, 1], { hideWhen: (p) => p.colortype !== 'constant' }),
  P.menu('rampby', 'Ramp By', ['age', 'speed'], { menuLabels: ['Normalized Age (age / life)', 'Speed'], hideWhen: (p) => p.colortype !== 'ramp' }),
  { ...P.ramp('ramp', 'Color Ramp', true, { hideWhen: (p) => p.colortype !== 'ramp' }), default: { color: true, keys: [{ t: 0, v: [1, 1, 0.6] }, { t: 0.4, v: [1, 0.45, 0.1] }, { t: 1, v: [0.35, 0.05, 0.05] }] } },
  P.float('speedmin', 'Speed Range Min', 0, { hideWhen: (p) => p.colortype !== 'ramp' || p.rampby !== 'speed' }),
  P.float('speedmax', 'Speed Range Max', 5, { hideWhen: (p) => p.colortype !== 'ramp' || p.rampby !== 'speed' }),
  P.int('seed', 'Seed', 0, { hideWhen: (p) => p.colortype !== 'random' }),
], 'Sets particle Cd: constant, random per id, or a ramp over normalized age or speed.', { icon: 'color' });

popNode('popspeedlimit', 'POP Speed Limit', [P.float('speedmin', 'Min Speed', 0), P.float('speedmax', 'Max Speed', 5, { help: '0 = no limit' })],
  'Sets speedmin/speedmax; the solver clamps particle speed after integrating.');

popNode('popwrangle', 'POP Wrangle', [
  P.code('snippet', 'VEXpression', '// runs per particle every timestep: @P @v @force @age @life @id @dead …\n@force.y += 2 * sin(@Time * 3 + @id);'),
  ...geoParms('input0').map((d) => (d.name === 'geosource' ? { ...d, label: 'Input 1 Geometry' } : d)),
], 'Runs a wrangle snippet over the particles every timestep (@TimeInc is the timestep). Set @force, @targetv/@airresist or @v; i@dead = 1 kills. point(1, …) reads the chosen geometry.', { icon: 'wrangle', geo: () => true });

popNode('popcollisionignore', 'POP Collision Ignore', [
  P.string('filter', 'Particles', '', { help: 'Expression selecting particles (empty = all), e.g. @id % 2 == 0' }), P.toggle('ignore', 'Ignore Collisions', true),
], 'Sets i@collisionignore on the matching particles so they pass through static objects and ground planes.', { icon: 'ground' });

// ================================================================================ DOP Network SOP

type DopSpec = Record<string, { type: string; x: number; y: number; parms?: Record<string, ParmValue>; inputs?: (string | null)[] }>;

/** Replaces the contents of DOP network `net` with nodes built from specs; the last spec gets the display flag. */
export function buildDop(net: Network, specs: DopSpec): Record<string, Node> {
  for (const n of net.list()) net.remove(n);
  const nodes: Record<string, Node> = {};
  for (const [name, s] of Object.entries(specs)) nodes[name] = net.add(s.type, { name, x: s.x, y: s.y, parms: s.parms });
  for (const [name, s] of Object.entries(specs)) s.inputs?.forEach((src, i) => src && net.connect(nodes[src], nodes[name], i));
  net.setDisplay(nodes[Object.keys(specs).at(-1)!]);
  return nodes;
}

const DEFAULT_DOP: DopSpec = {
  popobject1: { type: 'popobject', x: 0, y: 0 },
  popsource1: { type: 'popsource', x: 220, y: 0 },
  popsolver1: { type: 'popsolver', x: 100, y: 100, inputs: ['popobject1', null, 'popsource1'] },
  gravity1: { type: 'gravity', x: 100, y: 180, inputs: ['popsolver1'] },
  output: { type: 'output', x: 100, y: 260, inputs: ['gravity1'] },
};

type DopState = { key: string; frame: number; sims: Map<string, PopSim> };

defineSop({
  type: 'dopnet', label: 'DOP Network', category: 'Particles', icon: 'dopnet', inputs: 4,
  inputLabels: ['First Context Geometry', 'Second Context Geometry', 'Third Context Geometry', 'Fourth Context Geometry'],
  parms: [P.int('startframe', 'Start Frame', 1), P.int('substeps', 'Substeps', 1, { min: 1 }), P.button('resetsim', 'Reset Simulation')],
  childContext: 'dop', timeDependent: () => true,
  initChildren: (n) => void buildDop(n.net!, DEFAULT_DOP),
  buttons: { resetsim: (n) => { n.state = undefined; n.scene.touch(); } },
  help: 'A dynamics network (dive in with I): POP Object -> POP Solver (POP Source and forces in its Post-Solve input) -> Gravity, merged with Static Objects / Ground Planes -> Output. Cooks frame by frame from the start frame with the given substeps; any edit or rewinding resets the simulation. Outputs the particles of all POP objects as points with v, age, life, id (and Cd, dead … when set). The inputs are the "context geometry" that POP Source, Static Object and the others read.',
  cook(_ins, p, ctx) {
    const key = JSON.stringify(p) + '|' + ctx.scene.version;
    let s = ctx.node.state as DopState | undefined;
    if (!s || s.key !== key || ctx.frame < s.frame) s = ctx.node.state = { key, frame: p.startframe - 1, sims: new Map() };
    if (ctx.frame < p.startframe) return new Geometry();
    const sub = Math.max(1, Math.round(p.substeps)), dt = 1 / ctx.fps / sub;
    while (s.frame < ctx.frame) {
      s.frame++;
      const stream = ctx.child(0, s.frame) as DopStream | null, objs = stream?.objects ?? [];
      let pops = objs.filter((o) => o.kind === 'pop' && o.solved);
      // loose POP nodes wired straight to the output still simulate, as one implicit object
      if (!objs.some((o) => o.kind === 'pop') && stream?.ops.length) pops = [{ name: 'particles', kind: 'pop', id: 'implicit', pre: stream.ops, post: [], solved: true, p: {} }];
      const colliders = objs.filter((o) => o.kind !== 'pop') as PopCollider[];
      for (const o of pops) {
        let sim = s.sims.get(o.name);
        if (!sim) s.sims.set(o.name, (sim = new PopSim()));
        for (let k = 0; k < sub; k++) sim.step({ dt, time: (s.frame - 2) / ctx.fps + (k + 1) * dt, frame: s.frame }, o.pre, o.post, colliders, o.p.reap !== false);
      }
    }
    const bad = ctx.node.net!.list().find((n) => n.error);
    if (bad) ctx.warn(`${bad.name}: ${bad.error}`);
    const outs = [...s.sims.values()].map((sim) => sim.output());
    return outs.length === 1 ? outs[0] : Geometry.merge(outs);
  },
});

// ================================================================================ MPM

const isMat = (...m: string[]) => (p: Record<string, any>) => !m.includes(p.material);
const BOUNDARIES: MpmBoundary[] = ['sticky', 'slip', 'separate'];
const FAR = [-Infinity, -Infinity, -Infinity], FAR_HI = [Infinity, Infinity, Infinity];

defineSop({
  type: 'mpmsource', label: 'MPM Source', category: 'MPM', icon: 'mpm', inputs: 1, minInputs: 1, inputLabels: ['Geometry (closed mesh, volume or points)'],
  parms: [
    P.menu('material', 'Material', MPM_MATERIALS, { menuLabels: ['Snow', 'Sand', 'Jelly (elastic)', 'Water'] }),
    P.float('particlesep', 'Particle Separation', 0.04),
    P.float('density', 'Density (0 = preset)', 0, { folder: 'Material', help: 'kg/m^3. Presets: snow 400, sand 1600, jelly 1000, water 1000' }),
    P.float('stiffness', 'Stiffness (0 = preset)', 0, { folder: 'Material', help: "Young's modulus in Pa (bulk modulus for water). Presets: snow 1.4e5, sand 1e5, jelly 2e4, water 1e5. Stiffer = more substeps" }),
    P.float('poisson', 'Poisson Ratio', 0.3, { folder: 'Material', hideWhen: isMat('snow', 'sand', 'jelly') }),
    P.float('frictionangle', 'Friction Angle', 35, { folder: 'Material', hideWhen: isMat('sand'), help: 'Degrees (Drucker-Prager cone)' }),
    P.float('hardening', 'Hardening', 10, { folder: 'Material', hideWhen: isMat('snow'), help: 'How much stiffer snow gets when compacted' }),
    P.float('compression', 'Critical Compression', 0.025, { folder: 'Material', hideWhen: isMat('snow') }),
    P.float('stretch', 'Critical Stretch', 0.0075, { folder: 'Material', hideWhen: isMat('snow'), help: 'Lower = breaks apart sooner' }),
    P.vec3('v', 'Initial Velocity', [0, 0, 0]),
    P.int('seed', 'Jitter Seed', 0),
  ],
  help: 'Fills a closed mesh (or a volume, or takes the points) with MPM particles at the particle separation and tags them with the material and its properties (mpm_* point attributes), v, pscale and a material color. Merge several sources into the MPM Solver for mixed materials.',
  cook([src], p) {
    const sep = Math.max(1e-3, p.particlesep), pts = sourcePoints(src, sep, FAR, FAR_HI, p.seed, 0.5), n = pts.length / 3;
    if (n > 3e5) throw new Error(`${n} particles: raise the particle separation (limit 300k)`);
    const m = Math.max(0, MPM_MATERIALS.indexOf(p.material)), pre = MPM_PRESETS[m], g = new Geometry();
    g.points.P.data = pts;
    const set = (name: string, size: number, val: (i: number, c: number) => number, type?: 'int') =>
      (g.points[name] = { size, data: Array.from({ length: n * size }, (_, k) => val(Math.floor(k / size), k % size)), ...(type ? { type } : {}) });
    set('v', 3, (_, c) => p.v[c]);
    set('Cd', 3, (i, c) => pre.color[c] * (0.92 + 0.08 * Math.sin(i * 12.9898 + p.seed) ** 2));
    set('pscale', 1, () => sep / 2);
    set('mpm_material', 1, () => m, 'int');
    set('mpm_density', 1, () => p.density || pre.density);
    set('mpm_stiffness', 1, () => p.stiffness || pre.stiffness);
    set('mpm_poisson', 1, () => p.poisson);
    set('mpm_friction', 1, () => p.frictionangle);
    set('mpm_hardening', 1, () => p.hardening);
    set('mpm_compression', 1, () => p.compression);
    set('mpm_stretch', 1, () => p.stretch);
    g.detail.particlesep = sep;
    return g;
  },
});

/** Box edges as 12 polylines. */
function wireBox(min: number[], max: number[]): Geometry {
  const g = new Geometry();
  for (let k = 0; k < 8; k++) g.addPoint(k & 1 ? max[0] : min[0], k & 2 ? max[1] : min[1], k & 4 ? max[2] : min[2]);
  for (const [a, b] of [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]) g.addPrim([a, b], false);
  return g;
}

const containerParms = (folder?: string): ParmDef[] => [
  P.vec3('t', 'Center', [0, 1, 0], { folder }), P.vec3('size', 'Size', [3, 2, 3], { folder }),
  P.menu('boundary', 'Boundary', ['slip', 'sticky'], { menuLabels: ['Slip (with friction)', 'Sticky'], folder }),
  P.float('friction', 'Friction', 0.4, { folder, hideWhen: (p) => p.boundary === 'sticky' }),
];
type Container = { min: number[]; max: number[]; boundary: MpmBoundary; friction: number };
const containerOf = (p: Record<string, any>): Container => ({ min: p.t.map((c: number, i: number) => c - p.size[i] / 2), max: p.t.map((c: number, i: number) => c + p.size[i] / 2), boundary: p.boundary, friction: p.friction });

defineSop({
  type: 'mpmcontainer', label: 'MPM Container', category: 'MPM', icon: 'mpm', inputs: 0,
  parms: containerParms(),
  help: 'The simulation box of an MPM Solver (its third input): particles stay inside; the walls are slip (with Coulomb friction, material can leave them) or sticky. Outputs the box edges as a guide, with the settings on the detail attribute mpm_container.',
  cook(_i, p) {
    const c = containerOf(p), g = wireBox(c.min, c.max);
    g.detail.mpm_container = c;
    return g;
  },
});

defineSop({
  type: 'mpmcollider', label: 'MPM Collider', category: 'MPM', icon: 'mpm', inputs: 1, minInputs: 1, inputLabels: ['Collision Geometry (closed)'],
  parms: [
    P.menu('type', 'Type', ['static', 'animated'], { menuLabels: ['Static', 'Animated (rigid)'] }),
    P.menu('boundary', 'Boundary', BOUNDARIES, { default: 'separate', menuLabels: ['Sticky', 'Slip', 'Separate (slip, may leave)'] }),
    P.float('friction', 'Friction', 0.4, { hideWhen: (p) => p.boundary === 'sticky' }),
  ],
  help: 'Tags closed geometry as an MPM collider (prim attributes mpm_collider, mpm_boundary, mpm_friction, mpm_animated); merge several into the MPM Solver\'s second input. Animated colliders are re-read every frame and push material with their translation velocity.',
  cook([src], p, ctx) {
    const g = src.clone(), id = [...ctx.node.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);
    g.addAttrib('prim', 'mpm_collider', 1, [id], 'int');
    g.addAttrib('prim', 'mpm_boundary', 1, [BOUNDARIES.indexOf(p.boundary)], 'int');
    g.addAttrib('prim', 'mpm_friction', 1, [p.friction]);
    g.addAttrib('prim', 'mpm_animated', 1, [p.type === 'animated' ? 1 : 0], 'int');
    return g;
  },
});

type MpmState = { key: string; frame: number; sim: MpmSim; rest: Geometry; collUid: number; centers: Map<number, number[]> };

/** Splits collider geometry by mpm_collider into SDF colliders; velocity from the bbox-center motion since the last frame. */
function mpmColliders(s: MpmState, c: Geometry, fps: number): MpmCollider[] {
  const ida = c.primAttribs.mpm_collider, ids = ida ? [...new Set(ida.data as number[])] : [0];
  return ids.map((id) => {
    const g = ida ? c.clone().keepPrims(c.prims.map((_, i) => ida.data[i] === id)) : c;
    const first = ida ? (ida.data as number[]).indexOf(id) : 0, at = (k: string, def: number) => +(c.primAttribs[k]?.data[first] ?? def);
    const b = g.bbox(), ctr = [(b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2], prev = s.centers.get(id);
    s.centers.set(id, ctr);
    // shortcut: animated colliders push material with their translation only (no spin); use point v if rotating colliders matter
    const vel = at('mpm_animated', 1) && prev ? ctr.map((v, k) => (v - prev[k]) * fps) : [0, 0, 0];
    return s.sim.colliderFrom(g, vel, BOUNDARIES[at('mpm_boundary', 2)] ?? 'separate', at('mpm_friction', 0.4));
  });
}

defineSop({
  type: 'mpmsolver', label: 'MPM Solver', category: 'MPM', icon: 'mpm', inputs: 3, minInputs: 1,
  inputLabels: ['MPM Sources', 'MPM Colliders', 'MPM Container'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.float('gridscale', 'Grid Scale', 2, { folder: 'Solver', help: 'Grid cell size = particle separation x grid scale' }),
    P.float('cfl', 'CFL Condition', 0.9, { folder: 'Solver', help: 'Substep size as a fraction of the time the fastest elastic wave or particle takes to cross a cell' }),
    P.int('maxsubsteps', 'Max Substeps', 200, { folder: 'Solver' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Solver' }),
    ...containerParms('Container (no input 3)'),
  ],
  timeDependent: () => true,
  help: 'MLS-MPM solver (3D, APIC transfers, quadratic B-splines) for snow, sand, jelly and water particles from MPM Source. The substep adapts to material stiffness and speed (CFL). Colliders (MPM Collider, closed meshes) are sampled as signed distance fields at the grid nodes; the container walls (MPM Container, else the Container parameters) keep everything inside. Outputs the particles with v, J (volume ratio), Jp (snow compaction) and stress (deviatoric Kirchhoff stress, Pa). Resets on any edit or when stepping back in time.',
  cook([src, coll, cont], p, ctx) {
    if (ctx.frame < p.startframe) return new Geometry();
    const s = simState<MpmState>(ctx, p, () => {
      const g0 = inputAt(ctx, 0, p.startframe, src), ps = g0.points.pscale;
      const sep = typeof g0.detail.particlesep === 'number' ? g0.detail.particlesep : ps ? 2 * +ps.data[0] : 0.05;
      const c = (cont?.detail.mpm_container as Container | undefined) ?? containerOf(p);
      const sim = new MpmSim(g0, sep, p.gridscale, c.min, c.max);
      (sim.boundary = c.boundary), (sim.friction = c.friction);
      return { sim, rest: g0, collUid: -1, centers: new Map() };
    });
    const opts = { gravity: p.gravity, cfl: p.cfl, maxsubsteps: p.maxsubsteps };
    while (s.frame < ctx.frame) {
      s.frame++;
      const c = coll?.numPoints ? inputAt(ctx, 1, s.frame, coll) : null;
      if ((c?.uid ?? 0) !== s.collUid) (s.collUid = c?.uid ?? 0), (s.sim.colliders = c ? mpmColliders(s, c, ctx.fps) : []);
      if (s.sim.step(1 / ctx.fps, opts) >= p.maxsubsteps) ctx.warn('Hit Max Substeps: the simulation may be unstable (lower the stiffness or raise Max Substeps)');
    }
    const out = s.rest.clone(), { sim } = s, n = sim.n, F = sim.F;
    out.points.P.data = Array.from(sim.x);
    out.points.v = { size: 3, data: Array.from(sim.v) };
    const J = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const f = i * 9;
      J[i] = sim.mat[i] === WATER ? sim.Jp[i] : F[f] * (F[f + 4] * F[f + 8] - F[f + 5] * F[f + 7]) - F[f + 1] * (F[f + 3] * F[f + 8] - F[f + 5] * F[f + 6]) + F[f + 2] * (F[f + 3] * F[f + 7] - F[f + 4] * F[f + 6]);
    }
    out.points.J = { size: 1, data: J };
    out.points.Jp = { size: 1, data: Array.from(sim.Jp, (v, i) => (sim.mat[i] === WATER ? 1 : v)) };
    out.points.stress = { size: 1, data: Array.from(sim.stress) };
    out.detail.mpm_substeps = sim.lastSubsteps;
    return out;
  },
});

defineSop({
  type: 'mpmsurface', label: 'MPM Surface', category: 'MPM', icon: 'mpm', inputs: 1, minInputs: 1, inputLabels: ['MPM Particles'],
  parms: [
    P.float('particlesep', 'Particle Separation', 0, { help: '0 = from the particles (detail particlesep, else 2 x pscale)' }),
    P.float('voxelscale', 'Voxel Scale', 0.75, { help: 'Voxel size relative to the particle separation' }),
    P.float('influencescale', 'Influence Scale', 2, { help: 'Kernel radius relative to the particle separation' }),
    P.float('iso', 'Surface Threshold', 0.5),
    P.toggle('transfercd', 'Transfer Color', true, { help: 'Cd of the nearest particle' }),
  ],
  help: 'Meshes MPM particles: kernel splat into a density grid and marching tetrahedra (the Particle Fluid Surface method), colored like the nearest particle.',
  cook([src], p) {
    if (!src.numPoints) return new Geometry();
    const ps = src.points.pscale;
    const sep = p.particlesep > 0 ? p.particlesep : typeof src.detail.particlesep === 'number' ? src.detail.particlesep : ps ? 2 * +ps.data[0] : 0.05;
    const g = polygonize(splat(src.P, sep * Math.max(0.5, p.influencescale), sep * Math.max(0.1, p.voxelscale), sep), p.iso);
    g.points.N = { size: 3, data: g.computePointNormals() };
    const Cd = src.points.Cd;
    if (p.transfercd && Cd?.size === 3 && g.numPoints) {
      const idx = new PointIndex(src.P, sep * 2), out = g.addAttrib('point', 'Cd', 3).data;
      for (let i = 0; i < g.numPoints; i++) {
        const k = idx.nearest(g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]);
        if (k >= 0) for (let c = 0; c < 3; c++) out[i * 3 + c] = Cd.data[k * 3 + c];
      }
    }
    return g;
  },
});

// ================================================================================ Vellum grains

defineSop({
  type: 'vellumconstraints_grain', label: 'Vellum Configure Grain', category: 'Vellum', icon: 'grains', inputs: 1, minInputs: 1, inputLabels: ['Geometry'],
  parms: [
    P.float('particlesep', 'Particle Size', 0.05, { help: 'Grain diameter and fill spacing' }),
    P.toggle('createpoints', 'Create Points from Volume', true, { help: 'Fill closed polygons (or a volume) with grains; off = use the input points' }),
    P.float('jitter', 'Jitter', 0.3, { hideWhen: (p) => !p.createpoints, help: 'Random offset of the fill lattice, relative to the size' }),
    P.float('mass', 'Mass (per grain)', 1),
    P.int('seed', 'Seed', 0, { hideWhen: (p) => !p.createpoints }),
  ],
  help: 'Turns geometry into Vellum grains: points with pscale (radius = size / 2), mass and i@isgrain = 1. The Vellum Solver keeps grains apart and applies static and kinetic friction between them (its Friction parameter), so they pile up like sand.',
  cook([src], p) {
    const sep = Math.max(1e-3, p.particlesep), g = new Geometry();
    const fill = p.createpoints && (src.volumes.length > 0 || src.prims.some((pr) => pr.closed && pr.pts.length > 2));
    g.points.P.data = fill ? sourcePoints(src, sep, FAR, FAR_HI, p.seed, Math.max(0, p.jitter)) : src.P.slice();
    if (!fill) for (const [k, a] of Object.entries(src.points)) if (k !== 'P') g.points[k] = { ...a, data: a.data.slice() };
    if (g.numPoints > 1e5) throw new Error(`${g.numPoints} grains: raise the particle size (limit 100k)`);
    g.addAttrib('point', 'pscale', 1).data.fill(sep / 2);
    g.addAttrib('point', 'mass', 1).data.fill(p.mass);
    g.addAttrib('point', 'isgrain', 1, [], 'int').data.fill(1);
    return g;
  },
});

// ================================================================================ FLIP whitewater

type WhitewaterState = { key: string; frame: number; sim: WhitewaterSim };

defineSop({
  type: 'whitewatersolver', label: 'Whitewater Solver', category: 'Particle Fluids', icon: 'flip', inputs: 1, minInputs: 1, inputLabels: ['FLIP particles (v)'],
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Solver' }),
    P.float('emit', 'Emission Rate', 40, { folder: 'Emission', help: 'Particles per second per fluid particle at full potential' }),
    P.vec2('trapped', 'Trapped Air Min/Max', [5, 20], { folder: 'Emission', help: 'Relative velocity of colliding neighbors (churning water)' }),
    P.vec2('crest', 'Wave Crest Min/Max', [1, 4], { folder: 'Emission', help: 'Surface particles moving outward' }),
    P.vec2('energy', 'Kinetic Energy Min/Max', [1, 10], { folder: 'Emission', help: '0.5 |v|^2: slow water emits nothing' }),
    P.int('maxcount', 'Max Particles', 50000, { folder: 'Emission' }),
    P.int('seed', 'Seed', 0, { folder: 'Emission' }),
    P.float('life', 'Foam Life', 2, { folder: 'Behavior' }), P.float('lifevar', 'Life Variance', 0.5, { folder: 'Behavior' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Behavior' }),
    P.float('buoyancy', 'Bubble Buoyancy', 2, { folder: 'Behavior', help: 'Multiple of gravity pushing bubbles up' }),
    P.float('drag', 'Bubble Drag', 4, { folder: 'Behavior' }),
  ],
  timeDependent: () => true,
  help: 'Secondary spray, foam and bubble particles for a FLIP sim (Ihmsen et al. 2012). Fluid particles emit where water churns (trapped air), at wave crests, scaled by their kinetic energy. Each frame the particles are classified by their fluid neighbors: spray (few: ballistic), foam (surface: moves with the fluid and dissolves after its life), bubbles (inside: buoyant, dragged by the fluid). Outputs points with v, age, life, id, Cd and groups spray / foam / bubble.',
  cook([src], p, ctx) {
    if (ctx.frame < p.startframe) return new Geometry();
    const s = simState<WhitewaterState>(ctx, p, () => ({ sim: new WhitewaterSim(p.seed) }));
    const opts = { emit: p.emit, trapped: p.trapped, crest: p.crest, energy: p.energy, life: p.life, lifevar: p.lifevar, gravity: p.gravity, buoyancy: p.buoyancy, drag: p.drag, maxcount: p.maxcount };
    while (s.frame < ctx.frame) {
      s.frame++;
      const g = inputAt(ctx, 0, s.frame, src), V = g.points.v, ps = g.points.pscale;
      if (V?.size !== 3) throw new Error('Input needs point velocity v (FLIP Solver particles)');
      const sep = typeof g.detail.particlesep === 'number' ? g.detail.particlesep : ps ? 2 * +ps.data[0] : 0.05;
      s.sim.step(g.P, V.data, sep, 1 / ctx.fps, opts);
    }
    const w = s.sim, g = new Geometry(), n = w.id.length;
    g.points.P.data = w.x.slice();
    g.points.v = { size: 3, data: w.v.slice() };
    g.points.age = { size: 1, data: w.age.slice() };
    g.points.life = { size: 1, data: w.life.slice() };
    g.points.id = { size: 1, data: w.id.slice(), type: 'int' };
    g.points.Cd = { size: 3, data: w.kind.flatMap((k) => (k === BUBBLE ? [0.7, 0.85, 1] : [1, 1, 1])) };
    for (const [name, k] of [['spray', SPRAY], ['foam', FOAM], ['bubble', BUBBLE]] as const) g.setGroup('point', name, Array.from({ length: n }, (_, i) => w.kind[i] === k));
    return g;
  },
});

// ================================================================================ examples

function withDop(s: Scene, objName: string, specs: Parameters<typeof buildObject>[2], dopName: string, dop: DopSpec) {
  const obj = buildObject(s, objName, specs);
  buildDop(obj.net!.byName(dopName)!.net!, dop);
  return obj;
}

examples['DOP particles'] = (s) =>
  withDop(s, 'dop_particles', {
    emitter: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.25, 0.25, 0.25], t: [-1.6, 0.5, 0], rows: 8, cols: 12 } },
    obstacle: { type: 'box', x: 180, y: 0, parms: { size: [0.8, 0.5, 1.6], t: [0.9, 0.25, 0] } },
    dopnet1: { type: 'dopnet', x: 0, y: 80, parms: { substeps: 2 }, inputs: ['emitter', 'obstacle'] },
    ground: { type: 'grid', x: 360, y: 80, parms: { size: [8, 8], rows: 2, cols: 2 } },
    scenery: { type: 'merge', x: 270, y: 160, inputs: ['obstacle', 'ground'] },
    gray: { type: 'color', x: 270, y: 230, parms: { color: [0.55, 0.55, 0.58] }, inputs: ['scenery'] },
    merge1: { type: 'merge', x: 120, y: 300, inputs: ['dopnet1', 'gray'] },
  }, 'dopnet1', {
    popobject1: { type: 'popobject', x: 0, y: 0 },
    popsource1: { type: 'popsource', x: 240, y: 0, parms: { constantrate: 900, life: 4, lifevar: 1, initvel: 'add', v: [1.2, 5, 0], variance: [0.8, 0.8, 0.8] } },
    popwind1: { type: 'popwind', x: 240, y: 70, parms: { wind: [0.8, 0, 0.6], airresist: 0.3, amp: 2, swirlsize: 0.6 }, inputs: ['popsource1'] },
    popattract1: { type: 'popattract', x: 240, y: 140, parms: { goal: [1.2, 2.2, 0], strength: 4, radius: 0.6 }, inputs: ['popwind1'] },
    popcolor1: { type: 'popcolor', x: 240, y: 210, parms: { rampby: 'speed', speedmax: 7 }, inputs: ['popattract1'] },
    popsolver1: { type: 'popsolver', x: 60, y: 290, inputs: ['popobject1', null, 'popcolor1'] },
    gravity1: { type: 'gravity', x: 60, y: 360, inputs: ['popsolver1'] },
    staticobject1: { type: 'staticobject', x: 240, y: 360, parms: { geosource: 'input1', bounce: 0.35, friction: 0.15 } },
    groundplane1: { type: 'groundplane', x: 420, y: 360, parms: { bounce: 0.3, friction: 0.3 } },
    merge1: { type: 'merge', x: 150, y: 440, inputs: ['gravity1', 'staticobject1', 'groundplane1'] },
    output: { type: 'output', x: 150, y: 510, inputs: ['merge1'] },
  });

examples['MPM snow'] = (s) => {
  buildObject(s, 'ground', { grid: { type: 'grid', x: 0, y: 0, parms: { size: [3.2, 1.6], rows: 2, cols: 2 } } }, {}, { x: 0, y: 100 });
  buildObject(s, 'mpm_snow', {
    ball: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.35, 0.35, 0.35], t: [-0.7, 0.9, 0], rows: 16, cols: 24 } },
    mpmsource1: { type: 'mpmsource', x: 0, y: 70, parms: { material: 'snow', v: [2, -6, 0], stretch: 0.005 }, inputs: ['ball'] },
    container: { type: 'mpmcontainer', x: 200, y: 70, parms: { t: [0, 1, 0], size: [3.2, 2, 1.6] } },
    mpmsolver1: { type: 'mpmsolver', x: 0, y: 150, inputs: ['mpmsource1', '', 'container'] },
    mpmsurface1: { type: 'mpmsurface', x: 0, y: 220, inputs: ['mpmsolver1'] },
  });
};

examples['FLIP whitewater'] = (s) =>
  buildObject(s, 'whitewater', {
    source: { type: 'box', x: 0, y: 0, parms: { size: [0.8, 1.4, 1.4], t: [-0.95, 0.75, 0] } },
    flipsolver1: { type: 'flipsolver', x: 0, y: 70, parms: { size: [2.8, 2, 1.4], particlesep: 0.06 }, inputs: ['source'] },
    surface: { type: 'particlefluidsurface', x: 0, y: 140, inputs: ['flipsolver1'] },
    water: { type: 'color', x: 0, y: 210, parms: { color: [0.2, 0.45, 0.9] }, inputs: ['surface'] },
    whitewatersolver1: { type: 'whitewatersolver', x: 200, y: 140, inputs: ['flipsolver1'] },
    merge1: { type: 'merge', x: 100, y: 280, inputs: ['water', 'whitewatersolver1'] },
  });

const SAND_PILE = {
  column: { type: 'tube', x: 0, y: 0, parms: { rad1: 0.3, rad2: 0.3, height: 1.4, t: [0, 0.75, 0], cols: 24 } },
  grains: { type: 'vellumconstraints_grain', x: 0, y: 70, parms: { particlesep: 0.06 }, inputs: ['column'] },
  vellumsolver1: { type: 'vellumsolver', x: 0, y: 140, parms: { substeps: 8, iterations: 12, friction: 0.5 }, inputs: ['grains'] },
};

examples['Grain pile'] = (s) =>
  buildObject(s, 'grain_pile', {
    ...SAND_PILE,
    tint: { type: 'attribwrangle', x: 0, y: 210, inputs: ['vellumsolver1'], parms: { snippet: '@Cd = lerp([0.62, 0.5, 0.32], [0.95, 0.82, 0.55], rand(@ptnum));' } },
    ground: { type: 'grid', x: 200, y: 210, parms: { size: [4, 4], rows: 2, cols: 2 } },
    gray: { type: 'color', x: 200, y: 280, parms: { color: [0.45, 0.45, 0.48] }, inputs: ['ground'] },
    merge1: { type: 'merge', x: 100, y: 350, inputs: ['tint', 'gray'] },
  });

// ================================================================================ shelf tools

const tool = (shelf: string, label: string, icon: string, requires: string, run: (app: App) => void) => registerShelfTool({ shelf, label, icon, requires: 'sop/' + requires, run });
tool('Particles', 'POP Network (DOP)', 'dopnet', 'dopnet', (app) => void appendToObject(app, 'dopnet'));
tool('MPM', 'MPM Configure Object', 'mpm', 'mpmsolver', (app) => appendChain(app, ['mpmsource'], ['mpmsolver'], ['mpmsurface']));
tool('MPM', 'MPM Snow Ball', 'mpm', 'mpmsolver', (app) => newObject(app, 'mpm_snow', {
  ball: { type: 'sphere', x: 0, y: 0, parms: { rad: [0.35, 0.35, 0.35], t: [0, 1, 0], rows: 16, cols: 24 } },
  mpmsource1: { type: 'mpmsource', x: 0, y: 70, parms: { material: 'snow' }, inputs: ['ball'] },
  mpmsolver1: { type: 'mpmsolver', x: 0, y: 140, inputs: ['mpmsource1'] },
  mpmsurface1: { type: 'mpmsurface', x: 0, y: 210, inputs: ['mpmsolver1'] },
}));
tool('Particle Fluids', 'Whitewater', 'flip', 'whitewatersolver', (app) => appendChain(app, ['whitewatersolver']));
tool('Grains', 'Grains from Object', 'grains', 'vellumconstraints_grain', (app) => appendChain(app, ['vellumconstraints_grain'], ['vellumsolver', { friction: 0.5 }]));
tool('Grains', 'Sand Pile', 'grains', 'vellumconstraints_grain', (app) => newObject(app, 'sandpile', SAND_PILE));
