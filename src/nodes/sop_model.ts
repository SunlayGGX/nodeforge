// Model pack: Houdini's core group, attribute and topology / utility SOPs.
import { Matrix4, Vector3 } from 'three';
import { Geometry, GROUP_PREFIX, type Attrib, type AttribClass, type Prim } from '../core/geometry.ts';
import { composeSRT, defineSop, defKey, evalRamp, P, registry, type CookContext, type Ramp } from '../core/scene.ts';
import { curlNoise, noise3, runSnippet } from '../core/expr.ts';
import { affectedPoints, groupMask, pointsOfPrims, primsOfPoints } from '../core/groups.ts';
import { PointIndex } from '../core/spatial.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, registerShelfTool } from '../ui/shelf_registry.ts';
import { connectedComponents, copyPoint } from './sop_core.ts';

type SopDef = Parameters<typeof defineSop>[0];
const sop = (d: SopDef) => defineSop({ icon: d.type, ...d });
const CLS = ['point', 'prim'], CLS_L = ['Points', 'Primitives'];
const CLS3 = [...CLS, 'detail'], CLS3_L = [...CLS_L, 'Detail'];
const CLS4 = [...CLS3, 'vertex'], CLS4_L = [...CLS3_L, 'Vertices'];
const GCLS = [...CLS, 'vertex'], GCLS_L = [...CLS_L, 'Vertices'];
const MERGE = ['replace', 'union', 'intersect', 'subtract'], MERGE_L = ['Replace Existing', 'Union with Existing', 'Intersect with Existing', 'Subtract from Existing'];
const usesTime = (s: string) => /@(Frame|Time)\b|\$F\b|\$T\b/.test(s);
const gm = (g: Geometry, cls: AttribClass, pat: string, ctx: CookContext) => groupMask(g, cls, pat, ctx.frame, ctx.time);
const v3 = (a: number[]) => new Vector3(a[0], a[1], a[2]);
const dir3 = (a: number[]) => { const v = v3(a); return v.lengthSq() > 0 ? v.normalize() : v.set(0, 1, 0); };
const usedPoints = (g: Geometry) => pointsOfPrims(g, g.prims.map(() => true));
const centroids = (g: Geometry) => g.prims.flatMap((_, i) => g.primCentroid(i).toArray());
/** Positions of the elements of a class (prims use centroids), as a fresh flat array. */
const pos = (g: Geometry, cls: AttribClass) => (cls === 'point' ? g.P.slice() : centroids(g));
const edgeKey = (a: number, b: number) => (a < b ? a + ',' + b : b + ',' + a);
const maxOf = (a: number[], init = -Infinity) => a.reduce((m, v) => Math.max(m, v), init);

/** Attribute / group name pattern: space separated, * ? wildcards, ^name excludes. Wildcards skip P and groups when `protect`. */
function namePattern(pat: string, protect = true): (name: string) => boolean {
  const toks = String(pat ?? '').trim().split(/\s+/).filter(Boolean).map((t) => {
    const neg = t[0] === '^', s = neg ? t.slice(1) : t;
    return { neg, wild: /[*?]/.test(s), re: new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$') };
  });
  return (name) => toks.reduce((hit, t) => (t.re.test(name) && !(protect && t.wild && (name === 'P' || name.startsWith(GROUP_PREFIX))) ? !t.neg : hit), false);
}

/** Deterministic hash random in [0,1) per (element, seed, draw): stable when other elements change. */
function hrand(a: number, b: number, c = 0): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35) ^ Math.imul(c + 0x27d4eb2f, 0x165667b1);
  h ^= h >>> 15, h = Math.imul(h, 0x2c1b3c6d), h ^= h >>> 12, h = Math.imul(h, 0x297a2d39), h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/** Deletes then recreates an attribute (addAttrib alone would keep old values). */
function fresh(g: Geometry, cls: AttribClass, name: string, size: number, type?: Attrib['type']): Attrib {
  delete g.attribs(cls)[name];
  return type === 'string' ? g.addStringAttrib(cls, name) : g.addAttrib(cls, name, size, [], type);
}

function pointPrims(g: Geometry): number[][] {
  const inc: number[][] = Array.from({ length: g.numPoints }, () => []);
  g.prims.forEach((p, i) => p.pts.forEach((v) => inc[v].push(i)));
  return inc;
}

function neighbours(g: Geometry): number[][] {
  const nb: Set<number>[] = Array.from({ length: g.numPoints }, () => new Set());
  for (const p of g.prims) {
    const n = p.pts.length;
    for (let k = 0; k < (p.closed ? n : n - 1); k++) {
      const a = p.pts[k], b = p.pts[(k + 1) % n];
      if (a !== b) nb[a].add(b), nb[b].add(a);
    }
  }
  return nb.map((s) => [...s]);
}

/** Points on edges used by exactly one closed polygon. */
function boundaryPoints(g: Geometry): boolean[] {
  const cnt = new Map<string, number>();
  for (const p of g.prims) if (p.closed) p.pts.forEach((a, k) => { const key = edgeKey(a, p.pts[(k + 1) % p.pts.length]); cnt.set(key, (cnt.get(key) ?? 0) + 1); });
  const out = new Array<boolean>(g.numPoints).fill(false);
  for (const [k, c] of cnt) if (c === 1) for (const i of k.split(',')) out[+i] = true;
  return out;
}

/** Houdini reverse: polygons keep vertex 0 (0 1 2 3 -> 0 3 2 1), polylines flip end to end. */
function reversePrim(p: Prim) {
  p.pts = p.closed ? [p.pts[0], ...p.pts.slice(1).reverse()] : p.pts.reverse();
}
/** Reverses the masked prims and their vertex attributes in step. */
function reversePrims(g: Geometry, mask: ArrayLike<boolean>) {
  const off = g.vertexOffsets(), order: number[] = [];
  g.prims.forEach((p, i) => {
    const n = p.pts.length;
    for (let k = 0; k < n; k++) order.push(off[i] + (!mask[i] ? k : p.closed ? (k ? n - k : 0) : n - 1 - k));
    if (mask[i]) reversePrim(p);
  });
  for (const a of Object.values(g.vertexAttribs)) permute(a, order);
}

function permute(a: Attrib, order: number[]) {
  const out: any[] = [];
  for (const i of order) for (let k = 0; k < a.size; k++) out.push(a.data[i * a.size + k]);
  a.data = out;
}

/** Vertex source: a flat vertex of the old prims, or [a, b, t] = lerp of two of them. */
type VSrc = number | [number, number, number];
type NewPrim = { pts: number[]; closed: boolean; src: number; vs?: VSrc[] };
/**
 * Replaces all prims; each new prim copies the prim attributes of prim `src`. Vertex attributes come from `vs`, or
 * from the vertex of prim `src` at the same point.
 */
function setPrims(g: Geometry, list: NewPrim[]) {
  const order = list.map((p) => p.src), off = g.vertexOffsets();
  for (const a of Object.values(g.primAttribs)) permute(a, order);
  for (const a of Object.values(g.vertexAttribs)) {
    const out: any[] = [];
    for (const l of list)
      l.pts.forEach((pt, k) => {
        const s = l.vs?.[k] ?? off[l.src] + Math.max(0, g.prims[l.src].pts.indexOf(pt));
        for (let t = 0; t < a.size; t++) {
          if (typeof s === 'number') { out.push(a.data[s * a.size + t]); continue; }
          const x = a.data[s[0] * a.size + t], y = a.data[s[1] * a.size + t];
          out.push(a.type ? (s[2] < 0.5 ? x : y) : x + (y - x) * s[2]);
        }
      });
    a.data = out;
  }
  g.prims = list.map(({ pts, closed }) => ({ pts, closed }));
}

/** New point between a and b; numeric attributes are interpolated, ints/strings (groups) taken from the nearer end. */
function lerpPoint(g: Geometry, a: number, b: number, t: number): number {
  const i = g.numPoints;
  for (const at of Object.values(g.points))
    for (let k = 0; k < at.size; k++) {
      const x = at.data[a * at.size + k], y = at.data[b * at.size + k];
      at.data.push(at.type ? (t < 0.5 ? x : y) : x + (y - x) * t);
    }
  return i;
}

/** Removes repeated consecutive vertices; with `deldegen` drops polygons under 3 and polylines under 2 vertices. */
function cleanPrims(g: Geometry, deldegen: boolean) {
  const off = g.vertexOffsets(), keep: number[] = [];
  g.prims.forEach((p, i) => {
    const q = p.pts.map((_, k) => k).filter((k) => k === 0 || p.pts[k] !== p.pts[k - 1]);
    while (p.closed && q.length > 1 && p.pts[q[q.length - 1]] === p.pts[q[0]]) q.pop();
    for (const k of q) keep.push(off[i] + k);
    p.pts = q.map((k) => p.pts[k]);
  });
  for (const a of Object.values(g.vertexAttribs)) permute(a, keep);
  if (deldegen) g.keepPrimsOnly(g.prims.map((p) => p.pts.length >= (p.closed ? 3 : 2)));
}

/** Fuses masked points closer than tol (average position), remaps prims and drops the merged-away points. */
function fuse(g: Geometry, mask: boolean[], tol: number, deldegen: boolean): Geometry {
  const n = g.numPoints, P_ = g.P, idx = new PointIndex(P_), parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
  for (let i = 0; i < n; i++)
    if (mask[i])
      for (const j of idx.within(P_[i * 3], P_[i * 3 + 1], P_[i * 3 + 2], tol))
        if (mask[j]) { const a = find(i), b = find(j); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); }
  const sum = new Array<number>(n * 3).fill(0), cnt = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) { const r = find(i); cnt[r]++; for (let k = 0; k < 3; k++) sum[r * 3 + k] += P_[i * 3 + k]; }
  for (let i = 0; i < n; i++) if (find(i) === i) for (let k = 0; k < 3; k++) P_[i * 3 + k] = sum[i * 3 + k] / cnt[i];
  for (const p of g.prims) p.pts = p.pts.map(find);
  cleanPrims(g, deldegen);
  return g.keepPoints(parent.map((_, i) => find(i) === i));
}

/** Flips polygons so neighbours across shared edges have consistent winding (flood fill from each piece's first prim). */
function orientPolys(g: Geometry) {
  const edges = new Map<string, number[]>(), flip = g.prims.map(() => false), before = g.prims.map((p) => p.pts.slice());
  g.prims.forEach((p, i) => p.closed && p.pts.forEach((a, k) => { const key = edgeKey(a, p.pts[(k + 1) % p.pts.length]); const l = edges.get(key); l ? l.push(i) : edges.set(key, [i]); }));
  const done = g.prims.map((p) => !p.closed);
  for (let s = 0; s < g.prims.length; s++) {
    if (done[s]) continue;
    done[s] = true;
    const stack = [s];
    while (stack.length) {
      const pts = g.prims[stack.pop()!].pts;
      pts.forEach((a, k) => {
        const b = pts[(k + 1) % pts.length];
        for (const j of edges.get(edgeKey(a, b)) ?? []) {
          if (done[j]) continue;
          done[j] = true;
          const q = g.prims[j].pts;
          if (q[(q.indexOf(a) + 1) % q.length] === b) reversePrim(g.prims[j]), (flip[j] = true);
          stack.push(j);
        }
      });
    }
  }
  if (flip.some(Boolean)) g.prims.forEach((p, i) => (p.pts = before[i])), reversePrims(g, flip);
}

