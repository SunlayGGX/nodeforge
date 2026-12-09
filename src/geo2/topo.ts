// Topology helpers for the curves/modeling pack: prim rebuilding that keeps vertex attributes, edge keys,
// Houdini edge groups ("p3-4 p7-8"), half-edges and boundary loops.
import type { Geometry, Prim } from '../core/geometry.ts';

export type NewPrim = { pts: number[]; closed?: boolean; from: number; packed?: Prim['packed'] };

/**
 * Clone of `src` with new prims. Prim attributes come from prim `from` of `src`; each new vertex copies the vertex
 * attributes of the vertex of prim `from` on the same point (defaults when there is none). Unused points are dropped,
 * except points below `n0` that no prim of `src` used (the input's loose points).
 */
export function rebuild(src: Geometry, prims: NewPrim[], n0 = src.numPoints): Geometry {
  const g = src.clone(), va = Object.entries(src.vertexAttribs), off = src.vertexOffsets();
  g.vertexAttribs = {};
  for (const [k, a] of va) {
    const data: any[] = [];
    for (const p of prims) {
      const old = src.prims[p.from]?.pts;
      for (const pt of p.pts) {
        const c = old ? old.indexOf(pt) : -1;
        for (let t = 0; t < a.size; t++) data.push(c >= 0 ? a.data[(off[p.from] + c) * a.size + t] : a.type === 'string' ? '' : 0);
      }
    }
    g.vertexAttribs[k] = { ...a, data };
  }
  for (const [k, a] of Object.entries(src.primAttribs)) {
    const data: any[] = [];
    for (const p of prims) for (let t = 0; t < a.size; t++) data.push(p.from >= 0 ? a.data[p.from * a.size + t] : a.type === 'string' ? '' : 0);
    g.primAttribs[k] = { ...a, data };
  }
  g.prims = prims.map((p) => (p.packed ? { pts: p.pts, closed: p.closed ?? true, packed: p.packed } : { pts: p.pts, closed: p.closed ?? true }));
  const before = new Array<boolean>(g.numPoints).fill(false), now = new Array<boolean>(g.numPoints).fill(false);
  for (const p of src.prims) for (const i of p.pts) before[i] = true;
  for (const p of g.prims) for (const i of p.pts) now[i] = true;
  return g.keepPoints(now.map((u, i) => u || (i < n0 && !before[i])));
}

// ------------------------------------------------------------------------------- edges

/** 2^26, the viewport's EDGE_KEY: an undirected edge key is lo·EK + hi, a directed one a·EK + b. */
export const EK = 67108864;
export type Edge = [number, number];
export const ekey = (a: number, b: number) => (a < b ? a * EK + b : b * EK + a);
export const kedge = (k: number): Edge => [Math.floor(k / EK), k % EK];

/** Unique edges → incident prim indices (polyline segments too, unless closedOnly). */
export function edgePrims(g: Geometry, closedOnly = false): Map<number, number[]> {
  const m = new Map<number, number[]>();
  g.prims.forEach((p, pi) => {
    if (closedOnly && (!p.closed || p.pts.length < 3)) return;
    const n = p.pts.length;
    for (let k = 0; k < (p.closed ? n : n - 1); k++) {
      const a = p.pts[k], b = p.pts[(k + 1) % n];
      if (a === b) continue;
      const key = ekey(a, b), l = m.get(key);
      if (l) l.push(pi);
      else m.set(key, [pi]);
    }
  });
  return m;
}

/** Directed edges of closed prims (a·EK + b) → [prim, corner of a]. Later duplicates (bad winding) overwrite earlier ones. */
export function halfEdges(g: Geometry): Map<number, [number, number]> {
  const m = new Map<number, [number, number]>();
  g.prims.forEach((p, pi) => {
    if (!p.closed || p.pts.length < 3) return;
    p.pts.forEach((a, k) => m.set(a * EK + p.pts[(k + 1) % p.pts.length], [pi, k]));
  });
  return m;
}

