// PLY (Stanford polygon file): reads ASCII and binary (little and big endian), writes ASCII or binary little endian.
// Vertex x y z, nx ny nz, red green blue alpha, s t / u v and other scalar properties map to point attributes; face
// vertex_indices to polygons, other scalar face properties to prim attributes.
import { Geometry, type Attrib } from '../core/geometry.ts';
import { latin1, perPoint, view } from './util.ts';

type Type = { n: number; int: boolean; max: number; get: (d: DataView, o: number, le: boolean) => number; set: (d: DataView, o: number, v: number) => void };
const TYPES: Record<string, Type> = {};
const def = (names: string[], n: number, int: boolean, max: number, get: Type['get'], set: Type['set']) => names.forEach((k) => (TYPES[k] = { n, int, max, get, set }));
def(['char', 'int8'], 1, true, 127, (d, o) => d.getInt8(o), (d, o, v) => d.setInt8(o, v));
def(['uchar', 'uint8'], 1, true, 255, (d, o) => d.getUint8(o), (d, o, v) => d.setUint8(o, v));
def(['short', 'int16'], 2, true, 32767, (d, o, le) => d.getInt16(o, le), (d, o, v) => d.setInt16(o, v, true));
def(['ushort', 'uint16'], 2, true, 65535, (d, o, le) => d.getUint16(o, le), (d, o, v) => d.setUint16(o, v, true));
def(['int', 'int32'], 4, true, 1, (d, o, le) => d.getInt32(o, le), (d, o, v) => d.setInt32(o, v, true));
def(['uint', 'uint32'], 4, true, 1, (d, o, le) => d.getUint32(o, le), (d, o, v) => d.setUint32(o, v, true));
def(['float', 'float32'], 4, false, 1, (d, o, le) => d.getFloat32(o, le), (d, o, v) => d.setFloat32(o, v, true));
def(['double', 'float64'], 8, false, 1, (d, o, le) => d.getFloat64(o, le), (d, o, v) => d.setFloat64(o, v, true));

type Prop = { name: string; type: string; count?: string };
type Elem = { name: string; n: number; props: Prop[] };
const UV_NAMES = [['s', 't'], ['u', 'v'], ['texture_u', 'texture_v'], ['texture_s', 'texture_t']];
const COLOR = ['red', 'green', 'blue'];

export const isPLY = (b: Uint8Array): boolean => latin1(b.subarray(0, 4)).replace('\r', '\n') === 'ply\n';

export function readPLY(bytes: Uint8Array): Geometry {
  const top = latin1(bytes.subarray(0, 1 << 16)), end = top.indexOf('end_header');
  if (end < 0) throw new Error('PLY: missing end_header');
  let format = '';
  const elems: Elem[] = [];
  for (const line of top.slice(0, end).split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'format') format = t[1];
    else if (t[0] === 'element') elems.push({ name: t[1], n: +t[2], props: [] });
    else if (t[0] === 'property' && elems.length) elems.at(-1)!.props.push(t[1] === 'list' ? { name: t[4], type: t[3], count: t[2] } : { name: t[2], type: t[1] });
  }
  for (const e of elems) for (const p of e.props) if (!TYPES[p.type] || (p.count && !TYPES[p.count])) throw new Error(`PLY: unknown property type in "${p.name}"`);
  const start = top.indexOf('\n', end) + 1, ascii = format === 'ascii', le = format !== 'binary_big_endian';
  const tok = ascii ? latin1(bytes.subarray(start)).trim().split(/\s+/) : [], dv = view(bytes);
  let ti = 0, pos = start;
  const read = (type: string): number => {
    if (ascii) return Number(tok[ti++]);
    const v = TYPES[type].get(dv, pos, le);
    pos += TYPES[type].n;
    return v;
  };
  const g = new Geometry();
  for (const e of elems) {
    // columns: scalar properties as numbers, list properties as arrays
    const cols: Record<string, (number | number[])[]> = Object.fromEntries(e.props.map((p) => [p.name, new Array(e.n)]));
    for (let i = 0; i < e.n; i++)
      for (const p of e.props) cols[p.name][i] = p.count ? Array.from({ length: read(p.count) }, () => read(p.type)) : read(p.type);
    if (ascii && ti > tok.length) throw new Error('PLY: file ends early');
    if (e.name === 'vertex') vertexElement(g, e, cols as Record<string, number[]>);
    else if (e.name === 'face') faceElement(g, e, cols);
  }
  return g;
}

const scaleOf = (e: Elem, name: string) => {
  const t = TYPES[e.props.find((p) => p.name === name)!.type];
  return t.int && t.max > 1 ? 1 / t.max : 1;
};

function vertexElement(g: Geometry, e: Elem, c: Record<string, number[]>) {
  const n = e.n, used = new Set(['x', 'y', 'z']);
  const vec = (names: string[], scale = 1, pad = 0) => {
    names.forEach((k) => used.add(k));
    const size = names.length + pad, out = new Array<number>(n * size).fill(0);
    for (let i = 0; i < n; i++) names.forEach((k, j) => (out[i * size + j] = c[k][i] * scale));
    return { size, data: out };
  };
  g.points.P = vec(['x', 'y', 'z']);
  if (c.nx && c.ny && c.nz) g.points.N = vec(['nx', 'ny', 'nz']);
  const col = COLOR.map((k) => (c[k] ? k : c['diffuse_' + k] ? 'diffuse_' + k : '')), alpha = c.alpha ? 'alpha' : '';
  if (col.every(Boolean)) g.points.Cd = vec(col, scaleOf(e, col[0]));
  if (alpha) g.points.Alpha = vec([alpha], scaleOf(e, alpha));
  const uv = UV_NAMES.find(([u, v]) => c[u] && c[v]);
  if (uv) g.points.uv = vec(uv, 1, 1);
  for (const p of e.props) if (!used.has(p.name) && !p.count) g.points[p.name] = { size: 1, data: c[p.name], ...(TYPES[p.type].int ? { type: 'int' as const } : {}) };
}

