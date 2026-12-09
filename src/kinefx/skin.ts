// Capture weights, linear blend / dual quaternion skinning, two-bone IK.
//
// Capture attributes on the mesh (written by jointcaptureproximity / characterimport):
//   point `capture_idx` int[4]  joint index into detail `capture_names` (-1 = unused slot)
//   point `capture_w`   float[4] weights, summing to 1
//   detail `capture_names` string[]  joint names (matched by name against pose skeletons)
//   detail `capture_bind`  number[]  16 per joint: inverse world matrix of the capture (rest) pose, three.js column-major
import { Matrix4, Quaternion, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { localsOf, fk, nameIndex, rotateJoint, skelOf, worldOf, type Skel } from './skeleton.ts';

export const MAX_INF = 4;

function segDist(px: number, py: number, pz: number, a: Vector3, b: Vector3): number {
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, l2 = dx * dx + dy * dy + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy + (pz - a.z) * dz) / l2)) : 0;
  return Math.hypot(px - a.x - dx * t, py - a.y - dy * t, pz - a.z - dz * t);
}

/**
 * Proximity capture: each joint owns the bones to its children (leaf joints own nothing, so add end joints).
 * Weight = 1 - (d - dNearest) / blend for the joints within `blend` of the nearest one, best `maxInf` kept, normalized.
 */
export function captureProximity(mesh: Geometry, skel: Geometry, maxInf = MAX_INF, blend = 0.05): Geometry {
  const sk = skelOf(skel), W = worldOf(skel), pos = (j: number) => new Vector3().fromArray(skel.P, j * 3);
  const segs: [Vector3, Vector3, number][] = [];
  for (let j = 0; j < sk.n; j++) {
    for (const c of sk.children[j]) segs.push([pos(j), pos(c), j]);
    if (!sk.children[j].length && sk.parent[j] < 0) segs.push([pos(j), pos(j), j]);
  }
  const out = mesh.clone(), n = out.numPoints, P = out.P;
  const ci = out.addAttrib('point', 'capture_idx', MAX_INF, [-1, -1, -1, -1], 'int').data, cw = out.addAttrib('point', 'capture_w', MAX_INF).data;
  const d = new Float64Array(sk.n);
  for (let i = 0; i < n; i++) {
    d.fill(Infinity);
    for (const [a, b, j] of segs) d[j] = Math.min(d[j], segDist(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], a, b));
    let dmin = Infinity;
    for (let j = 0; j < sk.n; j++) dmin = Math.min(dmin, d[j]);
    const cand: [number, number][] = [];
    for (let j = 0; j < sk.n; j++) {
      const w = d[j] === dmin ? 1 : blend > 0 ? 1 - (d[j] - dmin) / blend : 0;
      if (w > 0) cand.push([w, j]);
    }
    cand.sort((x, y) => y[0] - x[0]);
    const keep = cand.slice(0, Math.max(1, Math.min(MAX_INF, maxInf)));
    const sum = keep.reduce((s, c) => s + c[0], 0);
    for (let k = 0; k < MAX_INF; k++) {
      ci[i * MAX_INF + k] = keep[k] ? keep[k][1] : -1;
      cw[i * MAX_INF + k] = keep[k] ? keep[k][0] / sum : 0;
    }
  }
  out.detail.capture_names = sk.names.slice();
  out.detail.capture_bind = W.flatMap((m) => m.clone().invert().toArray());
  return out;
}

/** Bind (inverse rest) matrices per capture joint: from a capture-pose skeleton by name, else from the detail. */
export function bindMatrices(mesh: Geometry, capturePose?: Geometry): Matrix4[] {
  const names = (mesh.detail.capture_names ?? []) as string[], stored = (mesh.detail.capture_bind ?? []) as number[];
  const pose = capturePose?.numPoints ? capturePose : null, idx = pose ? nameIndex(skelOf(pose)) : null, W = pose ? worldOf(pose) : [];
  return names.map((n, j) => {
    const k = idx?.get(n);
    return k !== undefined ? W[k].clone().invert() : new Matrix4().fromArray(stored, j * 16);
  });
}

