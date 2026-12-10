// Rig builders: components (FK, IK, look-at, spline, constraints) appended to a rig graph, and the biped autorig.
import { Matrix4, Vector3 } from 'three';
import type { Geometry } from '../core/geometry.ts';
import { nameIndex, skelOf, worldOf, type Skel } from '../kinefx/skeleton.ts';
import { evalRig, type ControlDef, type Rig, type RigNode } from './graph.ts';

export const COLORS = { center: [1, 0.8, 0.2], l: [0.3, 0.6, 1], r: [1, 0.35, 0.3], lik: [0.45, 0.9, 1], rik: [1, 0.6, 0.3] };
const UP = new Vector3(0, 1, 0);
const T = (p: Vector3) => new Matrix4().makeTranslation(p.x, p.y, p.z);

export class RigBuilder {
  nodes: RigNode[];
  sk: Skel;
  idx: Map<string, number>;
  /** Rest world matrices of the joints. */
  R: Matrix4[];
  /** Skeleton height (control sizes scale with it). */
  H: number;
  minY: number;
  /** Rest world transform of every xform wire created so far. */
  private rest = new Map<string, Matrix4>();

  constructor(skel: Geometry, base?: Rig | null) {
    this.sk = skelOf(skel);
    this.idx = nameIndex(this.sk);
    this.R = worldOf(skel);
    const ys = Array.from({ length: skel.numPoints }, (_, i) => skel.P[i * 3 + 1]);
    this.minY = Math.min(...ys, 0);
    this.H = ys.length && Math.max(...ys) > Math.min(...ys) ? Math.max(...ys) - Math.min(...ys) : 1;
    this.nodes = base ? structuredClone(base.nodes) : [];
    if (base) for (const c of evalRig(base, skel).controls) this.rest.set(c.name + '.xform', new Matrix4().fromArray(c.xform));
  }
  rig(): Rig {
    return { version: 1, nodes: this.nodes };
  }
  node(name: string): RigNode | undefined {
    return this.nodes.find((n) => n.name === name.replace(/\.\w+$/, ''));
  }
  add(n: RigNode): string {
    const base = n.name.replace(/\W+/g, '_') || 'node';
    let name = base;
    for (let i = 2; this.node(name); i++) name = base + i;
    this.nodes.push({ ...n, name });
    return name;
  }
  j(name: string): number {
    const j = this.idx.get(name);
    if (j === undefined) throw new Error(`No joint named "${name}"`);
    return j;
  }
  pos(j: number): Vector3 {
    return new Vector3().setFromMatrixPosition(this.R[j]);
  }
  /** Direction `d` (world) in the rest frame of `m`. */
  local(m: Matrix4, d: Vector3): number[] {
    return d.clone().applyMatrix4(new Matrix4().extractRotation(m).invert()).normalize().toArray();
  }
  /** Bone direction of a joint at rest (toward its first child), else up. */
  boneDir(j: number): Vector3 {
    const c = this.sk.children[j][0];
    const d = c === undefined ? UP.clone() : this.pos(c).sub(this.pos(j));
    return d.lengthSq() > 1e-12 ? d.normalize() : UP.clone();
  }
  /** Wire of an existing control (`name.xform`), or null. */
  controlWire(name: string): string | null {
    return this.node(name)?.op === 'TransformObject' ? `${name}.xform` : null;
  }
  /** GetJoint node: the joint's world transform at this point of the graph. */
  getJoint(name: string): string {
    const w = this.add({ name: 'get_' + name, op: 'GetJoint', joint: name }) + '.xform';
    this.rest.set(w, this.R[this.j(name)]);
    return w;
  }
  /** TransformObject control with rest world transform `world`, parented to the xform wire `parent` (or the rig origin). */
  control(name: string, parent: string | null, world: Matrix4, def: ControlDef): string {
    const P = parent ? this.rest.get(parent) : null;
    if (parent && !P) throw new Error(`Unknown control parent "${parent}"`);
    const rest = P ? P.clone().invert().multiply(world) : world.clone();
    const w = this.add({ name, op: 'TransformObject', in: parent ? { parent } : {}, rest: rest.toArray(), control: def }) + '.xform';
    this.rest.set(w, world.clone());
    return w;
  }
  restOf(wire: string): Matrix4 | undefined {
    return this.rest.get(wire);
  }
}

