// APEX-style rig graphs: typed nodes evaluated per frame on a KineFX skeleton.
// A rig is plain JSON in the skeleton's detail (`apex:rig`), so it flows through SOPs like a packed rig.
//  - Nodes run in list order; an input is a literal or a wire "node.port" (a wired node is evaluated first).
//  - The pose (world matrices of all joints, starting from the input skeleton) is shared state: GetJoint reads it,
//    solver nodes (FK, IK, LookAt, SplineIK, constraints, Blend) write joints and carry their descendants along.
//  - Port types: `xform` Matrix4 (rig space), `value` number, `pose` Matrix4[] (snapshot after the node ran).
//  - TransformObject nodes are the animator controls: xform = parent · rest · TRS(<name>_t, <name>_r).
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { composeSRT, P, type Node, type ParmDef } from '../core/scene.ts';
import type { Geometry } from '../core/geometry.ts';
import { blendMatrix, fk, localsOf, nameIndex, skelOf, worldOf, type Skel } from '../kinefx/skeleton.ts';
import { twoBoneIK } from '../kinefx/skin.ts';

export const RIG_KEY = 'apex:rig';
export const CONTROLS_KEY = 'apex:controls';

export type Shape = 'circle' | 'box' | 'sphere' | 'arrow';
export type ControlDef = {
  shape: Shape;
  size: number;
  color: number[];
  /** Animatable channels: translate, rotate or both. */
  channels: 't' | 'r' | 'tr';
  /** Parameter folder on Rig Evaluate (the component). */
  group: string;
  /** Shape axis in control space (circle normal, arrow direction). */
  axis?: number[];
  /** FK/IK switch weight wire: FK controls hide at weight 1, IK controls at weight 0. */
  switch?: { w: string; mode: 'fk' | 'ik' };
};
export type Input = string | string[] | number | number[];
export type RigNode = {
  name: string;
  op: string;
  in?: Record<string, Input>;
  joint?: string;
  joints?: string[];
  /** TransformObject: rest transform relative to the parent (16, column-major) and drawing info. */
  rest?: number[];
  control?: ControlDef;
  /** Constraints: joint relative to the target at rest (16). */
  offset?: number[];
  /** LookAt: aim / up axes in joint space. */
  axis?: number[];
  upaxis?: number[];
  /** IK / SplineIK: the tip joint takes the goal's (last control's) rotation. */
  orient?: boolean;
  iterations?: number;
  fn?: 'add' | 'sub' | 'mul' | 'lerp' | 'clamp';
  /** Parm: default, range, label and parameter folder. */
  def?: number;
  min?: number;
  max?: number;
  label?: string;
  group?: string;
};
export type Rig = { version: 1; nodes: RigNode[] };
/** A control after evaluation (stored in the Rig Evaluate output detail for drawing and picking). */
export type EvalControl = ControlDef & { name: string; xform: number[]; space: number[]; hidden?: boolean };

type Ctx = { sk: Skel; idx: Map<string, number>; W: Matrix4[]; parms: Record<string, any>; controls: EvalControl[] };
type Op = (n: RigNode, get: (port: string) => any, c: Ctx) => Record<string, unknown>;

const IDENT = new Matrix4().elements;
const pos = (m: Matrix4) => new Vector3().setFromMatrixPosition(m);
const num = (v: unknown, d = 0): number => (typeof v === 'number' ? v : typeof v === 'boolean' ? +v : d);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const snap = (c: Ctx) => c.W.map((m) => m.clone());
const toMat = (v: unknown): Matrix4 =>
  v instanceof Matrix4 ? v : Array.isArray(v) && v.length === 16 ? new Matrix4().fromArray(v) : Array.isArray(v) && v.length === 3 ? new Matrix4().makeTranslation(v[0], v[1], v[2]) : new Matrix4();
const toVec = (v: unknown): Vector3 => (v instanceof Matrix4 ? pos(v) : Array.isArray(v) ? new Vector3(+v[0] || 0, +v[1] || 0, +v[2] || 0) : new Vector3());

function J(c: Ctx, name?: string): number {
  const j = name === undefined ? undefined : c.idx.get(name);
  if (j === undefined) throw new Error(`Rig joint "${name}" is not in the skeleton`);
  return j;
}