/** World matrices of the animated pose, ordered like `capture_names` (null where the joint is missing). */
export function posedMatrices(mesh: Geometry, pose: Geometry): (Matrix4 | null)[] {
  const idx = nameIndex(skelOf(pose)), W = worldOf(pose);
  return ((mesh.detail.capture_names ?? []) as string[]).map((n) => (idx.has(n) ? W[idx.get(n)!] : null));
}

/** Skins a captured mesh. skin_j = anim_j · bind_j; missing joints keep their rest placement. */
export function deform(mesh: Geometry, bind: Matrix4[], anim: (Matrix4 | null)[], dualQuat = false): Geometry {
  const out = mesh.clone(), ci = mesh.points.capture_idx?.data, cw = mesh.points.capture_w?.data;
  if (!ci || !cw) throw new Error('Input 1 has no capture weights (capture_idx / capture_w): use Joint Capture Proximity first');
  const skin = bind.map((b, j) => (anim[j] ? new Matrix4().multiplyMatrices(anim[j]!, b) : new Matrix4()));
  const P = out.P, N = out.points.N?.size === 3 ? out.points.N.data : null, p = new Vector3(), nv = new Vector3();
  const e = skin.map((m) => m.elements);
  const dq = dualQuat ? skin.map(toDualQuat) : [];
  const acc = new Float64Array(8), q = new Quaternion();
  for (let i = 0; i < out.numPoints; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2], o = i * MAX_INF;
    let nx = N ? N[i * 3] : 0, ny = N ? N[i * 3 + 1] : 0, nz = N ? N[i * 3 + 2] : 0;
    let wsum = 0;
    for (let k = 0; k < MAX_INF; k++) if (ci[o + k] >= 0 && ci[o + k] < skin.length) wsum += cw[o + k];
    if (wsum <= 0) continue;
    if (dualQuat) {
      acc.fill(0);
      let first = -1;
      for (let k = 0; k < MAX_INF; k++) {
        const j = ci[o + k], w = cw[o + k];
        if (j < 0 || j >= skin.length || w <= 0) continue;
        const d = dq[j];
        if (first < 0) first = j;
        const f = dq[first], sgn = d[0] * f[0] + d[1] * f[1] + d[2] * f[2] + d[3] * f[3] < 0 ? -w : w;
        for (let c = 0; c < 8; c++) acc[c] += d[c] * sgn;
      }
      const len = Math.hypot(acc[0], acc[1], acc[2], acc[3]) || 1;
      q.set(acc[0] / len, acc[1] / len, acc[2] / len, acc[3] / len);
      const [rx, ry, rz, rw] = [q.x, q.y, q.z, q.w], [dx, dy, dz, dw] = [acc[4] / len, acc[5] / len, acc[6] / len, acc[7] / len];
      p.set(x, y, z).applyQuaternion(q);
      P[i * 3] = p.x + 2 * (-dw * rx + dx * rw - dy * rz + dz * ry);
      P[i * 3 + 1] = p.y + 2 * (-dw * ry + dx * rz + dy * rw - dz * rx);
      P[i * 3 + 2] = p.z + 2 * (-dw * rz - dx * ry + dy * rx + dz * rw);
      if (N) nv.set(nx, ny, nz).applyQuaternion(q).normalize().toArray(N, i * 3);
      continue;
    }
    let px = 0, py = 0, pz = 0, qx = 0, qy = 0, qz = 0;
    for (let k = 0; k < MAX_INF; k++) {
      const j = ci[o + k], w = cw[o + k] / wsum;
      if (j < 0 || j >= skin.length || w <= 0) continue;
      const m = e[j];
      px += w * (m[0] * x + m[4] * y + m[8] * z + m[12]);
      py += w * (m[1] * x + m[5] * y + m[9] * z + m[13]);
      pz += w * (m[2] * x + m[6] * y + m[10] * z + m[14]);
      if (N) qx += w * (m[0] * nx + m[4] * ny + m[8] * nz), qy += w * (m[1] * nx + m[5] * ny + m[9] * nz), qz += w * (m[2] * nx + m[6] * ny + m[10] * nz);
    }
    P[i * 3] = px, P[i * 3 + 1] = py, P[i * 3 + 2] = pz;
    if (N) nv.set(qx, qy, qz).normalize().toArray(N, i * 3);
  }
  return out;
}