type Look = { group: string; size: number; color: number[] };

// ------------------------------------------------------------------------------- components

type Run = { joints: string[]; xforms: string[] };
const fkOp = (b: RigBuilder, r: Run) => b.add({ name: 'fk_' + r.joints[0], op: 'FK', joints: r.joints, in: { xforms: r.xforms } });

/**
 * FK controls for joints (any order; sorted parent first). A joint's control is parented to its parent joint's control
 * when that is in the set, else to `parent` (first joint) or a GetJoint of the parent joint. Parent → child runs share
 * one FK node. With `withOps` each run's FK node is added before the next run starts (so its GetJoint sees the result);
 * without, callers add them with fkOps after other solvers.
 */
export function fkControls(b: RigBuilder, joints: string[], o: Look & { parent?: string | null }, withOps = true): { ctl: Map<string, string>; runs: Run[] } {
  const rank = new Map(b.sk.order.map((j, i) => [j, i]));
  const js = [...new Set(joints.map((n) => b.j(n)))].sort((x, y) => rank.get(x)! - rank.get(y)!);
  const ctl = new Map<string, string>(), runs: Run[] = [];
  js.forEach((j, k) => {
    const name = b.sk.names[j], pj = b.sk.parent[j], pn = pj >= 0 ? b.sk.names[pj] : null, run = runs[runs.length - 1];
    const cont = !!run && pn === run.joints[run.joints.length - 1];
    if (run && !cont && withOps) fkOp(b, run);
    const parent = (pn && ctl.get(pn)) ?? (k === 0 && o.parent !== undefined ? o.parent : pn ? b.getJoint(pn) : null);
    const w = b.control(name + '_fk', parent, b.R[j], { shape: 'circle', size: o.size, color: o.color, channels: 'r', group: o.group, axis: b.local(b.R[j], b.boneDir(j)) });
    ctl.set(name, w);
    if (cont) run.joints.push(name), run.xforms.push(w);
    else runs.push({ joints: [name], xforms: [w] });
  });
  if (runs.length && withOps) fkOp(b, runs[runs.length - 1]);
  return { ctl, runs };
}

export const fkOps = (b: RigBuilder, runs: Run[]): string[] => runs.map((r) => fkOp(b, r));

export const fkComponent = (b: RigBuilder, joints: string[], o: Look & { parent?: string | null }): Map<string, string> => fkControls(b, joints, o).ctl;

/** Pole position: beyond the middle joint, away from the root→tip line (or along `fallback` for straight chains). */
function polePos(b: RigBuilder, a: number, m: number, t: number, fallback: Vector3): Vector3 {
  const A = b.pos(a), B = b.pos(m), C = b.pos(t), ac = C.clone().sub(A), len = A.distanceTo(B) + B.distanceTo(C);
  const d = B.clone().sub(A.clone().addScaledVector(ac, ac.lengthSq() > 1e-12 ? B.clone().sub(A).dot(ac) / ac.lengthSq() : 0));
  if (d.length() < 1e-3 * len) d.copy(fallback); // any real bend keeps its plane, so the rest pose solves to itself
  return B.addScaledVector(d.normalize(), len * 0.6);
}

/**
 * IK goal (+ pole) controls and the solver: TwoBoneIK for 2 bones, MultiBoneIK (FABRIK) for longer chains.
 * The goal sits on the tip joint and also orients it.
 */