/** Ear-clipping triangulation of a planar polygon (handles concave), in the plane of normal n. */
function triangulate(P_: number[], pts: number[], n: Vector3): number[][] {
  const ax = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)], w = ax[0] > ax[1] ? (ax[0] > ax[2] ? 0 : 2) : ax[1] > ax[2] ? 1 : 2;
  const u = (w + 1) % 3, v = (w + 2) % 3, sg = n.getComponent(w) < 0 ? -1 : 1;
  const cr = (a: number, b: number, c: number) => sg * ((P_[b * 3 + u] - P_[a * 3 + u]) * (P_[c * 3 + v] - P_[a * 3 + v]) - (P_[b * 3 + v] - P_[a * 3 + v]) * (P_[c * 3 + u] - P_[a * 3 + u]));
  const rem = pts.slice(), tris: number[][] = [];
  while (rem.length > 3) {
    const m = rem.length;
    let k = 0;
    for (; k < m; k++) {
      const a = rem[(k + m - 1) % m], b = rem[k], c = rem[(k + 1) % m];
      if (cr(a, b, c) > 1e-12 && !rem.some((q) => q !== a && q !== b && q !== c && cr(a, b, q) >= 0 && cr(b, c, q) >= 0 && cr(c, a, q) >= 0)) break;
    }
    if (k === m) k = 0; // no clean ear (degenerate / self-intersecting): clip anyway so we terminate
    tris.push([rem[(k + m - 1) % m], rem[k], rem[(k + 1) % m]]);
    rem.splice(k, 1);
  }
  tris.push(rem);
  return tris;
}

/** k nearest indices within maxd (nearest first). */
function knn(idx: PointIndex, x: number, y: number, z: number, k: number, maxd: number): number[] {
  if (k <= 1) { const i = idx.nearest(x, y, z, maxd); return i < 0 ? [] : [i]; }
  for (let r = idx.cell; ; r *= 2) {
    const h = idx.within(x, y, z, Math.min(r, maxd), k);
    if (h.length >= k || r >= maxd || r > idx.cell * 1e6) return h;
  }
}

/** Laplacian smoothing of point attributes over edge connectivity. */
function blur(g: Geometry, names: string[], mask: boolean[], iters: number, step: number, pin?: boolean[]) {
  const nb = neighbours(g);
  for (const name of names) {
    const a = g.points[name];
    if (!a || a.type === 'string') continue;
    let d = a.data;
    for (let it = 0; it < iters; it++) {
      const nd = d.slice();
      for (let i = 0; i < nb.length; i++) {
        if (!mask[i] || pin?.[i] || !nb[i].length) continue;
        for (let k = 0; k < a.size; k++) {
          let s = 0;
          for (const j of nb[i]) s += d[j * a.size + k];
          nd[i * a.size + k] = d[i * a.size + k] + step * (s / nb[i].length - d[i * a.size + k]);
        }
      }
      d = nd;
    }
    a.data = d;
  }
}

/** Connected piece number per element (points not on any prim get their own piece). */
function components(g: Geometry, cls: AttribClass): number[] {
  const comp = connectedComponents(g);
  if (cls === 'prim') return comp;
  const out = new Array<number>(g.numPoints).fill(-1);
  g.prims.forEach((pr, i) => pr.pts.forEach((v) => (out[v] = comp[i])));
  let next = maxOf(comp, -1) + 1;
  return out.map((c) => (c < 0 ? next++ : c));
}

/** For each element of class `to`, the elements of class `from` that map onto it (point/prim/vertex). */
function classLists(g: Geometry, from: AttribClass, to: AttribClass): number[][] {
  const off = g.vertexOffsets(), vPt = g.prims.flatMap((p) => p.pts), vPrim = g.prims.flatMap((p, i) => p.pts.map(() => i));
  if (to === 'vertex') return (from === 'point' ? vPt : vPrim).map((i) => [i]);
  if (from === 'vertex') {
    if (to === 'prim') return g.prims.map((_, i) => Array.from({ length: off[i + 1] - off[i] }, (_, k) => off[i] + k));
    const l: number[][] = Array.from({ length: g.numPoints }, () => []);
    vPt.forEach((pt, v) => l[pt].push(v));
    return l;
  }
  return from === 'point' ? g.prims.map((pr) => pr.pts) : pointPrims(g);
}

/** Clone with a vertex P (copied from the points) so vertex expressions can use @P. */
function withVertexP(g: Geometry): Geometry {
  const c = g.clone(), a = c.addAttrib('vertex', 'P', 3);
  g.prims.flatMap((p) => p.pts).forEach((pt, v) => { for (let k = 0; k < 3; k++) a.data[v * 3 + k] = g.P[pt * 3 + k]; });
  return c;
}

function writeGroup(g: Geometry, cls: AttribClass, name: string, sel: boolean[], op: string) {
  if (!name) throw new Error('Group name is empty');
  const old = g.group(cls, name) ?? new Array<boolean>(sel.length).fill(false);
  g.setGroup(cls, name, sel.map((v, i) => (op === 'union' ? v || old[i] : op === 'intersect' ? v && old[i] : op === 'subtract' ? old[i] && !v : v)));
}

const cookSop = (type: string, parms: Record<string, any>, ctx: CookContext) => registry.get(defKey('sop', type))!.cook!([], parms, ctx) as Geometry;
const hide = (name: string, ...vals: any[]) => ({ hideWhen: (p: Record<string, any>) => !vals.includes(p[name]) });

// ================================================================================ Groups

sop({
  type: 'groupcreate', label: 'Group Create', category: 'Group', inputs: 1, minInputs: 1,
  parms: [
    P.string('groupname', 'Group Name', 'group1'), P.menu('grouptype', 'Group Type', ['prim', 'point', 'vertex'], { menuLabels: ['Primitives', 'Points', 'Vertices'] }),
    P.menu('mergeop', 'Initial Merge', MERGE, { menuLabels: MERGE_L }),
    P.toggle('groupbase', 'Enable Base Group', true, { folder: 'Base Group' }), P.string('basegroup', 'Base Group', '', { folder: 'Base Group', ...hide('groupbase', true) }),
    P.toggle('groupbounding', 'Keep in Bounding Regions', false, { folder: 'Keep in Bounding Regions' }),
    P.vec3('size', 'Size', [1, 1, 1], { folder: 'Keep in Bounding Regions', ...hide('groupbounding', true) }), P.vec3('t', 'Center', [0, 0, 0], { folder: 'Keep in Bounding Regions', ...hide('groupbounding', true) }),
    P.toggle('includenotwhollycontained', 'Include Partially Contained Primitives', false, { folder: 'Keep in Bounding Regions', ...hide('groupbounding', true) }),
    P.toggle('groupnormal', 'Keep by Normals', false, { folder: 'Keep by Normals' }), P.vec3('dir', 'Direction', [0, 0, 1], { folder: 'Keep by Normals', ...hide('groupnormal', true) }),
    P.float('angle', 'Spread Angle', 180, { folder: 'Keep by Normals', min: 0, max: 180, ...hide('groupnormal', true) }),
    P.toggle('groupexpr', 'Keep by Expression', false, { folder: 'Keep by Expression' }), P.code('expr', 'VEXpression', '@P.y > 0', { folder: 'Keep by Expression', ...hide('groupexpr', true) }),
  ],
  timeDependent: (p) => p.groupexpr && usesTime(p.expr),
  help: 'Creates or edits a point or primitive group. Elements start from the Base Group (everything when its pattern is empty) and are then narrowed by each enabled filter: inside a bounding box (prims need all their points inside unless partially contained ones are included), normals within the spread angle of a direction, and a VEX-style expression. The result replaces, unions, intersects or subtracts from an existing group of the same name.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.grouptype, n = g.count(cls);
    let sel = p.groupbase ? gm(g, cls, p.basegroup, ctx) : new Array<boolean>(n).fill(true);
    const and = (m: boolean[]) => (sel = sel.map((v, i) => v && m[i]));
    if (p.groupbounding) {
      const inBox = Array.from({ length: g.numPoints }, (_, i) => [0, 1, 2].every((k) => Math.abs(g.P[i * 3 + k] - p.t[k]) <= Math.abs(p.size[k]) / 2 + 1e-9));
      and(cls === 'point' ? inBox : cls === 'vertex' ? g.prims.flatMap((pr) => pr.pts.map((pt) => inBox[pt])) : primsOfPoints(g, inBox, p.includenotwhollycontained));
    }
    if (p.groupnormal) {
      const d = dir3(p.dir), c = Math.cos((p.angle * Math.PI) / 180) - 1e-9, v = new Vector3();
      const N = cls === 'point' ? (g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals()) : cls === 'vertex' && g.vertexAttribs.N?.size === 3 ? g.vertexAttribs.N.data : null;
      const prim = cls === 'vertex' ? g.prims.flatMap((pr, i) => pr.pts.map(() => i)) : null;
      and(Array.from({ length: n }, (_, i) => (N ? v.fromArray(N, i * 3) : g.primNormal(prim ? prim[i] : i, v)).normalize().dot(d) >= c));
    }
    if (p.groupexpr && String(p.expr).trim()) and(runSnippet(cls === 'vertex' ? withVertexP(g) : g.clone(), cls, p.expr, 'expr', ctx.frame, ctx.time));
    writeGroup(g, cls, p.groupname, sel, p.mergeop);
    return g;
  },
});

sop({
  type: 'groupexpression', label: 'Group Expression', category: 'Group', inputs: 1, minInputs: 1,
  parms: [P.menu('grouptype', 'Group Type', GCLS, { menuLabels: GCLS_L }), P.group({ help: 'Only these elements are tested' }), P.string('groupname', 'Group Name', 'group1'), P.code('snippet', 'VEXpression', '@P.y > 0'), P.menu('mergeop', 'Merge Op', MERGE, { menuLabels: MERGE_L })],
  timeDependent: (p) => usesTime(p.snippet),
  help: 'Builds a group from a VEX-style boolean expression evaluated per point or primitive (e.g. @P.y > 0, @ptnum % 2 == 0, @Cd.r > 0.5). For primitives @P is the centroid. The result is merged with an existing group of the same name using the merge operation.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.grouptype, base = gm(g, cls, p.group, ctx);
    const m = runSnippet(cls === 'vertex' ? withVertexP(g) : g.clone(), cls, p.snippet, 'expr', ctx.frame, ctx.time);
    writeGroup(g, cls, p.groupname, m.map((v, i) => v && base[i]), p.mergeop);
    return g;
  },
});

