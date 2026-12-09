// Geometry, channel and message builtins. Their impls get the per-run context `G` first.
// Reads see the wrangle's inputs (input 0 = unmodified first input); edits are queued and applied after the loop, like VEX.
import { GROUP_PREFIX, type AttribClass, type Geometry } from '../core/geometry.ts';
import { evalRamp, type Ramp } from '../core/parms.ts';
import { PointIndex } from '../core/spatial.ts';
import { groupMask } from '../core/groups.ts';
import { def, sprintf, toType } from './lib.ts';

export type RunCtx = {
  geo: Geometry;
  inputs: Geometry[];
  ch?: (name: string) => any;
  warn: (msg: string) => void;
  chCache: Map<string, any>;
  index: Map<Geometry, PointIndex>;
  addPts: number[][];
  addPrims: { pts: number[]; closed: boolean }[];
  addVtx: [number, number][];
  rmPts: Set<number>;
  rmPrims: Set<number>;
  sets: [AttribClass | 'detail', string, number, any, string][];
  n0: number;
  p0: number;
};

export function runCtx(geo: Geometry, inputs: Geometry[], ch: ((name: string) => any) | undefined, warn: (msg: string) => void): RunCtx {
  return { geo, inputs, ch, warn, chCache: new Map(), index: new Map(), addPts: [], addPrims: [], addVtx: [], rmPts: new Set(), rmPrims: new Set(), sets: [], n0: geo.numPoints, p0: geo.prims.length };
}

const inp = (G: RunCtx, i: number): Geometry => {
  const g = G.inputs[i] ?? (i === 0 ? G.geo : null);
  if (!g) throw new Error(`VEX: input ${i} is not connected`);
  return g;
};
const aname = (n: string) => (n.startsWith('group_') ? GROUP_PREFIX + n.slice(6) : n);
function read(g: Geometry, cls: AttribClass, name: string, i: number, t: string) {
  const a = g.attribs(cls)[aname(name)];
  if (!a || i < 0 || i >= g.count(cls)) return toType(0, t);
  return toType(a.size === 1 ? a.data[i] : a.data.slice(i * a.size, i * a.size + a.size), t);
}
const vtxOf = (g: Geometry, prim: number, v: number) => (prim < 0 ? v : (g.vertexOffsets()[prim] ?? -1) + v);
const index = (G: RunCtx, g: Geometry) => { let x = G.index.get(g); if (!x) G.index.set(g, (x = new PointIndex(g.P))); return x; };
const bbox = (g: Geometry) => { const b = g.bbox(); return g.numPoints ? [b.min.toArray(), b.max.toArray()] : [[0, 0, 0], [0, 0, 0]]; };

// ---------------------------------------------------------------------------- closest point / prim uv
const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** Closest point on triangle abc to p, as barycentric weights of b and c (Ericson, RTCD 5.1.5). */
function triClosest(p: number[], a: number[], b: number[], c: number[]): [number, number] {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return [0, 0];
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return [1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return [d1 / (d1 - d3), 0];
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return [0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return [0, d2 / (d2 - d6)];
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return [1 - w, w]; }
  const den = 1 / (va + vb + vc);
  return [vb * den, vc * den];
}
const pt = (g: Geometry, i: number) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]];
/** Vertex weights for parametric (u,v) on a prim: triangles barycentric, quads bilinear, polylines/curves by vertex index.
 * shortcut: n-gons (>4) use their first fan triangle only, upgrade to a mean-value parametrization if needed */