function faceElement(g: Geometry, e: Elem, c: Record<string, (number | number[])[]>) {
  const lists = (c.vertex_indices ?? c.vertex_index) as number[][] | undefined;
  if (!lists) return;
  const np = g.numPoints, keep: number[] = [];
  lists.forEach((pts, i) => {
    if (pts.length < 3) return;
    if (pts.some((p) => !(p >= 0 && p < np))) throw new Error(`PLY: face ${i} uses a missing vertex`);
    g.addPrim(pts.slice());
    keep.push(i);
  });
  const col = COLOR.every((k) => c[k]) ? COLOR : null;
  if (col) {
    const s = scaleOf(e, 'red');
    g.primAttribs.Cd = { size: 3, data: keep.flatMap((i) => col.map((k) => (c[k][i] as number) * s)) };
  }
  for (const p of e.props) if (!p.count && !(col && COLOR.includes(p.name))) g.primAttribs[p.name] = { size: 1, data: keep.map((i) => c[p.name][i] as number), ...(TYPES[p.type].int ? { type: 'int' as const } : {}) };
}

type Col = { name: string; type: string; at: (i: number) => number };

/** PLY text (ASCII) or bytes (binary little endian). Polylines are skipped; vertex N / uv / Cd are promoted to points. */
export function writePLY(geo: Geometry, binary = true): string | Uint8Array {
  const g = geo.unpack(), P = g.P;
  const vcols: Col[] = ['x', 'y', 'z'].map((name, k) => ({ name, type: 'float', at: (i) => P[i * 3 + k] }));
  const vec = (attr: string, names: string[], type = 'float', scale = 1) => {
    const a = perPoint(g, attr);
    if (a && a.size >= names.length) names.forEach((name, k) => vcols.push({ name, type, at: (i) => a.at(i, k) * scale }));
  };
  vec('N', ['nx', 'ny', 'nz']);
  vec('Cd', COLOR, 'uchar', 255);
  vec('Alpha', ['alpha'], 'uchar', 255);
  vec('uv', ['s', 't']);
  const scalars = (set: Record<string, Attrib>, skip: Set<string>, out: Col[]) => {
    for (const [name, a] of Object.entries(set))
      if (!skip.has(name) && a.size === 1 && a.type !== 'string' && /^[A-Za-z_]\w*$/.test(name)) out.push({ name, type: a.type === 'int' ? 'int' : 'float', at: (i) => a.data[i] });
  };
  scalars(g.points, new Set(['P', 'N', 'Cd', 'Alpha', 'uv']), vcols);
  const faces = g.prims.map((p, i) => (p.closed && p.pts.length >= 3 ? i : -1)).filter((i) => i >= 0);
  const fcols: Col[] = [], pcd = g.primAttribs.Cd;
  if (pcd?.size === 3 && pcd.type !== 'string') COLOR.forEach((name, k) => fcols.push({ name, type: 'uchar', at: (i) => pcd.data[i * 3 + k] * 255 }));
  scalars(g.primAttribs, new Set(['Cd']), fcols);
  const count = faces.some((f) => g.prims[f].pts.length > 255) ? 'int' : 'uchar';
  const header = [
    'ply', `format ${binary ? 'binary_little_endian' : 'ascii'} 1.0`, 'comment Nodeforge',
    `element vertex ${g.numPoints}`, ...vcols.map((c) => `property ${c.type} ${c.name}`),
    `element face ${faces.length}`, `property list ${count} int vertex_indices`, ...fcols.map((c) => `property ${c.type} ${c.name}`),
    'end_header',
  ].join('\n') + '\n';
  // colors are 0..1 floats stored as bytes; integers round and clamp to their type
  const num = (c: Col, i: number) => (TYPES[c.type].int ? (c.type === 'uchar' ? Math.min(255, Math.max(0, Math.round(c.at(i)))) : Math.round(c.at(i))) : c.at(i));
  if (!binary) {
    const lines = [header.trimEnd()];
    for (let i = 0; i < g.numPoints; i++) lines.push(vcols.map((c) => num(c, i)).join(' '));
    for (const f of faces) lines.push([g.prims[f].pts.length, ...g.prims[f].pts, ...fcols.map((c) => num(c, f))].join(' '));
    return lines.join('\n') + '\n';
  }
  const rowBytes = (cols: Col[]) => cols.reduce((n, c) => n + TYPES[c.type].n, 0);
  const size = g.numPoints * rowBytes(vcols) + faces.reduce((n, f) => n + TYPES[count].n + 4 * g.prims[f].pts.length + rowBytes(fcols), 0);
  const hb = new TextEncoder().encode(header), out = new Uint8Array(hb.length + size), dv = view(out);
  out.set(hb);
  let o = hb.length;
  const put = (type: string, v: number) => (TYPES[type].set(dv, o, v), (o += TYPES[type].n));
  for (let i = 0; i < g.numPoints; i++) for (const c of vcols) put(c.type, num(c, i));
  for (const f of faces) {
    put(count, g.prims[f].pts.length);
    for (const p of g.prims[f].pts) put('int', p);
    for (const c of fcols) put(c.type, num(c, f));
  }
  return out;
}