sop({
  type: 'grouppromote', label: 'Group Promote', category: 'Group', inputs: 1, minInputs: 1,
  parms: [
    P.string('group', 'Group', '', { help: 'Group names to convert (wildcards allowed; empty = all)' }),
    P.menu('fromtype', 'Convert From', GCLS, { menuLabels: GCLS_L }), P.menu('totype', 'Convert To', ['prim', 'point', 'vertex'], { menuLabels: ['Primitives', 'Points', 'Vertices'] }),
    P.toggle('newname', 'Rename', false), P.string('toname', 'New Name', 'group1', hide('newname', true)),
    P.toggle('preserve', 'Keep Original Group', false), P.toggle('onlyfull', 'Include Only Elements Entirely Contained in Original Group', false),
  ],
  help: 'Converts groups between points, primitives and vertices (a vertex maps to its point and its primitive). A primitive joins when any of its points is in the group (all of them with "entirely contained"); a point joins when it belongs to any grouped primitive (only grouped primitives with "entirely contained"). The original group is removed unless kept.',
  cook([src], p) {
    const g = src.clone(), from: AttribClass = p.fromtype, to: AttribClass = p.totype;
    if (from === to) return g;
    const names = g.groupNames(from).filter(namePattern(p.group || '*', false)), lists = classLists(g, from, to);
    for (const name of names) {
      const sel = g.group(from, name)!;
      const out = lists.map((l) => (p.onlyfull ? l.length > 0 && l.every((i) => sel[i]) : l.some((i) => sel[i])));
      if (!p.preserve) g.deleteGroup(from, name);
      g.setGroup(to, p.newname && p.toname && names.length === 1 ? p.toname : name, out);
    }
    return g;
  },
});

sop({
  type: 'groupdelete', label: 'Group Delete', category: 'Group', inputs: 1, minInputs: 1,
  parms: [P.menu('grouptype', 'Group Type', ['guess', 'point', 'prim', 'vertex'], { menuLabels: ['Guess from Group', 'Points', 'Primitives', 'Vertices'] }), P.string('group', 'Group', '', { help: 'Group names to delete: wildcards (piece*) and ^name exclusions allowed' })],
  help: 'Deletes groups (not the elements in them) whose names match the pattern, e.g. "*", "piece* ^piece0". Guess deletes matching point and primitive groups.',
  cook([src], p) {
    const g = src.clone(), match = namePattern(p.group, false);
    for (const cls of (p.grouptype === 'guess' ? GCLS : [p.grouptype]) as AttribClass[]) for (const n of g.groupNames(cls)) if (match(n)) g.deleteGroup(cls, n);
    return g;
  },
});

// ================================================================================ Attributes

sop({
  type: 'attribcreate', label: 'Attribute Create', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.string('name', 'Name', 'attribute1'), P.menu('class', 'Class', CLS4, { menuLabels: CLS4_L }),
    P.menu('type', 'Type', ['float', 'int', 'vector', 'string'], { menuLabels: ['Float', 'Integer', 'Vector', 'String'] }),
    P.int('size', 'Size', 1, { min: 1, max: 4, ...hide('type', 'float', 'int') }), P.vec4('value', 'Value', [0, 0, 0, 0], { hideWhen: (p) => p.type === 'string' }), P.string('string', 'String', '', hide('type', 'string')),
  ],
  help: 'Creates (or overwrites) a point, primitive, vertex or detail attribute and sets it to a value on the grouped elements. Elements outside the group keep their existing value, or 0 / empty for a new attribute. Vectors have 3 components; floats and integers 1 to 4.',
  cook([src], p, ctx) {
    const g = src.clone(), name = String(p.name).trim();
    if (!name) throw new Error('Attribute name is empty');
    const str = p.type === 'string', size = p.type === 'vector' ? 3 : str ? 1 : Math.min(4, Math.max(1, Math.round(p.size)));
    const val = p.value.slice(0, size).map((v: number) => (p.type === 'int' ? Math.round(v) : v));
    if (p.class === 'detail') return (g.detail[name] = str ? p.string : size === 1 ? val[0] : val), g;
    const cls: AttribClass = p.class, ex = g.attribs(cls)[name];
    const a = ex && ex.size === size && (ex.type === 'string') === str ? ex : fresh(g, cls, name, size, str ? 'string' : p.type === 'int' ? 'int' : undefined);
    const m = gm(g, cls, p.group, ctx);
    for (let i = 0; i < m.length; i++) if (m[i]) for (let k = 0; k < size; k++) a.data[i * size + k] = str ? p.string : val[k];
    return g;
  },
});

sop({
  type: 'attribdelete', label: 'Attribute Delete', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [P.string('ptdel', 'Point Attributes', ''), P.string('vtxdel', 'Vertex Attributes', ''), P.string('primdel', 'Primitive Attributes', ''), P.string('dtldel', 'Detail Attributes', ''), P.toggle('negate', 'Delete Non Selected', false)],
  help: 'Deletes point, vertex, primitive or detail attributes by name pattern per class (space separated, wildcards, ^name to exclude, e.g. "* ^Cd"). P can never be deleted and groups are not attributes. With Delete Non Selected, every attribute of a class with a non-empty pattern except the matching ones is deleted.',
  cook([src], p) {
    const g = src.clone();
    for (const [set, pat] of [[g.points, p.ptdel], [g.vertexAttribs, p.vtxdel], [g.primAttribs, p.primdel], [g.detail, p.dtldel]] as [Record<string, unknown>, string][]) {
      if (!String(pat).trim()) continue;
      const m = namePattern(pat);
      for (const k of Object.keys(set)) if (!(set === g.points && k === 'P') && !k.startsWith(GROUP_PREFIX) && m(k) !== p.negate) delete set[k];
    }
    return g;
  },
});

sop({
  type: 'attribrename', label: 'Attribute Rename', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [P.menu('class', 'Class', CLS4, { menuLabels: CLS4_L }), P.string('oldname', 'Original Name', 'Cd', { help: 'Space-separated names; paired with New Name by position' }), P.string('newname', 'New Name', 'Color')],
  help: 'Renames attributes of one class. Several names can be renamed at once by listing them in the same order in both fields. An existing attribute with the new name is replaced. P cannot be renamed.',
  cook([src], p, ctx) {
    const g = src.clone(), set: Record<string, any> = p.class === 'detail' ? g.detail : g.attribs(p.class);
    const from = String(p.oldname).trim().split(/\s+/), to = String(p.newname).trim().split(/\s+/);
    from.forEach((a, i) => {
      const b = to[i];
      if (!a || !b || a === b || !(a in set)) return void (a && b && a !== b && ctx.warn(`No ${p.class} attribute "${a}"`));
      if ((a === 'P' || b === 'P') && set === g.points) return void ctx.warn('P cannot be renamed');
      set[b] = set[a];
      delete set[a];
    });
    return g;
  },
});

const agg = (v: any[], m: string) =>
  m === 'first' ? v[0] : m === 'last' ? v[v.length - 1] : m === 'min' ? v.reduce((a, b) => Math.min(a, b)) : m === 'max' ? v.reduce((a, b) => Math.max(a, b)) : v.reduce((a, b) => a + b, 0) / (m === 'sum' ? 1 : v.length);

sop({
  type: 'attribpromote', label: 'Attribute Promote', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.string('inname', 'Original Name', 'Cd', { help: 'Attribute names; wildcards allowed' }), P.menu('inclass', 'Original Class', CLS4, { menuLabels: CLS4_L }),
    P.menu('outclass', 'New Class', CLS4, { menuLabels: CLS4_L, default: 'prim' }),
    P.menu('method', 'Promotion Method', ['mean', 'min', 'max', 'sum', 'first', 'last'], { menuLabels: ['Average', 'Minimum', 'Maximum', 'Sum', 'First Match', 'Last Match'] }),
    P.toggle('useoutname', 'Change New Name', false), P.string('outname', 'New Name', '', hide('useoutname', true)), P.toggle('deletein', 'Delete Original', true),
  ],
  help: 'Moves attributes between classes. Point to primitive combines the points of each primitive, primitive to point combines the primitives sharing each point, vertex to point/primitive combines the vertices of each point/primitive, point/primitive to vertex copies the value onto each vertex, and anything to detail combines all elements, using the promotion method (average, min, max, sum, first, last; strings use first/last). Detail values are copied to every element.',
  cook([src], p, ctx) {
    const g = src.clone(), from: string = p.inclass, to: string = p.outclass;
    if (from === to) return g;
    const set: Record<string, any> = from === 'detail' ? g.detail : g.attribs(from as AttribClass);
    const names = Object.keys(set).filter((k) => !k.startsWith(GROUP_PREFIX) && namePattern(p.inname)(k));
    if (!names.length) ctx.warn(`No ${from} attribute matches "${p.inname}"`);
    const all = (cls: string) => [Array.from({ length: g.count(cls as AttribClass) }, (_, i) => i)];
    const lists = to === 'detail' ? all(from) : from === 'detail' ? [] : classLists(g, from as AttribClass, to as AttribClass);
    for (const name of names) {
      const out = p.useoutname && p.outname && names.length === 1 ? p.outname : name;
      if (from === 'detail') {
        const v = set[name], str = typeof v === 'string', arr = Array.isArray(v) ? v.map(Number) : [+v];
        const a = fresh(g, to as AttribClass, out, str ? 1 : arr.length, str ? 'string' : undefined);
        for (let i = 0; i < g.count(to as AttribClass); i++) for (let k = 0; k < a.size; k++) a.data[i * a.size + k] = str ? v : arr[k];
      } else {
        const a: Attrib = set[name], str = a.type === 'string', m = str ? (p.method === 'last' ? 'last' : 'first') : p.method;
        const vals = lists.map((l) => Array.from({ length: a.size }, (_, k) => (l.length ? agg(l.map((i) => a.data[i * a.size + k]), m) : str ? '' : 0)));
        if (to === 'detail') g.detail[out] = a.size === 1 ? vals[0][0] : vals[0];
        else {
          const b = fresh(g, to as AttribClass, out, a.size, a.type);
          vals.forEach((v, i) => v.forEach((x, k) => (b.data[i * a.size + k] = x)));
        }
      }
      if (p.deletein && !(from === 'point' && name === 'P')) delete set[name];
    }
    return g;
  },
});