export function ikComponent(b: RigBuilder, tip: string, o: Look & { name: string; parent: string | null; bones?: number; pole?: boolean; fallback?: Vector3; poleColor?: number[]; poleName?: string }): { goal: string; pole: string | null; op: string; chain: string[] } {
  const t = b.j(tip), chain = [t];
  for (let k = 0; k < (o.bones ?? 2); k++) {
    const p = b.sk.parent[chain[0]];
    if (p < 0) throw new Error(`"${tip}" has fewer than ${o.bones ?? 2} parent bones`);
    chain.unshift(p);
  }
  const names = chain.map((j) => b.sk.names[j]);
  const goal = b.control(o.name + '_ik', o.parent, b.R[t], { shape: 'box', size: o.size, color: o.color, channels: 'tr', group: o.group });
  let pole: string | null = null;
  if (o.pole !== false) {
    const mid = chain[chain.length >> 1], pp = polePos(b, chain[0], mid, t, o.fallback ?? new Vector3(0, 0, 1));
    pole = b.control(o.poleName ?? o.name + '_pole', o.parent, T(pp), { shape: 'arrow', size: o.size * 0.8, color: o.poleColor ?? o.color, channels: 't', group: o.group, axis: b.pos(mid).sub(pp).normalize().toArray() });
  }
  const io: Record<string, string> = pole ? { goal, pole } : { goal };
  const op = names.length === 3
    ? b.add({ name: 'ik_' + o.name, op: 'TwoBoneIK', joint: tip, orient: true, in: io })
    : b.add({ name: 'ik_' + o.name, op: 'MultiBoneIK', joints: names, orient: true, in: io });
  return { goal, pole, op, chain: names };
}

/** Look-at: a target control `dist` along `aim` (world) from the joint; the joint's aim axis is `aim` at rest. */
export function lookAtComponent(b: RigBuilder, joint: string, o: Look & { name: string; parent: string | null; aim: Vector3; dist: number; weight?: string }): string {
  const j = b.j(joint), aim = o.aim.clone().normalize();
  const target = b.control(o.name, o.parent, T(b.pos(j).addScaledVector(aim, o.dist)), { shape: 'sphere', size: o.size, color: o.color, channels: 't', group: o.group });
  return b.add({ name: 'lookat_' + joint, op: 'LookAt', joint, axis: b.local(b.R[j], aim), in: o.weight ? { target, weight: o.weight } : { target } });
}

/** Spline IK over a parent→child chain with `count` controls spread along it; the last control orients the tip. */
export function splineComponent(b: RigBuilder, joints: string[], o: Look & { name: string; parent?: string | null; count?: number }): { controls: string[]; op: string } {
  const chain = joints.map((n) => b.j(n));
  for (let k = 1; k < chain.length; k++) if (b.sk.parent[chain[k]] !== chain[k - 1]) throw new Error(`Spline chain: "${joints[k]}" is not a child of "${joints[k - 1]}"`);
  if (chain.length < 2) throw new Error('Spline IK needs at least 2 joints');
  const pts = chain.map((j) => b.pos(j)), cum = [0];
  for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + pts[k].distanceTo(pts[k - 1]));
  const n = Math.max(2, o.count ?? 3), total = cum[cum.length - 1], pr = b.sk.parent[chain[0]];
  const parent = o.parent !== undefined ? o.parent : pr >= 0 ? b.getJoint(b.sk.names[pr]) : null;
  // with a control per joint the curve passes through every joint, so the rest pose is exact; fewer controls spread by arc length
  // shortcut: with fewer controls than joints, bent rest chains shift slightly at rest; store per-joint rest offsets from the curve if that matters
  const onJoints = n >= pts.length, count = onJoints ? pts.length : n;
  const controls = Array.from({ length: count }, (_, i) => {
    const s = onJoints ? cum[i] : (i / (count - 1)) * total;
    let k = 1;
    while (k < pts.length - 1 && cum[k] < s) k++;
    const d = pts[k].clone().sub(pts[k - 1]), tan = d.lengthSq() > 1e-12 ? d.clone().normalize() : UP.clone();
    const world = onJoints ? b.R[chain[i]] : i === 0 ? b.R[chain[0]] : i === count - 1 ? b.R[chain[chain.length - 1]] : T(pts[k - 1].clone().addScaledVector(d, (s - cum[k - 1]) / (cum[k] - cum[k - 1] || 1)));
    const label = i === 0 ? 'base' : i === count - 1 ? 'top' : count > 3 ? `mid${i}` : 'mid';
    return b.control(`${o.name}_${label}`, parent, world, { shape: 'circle', size: o.size, color: o.color, channels: 'tr', group: o.group, axis: b.local(world, tan) });
  });
  return { controls, op: b.add({ name: 'spline_' + o.name, op: 'SplineIK', joints, orient: true, in: { controls } }) };
}

