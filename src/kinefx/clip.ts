// Motion clips: a time range of a skeleton baked into one geometry.
// The clip holds every sample's skeleton appended (points k*joints … (k+1)*joints-1, with `localtransform`)
// plus detail `clipinfo`. Evaluation blends the two nearest samples in local space and runs FK.
import { Matrix4, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { blendMatrix, fk, readLocal, setPose, skelOf, worldOf, type Skel } from './skeleton.ts';

export type ClipInfo = { name: string; fps: number; start: number; step: number; joints: number; samples: number; speed: number };

export const clipInfo = (g: Geometry): ClipInfo | null => (g.detail.clipinfo as ClipInfo) ?? null;
/** Loop length in frames (the frame after the last sample wraps to the first). */
export const clipFrames = (c: ClipInfo): number => c.samples * c.step;

/**
 * Bakes `sample(frame)` (a posed skeleton) for start..end. `inplace` removes the root's horizontal travel;
 * `speed` (units/s) is measured from that travel before removal.
 */
export function bakeClip(sample: (frame: number) => Geometry, start: number, end: number, step: number, fps: number, name: string, inplace: boolean): Geometry {
  const st = Math.max(1e-3, step), frames: number[] = [];
  for (let f = start; f <= end + 1e-6; f += st) frames.push(f);
  if (!frames.length) throw new Error('Empty frame range');
  const poses = frames.map(sample), sk = skelOf(poses[0]), n = sk.n;
  if (poses.some((p) => p.numPoints !== n)) throw new Error('Joint count changes over the range');
  const root = sk.order[0] ?? 0, rp = (g: Geometry) => new Vector3().fromArray(g.P, root * 3);
  const r0 = rp(poses[0]), travel = rp(poses[poses.length - 1]).sub(r0);
  const speed = frames.length > 1 ? Math.hypot(travel.x, travel.z) / ((frames[frames.length - 1] - frames[0]) / fps) : 0;
  const out = new Geometry();
  for (const pose of poses) {
    const W = worldOf(pose);
    if (inplace) {
      const d = rp(pose).sub(r0);
      for (const m of W) m.elements[12] -= d.x, m.elements[14] -= d.z;
    }
    out.append(setPose(pose.clone(), sk, W));
  }
  const info: ClipInfo = { name, fps, start, step: st, joints: n, samples: frames.length, speed };
  out.detail.clipinfo = info;
  return out;
}

type Cache = { sk: Skel; base: Geometry; L: Matrix4[][] };
const cache = new WeakMap<Geometry, Cache>();
function prep(clip: Geometry, info: ClipInfo): Cache {
  let c = cache.get(clip);
  if (c) return c;
  const n = info.joints, LT = clip.points.localtransform?.data;
  if (!LT) throw new Error('Clip has no localtransform attribute');
  const base = clip.clone().keepPoints(Array.from({ length: clip.numPoints }, (_, i) => i < n));
  delete base.detail.clipinfo;
  const L = Array.from({ length: info.samples }, (_, k) => Array.from({ length: n }, (_, j) => readLocal(LT, k * n + j)));
  cache.set(clip, (c = { sk: skelOf(base), base, L }));
  return c;
}

/** World matrices at `t` frames after the clip start (wrapped when looping, else clamped). */
export function clipWorlds(clip: Geometry, t: number, loop = true): { sk: Skel; base: Geometry; W: Matrix4[] } {
  const info = clipInfo(clip);
  if (!info) throw new Error('Input is not a motion clip (no clipinfo detail): use Motion Clip first');
  const c = prep(clip, info), K = info.samples, len = clipFrames(info);
  const tt = loop ? ((t % len) + len) % len : Math.min(Math.max(t, 0), (K - 1) * info.step);
  const u = tt / info.step, k0 = Math.min(Math.floor(u), K - 1), k1 = loop ? (k0 + 1) % K : Math.min(k0 + 1, K - 1), f = u - k0;
  const L = c.L[k0].map((m, j) => blendMatrix(m, c.L[k1][j], f));
  return { sk: c.sk, base: c.base, W: fk(c.sk, L) };
}

/** Posed skeleton geometry at `t` frames into the clip. */
export function evalClip(clip: Geometry, t: number, loop = true): Geometry {
  const { sk, base, W } = clipWorlds(clip, t, loop);
  return setPose(base.clone(), sk, W);
}