sop({
  type: 'attribtransfer', label: 'Attribute Transfer', category: 'Attribute', inputs: 2, minInputs: 2, inputLabels: ['Geometry', 'Source'],
  parms: [
    P.toggle('pointattribs', 'Points', true), P.string('pointattriblist', 'Point Attributes', '*', hide('pointattribs', true)),
    P.toggle('primitiveattribs', 'Primitives', false), P.string('primattriblist', 'Primitive Attributes', '*', hide('primitiveattribs', true)),
    P.int('maxsamplecount', 'Max Sample Count', 1, { min: 1, folder: 'Conditions' }),
    P.toggle('threshold', 'Distance Threshold', true, { folder: 'Conditions' }), P.float('thresholddist', 'Distance', 0.1, { folder: 'Conditions', ...hide('threshold', true) }),
    P.float('blendwidth', 'Blend Width', 0, { folder: 'Conditions', ...hide('threshold', true) }),
  ],
  help: 'Copies attributes from the nearest points (or primitive centroids) of the second input. Elements within the distance threshold receive the full value, the blend width fades it out beyond that, and farther elements are unchanged. With several samples the values are inverse-distance averaged. "*" does not match P; name it explicitly to transfer positions.',
  cook([dst, from], p) {
    const g = dst.clone();
    for (const cls of CLS as AttribClass[]) {
      if (!(cls === 'point' ? p.pointattribs : p.primitiveattribs) || !from.count(cls)) continue;
      const match = namePattern(cls === 'point' ? p.pointattriblist : p.primattriblist);
      const pairs = Object.entries(from.attribs(cls)).filter(([k]) => !k.startsWith(GROUP_PREFIX) && match(k))
        .map(([k, a]) => [a, a.type === 'string' ? g.addStringAttrib(cls, k) : g.addAttrib(cls, k, a.size, [], a.type)] as const);
      if (!pairs.length) continue;
      const SP = pos(from, cls), DP = pos(g, cls), idx = new PointIndex(SP), k = Math.max(1, p.maxsamplecount);
      const r0 = p.threshold ? p.thresholddist : Infinity, bw = p.threshold ? Math.max(0, p.blendwidth) : 0;
      for (let i = 0; i < g.count(cls); i++) {
        const x = DP[i * 3], y = DP[i * 3 + 1], z = DP[i * 3 + 2], near = knn(idx, x, y, z, k, r0 + bw);
        if (!near.length) continue;
        const dd = near.map((j) => Math.hypot(SP[j * 3] - x, SP[j * 3 + 1] - y, SP[j * 3 + 2] - z));
        const w = dd[0] <= r0 ? 1 : bw > 0 ? 1 - (dd[0] - r0) / bw : 0;
        if (w <= 0) continue;
        const wt = dd.map((d) => 1 / (d + 1e-9)), ws = wt.reduce((a, b) => a + b, 0);
        for (const [a, b] of pairs)
          for (let c = 0; c < a.size; c++) {
            if (a.type === 'string') { if (w >= 0.5) b.data[i] = a.data[near[0]]; continue; }
            let v = 0;
            near.forEach((j, t) => (v += wt[t] * a.data[j * a.size + c]));
            v = b.data[i * a.size + c] + (v / ws - b.data[i * a.size + c]) * w;
            b.data[i * a.size + c] = a.type === 'int' ? Math.round(v) : v;
          }
      }
    }
    return g;
  },
});

sop({
  type: 'attribnoise', label: 'Attribute Noise', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.menu('class', 'Class', CLS, { menuLabels: CLS_L }), P.group(), P.string('attribs', 'Attribute Names', 'P', { help: 'Names (wildcards match existing ones). Missing P/Cd/N/v are created as vectors, others as floats' }),
    P.toggle('displacenml', 'Displace Along Normal', false, hide('class', 'point')), P.menu('operation', 'Operation', ['add', 'set'], { menuLabels: ['Add', 'Set'] }),
    P.menu('noisetype', 'Noise Type', ['perlin', 'curl'], { menuLabels: ['Perlin', 'Curl (divergence free)'] }),
    P.float('amplitude', 'Amplitude', 0.5), P.float('elementsize', 'Element Size', 1), P.vec3('offset', 'Offset', [0, 0, 0]),
    P.int('oct', 'Max Octaves', 1, { min: 1, max: 8 }), P.float('rough', 'Roughness', 0.5),
    P.toggle('animated', 'Animate Noise', false), P.float('pulseduration', 'Pulse Duration', 1, hide('animated', true)),
  ],
  timeDependent: (p) => !!p.animated,
  help: 'Adds (or sets) fractal Perlin or curl noise on float and vector attributes, sampled at each point (or primitive centroid). Element Size scales the noise features, Offset moves the noise field (keyframe it to animate), and Animate Noise scrolls it over time. For P, Displace Along Normal moves points along N instead.',
  // shortcut: 3D noise only, so animation scrolls the field rather than evolving it; upgrade with a 4D noise in expr.ts
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.class, X = pos(g, cls), es = p.elementsize || 1, m = gm(g, cls, p.group, ctx);
    const ta = p.animated ? ctx.time / (p.pulseduration || 1) : 0, o = p.offset.map((v: number) => v + ta), amp = p.amplitude;
    const sample = (x: number, y: number, z: number) => {
      const out = [0, 0, 0];
      for (let i = 0, a = 1, f = 1; i < Math.max(1, p.oct); i++, a *= p.rough, f *= 2) {
        const v = p.noisetype === 'curl' ? curlNoise(x * f, y * f, z * f) : [0, 1, 2].map((c) => noise3(x * f + c * 17.31, y * f - c * 5.73, z * f + c * 11.9));
        for (let k = 0; k < 3; k++) out[k] += a * v[k];
      }
      return out;
    };
    const names = [...new Set(String(p.attribs).trim().split(/\s+/).filter(Boolean).flatMap((t) => (/[*?]/.test(t) ? Object.keys(g.attribs(cls)).filter(namePattern(t)) : [t])))];
    const N = p.displacenml && cls === 'point' ? (g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals()) : null;
    for (const name of names) {
      const a = g.attribs(cls)[name] ?? g.addAttrib(cls, name, ['P', 'Cd', 'N', 'v', 'up'].includes(name) ? 3 : 1);
      if (a.type === 'string') continue;
      for (let i = 0; i < m.length; i++) {
        if (!m[i]) continue;
        const v = sample(X[i * 3] / es + o[0], X[i * 3 + 1] / es + o[1], X[i * 3 + 2] / es + o[2]);
        if (name === 'P' && N) { for (let k = 0; k < 3; k++) a.data[i * 3 + k] += N[i * 3 + k] * v[0] * amp; continue; }
        for (let k = 0; k < a.size; k++) a.data[i * a.size + k] = amp * v[k % 3] + (p.operation === 'set' ? 0 : a.data[i * a.size + k]);
      }
    }
    return g;
  },
});

sop({
  type: 'attribrandomize', label: 'Attribute Randomize', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.string('name', 'Attribute Name', 'Cd'), P.menu('class', 'Attribute Class', CLS, { menuLabels: CLS_L }), P.int('dimension', 'Dimensions', 3, { min: 1, max: 4 }),
    P.menu('distribution', 'Distribution', ['uniform', 'gaussian'], { menuLabels: ['Uniform (Continuous)', 'Normal (Gaussian)'] }),
    P.vec4('min', 'Min Value', [0, 0, 0, 0], hide('distribution', 'uniform')), P.vec4('max', 'Max Value', [1, 1, 1, 1], hide('distribution', 'uniform')),
    P.vec4('mean', 'Mean', [0, 0, 0, 0], hide('distribution', 'gaussian')), P.vec4('deviation', 'Standard Deviation', [1, 1, 1, 1], hide('distribution', 'gaussian')),
    P.menu('operation', 'Operation', ['set', 'add', 'mult'], { menuLabels: ['Set Value', 'Add', 'Multiply'] }), P.int('seed', 'Global Seed', 0),
  ],
  help: 'Sets an attribute to random values per element, uniform between Min and Max or normally distributed around a Mean. Randomness is keyed on the id attribute when present (else the element number), so values stay stable when other elements are added or removed.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.class, dim = Math.min(4, Math.max(1, Math.round(p.dimension))), name = String(p.name).trim();
    if (!name) throw new Error('Attribute name is empty');
    const ex = g.attribs(cls)[name], a = ex && ex.size === dim && ex.type !== 'string' ? ex : fresh(g, cls, name, dim);
    const id = g.attribs(cls).id, m = gm(g, cls, p.group, ctx);
    for (let i = 0; i < m.length; i++) {
      if (!m[i]) continue;
      const key = id?.size === 1 ? Math.round(id.data[i]) : i;
      for (let k = 0; k < dim; k++) {
        const r = hrand(key, p.seed, k * 2), j = i * dim + k;
        const v = p.distribution === 'gaussian' ? p.mean[k] + p.deviation[k] * Math.sqrt(-2 * Math.log(1 - r)) * Math.cos(2 * Math.PI * hrand(key, p.seed, k * 2 + 1)) : p.min[k] + (p.max[k] - p.min[k]) * r;
        a.data[j] = p.operation === 'add' ? a.data[j] + v : p.operation === 'mult' ? a.data[j] * v : v;
      }
    }
    return g;
  },
});

const blurParms = (def: string, iters: number, step: number, stepLabel: string) => [P.group(), P.string('attributes', 'Attributes', def), P.int('iterations', 'Iterations', iters, { min: 0 }), P.float('stepsize', stepLabel, step), P.toggle('pinborder', 'Pin Border Points', false)];
const blurCook: SopDef['cook'] = ([src], p, ctx) => {
  const g = src.clone(), names = Object.keys(g.points).filter((k) => !k.startsWith(GROUP_PREFIX) && namePattern(p.attributes, false)(k));
  blur(g, names, gm(g, 'point', p.group, ctx), Math.max(0, p.iterations), p.stepsize, p.pinborder ? boundaryPoints(g) : undefined);
  if (names.includes('P') && g.points.N?.size === 3) g.points.N.data = g.computePointNormals();
  return g;
};

sop({
  type: 'attribblur', label: 'Attribute Blur', category: 'Attribute', inputs: 1, minInputs: 1, parms: blurParms('P', 10, 0.5, 'Step Size'), cook: blurCook,
  help: 'Blurs point attributes (P, Cd, any float or vector) by repeatedly moving each value toward the average of its edge-connected neighbours. More iterations or a larger step blur further. Border points can be pinned.',
});

sop({
  type: 'smooth', label: 'Smooth', category: 'Deform', inputs: 1, minInputs: 1, parms: blurParms('P', 10, 0.5, 'Strength'), cook: blurCook,
  help: 'Smooths the shape (or other point attributes) with Laplacian relaxation over point connectivity: each iteration moves points toward the average of their neighbours by Strength. Pin Border Points keeps open edges in place. Normals are recomputed when P changes.',
});

sop({
  type: 'attribremap', label: 'Attribute Remap', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [P.menu('class', 'Class', CLS, { menuLabels: CLS_L }), P.group(), P.string('attrib', 'Attribute', 'Cd'), P.vec2('inrange', 'Input Range', [0, 1]), P.vec2('outrange', 'Output Range', [0, 1]), P.ramp('remapramp', 'Remap Ramp')],
  help: 'Remaps every component of a numeric attribute: the value is normalized from the input range to 0-1 (clamped), shaped by the ramp, then scaled into the output range.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.class, a = g.attribs(cls)[p.attrib];
    if (!a || a.type === 'string') throw new Error(`No numeric ${cls} attribute "${p.attrib}"`);
    const m = gm(g, cls, p.group, ctx), [i0, i1] = p.inrange, [o0, o1] = p.outrange, r: Ramp = p.remapramp;
    for (let i = 0; i < m.length; i++)
      if (m[i]) for (let k = 0; k < a.size; k++) { const j = i * a.size + k; a.data[j] = o0 + (o1 - o0) * +(evalRamp(r, (a.data[j] - i0) / (i1 - i0 || 1)) as number); }
    return g;
  },
});

sop({
  type: 'enumerate', label: 'Enumerate', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.menu('grouptype', 'Entity', CLS, { menuLabels: CLS_L }), P.string('attribname', 'Attribute', 'index'),
    P.toggle('usepieceattrib', 'Enable Piece Attribute', false), P.string('pieceattrib', 'Piece Attribute', 'name', hide('usepieceattrib', true)),
    P.menu('attribtype', 'Type', ['int', 'string'], { menuLabels: ['Integer', 'String'] }), P.string('prefix', 'Prefix', 'piece', hide('attribtype', 'string')),
  ],
  help: 'Writes a running index (0, 1, 2 …) over the grouped points or primitives into an attribute. With a piece attribute the count restarts for each distinct piece value. String type writes prefix + index.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.grouptype, m = gm(g, cls, p.group, ctx), pa = p.usepieceattrib ? g.attribs(cls)[p.pieceattrib] : null;
    if (p.usepieceattrib && !pa) throw new Error(`No ${cls} attribute "${p.pieceattrib}"`);
    const str = p.attribtype === 'string', a = str ? g.addStringAttrib(cls, p.attribname) : g.addAttrib(cls, p.attribname, 1, [], 'int'), counts = new Map<unknown, number>();
    for (let i = 0; i < m.length; i++) {
      if (!m[i]) continue;
      const key = pa ? pa.data.slice(i * pa.size, i * pa.size + pa.size).join(',') : 0, c = counts.get(key) ?? 0;
      counts.set(key, c + 1);
      a.data[i] = str ? p.prefix + c : c;
    }
    return g;
  },
});