function primWeights(g: Geometry, prim: number, uv: number[]): [number, number][] {
  const p = g.prims[prim].pts, [u, v] = uv;
  if (!p.length) return [];
  if (!g.prims[prim].closed || p.length < 3) {
    const f = Math.min(Math.max(u, 0), 1) * (p.length - 1), k = Math.min(Math.floor(f), p.length - 2);
    return p.length === 1 ? [[p[0], 1]] : [[p[k], 1 - (f - k)], [p[k + 1], f - k]];
  }
  if (p.length === 4) return [[p[0], (1 - u) * (1 - v)], [p[1], u * (1 - v)], [p[2], u * v], [p[3], (1 - u) * v]];
  return [[p[0], 1 - u - v], [p[1], u], [p[2], v]];
}
/** Distance from pos to the nearest prim of g, with that prim and its parametric uv. */
function closest(g: Geometry, pos: number[]): [number, number, number[]] {
  let best = Infinity, bp = -1, buv = [0, 0, 0];
  const test = (q: number[], prim: number, uv: number[]) => { const d = dot(sub(pos, q), sub(pos, q)); if (d < best) { best = d; bp = prim; buv = uv; } };
  g.prims.forEach((pr, i) => {
    const p = pr.pts;
    if (!pr.closed || p.length < 3) {
      for (let k = 0; k + 1 < p.length; k++) {
        const a = pt(g, p[k]), ab = sub(pt(g, p[k + 1]), a), t = Math.min(1, Math.max(0, dot(sub(pos, a), ab) / (dot(ab, ab) || 1)));
        test([a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t], i, [(k + t) / (p.length - 1), 0, 0]);
      }
      if (p.length === 1) test(pt(g, p[0]), i, [0, 0, 0]);
      return;
    }
    const tris = p.length === 4 ? [[0, 1, 2], [0, 2, 3]] : [[0, 1, 2]];
    if (p.length > 4) for (let k = 2; k + 1 < p.length; k++) tris.push([0, k, k + 1]);
    tris.forEach(([a, b, c], j) => {
      const A = pt(g, p[a]), B = pt(g, p[b]), C = pt(g, p[c]), [wb, wc] = triClosest(pos, A, B, C);
      const q = [0, 1, 2].map((k) => A[k] + (B[k] - A[k]) * wb + (C[k] - A[k]) * wc);
      // quad halves map back to bilinear uv: (0,1,2) -> (wb+wc, wc), (0,2,3) -> (wb, wb+wc)
      test(q, i, p.length === 4 ? (j === 0 ? [wb + wc, wc, 0] : [wb, wb + wc, 0]) : j === 0 ? [wb, wc, 0] : [0, 0, 0]);
    });
  });
  return [Math.sqrt(best), bp, buv];
}
function primuv(g: Geometry, name: string, prim: number, uv: number[], t: string) {
  if (prim < 0 || prim >= g.prims.length) return toType(0, t);
  const pa = g.points[name], va = g.vertexAttribs[name], ra = g.primAttribs[name];
  if (ra || (!pa && !va)) return read(g, 'prim', name, prim, t);
  const a = va ?? pa, w = primWeights(g, prim, uv), off = g.vertexOffsets()[prim], pts = g.prims[prim].pts;
  const r = new Array(a.size).fill(0);
  for (const [p, wt] of w) { const e = va ? off + pts.indexOf(p) : p; for (let k = 0; k < a.size; k++) r[k] += a.data[e * a.size + k] * wt; }
  return toType(a.size === 1 ? r[0] : r, t);
}

// ---------------------------------------------------------------------------- definitions
const g = (texts: string, fn: Function) => def(texts, fn, true);
g('<w> point(int geo, string name, int pt)', (G: RunCtx, i: number, n: string, p: number, t: string) => read(inp(G, i), 'point', n, p, t));
g('<w> prim(int geo, string name, int prim)', (G: RunCtx, i: number, n: string, p: number, t: string) => read(inp(G, i), 'prim', n, p, t));
g('<w> vertex(int geo, string name, int linearvtx)', (G: RunCtx, i: number, n: string, v: number, t: string) => read(inp(G, i), 'vertex', n, v, t));
g('<w> vertex(int geo, string name, int prim, int vtx)', (G: RunCtx, i: number, n: string, p: number, v: number, t: string) => read(inp(G, i), 'vertex', n, vtxOf(inp(G, i), p, v), t));
g('<w> detail(int geo, string name)', (G: RunCtx, i: number, n: string, t: string) => toType(inp(G, i).detail[n] ?? 0, t));
g('<w> attrib(int geo, string class, string name, int elem)', (G: RunCtx, i: number, c: string, n: string, e: number, t: string) =>
  c === 'detail' || c === 'global' ? toType(inp(G, i).detail[n] ?? 0, t) : read(inp(G, i), (c === 'primitive' ? 'prim' : c) as AttribClass, n, e, t));