/** Parent / point / orient constraint of a joint to a control (existing, or a new one on the joint). */
export function constraintComponent(b: RigBuilder, kind: 'parent' | 'point' | 'orient', joint: string, o: Look & { target: string; parent: string | null }): string {
  const j = b.j(joint);
  const target = o.target ? b.controlWire(o.target) : b.control(joint + '_' + kind, o.parent, b.R[j], { shape: 'box', size: o.size, color: o.color, channels: 'tr', group: o.group });
  if (!target) throw new Error(`No control named "${o.target}"`);
  const rest = b.restOf(target)!;
  const offset = (kind === 'point' ? T(b.pos(j).sub(new Vector3().setFromMatrixPosition(rest))) : rest.clone().invert().multiply(b.R[j])).toArray();
  const op = { parent: 'ParentConstraint', point: 'PointConstraint', orient: 'OrientConstraint' }[kind];
  return b.add({ name: `${kind}_${joint}`, op, joint, offset, in: { target } });
}

// ------------------------------------------------------------------------------- biped autorig

type Side = { clavicle: number; upperarm: number; forearm: number; hand: number; thigh: number; shin: number; foot: number; toe: number };
export type Roles = { hips: number; spine: number[]; neck: number; head: number; l: Side; r: Side };

// joint names without side markers, separators and trailing digits (test character, Mixamo-, Unreal-style rigs)
const ROLE: [keyof Side | 'hips' | 'neck' | 'head', RegExp][] = [
  ['hips', /^(hips?|pelvis|cog)$/], ['neck', /^neck$/], ['head', /^head$/],
  ['clavicle', /^(clavicle|shoulder|collar|collarbone)$/], ['upperarm', /^(upperarm|uparm|arm|humerus)$/], ['forearm', /^(forearm|lowerarm|elbow)$/], ['hand', /^(hand|wrist)$/],
  ['thigh', /^(thigh|upleg|upperleg|femur)$/], ['shin', /^(shin|calf|leg|lowerleg|knee)$/], ['foot', /^(foot|ankle)$/], ['toe', /^(toe|toes|toebase|ball)$/],
];

/** Side ('l' / 'r' / '') and the rest of a joint name: l_arm, L_Arm, LeftArm, mixamorig:LeftArm, arm_l, arm.L … */
export function sideOf(name: string): ['l' | 'r' | '', string] {
  const s = name.replace(/^.*[:|]/, '');
  let m = /^(left|right|l|r)[_.\s-]+(.+)$/i.exec(s) ?? /^(Left|Right|L|R)([A-Z].*)$/.exec(s);
  if (m) return [m[1][0].toLowerCase() as 'l' | 'r', m[2]];
  m = /^(.+?)[_.\s-]+(left|right|l|r)$/i.exec(s);
  return m ? [m[2][0].toLowerCase() as 'l' | 'r', m[1]] : ['', s];
}