sop({
  type: 'name', label: 'Name', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.menu('class', 'Class', ['prim', 'point'], { menuLabels: ['Primitives', 'Points'] }), P.string('attribname', 'Name Attribute', 'name'),
    P.menu('method', 'Name By', ['group', 'groupnames', 'connectivity'], { menuLabels: ['Group', 'Group Names', 'Connectivity'] }),
    P.group(hide('method', 'group')), P.string('name1', 'Name', 'piece1', hide('method', 'group')),
    P.string('namefromgroupmask', 'Group Mask', '*', hide('method', 'groupnames')), P.string('pattern', 'Name Pattern', 'piece#', { help: '# becomes the piece number', ...hide('method', 'connectivity') }),
  ],
  help: 'Sets a string name attribute: on the elements of a group, from the names of the groups each element belongs to, or per connected piece using a pattern where # is the piece number (piece0, piece1 …). Other elements keep their existing name.',
  cook([src], p, ctx) {
    const g = src.clone(), cls: AttribClass = p.class, a = g.addStringAttrib(cls, p.attribname);
    if (p.method === 'group') gm(g, cls, p.group, ctx).forEach((v, i) => v && (a.data[i] = p.name1));
    else if (p.method === 'groupnames') for (const n of g.groupNames(cls).filter(namePattern(p.namefromgroupmask, false))) g.group(cls, n)!.forEach((v, i) => v && (a.data[i] = n));
    else components(g, cls).forEach((c, i) => (a.data[i] = String(p.pattern).replace(/#/g, String(c))));
    return g;
  },
});

sop({
  type: 'connectivity', label: 'Connectivity', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.menu('connecttype', 'Connectivity Type', CLS, { menuLabels: CLS_L }), P.string('attribname', 'Attribute', 'class'),
    P.menu('attribtype', 'Attribute Type', ['int', 'string'], { menuLabels: ['Integer', 'String'] }), P.string('prefix', 'Prefix', 'piece', hide('attribtype', 'string')),
  ],
  help: 'Finds connected pieces (primitives sharing points) and writes the piece number into a point or primitive attribute, "class" by default. String type writes prefix + number.',
  cook([src], p) {
    const g = src.clone(), cls: AttribClass = p.connecttype, comp = components(g, cls);
    if (p.attribtype === 'string') fresh(g, cls, p.attribname, 1, 'string').data = comp.map((c) => p.prefix + c);
    else fresh(g, cls, p.attribname, 1, 'int').data = comp;
    return g;
  },
});

// ================================================================================ Topology / utility

sop({
  type: 'fuse', label: 'Fuse', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [P.group({ help: 'Points to fuse' }), P.float('tol3d', 'Snap Distance', 0.001), P.toggle('deldegen', 'Remove Degenerate', true)],
  help: 'Consolidates points closer than the snap distance into one (at their average position), rewires primitives to the surviving points and removes primitives that collapse (repeated vertices, polygons under 3 points).',
  cook([src], p, ctx) {
    const g = src.clone();
    return fuse(g, gm(g, 'point', p.group, ctx), Math.max(0, p.tol3d), p.deldegen);
  },
});

sop({
  type: 'clean', label: 'Clean', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [P.toggle('fusepts', 'Consolidate Points', false), P.float('fusedist', 'Distance', 0.001, hide('fusepts', true)), P.toggle('orientpolys', 'Orient Polygons', false), P.toggle('deldegen', 'Remove Degenerate Primitives', true), P.toggle('delunusedpts', 'Remove Unused Points', true)],
  help: 'Repairs geometry: optionally fuses nearby points, removes repeated vertices and degenerate primitives, makes polygon winding consistent across shared edges, and deletes points no primitive uses.',
  cook([src], p) {
    let g = src.clone();
    if (p.fusepts) g = fuse(g, new Array<boolean>(g.numPoints).fill(true), p.fusedist, p.deldegen);
    else cleanPrims(g, p.deldegen);
    if (p.orientpolys) orientPolys(g);
    return p.delunusedpts ? g.keepPoints(usedPoints(g)) : g;
  },
});

sop({
  type: 'reverse', label: 'Reverse', category: 'Polygon', inputs: 1, minInputs: 1, parms: [P.group()],
  help: 'Reverses the vertex order (winding) of primitives, flipping which side faces front. Polygons keep their first vertex, like Houdini.',
  cook([src], p, ctx) {
    const g = src.clone();
    reversePrims(g, gm(g, 'prim', p.group, ctx));
    return g;
  },
});

sop({
  type: 'facet', label: 'Facet', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [P.group(), P.toggle('cons', 'Consolidate Points', false), P.float('dist', 'Distance', 0.001, hide('cons', true)), P.toggle('unique', 'Unique Points', false), P.toggle('postnml', 'Post-Compute Normals', false)],
  help: 'Controls shared points and normals: Consolidate fuses nearby points, Unique Points gives every grouped primitive its own copies of its points (so shading is faceted), and Post-Compute Normals writes point normals N afterwards.',
  cook([src], p, ctx) {
    let g = src.clone();
    if (p.cons) g = fuse(g, affectedPoints(g, 'prim', p.group, ctx.frame, ctx.time), p.dist, true);
    if (p.unique) {
      const sel = gm(g, 'prim', p.group, ctx), before = usedPoints(g), n0 = g.numPoints;
      g.prims.forEach((pr, i) => sel[i] && (pr.pts = pr.pts.map((v) => copyPoint(g, v, g.P[v * 3], g.P[v * 3 + 1], g.P[v * 3 + 2]))));
      g.keepPoints(usedPoints(g).map((u, i) => u || (i < n0 && !before[i])));
    }
    if (p.postnml) g.addAttrib('point', 'N', 3).data = g.computePointNormals();
    return g;
  },
});

sop({
  type: 'divide', label: 'Divide', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [P.group(), P.toggle('convex', 'Convex Polygons', true), P.int('numsides', 'Maximum Edges', 3, { min: 3 })],
  help: 'Splits polygons with more than Maximum Edges sides. With 3 it triangulates by ear clipping, which handles concave polygons; larger values fan-split into pieces of at most that many sides. Primitive attributes are copied to the pieces.',
  // shortcut: Maximum Edges > 3 fan-splits (correct for convex polygons only); Remove Shared Edges / Dual not implemented
  cook([src], p, ctx) {
    const g = src.clone(), sel = gm(g, 'prim', p.group, ctx), n = new Vector3(), ms = Math.max(3, Math.round(p.numsides));
    if (!p.convex) return g;
    const list: NewPrim[] = [];
    g.prims.forEach((pr, i) => {
      const k = pr.pts.length;
      if (!sel[i] || !pr.closed || k <= ms) return void list.push({ ...pr, src: i });
      if (ms === 3) for (const t of triangulate(g.P, pr.pts, g.primNormal(i, n))) list.push({ pts: t, closed: true, src: i });
      else for (let s = 1; s < k - 1; s += ms - 2) list.push({ pts: [pr.pts[0], ...pr.pts.slice(s, Math.min(s + ms - 1, k))], closed: true, src: i });
    });
    setPrims(g, list);
    return g;
  },
});

sop({
  type: 'mirror', label: 'Mirror', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.vec3('origin', 'Origin', [0, 0, 0]), P.vec3('dir', 'Direction', [1, 0, 0]), P.float('dist', 'Distance', 0),
    P.toggle('keepOriginal', 'Keep Original', true), P.toggle('reverse', 'Reverse Normals', true),
    P.toggle('consolidatepts', 'Consolidate Seams', true), P.float('consolidatetol', 'Distance', 0.001, hide('consolidatepts', true)),
    P.toggle('createGroup', 'Create Output Group', false), P.string('newg', 'Output Group', 'mirrored', hide('createGroup', true)),
  ],
  help: 'Reflects geometry (or a primitive group) across the plane through Origin (+ Distance along Direction) with normal Direction. The copy\'s winding is reversed so it faces outward, N is reflected, and points lying on the plane are shared with the original so the seam is welded.',
  cook([src], p, ctx) {
    const n = dir3(p.dir), o = v3(p.origin).addScaledVector(n, p.dist), d = 2 * o.dot(n), v = new Vector3();
    const m = new Matrix4().set(1 - 2 * n.x * n.x, -2 * n.x * n.y, -2 * n.x * n.z, d * n.x, -2 * n.y * n.x, 1 - 2 * n.y * n.y, -2 * n.y * n.z, d * n.y, -2 * n.z * n.x, -2 * n.z * n.y, 1 - 2 * n.z * n.z, d * n.z, 0, 0, 0, 1);
    const copy = src.clone().transform(m);
    if (p.reverse) reversePrims(copy, copy.prims.map(() => true));
    if (p.group) copy.keepPrimsOnly(gm(src, 'prim', p.group, ctx));
    if (p.createGroup && p.newg) copy.setGroup('prim', p.newg, copy.prims.map(() => true));
    const g = p.keepOriginal ? src.clone() : new Geometry(), n0 = g.numPoints, used = usedPoints(copy);
    g.append(copy);
    const drop = new Array<boolean>(g.numPoints).fill(false), remap = new Map<number, number>();
    for (let j = 0; j < copy.numPoints; j++) drop[n0 + j] = !!p.group && !used[j];
    if (n0 && p.consolidatepts)
      for (let j = 0; j < n0; j++) if (Math.abs(v.fromArray(src.P, j * 3).sub(o).dot(n)) <= p.consolidatetol) drop[n0 + j] = true, remap.set(n0 + j, j);
    if (remap.size) for (const pr of g.prims) pr.pts = pr.pts.map((i) => remap.get(i) ?? i);
    return g.keepPoints(drop.map((x) => !x));
  },
});