function subtree(sk: Skel, j: number): number[] {
  const out = [j];
  for (let i = 0; i < out.length; i++) out.push(...sk.children[out[i]]);
  return out;
}

/** Sets a joint's world matrix; descendants keep their local transforms. */
function moveJoint(c: Ctx, j: number, m: Matrix4): void {
  const d = m.clone().multiply(c.W[j].clone().invert());
  for (const k of subtree(c.sk, j)) c.W[k] = k === j ? m.clone() : d.clone().multiply(c.W[k]);
}

function turnJoint(c: Ctx, j: number, q: Quaternion, pivot: Vector3): void {
  const r = new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z).multiply(new Matrix4().makeRotationFromQuaternion(q)).multiply(new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z));
  moveJoint(c, j, r.multiply(c.W[j]));
}

/** The joint keeps its position and takes the rotation of `m`. */
function orientTo(c: Ctx, j: number, m: Matrix4): void {
  moveJoint(c, j, new Matrix4().extractRotation(m).setPosition(pos(c.W[j])));
}

/** Rotates each chain joint so the next one lands on `p[k + 1]` (bone lengths must match). */
function aimChain(c: Ctx, chain: number[], p: Vector3[]): void {
  for (let k = 0; k + 1 < chain.length; k++) {
    const a = pos(c.W[chain[k]]), cur = pos(c.W[chain[k + 1]]).sub(a), want = p[k + 1].clone().sub(a);
    if (cur.lengthSq() < 1e-14 || want.lengthSq() < 1e-14) continue;
    turnJoint(c, chain[k], new Quaternion().setFromUnitVectors(cur.normalize(), want.normalize()), a);
  }
}

/** FABRIK on positions (root fixed), then interior joints are swung toward the pole about their neighbours' line. */
export function fabrik(pts: Vector3[], goal: Vector3, pole: Vector3 | null, iterations = 20, tol = 1e-6): Vector3[] {
  const n = pts.length - 1, p = pts.map((v) => v.clone()), len = pts.slice(1).map((v, i) => v.distanceTo(pts[i])), root = pts[0].clone(), t = new Vector3();
  if (root.distanceTo(goal) >= len.reduce((s, l) => s + l, 0)) {
    const d = goal.clone().sub(root).normalize();
    for (let i = 1; i <= n; i++) p[i].copy(p[i - 1]).addScaledVector(d, len[i - 1]);
    return p;
  }
  for (let it = 0; it < iterations && p[n].distanceTo(goal) > tol; it++) {
    p[n].copy(goal);
    for (let i = n - 1; i >= 0; i--) t.subVectors(p[i], p[i + 1]).normalize(), p[i].copy(p[i + 1]).addScaledVector(t, len[i]);
    p[0].copy(root);
    for (let i = 1; i <= n; i++) t.subVectors(p[i], p[i - 1]).normalize(), p[i].copy(p[i - 1]).addScaledVector(t, len[i - 1]);
  }
  if (pole)
    for (let i = 1; i < n; i++) {
      const ax = p[i + 1].clone().sub(p[i - 1]);
      if (ax.lengthSq() < 1e-14) continue;
      ax.normalize();
      const a = p[i].clone().sub(p[i - 1]), b = pole.clone().sub(p[i - 1]);
      a.addScaledVector(ax, -a.dot(ax));
      b.addScaledVector(ax, -b.dot(ax));
      if (a.lengthSq() < 1e-14 || b.lengthSq() < 1e-14) continue;
      const ang = Math.atan2(t.crossVectors(a, b).dot(ax), a.dot(b));
      p[i].sub(p[i - 1]).applyAxisAngle(ax, ang).add(p[i - 1]);
    }
  return p;
}

/** Catmull-Rom polyline through `pts` (ends clamped). */
export function catmullRom(pts: Vector3[], per = 16): Vector3[] {
  const out = [pts[0].clone()], cr = (a: number, b: number, c: number, d: number, t: number) => 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t * t * t);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[i], c = pts[i + 1], d = pts[Math.min(pts.length - 1, i + 2)];
    for (let s = 1; s <= per; s++) out.push(new Vector3(cr(a.x, b.x, c.x, d.x, s / per), cr(a.y, b.y, c.y, d.y, s / per), cr(a.z, b.z, c.z, d.z, s / per)));
  }
  return out;
}