g('<w> primuv(int geo, string name, int prim, vector uv)', (G: RunCtx, i: number, n: string, p: number, uv: number[], t: string) => primuv(inp(G, i), n, p, uv, t));
g('int haspointattrib(int geo, string name)', (G: RunCtx, i: number, n: string) => +!!inp(G, i).points[n]);
g('int hasprimattrib(int geo, string name)', (G: RunCtx, i: number, n: string) => +!!inp(G, i).primAttribs[n]);
g('int hasvertexattrib(int geo, string name)', (G: RunCtx, i: number, n: string) => +!!inp(G, i).vertexAttribs[n]);
g('int hasdetailattrib(int geo, string name)', (G: RunCtx, i: number, n: string) => +(n in inp(G, i).detail));

const set = (cls: AttribClass | 'detail') => (G: RunCtx, _h: number, n: string, e: number, v: any, ...rest: any[]) => { G.sets.push([cls, aname(n), e, v, rest.at(-1)]); return e; };
g('int setpointattrib(int geo, string name, int pt, <a> value); int setpointattrib(int geo, string name, int pt, <a> value, string mode)', set('point'));
g('int setprimattrib(int geo, string name, int prim, <a> value); int setprimattrib(int geo, string name, int prim, <a> value, string mode)', set('prim'));
g('int setdetailattrib(int geo, string name, <a> value); int setdetailattrib(int geo, string name, <a> value, string mode)', (G: RunCtx, h: number, n: string, v: any, ...r: any[]) => set('detail')(G, h, n, 0, v, ...r));
g('int setvertexattrib(int geo, string name, int prim, int vtx, <a> value); int setvertexattrib(int geo, string name, int prim, int vtx, <a> value, string mode)',
  (G: RunCtx, h: number, n: string, p: number, v: number, val: any, ...r: any[]) => set('vertex')(G, h, n, vtxOf(G.geo, p, v), val, ...r));
const grp = (cls: AttribClass) => (G: RunCtx, _h: number, n: string, e: number, v: number) => { G.sets.push([cls, GROUP_PREFIX + n, e, v ? 1 : 0, 'int']); return e; };
g('int setpointgroup(int geo, string name, int pt, int value); int setpointgroup(int geo, string name, int pt, int value, string mode)', grp('point'));
g('int setprimgroup(int geo, string name, int prim, int value); int setprimgroup(int geo, string name, int prim, int value, string mode)', grp('prim'));
g('int inpointgroup(int geo, string name, int pt)', (G: RunCtx, i: number, n: string, p: number) => +!!read(inp(G, i), 'point', GROUP_PREFIX + n, p, 'int'));
g('int inprimgroup(int geo, string name, int prim)', (G: RunCtx, i: number, n: string, p: number) => +!!read(inp(G, i), 'prim', GROUP_PREFIX + n, p, 'int'));
const expand = (cls: AttribClass) => (G: RunCtx, i: number, pat: string) => groupMask(inp(G, i), cls, pat).flatMap((b, k) => (b ? [k] : []));
g('int[] expandpointgroup(int geo, string pattern)', expand('point'));
g('int[] expandprimgroup(int geo, string pattern)', expand('prim'));

g('int addpoint(int geo, vector pos)', (G: RunCtx, _h: number, p: number[]) => G.n0 + G.addPts.push(p.slice()) - 1);
g('int addpoint(int geo, int from)', (G: RunCtx, _h: number, from: number) => G.n0 + G.addPts.push(pt(G.geo, from)) - 1);
g('int addprim(int geo, string type, ...)', (G: RunCtx, _h: number, type: string, ...pts: (number | number[])[]) => G.p0 + G.addPrims.push({ pts: pts.flat(), closed: type !== 'polyline' }) - 1);
g('int addvertex(int geo, int prim, int pt)', (G: RunCtx, _h: number, pr: number, p: number) => { if (pr >= G.p0) G.addPrims[pr - G.p0]?.pts.push(p); else G.addVtx.push([pr, p]); return 0; });
g('int removepoint(int geo, int pt)', (G: RunCtx, _h: number, p: number) => { G.rmPts.add(p); return 1; });
g('int removeprim(int geo, int prim, int andpoints)', (G: RunCtx, _h: number, pr: number, andPts: number) => {
  G.rmPrims.add(pr);
  if (andPts && pr < G.p0) for (const p of G.geo.prims[pr]?.pts ?? []) G.rmPts.add(p);
  return 1;
});