sop({
  type: 'bend', label: 'Bend', category: 'Deform', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.float('bend', 'Bend', 90, { help: 'Degrees over the capture length' }), P.float('twist', 'Twist', 0),
    P.vec3('origin', 'Capture Origin', [0, 0, 0]), P.vec3('dir', 'Capture Direction', [0, 1, 0]), P.float('length', 'Capture Length', 1),
    P.vec3('up', 'Up Vector', [1, 0, 0], { help: 'The geometry bends toward this direction' }),
  ],
  help: 'Bends geometry along an arc. The capture region starts at Capture Origin and runs Capture Length along Capture Direction; it is bent by the Bend angle toward the Up Vector (and twisted about the capture axis). Points before the origin are untouched; points past the end follow rigidly along the end tangent.',
  cook([src], p, ctx) {
    const g = src.clone(), a = dir3(p.dir), o = v3(p.origin), u = v3(p.up);
    u.addScaledVector(a, -u.dot(a));
    if (u.lengthSq() < 1e-12) throw new Error('Up Vector must not be parallel to the Capture Direction');
    u.normalize();
    const w = new Vector3().crossVectors(a, u), L = Math.max(1e-9, p.length), th = (p.bend * Math.PI) / 180, tw = (p.twist * Math.PI) / 180, v = new Vector3();
    const mask = affectedPoints(g, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      v.fromArray(g.P, i * 3).sub(o);
      let s = v.dot(a), x = v.dot(u), y = v.dot(w);
      const t = Math.min(1, Math.max(0, s / L));
      if (tw) { const c = Math.cos(tw * t), sn = Math.sin(tw * t); [x, y] = [x * c - y * sn, x * sn + y * c]; }
      if (Math.abs(th) > 1e-9 && s > 0) {
        // arc of radius R about a centre R along u; past the end continue along the end tangent
        const R = L / th, phi = th * t, e = s - L * t, r = R - x;
        x = R - r * Math.cos(phi) + e * Math.sin(phi);
        s = r * Math.sin(phi) + e * Math.cos(phi);
      }
      v.copy(o).addScaledVector(a, s).addScaledVector(u, x).addScaledVector(w, y).toArray(g.P, i * 3);
    }
    // shortcut: N is recomputed (smooth) rather than deformed with the Jacobian; upgrade if custom normals must survive
    if (g.points.N?.size === 3) g.points.N.data = g.computePointNormals();
    return g;
  },
});

sop({
  type: 'twist', label: 'Twist', category: 'Deform', inputs: 1, minInputs: 1,
  parms: [P.group(), P.menu('paxis', 'Primary Axis', ['x', 'y', 'z'], { menuLabels: ['X', 'Y', 'Z'], default: 'y' }), P.vec3('p', 'Pivot', [0, 0, 0]), P.float('strength', 'Strength', 90, { help: 'Degrees of twist per unit along the axis' })],
  help: 'Twists geometry about the primary axis through the pivot: each point rotates by Strength degrees per unit of distance from the pivot along the axis.',
  cook([src], p, ctx) {
    const g = src.clone(), ax = 'xyz'.indexOf(p.paxis), b = (ax + 1) % 3, c = (ax + 2) % 3, pv = p.p, P_ = g.P;
    const mask = affectedPoints(g, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const ang = ((p.strength * Math.PI) / 180) * (P_[i * 3 + ax] - pv[ax]), cs = Math.cos(ang), sn = Math.sin(ang);
      const db = P_[i * 3 + b] - pv[b], dc = P_[i * 3 + c] - pv[c];
      P_[i * 3 + b] = pv[b] + db * cs - dc * sn;
      P_[i * 3 + c] = pv[c] + db * sn + dc * cs;
    }
    if (g.points.N?.size === 3) g.points.N.data = g.computePointNormals();
    return g;
  },
});

sop({
  type: 'peak', label: 'Peak', category: 'Deform', inputs: 1, minInputs: 1,
  parms: [P.group(), P.menu('grouptype', 'Group Type', CLS, { menuLabels: CLS_L }), P.float('dist', 'Distance', 0.1), P.toggle('updatenmls', 'Recompute Normals', true)],
  help: 'Moves points along their normals by Distance (N, or computed smooth normals when missing): positive inflates, negative shrinks.',
  cook([src], p, ctx) {
    const g = src.clone(), N = g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals(), m = affectedPoints(g, p.grouptype, p.group, ctx.frame, ctx.time);
    for (let i = 0; i < m.length; i++) if (m[i]) for (let k = 0; k < 3; k++) g.P[i * 3 + k] += N[i * 3 + k] * p.dist;
    if (p.updatenmls && g.points.N?.size === 3) g.points.N.data = g.computePointNormals();
    return g;
  },
});

sop({
  type: 'pointjitter', label: 'Point Jitter', category: 'Deform', inputs: 1, minInputs: 1,
  parms: [P.group(), P.float('scale', 'Scale', 0.1), P.vec3('axis', 'Axis Scale', [1, 1, 1]), P.int('seed', 'Global Seed', 1)],
  help: 'Moves each point by a random offset of up to half the scale along each axis (times Axis Scale). The offset is stable per point (or per id when present) for a given seed.',
  cook([src], p, ctx) {
    const g = src.clone(), m = gm(g, 'point', p.group, ctx), id = g.points.id;
    for (let i = 0; i < m.length; i++) {
      const key = id?.size === 1 ? Math.round(id.data[i]) : i;
      if (m[i]) for (let k = 0; k < 3; k++) g.P[i * 3 + k] += (hrand(key, p.seed, k) - 0.5) * p.scale * p.axis[k];
    }
    return g;
  },
});

sop({
  type: 'relax', label: 'Relax', category: 'Deform', inputs: 1, minInputs: 1,
  parms: [P.group(), P.int('iterations', 'Max Iterations', 10, { min: 0 }), P.float('radius', 'Point Radius', 0.1), P.string('radiusattrib', 'Radius Attribute', 'pscale', { help: 'Used for the radius when present' }), P.float('radiusscale', 'Point Radius Scale', 1)],
  help: 'Pushes overlapping points apart until spheres of their radius (pscale or Point Radius) no longer overlap, for evenly spaced scatters. Points with N only move in their tangent plane, so scattered points stay roughly on the surface.',
  // shortcut: no projection back onto a surface input; tangent-plane moves via N only
  cook([src], p, ctx) {
    const g = src.clone(), np = g.numPoints, P_ = g.P, mask = gm(g, 'point', p.group, ctx), ra = g.points[p.radiusattrib];
    const rad = Array.from({ length: np }, (_, i) => (ra?.size === 1 ? ra.data[i] : p.radius) * p.radiusscale), maxR = maxOf(rad, 0);
    const N = g.points.N?.size === 3 ? g.points.N.data : null, d = new Array<number>(np * 3);
    for (let it = 0; it < p.iterations; it++) {
      const idx = new PointIndex(P_);
      let moved = false;
      d.fill(0);
      for (let i = 0; i < np; i++) {
        if (!mask[i]) continue;
        for (const j of idx.within(P_[i * 3], P_[i * 3 + 1], P_[i * 3 + 2], rad[i] + maxR)) {
          if (j === i) continue;
          let dx = P_[i * 3] - P_[j * 3], dy = P_[i * 3 + 1] - P_[j * 3 + 1], dz = P_[i * 3 + 2] - P_[j * 3 + 2], len = Math.hypot(dx, dy, dz);
          const ov = rad[i] + rad[j] - len;
          if (ov <= 0) continue;
          if (len < 1e-12) (dx = hrand(i, it, 0) - 0.5), (dy = hrand(i, it, 1) - 0.5), (dz = hrand(i, it, 2) - 0.5), (len = Math.hypot(dx, dy, dz) || 1);
          const f = ov / 2 / len;
          d[i * 3] += dx * f, d[i * 3 + 1] += dy * f, d[i * 3 + 2] += dz * f, (moved = true);
        }
      }
      if (!moved) break;
      for (let i = 0; i < np; i++) {
        const dn = N ? d[i * 3] * N[i * 3] + d[i * 3 + 1] * N[i * 3 + 1] + d[i * 3 + 2] * N[i * 3 + 2] : 0;
        for (let k = 0; k < 3; k++) P_[i * 3 + k] += d[i * 3 + k] - (N ? dn * N[i * 3 + k] : 0);
      }
    }
    return g;
  },
});

sop({
  type: 'bound', label: 'Bound', category: 'Utility', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.menu('grouptype', 'Group Type', CLS, { menuLabels: CLS_L }), P.menu('boundtype', 'Bounding Type', ['box', 'sphere'], { menuLabels: ['Bounding Box', 'Bounding Sphere'] }),
    P.vec3('minpad', 'Lower Padding', [0, 0, 0], hide('boundtype', 'box')), P.vec3('maxpad', 'Upper Padding', [0, 0, 0], hide('boundtype', 'box')),
    P.toggle('dodivs', 'Divisions', false, hide('boundtype', 'box')), P.vec3('divs', 'Divisions', [3, 3, 3], { hideWhen: (p) => p.boundtype !== 'box' || !p.dodivs }),
  ],
  help: 'Outputs the axis-aligned bounding box of the input (or a group), with optional padding and divisions, or a bounding sphere centred on the box that contains every point.',
  cook([src], p, ctx) {
    const m = affectedPoints(src, p.grouptype, p.group, ctx.frame, ctx.time), min = new Vector3(Infinity, Infinity, Infinity), max = min.clone().negate(), v = new Vector3();
    m.forEach((on, i) => on && (min.min(v.fromArray(src.P, i * 3)), max.max(v)));
    if (min.x > max.x) return ctx.warn('No points to bound'), new Geometry();
    if (p.boundtype === 'sphere') {
      const c = min.clone().add(max).multiplyScalar(0.5);
      const r = Math.max(1e-6, Math.sqrt(m.reduce((s, on, i) => (on ? Math.max(s, v.fromArray(src.P, i * 3).distanceToSquared(c)) : s), 0)));
      return cookSop('sphere', { type: 'polygon', rad: [r, r, r], t: c.toArray(), scale: 1, freq: 3, rows: 13, cols: 24 }, ctx);
    }
    min.sub(v3(p.minpad)), max.add(v3(p.maxpad));
    return cookSop('box', { size: max.clone().sub(min).toArray(), t: min.clone().add(max).multiplyScalar(0.5).toArray(), scale: 1, divs: p.dodivs ? p.divs : [2, 2, 2] }, ctx);
  },
});

sop({
  type: 'clip', label: 'Clip', category: 'Polygon', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.menu('clipop', 'Keep', ['above', 'below', 'both'], { menuLabels: ['Primitives Above the Plane', 'Primitives Below the Plane', 'All Primitives'] }),
    P.vec3('origin', 'Origin', [0, 0, 0]), P.float('dist', 'Distance', 0), P.vec3('dir', 'Direction', [0, 1, 0]),
    P.toggle('newg', 'Create Groups', false), P.string('above', 'Above Plane Group', 'above', hide('newg', true)), P.string('below', 'Below Plane Group', 'below', hide('newg', true)),
  ],
  help: 'Cuts primitives with a plane (through Origin, offset by Distance along the Direction normal) and keeps the part above, below, or both halves split along the cut. Polygons crossing the plane are split exactly, with new points interpolating point attributes and shared between neighbouring faces; polylines are cut into segments.',
  cook([src], p, ctx) {
    const g = src.clone(), n = dir3(p.dir), off = v3(p.origin).dot(n) + p.dist, n0 = g.numPoints, before = usedPoints(g);
    const D = Array.from({ length: n0 }, (_, i) => g.P[i * 3] * n.x + g.P[i * 3 + 1] * n.y + g.P[i * 3 + 2] * n.z - off);
    const sel = gm(g, 'prim', p.group, ctx), sides = p.clipop === 'above' ? [1] : p.clipop === 'below' ? [-1] : [1, -1], cuts = new Map<string, number>(), voff = g.vertexOffsets();
    const cut = (a: number, b: number) => {
      const [lo, hi] = a < b ? [a, b] : [b, a], k = lo + ',' + hi;
      let c = cuts.get(k);
      if (c === undefined) cuts.set(k, (c = lerpPoint(g, lo, hi, D[lo] / (D[lo] - D[hi]))));
      return c;
    };
    const list: (NewPrim & { side: number })[] = [];
    g.prims.forEach((pr, i) => {
      if (!sel[i]) return void list.push({ ...pr, src: i, side: 0 });
      const m = pr.pts.length, o = voff[i];
      for (const s of sides) {
        const runs: [number[], VSrc[]][] = [];
        let cur: number[] = [], cv: VSrc[] = [];
        for (let k = 0; k < m; k++) {
          const k1 = (k + 1) % m, a = pr.pts[k], b = pr.pts[k1];
          if (s * D[a] >= 0) cur.push(a), cv.push(o + k);
          else if (!pr.closed && cur.length) runs.push([cur, cv]), (cur = []), (cv = []);
          if ((pr.closed || k < m - 1) && D[a] * D[b] < 0) cur.push(cut(a, b)), cv.push([o + k, o + k1, D[a] / (D[a] - D[b])]);
        }
        if (cur.length) runs.push([cur, cv]);
        for (const [r, vs] of runs) if (r.length >= (pr.closed ? 3 : 2)) list.push({ pts: r, closed: pr.closed, src: i, side: s, vs });
      }
    });
    setPrims(g, list);
    if (p.newg) for (const [name, s] of [[p.above, 1], [p.below, -1]] as const) if (name) g.setGroup('prim', name, list.map((l) => l.side === s));
    const used = usedPoints(g);
    return g.keepPoints(used.map((u, i) => u || (i < n0 && !before[i] && sides.some((s) => s * D[i] >= 0))));
  },
});

