// KineFX-style skeletons are ordinary geometry:
//   points = joints: `name` (string), P = world position, `transform` (size 9) = world rotation/scale,
//   `localtransform` (size 16) = transform relative to the parent joint;
//   open polylines connect parent → child (2-point segments; longer polylines are read as chains).
// Matrices are stored row-major for column vectors (same layout as packed prims' `m`): world = M · v + P.
import { Matrix4, Quaternion, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';

export type Skel = { n: number; parent: Int32Array; children: number[][]; order: number[]; names: string[] };

/** Joint hierarchy from polyline topology. `order` lists parents before children; cycles are cut. */
export function skelOf(geo: Geometry): Skel {
  const n = geo.numPoints, parent = new Int32Array(n).fill(-1);
  for (const p of geo.prims) {
    if (p.closed || p.packed) continue;
    for (let k = 1; k < p.pts.length; k++) if (p.pts[k] !== p.pts[k - 1] && parent[p.pts[k]] < 0) parent[p.pts[k]] = p.pts[k - 1];
  }
  const children: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) if (parent[i] >= 0) children[parent[i]].push(i);
  const order: number[] = [], seen = new Uint8Array(n);
  const visit = (r: number) => {
    const stack = [r];
    while (stack.length) {
      const j = stack.pop()!;
      if (seen[j]) continue;
      seen[j] = 1;
      order.push(j);
      for (let c = children[j].length - 1; c >= 0; c--) stack.push(children[j][c]);
    }
  };
  for (let i = 0; i < n; i++) if (parent[i] < 0) visit(i);
  for (let i = 0; i < n; i++)
    if (!seen[i]) {
      // part of a cycle: make it a root
      children[parent[i]] = children[parent[i]].filter((c) => c !== i);
      parent[i] = -1;
      visit(i);
    }
  const na = geo.points.name;
  const names = Array.from({ length: n }, (_, i) => (na?.type === 'string' ? String(na.data[i]) : `point${i}`));
  return { n, parent, children, order, names };
}

/** True for geometry that looks like a skeleton (named points, only open polylines). */
export function isSkeletonGeo(geo: Geometry): boolean {
  return geo.numPoints > 0 && geo.points.name?.type === 'string' && geo.prims.length > 0 && geo.prims.every((p) => !p.closed && !p.packed && p.pts.length >= 2);
}

export function nameIndex(sk: Skel): Map<string, number> {
  const m = new Map<string, number>();
  sk.names.forEach((n, i) => m.has(n) || m.set(n, i));
  return m;
}

/** Space-separated glob patterns (`l_* spine`) → test function. */
export function globMatcher(pattern: string): (name: string) => boolean {
  const res = pattern.trim().split(/\s+/).filter(Boolean).map((g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'));
  return (name) => res.some((r) => r.test(name));
}

/** World matrices of all joints (rotation from `transform`, translation from P). */
export function worldOf(geo: Geometry): Matrix4[] {
  const T = geo.points.transform?.size === 9 ? geo.points.transform.data : null, P = geo.P;
  return Array.from({ length: geo.numPoints }, (_, i) => {
    const m = new Matrix4(), o = i * 9, x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    return T ? m.set(T[o], T[o + 1], T[o + 2], x, T[o + 3], T[o + 4], T[o + 5], y, T[o + 6], T[o + 7], T[o + 8], z, 0, 0, 0, 1) : m.makeTranslation(x, y, z);
  });
}

/** Writes world matrices into P / transform and the matching `localtransform` (in place). */
export function setPose(geo: Geometry, sk: Skel, W: Matrix4[]): Geometry {
  const T = geo.addAttrib('point', 'transform', 9).data, LT = geo.addAttrib('point', 'localtransform', 16).data, P = geo.P;
  const L = localsOf(sk, W);
  for (let i = 0; i < sk.n; i++) {
    const e = W[i].elements, l = L[i].elements;
    T.splice(i * 9, 9, e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]);
    P[i * 3] = e[12], P[i * 3 + 1] = e[13], P[i * 3 + 2] = e[14];
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) LT[i * 16 + r * 4 + c] = l[c * 4 + r];
  }
  return geo;
}

/** Local (parent-relative) matrices from world matrices. */
export function localsOf(sk: Skel, W: Matrix4[]): Matrix4[] {
  const inv = new Matrix4();
  return W.map((w, i) => (sk.parent[i] < 0 ? w.clone() : inv.copy(W[sk.parent[i]]).invert().multiply(w).clone()));
}

/** Forward kinematics: world matrices from local ones. */
export function fk(sk: Skel, L: Matrix4[]): Matrix4[] {
  const W: Matrix4[] = new Array(sk.n);
  for (const i of sk.order) W[i] = sk.parent[i] < 0 ? L[i].clone() : new Matrix4().multiplyMatrices(W[sk.parent[i]], L[i]);
  return W;
}

/** Reads `localtransform` rows (row-major) of point `i`. */
export function readLocal(data: number[], i: number, out = new Matrix4()): Matrix4 {
  const o = i * 16;
  return out.set(data[o], data[o + 1], data[o + 2], data[o + 3], data[o + 4], data[o + 5], data[o + 6], data[o + 7], data[o + 8], data[o + 9], data[o + 10], data[o + 11], data[o + 12], data[o + 13], data[o + 14], data[o + 15]);
}

