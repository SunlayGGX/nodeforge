// Motion mixer: motion clips laid out on tracks (start frame, length, speed, blend in/out, weight) and crossfaded
// joint by joint in local space. Track weights are normalized, so they always sum to 1.
import type { Matrix4 } from 'three';
import type { Geometry } from '../core/geometry.ts';
import { blendMatrix, fk, localsOf, nameIndex, setPose, type Skel } from '../kinefx/skeleton.ts';
import { clipWorlds } from '../kinefx/clip.ts';

export type Track = { clip: number; start: number; length: number; speed: number; blendin: number; blendout: number; weight: number };

const smooth = (x: number) => {
  x = Math.min(1, Math.max(0, x));
  return x * x * (3 - 2 * x);
};

/**
 * Normalized track weights at `frame`. A track is active from `start` to `start + length`; its raw weight ramps up over
 * `blendin` and down over `blendout` frames. With no active track the nearest one holds its first / last pose.
 */
export function trackWeights(tracks: Track[], frame: number): number[] {
  const raw = tracks.map((t) => {
    const u = frame - t.start, end = t.start + t.length;
    if (u < 0 || frame > end) return -1;
    return Math.max(0, t.weight) * (t.blendin > 0 ? smooth(u / t.blendin) : 1) * (t.blendout > 0 ? smooth((end - frame) / t.blendout) : 1);
  });
  const sum = raw.reduce((s, w) => s + Math.max(0, w), 0);
  if (sum > 1e-9) return raw.map((w) => Math.max(0, w) / sum);
  const active = raw.filter((w) => w >= 0).length;
  if (active) return raw.map((w) => (w >= 0 ? 1 / active : 0));
  let best = -1, dist = Infinity;
  tracks.forEach((t, i) => {
    const d = frame < t.start ? t.start - frame : frame - (t.start + t.length);
    if (d < dist) (dist = d), (best = i);
  });
  return tracks.map((_, i) => (i === best ? 1 : 0));
}

/** Pose at `frame`: each weighted track samples its clip at (frame - start) × speed and the locals are blended in turn. */
export function mixClips(clips: (Geometry | undefined)[], tracks: Track[], frame: number, loop = true): { pose: Geometry; weights: number[] } {
  const weights = trackWeights(tracks, frame);
  let base: Geometry | null = null, sk: Skel | null = null, L: Matrix4[] = [], acc = 0;
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i], clip = clips[t.clip];
    if (weights[i] <= 0 || !clip?.numPoints) continue;
    const f = Math.min(Math.max(frame, t.start), t.start + t.length), r = clipWorlds(clip, (f - t.start) * t.speed, loop), Lk = localsOf(r.sk, r.W);
    acc += weights[i];
    if (!sk) {
      (base = r.base), (sk = r.sk), (L = Lk);
      continue;
    }
    const idx = nameIndex(r.sk), a = weights[i] / acc;
    sk.names.forEach((n, j) => {
      const k = idx.get(n);
      if (k !== undefined) L[j] = blendMatrix(L[j], Lk[k], a);
    });
  }
  if (!sk || !base) throw new Error('No clip to play: connect Motion Clips and add tracks');
  // shortcut: no root-motion accumulation or foot-phase matching between clips; use in-place clips, add a travel channel if mixes must move
  return { pose: setPose(base.clone(), sk, fk(sk, L)), weights };
}
