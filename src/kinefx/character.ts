// Original low-poly test character (lofted tubes around the BIPED skeleton) and procedural walk / run / idle cycles.
import { Euler, Matrix4, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { BIPED, buildSkeleton, fk, localsOf, setPose, skelOf, worldOf } from './skeleton.ts';

const SKIN = [0.86, 0.68, 0.55], SHIRT = [0.2, 0.55, 0.65], PANTS = [0.2, 0.24, 0.36], SHOES = [0.22, 0.16, 0.12];

/**
 * Tube through `path` with an elliptical ring (rx along the side axis, rz across) and a color at each path point, capped.
 * The side axis is world X projected off the tube direction, so limbs and torso line up with the body.
 */
function loft(g: Geometry, path: Vector3[], radii: number[][], colors: number[][], sides = 8): void {
  const Cd = g.addAttrib('point', 'Cd', 3), base = g.numPoints, dir = new Vector3(), u = new Vector3(), v = new Vector3();
  path.forEach((c, k) => {
    dir.subVectors(path[Math.min(k + 1, path.length - 1)], path[Math.max(k - 1, 0)]).normalize();
    u.set(1, 0, 0).addScaledVector(dir, -dir.x);
    if (u.lengthSq() < 1e-6) u.set(0, 0, 1).addScaledVector(dir, -dir.z);
    u.normalize();
    v.crossVectors(dir, u);
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2, x = Math.cos(a) * radii[k][0], y = Math.sin(a) * radii[k][1];
      const i = g.addPoint(c.x + u.x * x + v.x * y, c.y + u.y * x + v.y * y, c.z + u.z * x + v.z * y);
      Cd.data.splice(i * 3, 3, ...colors[k]);
    }
  });
  const at = (k: number, s: number) => base + k * sides + (s % sides);
  for (let k = 0; k + 1 < path.length; k++) for (let s = 0; s < sides; s++) g.addPrim([at(k, s), at(k, s + 1), at(k + 1, s + 1), at(k + 1, s)]);
  g.addPrim(Array.from({ length: sides }, (_, s) => at(0, sides - s)));
  g.addPrim(Array.from({ length: sides }, (_, s) => at(path.length - 1, s)));
}

/** Rest mesh matching a BIPED skeleton (any scale): ~350 points. */
export function characterMesh(skel: Geometry): Geometry {
  const sk = skelOf(skel), idx = new Map(sk.names.map((n, i) => [n, i]));
  const J = (n: string) => new Vector3().fromArray(skel.P, idx.get(n)! * 3);
  const s = J('head_end').y / 1.82, at = (x: number, y: number, z: number) => new Vector3(x * s, y * s, z * s);
  const mix = (a: Vector3, b: Vector3, t: number) => a.clone().lerp(b, t);
  const g = new Geometry();
  const R = (...r: number[][]) => r.map((x) => x.map((y) => y * s));
  // torso and head
  loft(g, [at(0, 0.84, 0), at(0, 0.96, 0), at(0, 1.1, 0), at(0, 1.27, 0), at(0, 1.4, 0), at(0, 1.47, 0)], R([0.14, 0.1], [0.155, 0.105], [0.13, 0.095], [0.155, 0.1], [0.16, 0.095], [0.1, 0.07]), [PANTS, PANTS, SHIRT, SHIRT, SHIRT, SHIRT]);
  loft(g, [at(0, 1.45, 0), at(0, 1.55, 0.01), at(0, 1.6, 0.015), at(0, 1.7, 0.015), at(0, 1.78, 0.01), at(0, 1.83, 0.005)], R([0.05, 0.05], [0.055, 0.055], [0.095, 0.1], [0.1, 0.105], [0.085, 0.09], [0.035, 0.04]), [SKIN, SKIN, SKIN, SKIN, SKIN, SKIN]);
  loft(g, [at(0, 1.68, 0.1), at(0, 1.66, 0.135)], R([0.018, 0.018], [0.008, 0.008]), [SKIN, SKIN], 4); // nose: shows which way it faces
  for (const side of ['l_', 'r_']) {
    const sh = J(side + 'upperarm'), el = J(side + 'forearm'), wr = J(side + 'hand'), he = J(side + 'hand_end');
    loft(g, [mix(J(side + 'clavicle'), sh, 0.6), sh, mix(sh, el, 0.5), el, mix(el, wr, 0.5), wr, mix(wr, he, 0.5), he],
      R([0.05, 0.05], [0.055, 0.052], [0.046, 0.046], [0.04, 0.04], [0.036, 0.036], [0.03, 0.03], [0.035, 0.016], [0.02, 0.01]),
      [SHIRT, SHIRT, SHIRT, SKIN, SKIN, SKIN, SKIN, SKIN]);
    const hip = J(side + 'thigh'), kn = J(side + 'shin'), an = J(side + 'foot'), toe = J(side + 'toe'), te = J(side + 'toe_end');
    loft(g, [hip.clone().setY(hip.y + 0.03 * s), mix(hip, kn, 0.5), kn, mix(kn, an, 0.5), an.clone().setY(an.y + 0.03 * s)],
      R([0.075, 0.075], [0.065, 0.065], [0.05, 0.05], [0.045, 0.045], [0.038, 0.038]), [PANTS, PANTS, PANTS, PANTS, PANTS]);
    loft(g, [an.clone().setZ(an.z - 0.06 * s).setY(0.06 * s), toe.clone().setY(0.05 * s), te.clone().setY(0.04 * s)],
      R([0.045, 0.05], [0.05, 0.035], [0.035, 0.025]), [SHOES, SHOES, SHOES]);
  }
  return g;
}