export function findRoles(sk: Skel): Roles {
  const side = (): Side => ({ clavicle: -1, upperarm: -1, forearm: -1, hand: -1, thigh: -1, shin: -1, foot: -1, toe: -1 });
  const r: Roles = { hips: -1, spine: [], neck: -1, head: -1, l: side(), r: side() };
  for (const j of sk.order) {
    const [sd, rest] = sideOf(sk.names[j]), base = rest.toLowerCase().replace(/[\s_.-]+/g, '').replace(/\d+$/, '');
    const hit = ROLE.find(([, re]) => re.test(base));
    if (!hit) continue;
    const role = hit[0];
    if (sd && role in r[sd]) {
      const s = r[sd] as Record<string, number>;
      if (s[role] < 0) s[role] = j;
    } else if (!sd && (role === 'hips' || role === 'neck' || role === 'head') && r[role] < 0) r[role] = j;
  }
  if (r.hips < 0) r.hips = sk.order.find((j) => sk.parent[j] < 0 && sk.children[j].length) ?? -1;
  // spine: joints strictly between the hips and the neck (or the clavicles' parent)
  const top = r.neck >= 0 ? r.neck : r.l.clavicle >= 0 ? r.l.clavicle : r.l.upperarm;
  if (top >= 0 && r.hips >= 0) {
    const path: number[] = [];
    let p = sk.parent[top];
    while (p >= 0 && p !== r.hips) path.unshift(p), (p = sk.parent[p]);
    if (p === r.hips) r.spine = path;
  }
  return r;
}

export type AutorigOpts = { root: boolean; spine: 'off' | 'fk' | 'spline'; head: boolean; arms: boolean; legs: boolean; ikfk: number; scale: number };