/** Points on a polyline, the first at its start, each `lens[k]` (straight-line) after the previous; past the end it extrapolates. */
export function placeOnCurve(poly: Vector3[], lens: number[]): Vector3[] {
  const out = [poly[0].clone()];
  let seg = 1;
  for (const len of lens) {
    const c = out[out.length - 1];
    while (seg < poly.length - 1 && poly[seg].distanceTo(c) < len) seg++;
    const a = poly[seg - 1], d = poly[seg].clone().sub(a), f = a.clone().sub(c);
    const A = d.lengthSq(), B = 2 * f.dot(d), C = f.lengthSq() - len * len, disc = B * B - 4 * A * C;
    out.push(a.clone().addScaledVector(d, A > 1e-14 && disc >= 0 ? (-B + Math.sqrt(disc)) / (2 * A) : 0));
  }
  return out;
}

/** Constraints keep the rest relationship `offset`: parent / orient in target space, point as a world-space translation. */
function constrain(kind: 'parent' | 'point' | 'orient'): Op {
  return (n, get, c) => {
    const j = J(c, n.joint), w = clamp01(num(get('w'), 1)), cur = c.W[j], tgt = toMat(get('target')), off = new Matrix4().fromArray(n.offset ?? IDENT);
    const want = kind === 'point' ? cur.clone().setPosition(pos(tgt).add(pos(off))) : tgt.clone().multiply(off);
    let m = blendMatrix(cur, want, w);
    if (kind !== 'parent') {
      const tc = new Vector3(), qc = new Quaternion(), sc = new Vector3(), tw = new Vector3(), qw = new Quaternion();
      cur.decompose(tc, qc, sc);
      want.decompose(tw, qw, new Vector3());
      m = new Matrix4().compose(kind === 'point' ? tc.lerp(tw, w) : tc, kind === 'orient' ? qc.slerp(qw, w) : qc, sc);
    }
    moveJoint(c, j, m);
    return { xform: m.clone(), pose: snap(c) };
  };
}