/** Boundary loops of the closed polygons, each running like its faces' edges (the faces are on the left of a → b). */
export function boundaryLoops(g: Geometry): number[][] {
  const he = halfEdges(g), next = new Map<number, number>();
  // shortcut: a point on two boundary loops (bow tie) keeps one outgoing edge; split such points first (PolyDoctor reports them)
  for (const k of he.keys()) { const a = Math.floor(k / EK), b = k % EK; if (!he.has(b * EK + a)) next.set(a, b); }
  const loops: number[][] = [], seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop: number[] = [];
    let v: number | undefined = start;
    while (v !== undefined && !seen.has(v)) seen.add(v), loop.push(v), (v = next.get(v));
    if (v === start && loop.length >= 3) loops.push(loop);
  }
  return loops;
}

// ------------------------------------------------------------------------------- edge groups

/**
 * Edge groups are detail values `edgegroup:<name>` = [[a, b], …] point pairs with a < b (Houdini's edge groups
 * `p3-4 p7-8`, without a new attribute class in the core).
 * shortcut: nodes that renumber points (Blast, Fuse, Merge …) don't remap them; move into the core when edges become an attribute class
 */
export const EDGE_PREFIX = 'edgegroup:';
export const edgeGroupNames = (g: Geometry) => Object.keys(g.detail).filter((k) => k.startsWith(EDGE_PREFIX)).map((k) => k.slice(EDGE_PREFIX.length));
export function edgeGroup(g: Geometry, name: string): Edge[] | null {
  const v = g.detail[EDGE_PREFIX + name];
  return Array.isArray(v) ? (v as Edge[]) : null;
}
export function setEdgeGroup(g: Geometry, name: string, keys: Iterable<number>): void {
  g.detail[EDGE_PREFIX + name] = [...keys].sort((a, b) => a - b).map(kedge);
}
/** Group pattern for edges ("p3-4 p7-8"); viewport edge selections use the same keys. */
export const edgePattern = (keys: Iterable<number>) => [...keys].map((k) => `p${kedge(k).join('-')}`).join(' ');

/**
 * Edges matching a pattern: `p3-4` (one edge), `p1-2-3` (a path), `*`, edge group names (wildcards), `^token` removes.
 * Only edges that exist in `edges` are returned. An empty pattern selects nothing.
 */
export function edgeMask(g: Geometry, pattern: string, edges: Map<number, unknown> = edgePrims(g)): Set<number> {
  const out = new Set<number>();
  for (const raw of String(pattern ?? '').trim().split(/\s+/).filter(Boolean)) {
    const remove = raw.startsWith('^'), tok = remove ? raw.slice(1) : raw;
    let keys: number[];
    if (tok === '*') keys = [...edges.keys()];
    else if (/^p\d+(-\d+)+$/.test(tok)) { const v = tok.slice(1).split('-').map(Number); keys = v.slice(1).map((b, i) => ekey(v[i], b)); }
    else {
      const re = new RegExp('^' + tok.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      const names = edgeGroupNames(g).filter((n) => re.test(n));
      if (!names.length) throw new Error(`Invalid edge group "${tok}" (use p3-4 pairs or an edge group name)`);
      keys = names.flatMap((n) => edgeGroup(g, n)!.map(([a, b]) => ekey(a, b)));
    }
    for (const k of keys) if (remove) out.delete(k); else if (edges.has(k)) out.add(k);
  }
  return out;
}

/** Edges of closed polygons used by exactly one of them. */
export const boundaryEdges = (ep: Map<number, number[]>) => [...ep].filter(([, f]) => f.length === 1).map(([k]) => k);

/** Edges between two closed polygons whose normals differ by more than `angle` degrees (non-manifold edges too). */
export function featureEdges(g: Geometry, angle: number, ep = edgePrims(g, true)): number[] {
  const c = Math.cos((angle * Math.PI) / 180), N = g.prims.map((_, i) => g.primNormal(i).normalize());
  return [...ep].filter(([, f]) => f.length > 2 || (f.length === 2 && N[f[0]].dot(N[f[1]]) < c)).map(([k]) => k);
}