/** Biped rig from joint names: root/COG, spine FK or spline, neck FK + head look-at, arm and leg FK/IK with poles and switches. */
export function autorig(skel: Geometry, o: AutorigOpts): { rig: Rig; warnings: string[]; roles: Roles } {
  const b = new RigBuilder(skel), sk = b.sk, ro = findRoles(sk), warn: string[] = [], s = (b.H / 1.8) * o.scale, nm = (j: number) => sk.names[j];
  const ls = ro.l.upperarm >= 0 && ro.r.upperarm >= 0 ? [ro.l.upperarm, ro.r.upperarm] : [ro.l.thigh, ro.r.thigh];
  const fwd = ls[0] >= 0 && ls[1] >= 0 ? b.pos(ls[0]).sub(b.pos(ls[1])).cross(UP) : new Vector3(0, 0, 1);
  if (fwd.lengthSq() < 1e-12) fwd.set(0, 0, 1);
  fwd.normalize();
  if (ro.hips < 0) throw new Error('No joints to rig');
  let root: string | null = null, cog: string | null = null;
  if (o.root) {
    const hp = b.pos(ro.hips);
    root = b.control('root', null, T(new Vector3(hp.x, b.minY, hp.z)), { shape: 'circle', size: 0.5 * s, color: COLORS.center, channels: 'tr', group: 'Root', axis: [0, 1, 0] });
    const sr = sk.order[0];
    if (sr !== ro.hips && sk.parent[sr] < 0) constraintComponent(b, 'parent', nm(sr), { target: 'root', parent: null, group: 'Root', size: 0, color: COLORS.center });
    cog = b.control('cog', root, b.R[ro.hips], { shape: 'box', size: 0.14 * s, color: COLORS.center, channels: 'tr', group: 'Root' });
    b.add({ name: 'fk_cog', op: 'FK', joints: [nm(ro.hips)], in: { xforms: [cog] } });
  }
  const spine = ro.spine.map(nm);
  let splineNeck = false;
  if (o.spine !== 'off' && !spine.length) warn.push('No spine joints between the hips and the neck');
  else if (o.spine === 'fk') fkComponent(b, spine, { group: 'Spine', size: 0.11 * s, color: COLORS.center });
  else if (o.spine === 'spline') {
    const chain = ro.neck >= 0 ? [...spine, nm(ro.neck)] : spine;
    if (chain.length < 2) warn.push('Spline spine needs 2+ joints');
    else splineComponent(b, chain, { name: 'spine', group: 'Spine', size: 0.11 * s, color: COLORS.center, count: chain.length }), (splineNeck = ro.neck >= 0);
  }
  if (o.head) {
    if (ro.neck < 0) warn.push('No neck joint');
    // on a spline spine the neck FK control rides on the spline's neck (position and top-control rotation)
    else fkComponent(b, [nm(ro.neck)], { group: 'Head', size: 0.06 * s, color: COLORS.center, ...(splineNeck ? { parent: b.getJoint(nm(ro.neck)) } : {}) });
    if (ro.head < 0) warn.push('No head joint');
    else {
      const weight = b.add({ name: 'head_lookat', op: 'Parm', def: 1, min: 0, max: 1, label: 'Head Look-At', group: 'Head' }) + '.value';
      lookAtComponent(b, nm(ro.head), { name: 'head_aim', parent: cog ?? root, aim: fwd, dist: 0.35 * b.H, weight, group: 'Head', size: 0.03 * s, color: COLORS.center });
    }
  }
  // shortcut: limbs must be direct 3-joint chains (twist joints between them are skipped with a warning); use MultiBoneIK chains if rigs need them
  const limb = (side: 'l' | 'r', kind: 'arm' | 'leg', js: number[], size: number) => {
    const label = `${side === 'l' ? 'Left' : 'Right'} ${kind === 'arm' ? 'Arm' : 'Leg'}`, name = `${side}_${kind}`;
    if (js.some((j) => j < 0) || sk.parent[js[2]] !== js[1] || sk.parent[js[1]] !== js[0]) return void warn.push(`No ${label.toLowerCase()} chain (3 joints, parent → child)`);
    const look = { group: label, size, color: COLORS[side] }, chain = js.map(nm);
    // IK runs on the incoming pose and FK after it, so neither leaks into the other; Blend switches between the two
    const fk = fkControls(b, chain, look, false);
    const ik = ikComponent(b, chain[2], { ...look, name: `${side}_${kind === 'arm' ? 'hand' : 'foot'}`, poleName: name + '_pole', color: COLORS[`${side}ik`], poleColor: COLORS[side], parent: root, fallback: kind === 'arm' ? fwd.clone().negate() : fwd });
    const [fkop] = fkOps(b, fk.runs);
    const parm = b.add({ name: name + '_ikfk', op: 'Parm', def: o.ikfk, min: 0, max: 1, label: `${label} IK/FK`, group: label });
    const w = b.add({ name: name + '_ikfk_clamp', op: 'Math', fn: 'clamp', in: { a: parm + '.value', b: 0, c: 1 } }) + '.value';
    b.add({ name: 'blend_' + name, op: 'Blend', joints: chain, in: { a: fkop + '.pose', b: ik.op + '.pose', w } });
    for (const wire of fk.ctl.values()) b.node(wire)!.control!.switch = { w, mode: 'fk' };
    for (const wire of [ik.goal, ik.pole]) if (wire) b.node(wire)!.control!.switch = { w, mode: 'ik' };
  };
  for (const side of ['l', 'r'] as const) {
    const r = ro[side];
    if (o.arms) {
      if (r.clavicle >= 0 && sk.parent[r.upperarm] === r.clavicle) fkComponent(b, [nm(r.clavicle)], { group: `${side === 'l' ? 'Left' : 'Right'} Arm`, size: 0.05 * s, color: COLORS[side] });
      limb(side, 'arm', [r.upperarm, r.forearm, r.hand], 0.045 * s);
    }
    if (o.legs) {
      limb(side, 'leg', [r.thigh, r.shin, r.foot], 0.065 * s);
      if (r.toe >= 0 && sk.parent[r.toe] === r.foot) fkComponent(b, [nm(r.toe)], { group: `${side === 'l' ? 'Left' : 'Right'} Leg`, size: 0.04 * s, color: COLORS[side] });
    }
  }
  return { rig: b.rig(), warnings: warn, roles: ro };
}
