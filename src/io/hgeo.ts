// Houdini ASCII geometry (.geo, the JSON format of Houdini 12+). The file is a JSON array of alternating keys and
// values: counts, `topology.pointref.indices` (vertex -> point), point / vertex / primitive / global attributes
// (numeric or string tables, stored as tuples, arrays or paged raw data), primitives and groups.
// Reads polygons ("Poly", run-length "Polygon_run" / "PolygonCurve_run" and generic "run" blocks); writes "Poly".
// shortcut: other primitive types (spheres, NURBS, packed, volumes, polysoups) are skipped, read them when needed.
import { Geometry, GROUP_PREFIX, type Attrib, type AttribClass } from '../core/geometry.ts';
import { firstChar, head } from './util.ts';

/** `[k0, v0, k1, v1 …]` → object (objects pass through). */
const kv = (a: any): Record<string, any> => {
  if (!Array.isArray(a)) return a ?? {};
  const o: Record<string, any> = {};
  for (let i = 0; i + 1 < a.length; i += 2) o[a[i]] = a[i + 1];
  return o;
};

export const isHoudiniGeo = (b: Uint8Array): boolean => firstChar(b) === '[' && /"(fileversion|pointcount)"/.test(head(b, 4096));

/** Numeric data block (`tuples`, per-component `arrays`, or paged `rawpagedata`) → flat interleaved values. */
function values(block: any, n: number): { size: number; data: number[] } {
  const o = kv(block), size: number = o.size ?? 1, data = new Array<number>(n * size).fill(0);
  if (o.tuples) o.tuples.forEach((t: number[] | number, i: number) => (Array.isArray(t) ? t.forEach((v, k) => (data[i * size + k] = v)) : (data[i * size] = t)));
  else if (o.arrays) o.arrays.forEach((arr: number[], k: number) => arr.forEach((v, i) => (data[i * size + k] = v)));
  else if (o.rawpagedata) {
    // pages of `pagesize` elements; inside a page each packing subvector is stored whole, or once when the page is constant
    const raw: number[] = o.rawpagedata, ps: number = o.pagesize ?? 1024, packing: number[] = o.packing ?? [size], flags: any[] = o.constantpageflags ?? [];
    let r = 0;
    for (let start = 0, page = 0; start < n; start += ps, page++) {
      const cnt = Math.min(ps, n - start);
      let c0 = 0;
      packing.forEach((w, j) => {
        const constant = !!flags[j]?.[page];
        for (let e = 0; e < cnt; e++) for (let k = 0; k < w; k++) data[(start + e) * size + c0 + k] = raw[r + (constant ? k : e * w + k)];
        r += constant ? w : cnt * w;
        c0 += w;
      });
    }
  }
  return { size, data };
}

function readAttribs(list: any[] | undefined, n: number): Record<string, Attrib> {
  const out: Record<string, Attrib> = {};
  for (const [h, b] of list ?? []) {
    const hd = kv(h), body = kv(b);
    if (hd.type === 'numeric') {
      const { size, data } = values(body.values, n);
      out[hd.name] = /^u?int/.test(body.storage ?? '') ? { size, data, type: 'int' } : { size, data };
    } else if (hd.type === 'string') {
      const strings: string[] = body.strings ?? [];
      out[hd.name] = { size: 1, type: 'string', data: values(body.indices, n).data.map((i) => strings[i] ?? '') };
    } // shortcut: array, dictionary and other attribute types are skipped
  }
  return out;
}

/** Group selection → 0/1 mask: `unordered` i8 flags or boolRLE (count, value) pairs, or an `ordered` index list. */
function groupMask(sel: any, n: number): number[] {
  const s = kv(sel), un = kv(s.unordered), mask = new Array<number>(n).fill(0);
  if (un.i8) un.i8.forEach((v: number, i: number) => (mask[i] = v ? 1 : 0));
  else if (un.boolRLE) for (let k = 0, i = 0; k + 1 < un.boolRLE.length; i += un.boolRLE[k], k += 2) mask.fill(un.boolRLE[k + 1] ? 1 : 0, i, i + un.boolRLE[k]);
  else if (s.ordered) for (const i of [s.ordered].flat(Infinity)) if (typeof i === 'number') mask[i] = 1;
  return mask;
}