const dt = new Vector3(), dqr = new Quaternion(), ds = new Vector3();
/** Unit dual quaternion [real xyzw, dual xyzw] of a rigid transform (scale ignored). */
function toDualQuat(m: Matrix4): number[] {
  // shortcut: DQS drops joint scale; blend scale separately if scaled rigs show up
  m.decompose(dt, dqr, ds);
  const { x: tx, y: ty, z: tz } = dt, { x: qx, y: qy, z: qz, w: qw } = dqr;
  return [qx, qy, qz, qw, 0.5 * (tx * qw + ty * qz - tz * qy), 0.5 * (-tx * qz + ty * qw + tz * qx), 0.5 * (tx * qy - ty * qx + tz * qw), -0.5 * (tx * qx + ty * qy + tz * qz)];
}

/**
 * Two-bone IK on world matrices: moves the tip's grandparent and parent so the tip reaches `goal`.
 * The bend plane goes through `pole` (default: the current middle joint), rotated by `twist` degrees about root→goal.
 */
export function twoBoneIK(sk: Skel, W0: Matrix4[], tip: number, goal: Vector3, pole: Vector3 | null, twist = 0, keepTip = true): Matrix4[] {
  const mid = sk.parent[tip], root = mid >= 0 ? sk.parent[mid] : -1;
  if (root < 0) throw new Error(`Joint "${sk.names[tip]}" needs a parent and grandparent for two-bone IK`);
  const at = (W: Matrix4[], j: number) => new Vector3().setFromMatrixPosition(W[j]);
  const A = at(W0, root), B = at(W0, mid), C = at(W0, tip);
  const l1 = B.distanceTo(A), l2 = C.distanceTo(B), toGoal = goal.clone().sub(A);
  const d = Math.min(Math.max(toGoal.length(), Math.abs(l1 - l2) + 1e-6), l1 + l2 - 1e-6);
  const dir = toGoal.lengthSq() > 1e-12 ? toGoal.normalize() : C.clone().sub(A).normalize();
  const bend = (pole ?? B).clone().sub(A);
  bend.addScaledVector(dir, -bend.dot(dir));
  if (bend.lengthSq() < 1e-10) {
    // straight chain and no pole: bend toward any perpendicular
    bend.set(1, 0, 0).addScaledVector(dir, -dir.x);
    if (bend.lengthSq() < 1e-6) bend.set(0, 0, 1).addScaledVector(dir, -dir.z);
  }
  bend.normalize().applyAxisAngle(dir, (twist * Math.PI) / 180);
  const cosA = Math.min(1, Math.max(-1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
  const B2 = A.clone().addScaledVector(dir, l1 * cosA).addScaledVector(bend, l1 * Math.sqrt(1 - cosA * cosA));
  const C2 = A.clone().addScaledVector(dir, d);
  const tipRot = new Matrix4().extractRotation(W0[tip]);
  let W = rotateJoint(sk, W0, root, new Quaternion().setFromUnitVectors(B.clone().sub(A).normalize(), B2.clone().sub(A).normalize()), A);
  const C1 = at(W, tip), Bn = at(W, mid);
  W = rotateJoint(sk, W, mid, new Quaternion().setFromUnitVectors(C1.sub(Bn).normalize(), C2.clone().sub(Bn).normalize()), Bn);
  if (keepTip) {
    // the tip keeps its world orientation (feet stay flat), children follow
    const L = localsOf(sk, W), wt = tipRot.clone().setPosition(at(W, tip));
    L[tip] = new Matrix4().copy(W[mid]).invert().multiply(wt);
    W = fk(sk, L);
  }
  return W;
}
