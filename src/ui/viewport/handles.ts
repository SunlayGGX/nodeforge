// Per-node handles: which parameters the Scene View's transform handle edits, found by parameter name, so any node
// with a `t`/`center`/`origin`, `r` or `size`/`rad`/`radius`/`scale` parameter gets a handle without extra code.
import type { ParmDef } from '../../core/parms.ts';

/**
 * Parms edited by the move / rotate / scale handle. `uniform`: the scale parm is a float or vec2, scaled as a whole.
 * `us` is a uniform scale that multiplies a per-axis scale; `pivot` offsets the handle (Transform SOP and objects).
 */
export type HandleSpec = { move?: string; rotate?: string; scale?: string; uniform: boolean; us?: string; pivot?: string };

const MOVE = ['t', 'center', 'origin'], SCALE = ['s', 'size', 'rad', 'radius', 'scale'];

export function handleSpec(defs: ParmDef[]): HandleSpec | null {
  const find = (names: string[], types: string[]) => names.map((n) => defs.find((d) => d.name === n && types.includes(d.type))).find(Boolean)?.name;
  const vec = find(SCALE, ['vec3']), scale = vec ?? find(SCALE, ['float', 'vec2']);
  const spec: HandleSpec = { move: find(MOVE, ['vec3']), rotate: find(['r'], ['vec3']), scale, uniform: !!scale && !vec };
  if (vec) spec.us = find(['scale'], ['float']);
  if (spec.rotate) spec.pivot = find(['p'], ['vec3']);
  return spec.move || spec.rotate || spec.scale ? spec : null;
}

/** Scale factor of a uniform handle drag: the axis that moved furthest from 1. */
export function uniformFactor(s: number[]): number {
  return s.reduce((a, b) => (Math.abs(b - 1) > Math.abs(a - 1) ? b : a), 1);
}