g('int npoints(int geo)', (G: RunCtx, i: number) => inp(G, i).numPoints);
g('int nprims(int geo)', (G: RunCtx, i: number) => inp(G, i).prims.length);
g('int nvertices(int geo)', (G: RunCtx, i: number) => inp(G, i).numVertices);
g('int[] primpoints(int geo, int prim)', (G: RunCtx, i: number, p: number) => inp(G, i).prims[p]?.pts.slice() ?? []);
g('int primvertexcount(int geo, int prim)', (G: RunCtx, i: number, p: number) => inp(G, i).prims[p]?.pts.length ?? 0);
g('int[] pointprims(int geo, int pt)', (G: RunCtx, i: number, p: number) => inp(G, i).prims.flatMap((q, k) => (q.pts.includes(p) ? [k] : [])));
g('int vertexpoint(int geo, int linearvtx)', (G: RunCtx, i: number, v: number) => inp(G, i).prims.flatMap((q) => q.pts)[v] ?? -1);
g('int vertexprim(int geo, int linearvtx)', (G: RunCtx, i: number, v: number) => { const o = inp(G, i).vertexOffsets(); let p = 0; while (p + 1 < o.length && o[p + 1] <= v) p++; return v >= 0 && v < o[o.length - 1] ? p : -1; });
g('int primvertex(int geo, int prim, int vtx)', (G: RunCtx, i: number, p: number, v: number) => vtxOf(inp(G, i), p, v));
const neighbours = (G: RunCtx, i: number, p: number) => {
  const s = new Set<number>();
  for (const q of inp(G, i).prims) {
    const k = q.pts.indexOf(p);
    if (k < 0) continue;
    if (k > 0 || q.closed) s.add(q.pts[(k - 1 + q.pts.length) % q.pts.length]);
    if (k < q.pts.length - 1 || q.closed) s.add(q.pts[(k + 1) % q.pts.length]);
  }
  s.delete(p);
  return [...s];
};
g('int[] neighbours(int geo, int pt)', neighbours);
g('int neighbourcount(int geo, int pt)', (G: RunCtx, i: number, p: number) => neighbours(G, i, p).length);
g('int nearpoint(int geo, vector pos); int nearpoint(int geo, vector pos, float maxdist)', (G: RunCtx, i: number, p: number[], d = Infinity) => index(G, inp(G, i)).nearest(p[0], p[1], p[2], d));
g('int[] nearpoints(int geo, vector pos, float maxdist); int[] nearpoints(int geo, vector pos, float maxdist, int maxpts)',
  (G: RunCtx, i: number, p: number[], d: number, n = Infinity) => index(G, inp(G, i)).within(p[0], p[1], p[2], d, n));