export function readHoudiniGeo(text: string): Geometry {
  const top = kv(JSON.parse(text)), g = new Geometry();
  const vtx: number[] = kv(kv(top.topology).pointref).indices ?? [], np: number = top.pointcount ?? 0, nv: number = top.vertexcount ?? vtx.length;
  const attrs = kv(top.attributes);
  const srcPrim: number[] = [], srcVertex: number[] = [];
  let fp = 0; // primitive number in the file (skipped types still count)
  const poly = (vs: number[], closed: boolean) => {
    if (!vs?.length) return void fp++;
    g.prims.push({ pts: vs.map((v) => vtx[v]), closed });
    srcPrim.push(fp++);
    srcVertex.push(...vs);
  };
  for (const [h, b] of top.primitives ?? []) {
    const hd = kv(h), type: string = hd.type;
    if (type === 'Poly') {
      const d = kv(b);
      poly(d.vertex, d.closed !== false);
    } else if (type === 'run') {
      const fields: string[] = hd.varyingfields ?? [], uni = kv(hd.uniformfields);
      for (const row of b ?? []) {
        const f: Record<string, any> = { ...uni };
        fields.forEach((k, i) => (f[k] = row[i]));
        if (hd.runtype === 'Poly') poly(f.vertex, f.closed !== false);
        else fp++;
      }
    } else if (type === 'Polygon_run' || type === 'PolygonCurve_run') {
      const d = kv(b);
      let v: number = d.startvertex ?? 0;
      const counts: number[] = d.nvertices ?? (d.nvertices_rle ?? []).flatMap((c: number, i: number, a: number[]) => (i % 2 ? [] : Array(a[i + 1]).fill(c)));
      for (const c of counts) poly(Array.from({ length: c }, (_, k) => v + k), type === 'Polygon_run'), (v += c);
    } else fp += kv(b).nprimitives ?? 1;
  }
  const nprims: number = top.primitivecount ?? fp;
  if (vtx.some((p) => !(p >= 0 && p < np))) throw new Error('.geo: vertex refers to a missing point');

  const points = readAttribs(attrs.pointattributes, np);
  if (!points.P) throw new Error('.geo: no P attribute');
  if (points.P.size !== 3) points.P = { size: 3, data: Array.from({ length: np * 3 }, (_, i) => points.P.data[Math.floor(i / 3) * points.P.size + (i % 3)]) }; // hpoint (x y z w)
  g.points = points;
  const pick = (a: Attrib, src: number[]) => ({ ...a, data: src.flatMap((i) => a.data.slice(i * a.size, i * a.size + a.size)) });
  for (const [k, a] of Object.entries(readAttribs(attrs.primitiveattributes, nprims))) g.primAttribs[k] = pick(a, srcPrim);
  for (const [k, a] of Object.entries(readAttribs(attrs.vertexattributes, nv))) g.vertexAttribs[k] = pick(a, srcVertex);
  for (const [k, a] of Object.entries(readAttribs(attrs.globalattributes, 1))) g.detail[k] = a.size === 1 ? a.data[0] : a.data;

  const groups: [AttribClass, string, number, number[] | null][] = [['point', 'pointgroups', np, null], ['prim', 'primitivegroups', nprims, srcPrim], ['vertex', 'vertexgroups', nv, srcVertex]];
  for (const [cls, key, n, src] of groups)
    for (const [h, b] of top[key] ?? []) {
      const mask = groupMask(kv(b).selection, n);
      g.setGroup(cls, kv(h).name, src ? src.map((i) => mask[i]) : mask);
    }
  return g;
}

const TYPEINFO: Record<string, string> = { P: 'point', N: 'normal', Cd: 'color', uv: 'texturecoord', v: 'vector', up: 'vector', orient: 'quaternion' };

function attribJSON(name: string, a: Attrib): any[] {
  if (a.type === 'string') {
    const table: string[] = [], at = new Map<string, number>();
    const idx = a.data.map((s) => {
      const k = String(s ?? '');
      if (!at.has(k)) at.set(k, table.push(k) - 1);
      return at.get(k)!;
    });
    return [['scope', 'public', 'type', 'string', 'name', name, 'options', {}], ['size', 1, 'storage', 'int32', 'strings', table, 'indices', ['size', 1, 'storage', 'int32', 'arrays', [idx]]]];
  }
  const storage = a.type === 'int' ? 'int32' : 'fpreal32', options = TYPEINFO[name] && a.size >= 3 ? { type: { type: 'string', value: TYPEINFO[name] } } : {};
  const tuples: number[][] = [];
  for (let i = 0; i < a.data.length; i += a.size) tuples.push(a.data.slice(i, i + a.size).map((v) => +v || 0));
  const vals = a.size === 1 ? ['arrays', [tuples.map((t) => t[0])]] : ['tuples', tuples];
  return [['scope', 'public', 'type', 'numeric', 'name', name, 'options', options], ['size', a.size, 'storage', storage, 'defaults', ['size', 1, 'storage', 'fpreal64', 'values', [0]], 'values', ['size', a.size, 'storage', storage, ...vals]]];
}

const attribList = (set: Record<string, Attrib>) => Object.entries(set).filter(([k]) => !k.startsWith(GROUP_PREFIX)).map(([k, a]) => attribJSON(k, a));
const groupList = (g: Geometry, cls: AttribClass) => g.groupNames(cls).map((name) => [['name', name], ['selection', ['unordered', ['i8', g.group(cls, name)!.map(Number)]]]]);

/** JSON .geo text. Packed prims are unpacked; detail values that are not numbers, number lists or strings are dropped. */
export function writeHoudiniGeo(geo: Geometry): string {
  const g = geo.unpack(), detail: Record<string, Attrib> = {};
  for (const [k, v] of Object.entries(g.detail)) {
    if (typeof v === 'number' || typeof v === 'boolean') detail[k] = { size: 1, data: [+v] };
    else if (typeof v === 'string') detail[k] = { size: 1, type: 'string', data: [v] };
    else if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'number')) detail[k] = { size: v.length, data: v };
  }
  let vi = 0;
  const prims = g.prims.map((p) => [['type', 'Poly'], ['vertex', p.pts.map(() => vi++), 'closed', p.closed]]);
  const attributes: any[] = [];
  for (const [key, set] of [['vertexattributes', g.vertexAttribs], ['pointattributes', g.points], ['primitiveattributes', g.primAttribs], ['globalattributes', detail]] as const) {
    const list = attribList(set);
    if (list.length) attributes.push(key, list);
  }
  const out: any[] = [
    'fileversion', '19.0.0', 'hasindex', false, 'pointcount', g.numPoints, 'vertexcount', g.numVertices, 'primitivecount', g.prims.length,
    'info', { software: 'Nodeforge' },
    'topology', ['pointref', ['indices', g.prims.flatMap((p) => p.pts)]],
    'attributes', attributes, 'primitives', prims,
  ];
  for (const [key, cls] of [['pointgroups', 'point'], ['primitivegroups', 'prim'], ['vertexgroups', 'vertex']] as const) {
    const list = groupList(g, cls);
    if (list.length) out.push(key, list);
  }
  return JSON.stringify(out);
}
