// Shared helpers of the game-tools pack (DOM-free): running existing SOPs directly, the download hook, tubes.
import { Geometry, type Attrib } from '../core/geometry.ts';
import { defKey, registry, type CookContext } from '../core/scene.ts';
import { type V3, add, cross, madd, mul } from '../geo/vec.ts';
import { curveFrames } from '../nodes/sop_model2.ts';

export const TAU = Math.PI * 2, DEG = Math.PI / 180;
export const CAT = 'Tools';

/** Browser-side hooks, set by src/ui/ext/tools.ts so the node pack stays DOM-free. */
export const toolHooks: { download?: (name: string, data: string | Uint8Array, type?: string) => void } = {};
export function download(name: string, data: string | Uint8Array, type?: string): void {
  if (!toolHooks.download) throw new Error('Downloads need the browser UI');
  toolHooks.download(name, data, type);
}

/** Cooks another SOP type in place (its parm defaults overridden by `parms`), so tools reuse existing SOPs without wiring nodes. */
export function runSop(type: string, inputs: Geometry[], parms: Record<string, unknown>, ctx: CookContext): Geometry {
  const def = registry.get(defKey('sop', type));
  if (!def?.cook) throw new Error(`Node type sop/${type} is not available`);
  const p: Record<string, unknown> = {};
  for (const d of def.parms) p[d.name] = d.name in parms ? parms[d.name] : d.default;
  return def.cook(inputs, p, ctx) as Geometry;
}
/** Same context with warnings dropped (for helper cooks whose warnings would only confuse). */
export const quiet = (ctx: CookContext): CookContext => ({ ...ctx, warn: () => {} });

/** Polylines of the open or closed prims of `g` (2+ points), as point positions. */
export function polylines(g: Geometry): { pts: V3[]; closed: boolean; prim: number }[] {
  const out: { pts: V3[]; closed: boolean; prim: number }[] = [];
  g.prims.forEach((p, prim) => {
    if (p.packed || p.pts.length < 2) return;
    out.push({ pts: p.pts.map((i) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]] as V3), closed: p.closed, prim });
  });
  return out;
}

/**
 * Adds a tube along polyline C with radius r[i] at point i: rings of `cols` points and outward quads. With `uv`
 * (a vertex attribute of g), writes u around (0..1, seam split) and v = arc length / base circumference.
 */
export function tube(g: Geometry, C: V3[], r: number[], cols: number, uv: Attrib | null): void {
  const fr = curveFrames(C, false);
  if (!fr) return;
  const m = Math.max(3, cols), base = g.numPoints, circ = TAU * Math.max(1e-6, r[0]);
  C.forEach((c, i) => {
    const S = cross(fr.N[i], fr.T[i]);
    for (let j = 0; j < m; j++) {
      const a = (TAU * j) / m, q = add(c, add(mul(S, r[i] * Math.cos(a)), mul(fr.N[i], r[i] * Math.sin(a))));
      g.addPoint(q[0], q[1], q[2]);
    }
  });
  for (let i = 0; i + 1 < C.length; i++)
    for (let j = 0; j < m; j++) {
      g.addPrim([base + i * m + j, base + i * m + ((j + 1) % m), base + (i + 1) * m + ((j + 1) % m), base + (i + 1) * m + j]);
      if (!uv) continue;
      const d = uv.data, o = d.length - 12, v0 = fr.s[i] / circ, v1 = fr.s[i + 1] / circ, u0 = j / m, u1 = (j + 1) / m;
      [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].forEach(([u, v], k) => ((d[o + k * 3] = u), (d[o + k * 3 + 1] = v), (d[o + k * 3 + 2] = 0)));
    }
}

/** Arc-length resampling of a polyline to segments of at most `step` (keeps both ends; closed curves repeat no point). */
export function resamplePolyline(C: V3[], closed: boolean, step: number): V3[] {
  const pts = closed ? [...C, C[0]] : C, cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
  const L = cum[cum.length - 1], n = Math.max(1, Math.min(1e5, Math.ceil(L / Math.max(1e-9, step) - 1e-9)));
  if (!(L > 0)) return C.slice();
  const out: V3[] = [];
  let seg = 0;
  for (let k = 0; k <= (closed ? n - 1 : n); k++) {
    const s = (k / n) * L;
    while (seg < pts.length - 2 && cum[seg + 1] < s) seg++;
    const len = cum[seg + 1] - cum[seg], t = len > 0 ? (s - cum[seg]) / len : 0;
    out.push(madd(pts[seg], [pts[seg + 1][0] - pts[seg][0], pts[seg + 1][1] - pts[seg][1], pts[seg + 1][2] - pts[seg][2]], t));
  }
  return out;
}

/** Rows of a 3x3 matrix (row-major) whose columns are the given axes, for Geometry.addPacked. */
export const columns = (x: V3, y: V3, z: V3): number[] => [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]];