g('int[] pcfind(int geo, string channel, vector pos, float radius, int maxpts)', (G: RunCtx, i: number, _c: string, p: number[], d: number, n: number) => index(G, inp(G, i)).within(p[0], p[1], p[2], d, n));
g('float xyzdist(int geo, vector pos)', (G: RunCtx, i: number, p: number[]) => closest(inp(G, i), p)[0]);
g('float xyzdist(int geo, vector pos, &int prim, &vector uv)', (G: RunCtx, i: number, p: number[], setPrim: (v: number) => void, uv: number[]) => {
  const [d, pr, u] = closest(inp(G, i), p);
  setPrim(pr);
  uv[0] = u[0], uv[1] = u[1], uv[2] = u[2];
  return d;
});
g('vector minpos(int geo, vector pos)', (G: RunCtx, i: number, p: number[]) => { const geo = inp(G, i), [, pr, uv] = closest(geo, p); return pr < 0 ? p.slice() : primuv(geo, 'P', pr, uv, 'vector'); });
g('void getbbox(int geo, &vector min, &vector max)', (G: RunCtx, i: number, mn: number[], mx: number[]) => { const [a, b] = bbox(inp(G, i)); mn.splice(0, 3, ...a); mx.splice(0, 3, ...b); });
g('vector getbbox_min(int geo)', (G: RunCtx, i: number) => bbox(inp(G, i))[0]);
g('vector getbbox_max(int geo)', (G: RunCtx, i: number) => bbox(inp(G, i))[1]);
g('vector getbbox_size(int geo)', (G: RunCtx, i: number) => { const [a, b] = bbox(inp(G, i)); return b.map((x, k) => x - a[k]); });
g('vector getbbox_center(int geo)', (G: RunCtx, i: number) => { const [a, b] = bbox(inp(G, i)); return b.map((x, k) => (x + a[k]) / 2); });
g('vector relbbox(int geo, vector pos)', (G: RunCtx, i: number, p: number[]) => { const [a, b] = bbox(inp(G, i)); return p.map((x, k) => (x - a[k]) / (b[k] - a[k] || 1)); });
g('int geoself()', () => 0);

// channels: the wrangle's own (spare) parameters, cached per run.
// shortcut: no relative paths like ch("../box1/size"), add once the ch hook can resolve other nodes
const chv = (G: RunCtx, name: string) => {
  if (!G.chCache.has(name)) G.chCache.set(name, G.ch?.(name) ?? 0);
  return G.chCache.get(name);
};
g('<w> ch(string name)', (G: RunCtx, n: string, t: string) => toType(chv(G, n), t));
for (const [f, t] of [['chf', 'float'], ['chi', 'int'], ['chv', 'vector'], ['chs', 'string'], ['chp', 'vector4'], ['chu', 'vector2'], ['ch3', 'matrix3'], ['ch4', 'matrix']])
  g(`${t} ${f}(string name)`, (G: RunCtx, n: string) => toType(chv(G, n), t));
g('<w> chramp(string name, float t)', (G: RunCtx, n: string, x: number, t: string) => { const r = chv(G, n) as Ramp; return toType(r && typeof r === 'object' && 'keys' in r ? evalRamp(r, x) : 0, t); });

g('void error(string format, ...)', (_G: RunCtx, f: string, ...a: any[]) => { throw new Error(sprintf(f, ...a)); });
g('void warning(string format, ...)', (G: RunCtx, f: string, ...a: any[]) => G.warn(sprintf(f, ...a)));

/** Applies the queued geometry edits (after the element loop). */
export function applyEdits(G: RunCtx): void {
  const geo = G.geo;
  for (const p of G.addPts) geo.addPoint(p[0], p[1], p[2]);
  for (const [pr, p] of G.addVtx) {
    // shortcut: addvertex on existing prims drops that prim's vertex attributes, fine for building new topology
    const prim = geo.prims[pr];
    if (prim) { prim.pts.push(p); geo.validateVertexAttribs(); }
  }
  for (const p of G.addPrims) geo.addPrim(p.pts, p.closed);
  for (const [cls, name, i, v, t] of G.sets) {
    if (cls === 'detail') { geo.detail[name] = Array.isArray(v) ? v.slice() : v; continue; }
    const str = typeof v === 'string', size = Array.isArray(v) ? v.length : 1;
    const a = geo.attribs(cls)[name] ?? (str ? geo.addStringAttrib(cls, name) : geo.addAttrib(cls, name, size, [], t === 'int' ? 'int' : undefined));
    if (i < 0 || i >= geo.count(cls)) continue;
    if (a.size === 1) a.data[i] = str ? v : Array.isArray(v) ? +v[0] : +v;
    else for (let k = 0; k < a.size; k++) a.data[i * a.size + k] = +(v?.[k] ?? 0);
  }
  if (G.rmPrims.size) geo.keepPrimsOnly(geo.prims.map((_, i) => !G.rmPrims.has(i)));
  if (G.rmPts.size) geo.keepPoints(Array.from({ length: geo.numPoints }, (_, i) => !G.rmPts.has(i)));
}
