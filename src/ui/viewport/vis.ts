// Scene View visualizers: colour by an attribute through a ramp, attribute vectors as lines, and value text markers.
import type { Attrib, AttribClass, Geometry } from '../../core/geometry.ts';

/** `comp` < 0 colours by the vector length (single-component attributes always use their value). */
export type ColorVis = { attr: string; comp: number; ramp: string; range: [number, number] | null };

/** Ramp presets: evenly spaced linear RGB keys. */
export const RAMPS: Record<string, number[][]> = {
  'Infra-red': [[0.05, 0, 0.25], [0.45, 0, 0.7], [0.9, 0.1, 0.25], [1, 0.55, 0], [1, 1, 0.55]],
  'Blue-White-Red': [[0.08, 0.25, 0.9], [1, 1, 1], [0.9, 0.12, 0.08]],
  Viridis: [[0.27, 0.005, 0.33], [0.23, 0.32, 0.55], [0.13, 0.57, 0.55], [0.37, 0.79, 0.38], [0.99, 0.91, 0.14]],
  Grey: [[0, 0, 0], [1, 1, 1]],
};

const numeric = (a?: Attrib) => !!a && a.type !== 'string';

/** A numeric attribute by name, looked up on points, then primitives, then vertices. */
export function findAttrib(geo: Geometry, name: string, filter: (a: Attrib) => boolean = numeric): { cls: AttribClass; a: Attrib } | null {
  for (const cls of ['point', 'prim', 'vertex'] as const) {
    const a = geo.attribs(cls)[name];
    if (a && filter(a)) return { cls, a };
  }
  return null;
}

/** Names of the attributes on points, primitives and vertices (no groups), optionally filtered. */
export function attribNames(geos: Geometry[], filter: (a: Attrib) => boolean = () => true): string[] {
  const out = new Set<string>();
  for (const g of geos)
    for (const cls of ['point', 'prim', 'vertex'] as const)
      for (const [k, a] of Object.entries(g.attribs(cls))) if (!k.startsWith('group:') && filter(a)) out.add(k);
  return [...out].sort();
}

/** One float per element: component `comp`, or the length when comp < 0 (scalars always use their value). */
export function attribScalar(a: Attrib, comp: number): Float32Array {
  const s = a.size, n = Math.floor(a.data.length / s), out = new Float32Array(n), d = a.data;
  if (s === 1 || comp >= 0) {
    const k = s === 1 ? 0 : Math.min(comp, s - 1);
    for (let i = 0; i < n; i++) out[i] = +d[i * s + k] || 0;
    return out;
  }
  for (let i = 0; i < n; i++) {
    let l = 0;
    for (let k = 0; k < s; k++) l += d[i * s + k] * d[i * s + k];
    out[i] = Math.sqrt(l) || 0;
  }
  return out;
}

/** Linear RGB of ramp `keys` at t (clamped to 0..1), written to out[o..o+2]. */
export function rampAt(keys: number[][], t: number, out: Float32Array, o: number): void {
  const x = Math.min(1, Math.max(0, t || 0)) * (keys.length - 1), i = Math.min(keys.length - 2, Math.floor(x)), f = x - i;
  for (let k = 0; k < 3; k++) out[o + k] = keys[i][k] + (keys[i + 1][k] - keys[i][k]) * f;
}

/** Colours for a ColorVis: per element of the attribute's class (null when the geometry lacks the attribute). */
export function colorOverride(geo: Geometry, vis: ColorVis): { cls: AttribClass; rgb: Float32Array; lo: number; hi: number } | null {
  const f = findAttrib(geo, vis.attr);
  if (!f) return null;
  const v = attribScalar(f.a, vis.comp), keys = RAMPS[vis.ramp] ?? RAMPS['Infra-red'];
  let [lo, hi] = vis.range ?? [Infinity, -Infinity];
  if (!vis.range) for (const x of v) (lo = Math.min(lo, x)), (hi = Math.max(hi, x));
  const span = hi - lo || 1, rgb = new Float32Array(v.length * 3);
  for (let i = 0; i < v.length; i++) rampAt(keys, (v[i] - lo) / span, rgb, i * 3);
  return { cls: f.cls, rgb, lo, hi };
}

const num = (x: unknown) => {
  const v = Number(x);
  return Number.isInteger(v) ? String(v) : v.toFixed(Math.abs(v) >= 100 ? 1 : 3);
};

/** Text of element i of an attribute: `0.25`, `(0, 1.5, 0)` or a string. */
export function formatValue(a: Attrib, i: number): string {
  if (a.type === 'string') return String(a.data[i] ?? '');
  if (a.size === 1) return num(a.data[i]);
  const v: string[] = [];
  for (let k = 0; k < a.size; k++) v.push(num(a.data[i * a.size + k]));
  return `(${v.join(', ')})`;
}

/** "P.y" / "Cd[2]" / "v" → attribute name and component (-1 = whole value / length). */
export function parseAttrSpec(spec: string): { attr: string; comp: number } {
  const m = /^\s*([A-Za-z_][\w:]*)\s*(?:\.([xyzw])|\[(\d+)\])?\s*$/.exec(spec);
  if (!m) return { attr: spec.trim(), comp: -1 };
  return { attr: m[1], comp: m[2] ? 'xyzw'.indexOf(m[2]) : m[3] ? +m[3] : -1 };
}