sop({
  type: 'measure', label: 'Measure', category: 'Attribute', inputs: 1, minInputs: 1,
  parms: [
    P.group(), P.menu('measure', 'Measure', ['perimeter', 'area', 'curvature'], { menuLabels: ['Perimeter', 'Area', 'Curvature'] }),
    P.menu('curvaturetype', 'Curvature Type', ['mean', 'gaussian'], { menuLabels: ['Mean', 'Gaussian'], ...hide('measure', 'curvature') }),
    P.string('attribname', 'Attribute Name', '', { help: 'Defaults to the measure name' }),
  ],
  help: 'Measures elements into an attribute: perimeter and area per primitive, or curvature per point. Mean curvature is about 1/R on a sphere of radius R (positive where convex); Gaussian curvature uses the angle deficit and is about 1/R².',
  cook([src], p, ctx) {
    const g = src.clone(), name = String(p.attribname).trim() || p.measure, A = new Vector3(), B = new Vector3(), C = new Vector3();
    if (p.measure !== 'curvature') {
      const a = g.addAttrib('prim', name, 1), m = gm(g, 'prim', p.group, ctx);
      g.prims.forEach((pr, i) => {
        if (!m[i]) return;
        if (p.measure === 'area') return void (a.data[i] = pr.closed && pr.pts.length > 2 ? g.primNormal(i, A).length() / 2 : 0);
        let s = 0;
        for (let k = 0; k < (pr.closed ? pr.pts.length : pr.pts.length - 1); k++) s += A.fromArray(g.P, pr.pts[k] * 3).distanceTo(B.fromArray(g.P, pr.pts[(k + 1) % pr.pts.length] * 3));
        a.data[i] = s;
      });
      return g;
    }
    const np = g.numPoints, m = gm(g, 'point', p.group, ctx), out = new Array<number>(np).fill(0);
    if (p.curvaturetype === 'mean') {
      const N = g.computePointNormals(), nb = neighbours(g);
      for (let i = 0; i < np; i++) {
        let num = 0, den = 0;
        for (const j of nb[i]) { A.fromArray(g.P, i * 3).sub(B.fromArray(g.P, j * 3)); num += A.dot(C.fromArray(N, i * 3)); den += A.lengthSq(); }
        out[i] = den > 0 ? (2 * num) / den : 0;
      }
    } else {
      const ang = new Array<number>(np).fill(0), area = new Array<number>(np).fill(0), bnd = boundaryPoints(g);
      g.prims.forEach((pr, pi) => {
        const k = pr.pts.length;
        if (!pr.closed || k < 3) return;
        const ar = g.primNormal(pi, A).length() / 2 / k;
        pr.pts.forEach((b, j) => {
          B.fromArray(g.P, pr.pts[(j + k - 1) % k] * 3).sub(A.fromArray(g.P, b * 3));
          C.fromArray(g.P, pr.pts[(j + 1) % k] * 3).sub(A);
          ang[b] += B.angleTo(C), area[b] += ar;
        });
      });
      for (let i = 0; i < np; i++) out[i] = area[i] > 0 ? ((bnd[i] ? Math.PI : 2 * Math.PI) - ang[i]) / area[i] : 0;
    }
    const a = g.addAttrib('point', name, 1);
    for (let i = 0; i < np; i++) if (m[i]) a.data[i] = out[i];
    return g;
  },
});

const SORTS = ['none', 'byx', 'byy', 'byz', 'rev', 'random', 'proximity', 'vector'], SORT_L = ['No Change', 'By X', 'By Y', 'By Z', 'Reverse', 'Random', 'Proximity to Point', 'Along Vector'];
const sortParms = (sort: string, pre: string, label: string) => [
  P.menu(sort, `${label} Sort`, SORTS, { menuLabels: SORT_L }), P.int(`${pre}seed`, 'Seed', 0, hide(sort, 'random')),
  P.vec3(`${pre}prox`, 'Point', [0, 0, 0], hide(sort, 'proximity')), P.vec3(`${pre}dir`, 'Vector', [0, 1, 0], hide(sort, 'vector')),
];
/** New order (new index -> old index), or null for no change. X: flat positions. */
function sortOrder(X: number[], how: string, seed: number, prox: number[], dir: number[]): number[] | null {
  const ids = Array.from({ length: X.length / 3 }, (_, i) => i);
  const by = (f: (i: number) => number) => { const k = ids.map(f); return ids.sort((a, b) => k[a] - k[b] || a - b); };
  if (how.startsWith('by')) { const c = 'xyz'.indexOf(how[2]); return by((i) => X[i * 3 + c]); }
  if (how === 'rev') return ids.reverse();
  if (how === 'random') return by((i) => hrand(i, seed));
  if (how === 'proximity') return by((i) => (X[i * 3] - prox[0]) ** 2 + (X[i * 3 + 1] - prox[1]) ** 2 + (X[i * 3 + 2] - prox[2]) ** 2);
  if (how === 'vector') return by((i) => X[i * 3] * dir[0] + X[i * 3 + 1] * dir[1] + X[i * 3 + 2] * dir[2]);
  return null;
}

sop({
  type: 'sort', label: 'Sort', category: 'Utility', inputs: 1, minInputs: 1,
  parms: [...sortParms('ptsort', 'point', 'Point'), ...sortParms('primsort', 'prim', 'Primitive')],
  help: 'Reorders point and primitive numbers: by X/Y/Z position, reversed, randomly (seeded), by distance to a point, or along a vector. Geometry is unchanged; primitives are rewired to the renumbered points. Primitives sort by centroid.',
  cook([src], p) {
    const g = src.clone();
    const po = sortOrder(g.P, p.ptsort, p.pointseed, p.pointprox, p.pointdir);
    if (po) {
      const inv = new Array<number>(po.length);
      po.forEach((old, nw) => (inv[old] = nw));
      for (const a of Object.values(g.points)) permute(a, po);
      for (const pr of g.prims) pr.pts = pr.pts.map((v) => inv[v]);
    }
    const qo = sortOrder(centroids(g), p.primsort, p.primseed, p.primprox, p.primdir);
    if (qo) setPrims(g, qo.map((i) => ({ ...g.prims[i], src: i })));
    return g;
  },
});

sop({
  type: 'copyxform', label: 'Copy and Transform', category: 'Copy', inputs: 1, minInputs: 1,
  parms: [
    P.int('ncy', 'Total Number', 2, { min: 0 }), P.vec3('t', 'Translate', [0, 0, 0]), P.vec3('r', 'Rotate', [0, 0, 0]), P.vec3('s', 'Scale', [1, 1, 1]),
    P.float('scale', 'Uniform Scale', 1), P.vec3('p', 'Pivot Translate', [0, 0, 0]), P.string('copynumattrib', 'Copy Number Attribute', 'copynum', { help: 'Point and primitive attribute; empty to skip' }),
  ],
  help: 'Makes Total Number copies of the input. The first copy is untransformed and each following copy applies the transform once more (cumulative), e.g. translate + rotate builds a spiral staircase. Each copy\'s number is written to a point and primitive attribute.',
  cook([src], p) {
    const m = composeSRT(p.t, p.r, p.s.map((v: number) => v * p.scale), p.p), cur = new Matrix4(), out = new Geometry(), name = String(p.copynumattrib).trim();
    for (let k = 0; k < Math.max(0, p.ncy); k++, cur.premultiply(m)) {
      const c = src.clone().transform(cur);
      if (name) for (const cls of CLS as AttribClass[]) fresh(c, cls, name, 1, 'int').data.fill(k);
      out.append(c);
    }
    return out;
  },
});

const JUSTIFY = ['none', 'min', 'center', 'max'], JUSTIFY_L = ['None', 'Min', 'Center', 'Max'];
sop({
  type: 'matchsize', label: 'Match Size', category: 'Manipulate', inputs: 2, minInputs: 1, inputLabels: ['Geometry', 'Reference (optional)'],
  parms: [
    P.toggle('dotranslate', 'Translate', true), P.vec3('t', 'Target Center', [0, 0, 0]), P.vec3('size', 'Target Size', [1, 1, 1]),
    ...['x', 'y', 'z'].map((a) => P.menu(`justify_${a}`, `Justify ${a.toUpperCase()}`, JUSTIFY, { menuLabels: JUSTIFY_L, default: 'center' })),
    P.toggle('doscale', 'Scale to Fit', false), P.toggle('uniformscale', 'Uniform Scale', true, hide('doscale', true)),
  ],
  help: 'Moves and optionally scales geometry so its bounding box matches a target box: the second input\'s bounds when connected, otherwise Target Center / Size. Justify chooses which side (min, center, max) of the boxes are aligned per axis; None leaves that axis in place. Uniform scaling fits inside the target.',
  cook([src, ref], p) {
    const g = src.clone();
    if (!g.numPoints) return g;
    const sb = g.bbox(), tb = ref?.numPoints ? ref.bbox() : { min: v3(p.t).addScaledVector(v3(p.size), -0.5), max: v3(p.t).addScaledVector(v3(p.size), 0.5) };
    const ss = sb.max.clone().sub(sb.min), ts = tb.max.clone().sub(tb.min);
    let s = [0, 1, 2].map((a) => (p.doscale && ss.getComponent(a) > 1e-12 ? ts.getComponent(a) / ss.getComponent(a) : 1));
    if (p.doscale && p.uniformscale) { const ok = s.filter((_, a) => ss.getComponent(a) > 1e-12), f = ok.length ? Math.min(...ok) : 1; s = [f, f, f]; }
    const at = (b: typeof sb, a: number, j: string) => (j === 'min' ? b.min.getComponent(a) : j === 'max' ? b.max.getComponent(a) : (b.min.getComponent(a) + b.max.getComponent(a)) / 2);
    const tr = [0, 1, 2].map((a) => { const j = p[`justify_${'xyz'[a]}`], c = at(sb, a, 'center'); return !p.dotranslate || j === 'none' ? c - c * s[a] : at(tb, a, j) - at(sb, a, j) * s[a]; });
    return g.transform(new Matrix4().set(s[0], 0, 0, tr[0], 0, s[1], 0, tr[1], 0, 0, s[2], tr[2], 0, 0, 0, 1));
  },
});