const ta = new Vector3(), tb = new Vector3(), sa = new Vector3(), sb = new Vector3(), qa = new Quaternion(), qb = new Quaternion();
/** Decomposed blend (lerp translation/scale, slerp rotation). */
export function blendMatrix(a: Matrix4, b: Matrix4, w: number, out = new Matrix4()): Matrix4 {
  a.decompose(ta, qa, sa);
  b.decompose(tb, qb, sb);
  return out.compose(ta.lerp(tb, w), qa.slerp(qb, w), sa.lerp(sb, w));
}

/** Blends two poses joint by joint in local space, then runs FK. */
export function blendPose(sk: Skel, Wa: Matrix4[], Wb: Matrix4[], w: number | ((j: number) => number)): Matrix4[] {
  const La = localsOf(sk, Wa), Lb = localsOf(sk, Wb);
  return fk(sk, La.map((l, j) => blendMatrix(l, Lb[j], typeof w === 'number' ? w : w(j))));
}

/** Rotates joint `j` (and its subtree) by `q` around world pivot `p`, keeping child local transforms. */
export function rotateJoint(sk: Skel, W: Matrix4[], j: number, q: Quaternion, p: Vector3): Matrix4[] {
  const L = localsOf(sk, W);
  const r = new Matrix4().makeTranslation(p.x, p.y, p.z).multiply(new Matrix4().makeRotationFromQuaternion(q)).multiply(new Matrix4().makeTranslation(-p.x, -p.y, -p.z));
  const wj = r.multiply(W[j]);
  L[j] = sk.parent[j] < 0 ? wj : new Matrix4().copy(W[sk.parent[j]]).invert().multiply(wj);
  return fk(sk, L);
}

// ------------------------------------------------------------------------------- generators

export type JointSpec = [name: string, parent: string, x: number, y: number, z: number];

/** Left side joints (+X) mirrored to the right side (-X) for names starting with `l_`. */
const mirror = (spec: JointSpec[]): JointSpec[] =>
  spec.flatMap((j) => (j[0].startsWith('l_') ? [j, ['r_' + j[0].slice(2), j[1].replace(/^l_/, 'r_'), -j[2], j[3], j[4]] as JointSpec] : [j]));

/** Biped, 1.8 units tall, facing +Z, arms 40 degrees out (A-pose: keeps arm and torso apart for proximity capture). */
export const BIPED: JointSpec[] = mirror([
  ['hips', '', 0, 0.95, 0], ['spine', 'hips', 0, 1.1, 0], ['chest', 'spine', 0, 1.28, 0], ['neck', 'chest', 0, 1.48, 0],
  ['head', 'neck', 0, 1.58, 0.01], ['head_end', 'head', 0, 1.82, 0.01],
  ['l_clavicle', 'chest', 0.04, 1.43, 0], ['l_upperarm', 'l_clavicle', 0.17, 1.43, 0], ['l_forearm', 'l_upperarm', 0.36, 1.21, -0.01],
  ['l_hand', 'l_forearm', 0.52, 1.01, 0.01], ['l_hand_end', 'l_hand', 0.6, 0.91, 0.02],
  ['l_thigh', 'hips', 0.1, 0.92, 0], ['l_shin', 'l_thigh', 0.1, 0.51, 0.01], ['l_foot', 'l_shin', 0.1, 0.09, -0.01],
  ['l_toe', 'l_foot', 0.1, 0.03, 0.12], ['l_toe_end', 'l_toe', 0.1, 0.03, 0.2],
]);

/** Four-legged animal, 1 unit at the shoulder, facing +Z. */
export const QUADRUPED: JointSpec[] = mirror([
  ['pelvis', '', 0, 0.95, -0.45], ['spine', 'pelvis', 0, 1, -0.1], ['chest', 'spine', 0, 1, 0.3], ['neck', 'chest', 0, 1.2, 0.5],
  ['head', 'neck', 0, 1.35, 0.62], ['head_end', 'head', 0, 1.25, 0.9],
  ['tail1', 'pelvis', 0, 0.95, -0.65], ['tail2', 'tail1', 0, 0.85, -0.85], ['tail3', 'tail2', 0, 0.7, -1.0],
  ['l_shoulder', 'chest', 0.15, 0.9, 0.3], ['l_elbow', 'l_shoulder', 0.15, 0.55, 0.28], ['l_wrist', 'l_elbow', 0.15, 0.12, 0.3], ['l_paw', 'l_wrist', 0.15, 0.02, 0.38],
  ['l_hip', 'pelvis', 0.15, 0.85, -0.45], ['l_knee', 'l_hip', 0.15, 0.5, -0.38], ['l_ankle', 'l_knee', 0.15, 0.2, -0.5], ['l_hindpaw', 'l_ankle', 0.15, 0.02, -0.42],
]);

export function chainSpec(n: number, length: number, axis: number[]): JointSpec[] {
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  return Array.from({ length: n + 1 }, (_, i): JointSpec => {
    const t = (i / Math.max(1, n)) * length / len;
    return [`joint${i}`, i ? `joint${i - 1}` : '', axis[0] * t, axis[1] * t, axis[2] * t];
  });
}

/** Skeleton geometry from a joint list (identity rotations). */
export function buildSkeleton(spec: JointSpec[], scale = 1, offset = [0, 0, 0]): Geometry {
  const g = new Geometry(), name = g.addStringAttrib('point', 'name'), idx = new Map<string, number>();
  for (const [n, , x, y, z] of spec) {
    const i = g.addPoint(x * scale + offset[0], y * scale + offset[1], z * scale + offset[2]);
    name.data[i] = n;
    idx.set(n, i);
  }
  for (const [n, par] of spec) if (par && idx.has(par)) g.addPrim([idx.get(par)!, idx.get(n)!], false);
  return setPose(g, skelOf(g), worldOf(g));
}