export const OPS: Record<string, Op> = {
  /** A rig parameter (e.g. an FK/IK switch) promoted to Rig Evaluate. */
  Parm: (n, _, c) => ({ value: num(c.parms[n.name], n.def ?? 0) }),
  /** Current world transform of a joint at this point of the graph. */
  GetJoint: (n, _, c) => ({ xform: c.W[J(c, n.joint)].clone() }),
  TransformObject: (n, get, c) => {
    const ch = n.control?.channels ?? 'tr', z = [0, 0, 0];
    const t = ch.includes('t') ? c.parms[n.name + '_t'] ?? z : z, r = ch.includes('r') ? c.parms[n.name + '_r'] ?? z : z;
    const space = toMat(get('parent')).clone().multiply(new Matrix4().fromArray(n.rest ?? IDENT));
    const xform = space.clone().multiply(composeSRT(t, r, [1, 1, 1]));
    if (n.control) c.controls.push({ ...n.control, name: n.name, xform: xform.toArray(), space: space.toArray() });
    return { xform, space };
  },
  /** FK chain: each joint takes the world transform of its control. */
  FK: (n, get, c) => {
    const xs = (get('xforms') ?? []) as Matrix4[];
    (n.joints ?? []).forEach((jn, k) => xs[k] && moveJoint(c, J(c, jn), toMat(xs[k])));
    return { pose: snap(c) };
  },
  /** Two-bone IK on the tip's parent and grandparent; the bend plane goes through the pole. */
  TwoBoneIK: (n, get, c) => {
    const tip = J(c, n.joint), goal = get('goal'), pole = get('pole');
    if (goal === undefined) throw new Error(`${n.name}: no goal`);
    c.W = twoBoneIK(c.sk, c.W, tip, toVec(goal), pole === undefined ? null : toVec(pole), num(get('twist')), true);
    if (n.orient && goal instanceof Matrix4) orientTo(c, tip, goal);
    return { pose: snap(c), xform: c.W[tip].clone() };
  },
  /** FABRIK over a chain of any length (root → tip). */
  MultiBoneIK: (n, get, c) => {
    const chain = (n.joints ?? []).map((jn) => J(c, jn)), goal = get('goal'), pole = get('pole');
    if (chain.length < 2 || goal === undefined) throw new Error(`${n.name}: needs a chain of 2+ joints and a goal`);
    const tip = chain[chain.length - 1], tipRot = c.W[tip].clone();
    aimChain(c, chain, fabrik(chain.map((j) => pos(c.W[j])), toVec(goal), pole === undefined ? null : toVec(pole), n.iterations ?? 20));
    orientTo(c, tip, n.orient && goal instanceof Matrix4 ? goal : tipRot);
    return { pose: snap(c), xform: c.W[tip].clone() };
  },
  /** Rotates a joint so its aim axis points at the target (optionally rolling its up axis toward `up`). */
  LookAt: (n, get, c) => {
    const j = J(c, n.joint), p = pos(c.W[j]), rot = new Matrix4().extractRotation(c.W[j]);
    const cur = new Vector3().fromArray(n.axis ?? [0, 0, 1]).applyMatrix4(rot).normalize(), want = toVec(get('target')).sub(p);
    if (want.lengthSq() < 1e-14) return { xform: c.W[j].clone(), pose: snap(c) };
    want.normalize();
    let q = new Quaternion().setFromUnitVectors(cur, want);
    const up = get('up');
    if (up !== undefined && n.upaxis) {
      const u = toVec(up), cu = new Vector3().fromArray(n.upaxis).applyMatrix4(rot).applyQuaternion(q);
      u.addScaledVector(want, -u.dot(want));
      cu.addScaledVector(want, -cu.dot(want));
      if (u.lengthSq() > 1e-12 && cu.lengthSq() > 1e-12) q = new Quaternion().setFromAxisAngle(want, Math.atan2(new Vector3().crossVectors(cu, u).dot(want), cu.dot(u))).multiply(q);
    }
    turnJoint(c, j, new Quaternion().slerp(q, clamp01(num(get('weight'), 1))), p);
    return { xform: c.W[j].clone(), pose: snap(c) };
  },
  /** Places a chain (root → tip) along a Catmull-Rom curve through the controls, keeping bone lengths. */
  SplineIK: (n, get, c) => {
    const chain = (n.joints ?? []).map((jn) => J(c, jn)), ctl = ((get('controls') ?? []) as unknown[]).map(toMat);
    if (chain.length < 2 || ctl.length < 2) throw new Error(`${n.name}: needs a chain of 2+ joints and 2+ controls`);
    const lens = chain.slice(1).map((j, k) => pos(c.W[j]).distanceTo(pos(c.W[chain[k]])));
    const p = placeOnCurve(catmullRom(ctl.map(pos)), lens);
    moveJoint(c, chain[0], c.W[chain[0]].clone().setPosition(p[0]));
    aimChain(c, chain, p);
    // shortcut: no twist distribution along the chain (only the tip takes the last control's rotation), add roll interpolation for long spines
    if (n.orient !== false) orientTo(c, chain[chain.length - 1], ctl[ctl.length - 1]);
    return { pose: snap(c) };
  },
  /** FK/IK switch: blends joints between poses `a` and `b` in local space (w = 1 → b). Single xforms blend too. */
  Blend: (n, get, c) => {
    const a = get('a'), b = get('b'), w = clamp01(num(get('w'), 1));
    if (!Array.isArray(a) || !Array.isArray(b)) return { xform: blendMatrix(toMat(a), toMat(b), w) };
    const La = localsOf(c.sk, a), Lb = localsOf(c.sk, b), L = localsOf(c.sk, c.W);
    for (const jn of n.joints ?? []) {
      const j = J(c, jn);
      L[j] = blendMatrix(La[j], Lb[j], w);
    }
    c.W = fk(c.sk, L);
    return { pose: snap(c) };
  },
  ParentConstraint: constrain('parent'),
  PointConstraint: constrain('point'),
  OrientConstraint: constrain('orient'),
  Math: (n, get) => {
    const a = num(get('a')), b = num(get('b')), t = num(get('c'));
    const v = n.fn === 'add' ? a + b : n.fn === 'sub' ? a - b : n.fn === 'mul' ? a * b : n.fn === 'lerp' ? a + (b - a) * t : n.fn === 'clamp' ? Math.min(Math.max(a, b), t) : NaN;
    if (Number.isNaN(v)) throw new Error(`${n.name}: unknown math function "${n.fn}"`);
    return { value: v };
  },
};