sop({
  type: 'ray', label: 'Ray', category: 'Utility', inputs: 2, minInputs: 2, inputLabels: ['Geometry to project', 'Collision geometry'],
  parms: [
    P.group(), P.menu('dirmethod', 'Direction from', ['vector', 'normal'], { menuLabels: ['Vector', 'Normal'] }), P.vec3('dir', 'Ray Direction', [0, -1, 0], hide('dirmethod', 'vector')),
    P.toggle('reverse', 'Reverse Rays', false), P.toggle('lookfar', 'Intersect Farthest Surface', false),
    P.toggle('dotrans', 'Transform Points', true), P.float('scale', 'Scale', 1, hide('dotrans', true)), P.float('lift', 'Lift', 0, hide('dotrans', true)),
    P.toggle('putnml', 'Point Intersection Normal', false), P.toggle('putdist', 'Point Intersection Distance', false),
    P.toggle('newgrp', 'Create Point Group', false), P.string('hitgrp', 'Ray Hit Group', 'rayHitGroup', hide('newgrp', true)),
  ],
  help: 'Projects points of the first input along a direction (or their normals) onto the polygons of the second input. Hit points move to the nearest intersection (or farthest), scaled by Scale and lifted off the surface by Lift. Optionally writes the hit normal to N, the hit distance to "dist", and a group of points that hit.',
  // shortcut: brute-force ray/triangle tests (points x triangles); add a BVH when collision meshes get large. "Minimum distance" method not implemented
  cook([src, col], p, ctx) {
    const g = src.clone(), C = col.P, tris: number[] = [], tn: number[] = [], n = new Vector3();
    col.prims.forEach((pr, i) => {
      if (!pr.closed || pr.pts.length < 3) return;
      col.primNormal(i, n).normalize();
      for (const t of triangulate(C, pr.pts, n)) tris.push(...t), tn.push(n.x, n.y, n.z);
    });
    const N = p.dirmethod === 'normal' ? (g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals()) : null;
    if (p.putnml && g.points.N?.size !== 3) g.addAttrib('point', 'N', 3).data = g.computePointNormals();
    const NN = p.putnml ? g.points.N.data : null, dist = p.putdist ? g.addAttrib('point', 'dist', 1).data : null;
    const mask = gm(g, 'point', p.group, ctx), hit = new Array<boolean>(mask.length).fill(false);
    const o = new Vector3(), d = new Vector3(), a = new Vector3(), e1 = new Vector3(), e2 = new Vector3(), h = new Vector3(), s = new Vector3(), q = new Vector3();
    const rayTri = (t: number) => {
      a.fromArray(C, tris[t * 3] * 3), e1.fromArray(C, tris[t * 3 + 1] * 3).sub(a), e2.fromArray(C, tris[t * 3 + 2] * 3).sub(a);
      const det = e1.dot(h.crossVectors(d, e2));
      if (Math.abs(det) < 1e-14) return -Infinity;
      const u = s.subVectors(o, a).dot(h) / det, v = d.dot(q.crossVectors(s, e1)) / det;
      return u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9 ? -Infinity : e2.dot(q) / det;
    };
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      o.fromArray(g.P, i * 3);
      (N ? d.fromArray(N, i * 3) : d.fromArray(p.dir)).normalize();
      if (p.reverse) d.negate();
      let best = -1, bt = 0;
      for (let t = 0; t < tn.length / 3; t++) {
        const tt = rayTri(t);
        if (tt >= -1e-7 && (best < 0 || (p.lookfar ? tt > bt : tt < bt))) (best = t), (bt = tt);
      }
      if (best < 0) continue;
      hit[i] = true;
      n.fromArray(tn, best * 3);
      if (p.dotrans) {
        const lift = n.dot(d) > 0 ? -p.lift : p.lift; // lift back toward the side the ray came from
        o.addScaledVector(d, bt * p.scale).addScaledVector(n, lift).toArray(g.P, i * 3);
      }
      if (NN) n.toArray(NN, i * 3);
      if (dist) dist[i] = bt;
    }
    if (p.newgrp && p.hitgrp) g.setGroup('point', p.hitgrp, hit);
    return g;
  },
});

// ================================================================================ icons + shelves

const ATTR = '#9df0a6', MOD = '#ffd27a', UT = '#c9c9c9';
const ICONS: Record<string, [string, string]> = {
  groupcreate: ['<rect x="3" y="3" width="13" height="13" stroke-dasharray="3 2"/><path d="M18 14v8M14 18h8"/>', ATTR],
  groupexpression: ['<rect x="3" y="3" width="18" height="18" stroke-dasharray="3 2"/><path d="M9 8l-3 4 3 4M15 8l3 4-3 4"/>', ATTR],
  grouppromote: ['<rect x="3" y="8" width="12" height="13" stroke-dasharray="3 2"/><path d="M19 15V3M15 7l4-4 4 4"/>', ATTR],
  groupdelete: ['<rect x="3" y="3" width="13" height="13" stroke-dasharray="3 2"/><path d="M14 19h8"/>', ATTR],
  attribcreate: ['<path d="M3 6h10M3 12h10M3 18h7M18 13v8M14 17h8"/>', ATTR],
  attribdelete: ['<path d="M3 6h10M3 12h10M3 18h7M15 14l6 6M21 14l-6 6"/>', ATTR],
  attribrename: ['<path d="M3 6h10M3 12h7M3 18h5M13 21l1-4 7-7 2 2-7 7z"/>', ATTR],
  attribpromote: ['<path d="M3 8h8M3 13h8M3 18h8M17 20V5M13 9l4-4 4 4"/>', ATTR],
  attribtransfer: ['<circle cx="5" cy="12" r="3"/><circle cx="19" cy="12" r="3"/><path d="M8 12h8M13 9l3 3-3 3"/>', ATTR],
  attribnoise: ['<path d="M3 8c2-3 4 3 6 0s4-3 6 0 4 3 6 0M3 16c2-3 4 3 6 0s4-3 6 0 4 3 6 0"/>', ATTR],
  attribrandomize: ['<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="15" cy="15" r="1.2"/>', ATTR],
  attribblur: ['<circle cx="12" cy="12" r="8" stroke-dasharray="2 2"/><circle cx="12" cy="12" r="4"/>', ATTR],
  attribremap: ['<path d="M4 4v16h16M4 20C10 20 12 6 20 5"/>', ATTR],
  enumerate: ['<path d="M4 7h2M4 12h2M4 17h2M9 7h11M9 12h11M9 17h11"/>', ATTR],
  name: ['<path d="M3 12l7-7h11v14H10z"/><circle cx="15" cy="12" r="1.5"/>', ATTR],
  connectivity: ['<circle cx="6" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><path d="M8 6h8M7 8l4 8M17 8l-4 8"/>', ATTR],
  measure: ['<path d="M3 17L17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/>', ATTR],
  fuse: ['<path d="M4 5l8 7-8 7M20 5l-8 7 8 7"/><circle cx="12" cy="12" r="2"/>', MOD],
  clean: ['<path d="M12 3v5M12 16v5M3 12h5M16 12h5M6 6l3 3M15 15l3 3M6 18l3-3M15 9l3-3"/>', MOD],
  reverse: ['<path d="M4 9h15l-4-4M20 15H5l4 4"/>', MOD],
  facet: ['<path d="M6 4h12l4 6-10 11L2 10z"/><path d="M2 10h20M9 4l-2 6 5 11 5-11-2-6"/>', MOD],
  divide: ['<rect x="4" y="4" width="16" height="16"/><path d="M4 20L20 4M4 12l8-8M12 20l8-8"/>', MOD],
  mirror: ['<path d="M12 3v18" stroke-dasharray="2 2"/><path d="M9 6L3 18h6zM15 6l6 12h-6z"/>', MOD],
  bend: ['<path d="M6 21v-8a8 8 0 0 1 8-8h5M10 21v-8a4 4 0 0 1 4-4h5"/>', MOD],
  twist: ['<path d="M6 3c0 6 12 6 12 9s-12 3-12 9M18 3c0 6-12 6-12 9s12 3 12 9"/>', MOD],
  smooth: ['<path d="M3 18l3-6 3 4 3-8 3 6 3-4 3 4" stroke-opacity=".4"/><path d="M3 14c6-4 12-4 18 0"/>', MOD],
  peak: ['<path d="M3 19h18M12 19V5M9 8l3-3 3 3M6 19v-6M18 19v-6"/>', MOD],
  pointjitter: ['<circle cx="7" cy="7" r="1.5"/><circle cx="16" cy="9" r="1.5"/><circle cx="9" cy="17" r="1.5"/><circle cx="17" cy="17" r="1.5"/><path d="M3 12h2M19 4l2-1M3 20l2-1"/>', MOD],
  relax: ['<circle cx="7" cy="8" r="3"/><circle cx="17" cy="8" r="3"/><circle cx="12" cy="17" r="3"/>', MOD],
  bound: ['<rect x="3" y="3" width="18" height="18" stroke-dasharray="3 2"/><circle cx="12" cy="12" r="5"/>', UT],
  clip: ['<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M2 13h20" stroke="#ff8a8a"/>', MOD],
  sort: ['<path d="M7 4v16M4 17l3 3 3-3M13 6h8M13 11h6M13 16h4"/>', UT],
  copyxform: ['<rect x="3" y="13" width="8" height="8"/><rect x="8" y="8" width="8" height="8"/><rect x="13" y="3" width="8" height="8"/>', MOD],
  matchsize: ['<rect x="7" y="7" width="10" height="10"/><path d="M3 3l4 4M21 3l-4 4M3 21l4-4M21 21l-4-4"/>', MOD],
  ray: ['<path d="M12 3v12M9 12l3 3 3-3M3 19c6-3 12-3 18 0"/>', UT],
};
for (const [k, [svg, color]] of Object.entries(ICONS)) registerIcon(k, svg, color);

const SHELVES: Record<string, string[]> = {
  Modify: ['groupcreate', 'groupexpression', 'grouppromote', 'groupdelete', 'attribcreate', 'attribdelete', 'attribrename', 'attribpromote', 'attribtransfer', 'attribrandomize', 'attribremap', 'enumerate', 'name', 'connectivity', 'sort', 'measure'],
  Deform: ['bend', 'twist', 'smooth', 'peak', 'pointjitter', 'relax', 'attribnoise', 'attribblur'],
  Model: ['fuse', 'clean', 'reverse', 'facet', 'divide', 'mirror', 'clip', 'bound', 'copyxform', 'matchsize', 'ray'],
};
for (const [shelf, types] of Object.entries(SHELVES))
  for (const t of types) registerShelfTool({ shelf, label: registry.get(defKey('sop', t))!.label, icon: t, requires: defKey('sop', t), run: (app) => void appendToObject(app, t) });
