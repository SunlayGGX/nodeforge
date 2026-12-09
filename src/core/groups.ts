import type { AttribClass, Geometry } from './geometry.ts';
import { runSnippet } from './expr.ts';

/**
 * Houdini-style group pattern to element mask. Tokens are space separated and applied left to right:
 *   *               everything
 *   12  3-7  0-20:2 numbers, ranges, stepped ranges
 *   top  piece*     group names (wildcards allowed)
 *   @P.y>0  @id=3   attribute expression (no spaces inside the token; single = means ==)
 *   !token          complement of a token
 *   ^token          remove the token's elements from the selection so far
 * An empty pattern selects everything.
 */
export function groupMask(geo: Geometry, cls: AttribClass, pattern: string, frame = 1, time = 0): boolean[] {
  const n = geo.count(cls);
  const pat = (pattern ?? '').trim();
  if (!pat) return new Array(n).fill(true);
  const mask = new Array<boolean>(n).fill(false);
  for (const raw of pat.split(/\s+/)) {
    const remove = raw.startsWith('^');
    let tok = remove ? raw.slice(1) : raw;
    const negate = tok.startsWith('!');
    if (negate) tok = tok.slice(1);
    let m = tokenMask(geo, cls, tok, frame, time);
    if (negate) m = m.map((v) => !v);
    for (let i = 0; i < n; i++) mask[i] = remove ? mask[i] && !m[i] : mask[i] || m[i];
  }
  return mask;
}

function tokenMask(geo: Geometry, cls: AttribClass, tok: string, frame: number, time: number): boolean[] {
  const n = geo.count(cls);
  if (tok === '*') return new Array(n).fill(true);
  const num = /^(\d+)(?:-(\d+))?(?::(\d+))?$/.exec(tok);
  if (num) {
    const m = new Array<boolean>(n).fill(false);
    const a = +num[1], b = num[2] !== undefined ? +num[2] : a, step = Math.max(1, num[3] !== undefined ? +num[3] : 1);
    for (let i = Math.min(a, b); i <= Math.max(a, b) && i < n; i += step) m[i] = true;
    return m;
  }
  if (tok.startsWith('@')) {
    const expr = tok.replace(/(?<![=!<>])=(?!=)/g, '==');
    return runSnippet(geo.clone(), cls, expr, 'expr', frame, time);
  }
  const re = new RegExp('^' + tok.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  const names = geo.groupNames(cls).filter((g) => re.test(g));
  if (!names.length) throw new Error(`Invalid group "${tok}" (no such ${cls} group)`);
  const m = new Array<boolean>(n).fill(false);
  for (const g of names) geo.group(cls, g)!.forEach((v, i) => (m[i] ||= v));
  return m;
}

/** Points used by any selected prim. */
export function pointsOfPrims(geo: Geometry, primMask: boolean[]): boolean[] {
  const m = new Array<boolean>(geo.numPoints).fill(false);
  geo.prims.forEach((p, i) => primMask[i] && p.pts.forEach((pt) => (m[pt] = true)));
  return m;
}

/** Prims whose points are all selected (or any point, with `any`). */
export function primsOfPoints(geo: Geometry, ptMask: boolean[], any = false): boolean[] {
  return geo.prims.map((p) => (any ? p.pts.some((i) => ptMask[i]) : p.pts.length > 0 && p.pts.every((i) => ptMask[i])));
}

/** Point mask for a SOP "group" parm interpreted on `cls` (prim groups select their points). */
export function affectedPoints(geo: Geometry, cls: AttribClass, pattern: string, frame = 1, time = 0): boolean[] {
  const m = groupMask(geo, cls, pattern, frame, time);
  return cls === 'point' ? m : pointsOfPrims(geo, m);
}