export const rigOf = (g: Geometry | null | undefined): Rig | null => {
  const r = g?.detail[RIG_KEY] as Rig | undefined;
  return r && Array.isArray(r.nodes) ? r : null;
};

/** Evaluates a rig on a skeleton with parameter values (`<control>_t`, `<control>_r`, Parm names). */
export function evalRig(rig: Rig, skel: Geometry, parms: Record<string, any> = {}): { sk: Skel; W: Matrix4[]; controls: EvalControl[] } {
  const sk = skelOf(skel), c: Ctx = { sk, idx: nameIndex(sk), W: worldOf(skel), parms, controls: [] };
  const byName = new Map(rig.nodes.map((n) => [n.name, n]));
  const done = new Map<string, Record<string, unknown>>(), busy = new Set<string>();
  const wire = (s: string, who: string): unknown => {
    const dot = s.lastIndexOf('.'), src = byName.get(s.slice(0, dot));
    if (!src) throw new Error(`${who}: no rig node "${s.slice(0, dot)}"`);
    const v = run(src)[s.slice(dot + 1)];
    if (v === undefined) throw new Error(`${who}: "${src.name}" has no output "${s.slice(dot + 1)}"`);
    return v;
  };
  const run = (n: RigNode): Record<string, unknown> => {
    let out = done.get(n.name);
    if (out) return out;
    if (busy.has(n.name)) throw new Error(`Rig graph cycle through "${n.name}"`);
    const op = OPS[n.op];
    if (!op) throw new Error(`Unknown rig node type "${n.op}" (${n.name})`);
    busy.add(n.name);
    out = op(n, (port) => {
      const v = n.in?.[port];
      return typeof v === 'string' ? wire(v, n.name) : Array.isArray(v) && typeof v[0] === 'string' ? (v as string[]).map((s) => wire(s, n.name)) : v;
    }, c);
    busy.delete(n.name);
    done.set(n.name, out);
    return out;
  };
  for (const n of rig.nodes) run(n);
  for (const ctl of c.controls)
    if (ctl.switch) {
      const w = num(wire(ctl.switch.w, ctl.name), 1);
      ctl.hidden = ctl.switch.mode === 'ik' ? w <= 0 : w >= 1;
    }
  return { sk, W: c.W, controls: c.controls };
}

// ------------------------------------------------------------------------------- control parameters

/** Spare parameter definitions for a rig's controls and Parm nodes (as on Rig Evaluate). */
export function rigParmDefs(rig: Rig): ParmDef[] {
  const out: ParmDef[] = [];
  for (const n of rig.nodes) {
    if (n.op === 'TransformObject' && n.control) {
      const o = { folder: n.control.group };
      if (n.control.channels.includes('t')) out.push(P.vec3(n.name + '_t', `${n.name} Translate`, [0, 0, 0], o));
      if (n.control.channels.includes('r')) out.push(P.vec3(n.name + '_r', `${n.name} Rotate`, [0, 0, 0], o));
    } else if (n.op === 'Parm') out.push(P.float(n.name, n.label ?? n.name, n.def ?? 0, { folder: n.group, min: n.min, max: n.max }));
  }
  return out;
}

/** Adds missing control parameters as spare parameters of `node` (optionally only some). Returns how many. */
export function ensureRigParms(node: Node, rig: Rig, only?: (parm: string) => boolean): number {
  const have = new Set(node.allParms().map((d) => d.name));
  const add = rigParmDefs(rig).filter((d) => !have.has(d.name) && (!only || only(d.name)));
  node.spare.push(...add);
  return add.length;
}

/** Control rotation parameter (degrees, Houdini XYZ order) giving world rotation `q` in control space `space`. */
// shortcut: angles come back in (-180, 180], so keys past a half turn can flip; unwrap against the previous key if long spins get animated
export function rotateParm(space: Matrix4, q: Quaternion): number[] {
  const qs = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(space));
  const e = new Euler().setFromQuaternion(qs.invert().multiply(q), 'ZYX');
  return [e.x, e.y, e.z].map((a) => Math.round((a * 180) / Math.PI * 1e4) / 1e4);
}