/** Cycle length (frames at 24 fps) and distance travelled per cycle (BIPED units). */
export const CYCLES: Record<string, { frames: number; stride: number }> = { walk: { frames: 32, stride: 1.4 }, run: { frames: 18, stride: 2.5 }, idle: { frames: 72, stride: 0 } };

// the rest pose holds the arms out; every clip lowers them by this much (degrees about Z)
const ARM = 30;

/** Euler rotations (degrees, local XYZ) per joint and the root offset for a phase in radians. */
function cyclePose(clip: string, ph: number): { rot: Record<string, number[]>; root: number[] } {
  const s = Math.sin(ph), c = Math.cos(ph), pos = (x: number) => Math.max(0, x) ** 2;
  if (clip === 'idle')
    return {
      rot: { chest: [1.5 * s, 0, 0], neck: [0, 6 * Math.sin(ph * 0.5), 0], head: [2 * Math.sin(ph * 2), 10 * Math.sin(ph * 0.5), 0], l_upperarm: [3 * s, 0, -ARM + 2 * c], r_upperarm: [-3 * s, 0, ARM - 2 * c], l_forearm: [-8, 0, 0], r_forearm: [-8, 0, 0], hips: [0, 0, 1.5 * s] },
      root: [0.01 * s, -0.01 * pos(c), 0],
    };
  const run = clip === 'run', A = run ? 42 : 25, K = run ? 95 : 55, B = run ? 40 : 18, E = run ? 85 : 12, lean = run ? 12 : 2;
  const rot: Record<string, number[]> = {
    hips: [0, -6 * s, 2 * s], spine: [lean, 4 * s, 0], chest: [lean * 0.5, 6 * s, 0], head: [-lean, -4 * s, 0],
    l_upperarm: [B * s, 0, -ARM + 3], r_upperarm: [-B * s, 0, ARM - 3], l_forearm: [-E - 15 * pos(-s), 0, 0], r_forearm: [-E - 15 * pos(s), 0, 0],
  };
  for (const [side, sg] of [['l_', 1], ['r_', -1]] as const) {
    const thigh = -A * s * sg - (run ? 15 : 0), knee = 5 + K * pos(c * sg);
    rot[side + 'thigh'] = [thigh, 0, 0];
    rot[side + 'shin'] = [knee, 0, 0];
    rot[side + 'foot'] = [-(thigh + knee) * 0.85, 0, 0];
  }
  return { rot, root: [0, -(run ? 0.05 : 0.025) * s * s, 0] };
}

/** Animated BIPED pose at `frame`. `inplace` false moves the root along +Z at the cycle's speed. */
export function characterPose(rest: Geometry, clip: string, frame: number, rate = 1, inplace = true): Geometry {
  const cyc = CYCLES[clip] ?? CYCLES.walk, u = ((frame - 1) * rate) / cyc.frames, sk = skelOf(rest);
  const { rot, root } = cyclePose(clip, u * Math.PI * 2);
  const scale = rest.P[sk.names.indexOf('head_end') * 3 + 1] / 1.82 || 1, deg = Math.PI / 180;
  const L = localsOf(sk, worldOf(rest)), e = new Euler();
  sk.names.forEach((n, j) => {
    const r = rot[n];
    if (r) L[j].multiply(new Matrix4().makeRotationFromEuler(e.set(r[0] * deg, r[1] * deg, r[2] * deg)));
    if (sk.parent[j] < 0) L[j].premultiply(new Matrix4().makeTranslation(root[0] * scale, root[1] * scale, (root[2] + (inplace ? 0 : u * cyc.stride)) * scale));
  });
  return setPose(rest.clone(), sk, fk(sk, L));
}

export const restBiped = (height: number): Geometry => buildSkeleton(BIPED, height / 1.8);
