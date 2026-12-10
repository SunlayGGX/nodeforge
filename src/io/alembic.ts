// Alembic (.abc) in the Ogawa container, following the Alembic 1.7 AbcCoreOgawa layout.
// Ogawa: "Ogawa" + frozen byte + version (0, 1) + root group offset. A group is a u64 child count and u64 child
// offsets (high bit = data, 0 = empty); data is a u64 size and bytes.
// Archive group: [file version, library version, top object, archive metadata, time samplings, indexed metadata].
// Object group: [properties compound, child objects…, child headers + 32 bytes of hashes].
// Compound group: [sub-properties…, property headers]. Scalar property: one data per stored sample; array property:
// (data, dimensions) pairs. Sample data starts with a 16-byte content key.
// Reads Xform hierarchies (all op types, inherits) and PolyMesh / SubD (P, faces, N, uv, arbitrary geometry params) at
// the first sample or the sample nearest a time; polygons get a `path` prim attribute. Writes the same subset.
// shortcut: Points, Curves, NuPatch, cameras and string geometry params are skipped, add them when files need them.
import { Matrix4, Vector3 } from 'three';
import { Geometry, type AttribClass } from '../core/geometry.ts';
import { concat, head, utf8, view } from './util.ts';

type Ref = { data: boolean; pos: number };
type Meta = Record<string, string>;
/** kind: 0 compound, 1 scalar, 2 array. Stored samples are 0 and first..last; others repeat a neighbour. */
type Prop = { name: string; kind: number; pod: number; extent: number; n: number; first: number; last: number; ts: number; meta: Meta; ref: Ref };
type Obj = { name: string; path: string; meta: Meta; props: Prop[]; children: Obj[] };
type TimeSampling = { tpc: number; times: number[] };

/** Ogawa archives, and HDF5 ones so that the File SOP reports them instead of parsing them as OBJ. */
export const isAlembic = (b: Uint8Array): boolean => head(b, 5) === 'Ogawa' || head(b, 4) === '\x89HDF';

const parseMeta = (s: string): Meta => Object.fromEntries(s.split(';').filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
// POD order of Alembic::Util: bool u8 i8 u16 i16 u32 i32 u64 i64 f16 f32 f64 (string, wstring unsupported)
type PodArray = { new (b: ArrayBufferLike, offset: number, length: number): ArrayLike<number | bigint>; BYTES_PER_ELEMENT: number };
const POD_ARRAYS: PodArray[] = [Uint8Array, Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, BigUint64Array, BigInt64Array, Uint16Array, Float32Array, Float64Array];
function half(h: number): number {
  const e = (h >> 10) & 31, m = h & 1023, s = h >> 15 ? -1 : 1;
  return s * (e === 31 ? (m ? NaN : Infinity) : e ? 2 ** (e - 15) * (1 + m / 1024) : 2 ** -14 * (m / 1024));
}

function decode(b: Uint8Array, pod: number): number[] {
  const A = POD_ARRAYS[pod];
  if (!A) throw new Error(`Alembic: unsupported data type ${pod}`);
  const c = b.slice(); // aligned copy for the typed array view
  return Array.from(new A(c.buffer, 0, Math.floor(c.length / A.BYTES_PER_ELEMENT)), (v) => (pod === 9 ? half(Number(v)) : Number(v)));
}

export class AlembicArchive {
  private bytes: Uint8Array;
  private dv: DataView;
  private metas: Meta[] = [{}];
  times: TimeSampling[] = [];
  root: Obj;

  constructor(bytes: Uint8Array) {
    if (head(bytes, 5) !== 'Ogawa') throw new Error(head(bytes, 4) === '\x89HDF' ? 'HDF5 Alembic files are not supported (re-export as Ogawa)' : 'Not an Alembic (Ogawa) file');
    this.bytes = bytes;
    this.dv = view(bytes);
    const top = this.group({ data: false, pos: this.u64(8) });
    if (top.length < 6 || top[2].data) throw new Error('Alembic: unexpected archive layout');
    const md = this.data(top[5]);
    for (let p = 0; p < md.length; p += 1 + md[p]) this.metas.push(parseMeta(utf8(md.subarray(p + 1, p + 1 + md[p]))));
    const td = this.data(top[4]), tv = view(td);
    for (let p = 0; p + 16 <= td.length; ) {
      const tpc = tv.getFloat64(p + 4, true), n = tv.getUint32(p + 12, true);
      this.times.push({ tpc, times: Array.from({ length: n }, (_, i) => tv.getFloat64(p + 16 + i * 8, true)) });
      p += 16 + n * 8;
    }
    this.root = this.object(top[2], 'ABC', '/', {});
  }

  // ------------------------------------------------------------------ Ogawa
  private u64(o: number): number {
    return this.dv.getUint32(o, true) + this.dv.getUint32(o + 4, true) * 2 ** 32;
  }
  private group(r: Ref): Ref[] {
    if (r.data || !r.pos) return [];
    return Array.from({ length: this.u64(r.pos) }, (_, i) => {
      const o = r.pos + 8 + i * 8, hi = this.dv.getUint32(o + 4, true);
      return { data: hi >= 0x80000000, pos: this.dv.getUint32(o, true) + (hi & 0x7fffffff) * 2 ** 32 };
    });
  }
  private data(r: Ref | undefined): Uint8Array {
    return r?.data && r.pos ? this.bytes.subarray(r.pos + 8, r.pos + 8 + this.u64(r.pos)) : new Uint8Array(0);
  }

  // ------------------------------------------------------------------ objects and properties
  private object(r: Ref, name: string, path: string, meta: Meta): Obj {
    const kids = this.group(r), last = kids.at(-1);
    const props = kids.length && !kids[0].data ? this.compound(kids[0]) : [];
    const d = kids.length > 1 && last?.data ? this.data(last) : new Uint8Array(0), dv = view(d), heads: { name: string; meta: Meta }[] = [];
    for (let p = 0; p < d.length - 32; ) {
      const n = dv.getUint32(p, true), name = utf8(d.subarray(p + 4, p + 4 + n)), mi = d[p + 4 + n];
      p += 5 + n;
      let meta = this.metas[mi] ?? {};
      if (mi === 255) {
        const m = dv.getUint32(p, true);
        meta = parseMeta(utf8(d.subarray(p + 4, p + 4 + m)));
        p += 4 + m;
      }
      heads.push({ name, meta });
    }
    return { name, path, meta, props, children: heads.map((h, i) => this.object(kids[i + 1] ?? { data: false, pos: 0 }, h.name, (path === '/' ? '' : path) + '/' + h.name, h.meta)) };
  }

  /** Property headers: a u32 bit field (type, size hint, POD, sampling flags, extent, metadata index), then sizes. */
  private compound(r: Ref): Prop[] {
    const kids = this.group(r), d = kids.at(-1)?.data ? this.data(kids.at(-1)) : new Uint8Array(0), dv = view(d), out: Prop[] = [];
    for (let p = 0; p < d.length; ) {
      const info = dv.getUint32(p, true), hint = (info >> 2) & 3;
      p += 4;
      const uint = () => {
        const v = hint === 0 ? d[p] : hint === 1 ? dv.getUint16(p, true) : dv.getUint32(p, true);
        p += 1 << hint;
        return v;
      };
      const type = info & 3, pr: Prop = { name: '', kind: type === 0 ? 0 : type === 1 ? 1 : 2, pod: (info >> 4) & 15, extent: (info >> 12) & 255, n: 0, first: 0, last: 0, ts: 0, meta: {}, ref: kids[out.length] };
      if (type) {
        pr.n = uint();
        if (info & 0x200) (pr.first = uint()), (pr.last = uint());
        else if (!(info & 0x800)) (pr.first = 1), (pr.last = pr.n - 1);
        if (info & 0x100) pr.ts = uint();
      }
      const n = uint();
      pr.name = utf8(d.subarray(p, p + n));
      p += n;
      const mi = (info >> 20) & 255;
      if (mi === 255) {
        const m = uint();
        pr.meta = parseMeta(utf8(d.subarray(p, p + m)));
        p += m;
      } else pr.meta = this.metas[mi] ?? {};
      out.push(pr);
    }
    return out;
  }
  props(p: Prop): Prop[] {
    return this.compound(p.ref);
  }

  /** Time of sample `i`: uniform and cyclic samplings repeat their stored times every cycle; acyclic ones list them all. */
  private timeAt(ts: TimeSampling, i: number): number {
    const k = ts.times.length;
    return ts.tpc >= 1e300 ? ts.times[Math.min(i, k - 1)] : ts.times[i % k] + Math.floor(i / k) * ts.tpc;
  }
  /** Sample index nearest to `time` (seconds); the first sample when `time` is undefined. */
  index(p: Prop, time?: number): number {
    if (time === undefined || p.n <= 1) return 0;
    const ts = this.times[p.ts] ?? { tpc: 1, times: [0] };
    if (ts.times.length === 1 && ts.tpc < 1e300) return Math.min(p.n - 1, Math.max(0, Math.round((time - ts.times[0]) / ts.tpc)));
    let best = 0;
    for (let i = 1; i < p.n; i++) if (Math.abs(this.timeAt(ts, i) - time) < Math.abs(this.timeAt(ts, best) - time)) best = i;
    return best;
  }
  values(p: Prop, time?: number): number[] {
    const i = this.index(p, time), k = i < p.first || (p.first === 0 && p.last === 0) ? 0 : i > p.last ? p.last - p.first + 1 : i - p.first + 1;
    const d = this.data(this.group(p.ref)[p.kind === 2 ? k * 2 : k]);
    return d.length > 16 ? decode(d.subarray(16), p.pod) : [];
  }
  /** Sample times (seconds) used by the archive's animated properties. */
  sampleTimes(): number[] {
    const out = new Set<number>(), walk = (o: Obj) => {
      for (const p of o.props) for (const q of p.kind === 0 ? this.props(p) : [p]) {
        const ts = this.times[q.ts];
        if (ts && q.n > 1) for (let i = 0; i < q.n; i++) out.add(this.timeAt(ts, i));
      }
      o.children.forEach(walk);
    };
    walk(this.root);
    return [...out].sort((a, b) => a - b);
  }

  // ------------------------------------------------------------------ schemas
  /** All PolyMesh / SubD objects at `time`, in world space (Xform hierarchy applied), with a `path` prim attribute. */
  geometry(time?: number): Geometry {
    const out = new Geometry();
    const visit = (o: Obj, parent: Matrix4) => {
      let world = parent;
      const xf = o.props.find((p) => p.name === '.xform'), geom = o.props.find((p) => p.name === '.geom');
      if (xf) {
        const { m, inherits } = this.xform(xf, time);
        world = inherits ? parent.clone().multiply(m) : m;
      }
      if (geom && /PolyMesh|SubD/.test(o.meta.schemaObjTitle ?? o.meta.schema ?? geom.meta.schema ?? '')) out.append(this.mesh(geom, time, o.path).transform(world));
      for (const c of o.children) visit(c, world);
    };
    visit(this.root, new Matrix4());
    return out;
  }

  /** Ops apply first-to-last as M = op0 · op1 · …; matrix ops hold 16 values in Imath order (= three's column-major). */
  xform(xf: Prop, time?: number): { m: Matrix4; inherits: boolean } {
    const ps = this.props(xf), get = (n: string) => {
      const p = ps.find((q) => q.name === n);
      return p ? this.values(p, time) : null;
    };
    const ops = get('.ops') ?? [], v = get('.vals') ?? [], inh = get('.inherits'), m = new Matrix4(), o = new Matrix4(), axis = new Vector3(), rad = Math.PI / 180;
    let c = 0;
    for (const op of ops) {
      const t = op >> 4;
      if (t === 0) o.makeScale(v[c], v[c + 1], v[c + 2]), (c += 3);
      else if (t === 1) o.makeTranslation(v[c], v[c + 1], v[c + 2]), (c += 3);
      else if (t === 2) o.makeRotationAxis(axis.set(v[c], v[c + 1], v[c + 2]).normalize(), v[c + 3] * rad), (c += 4);
      else if (t === 3) o.fromArray(v, c), (c += 16);
      else if (t === 4) o.makeRotationX(v[c++] * rad);
      else if (t === 5) o.makeRotationY(v[c++] * rad);
      else if (t === 6) o.makeRotationZ(v[c++] * rad);
      else continue;
      m.multiply(o);
    }
    return { m, inherits: inh ? !!inh[0] : true };
  }

  /** Alembic winds faces clockwise: faces are reversed (with their face-varying data) to Houdini's counter-clockwise. */
  mesh(geom: Prop, time: number | undefined, path: string): Geometry {
    const ps = this.props(geom), find = (n: string) => ps.find((q) => q.name === n), get = (n: string) => (find(n) ? this.values(find(n)!, time) : []);
    const g = new Geometry(), P = get('P'), counts = get('.faceCounts'), idx = get('.faceIndices');
    g.points.P.data = P.length % 3 ? P.slice(0, P.length - (P.length % 3)) : P;
    const order: number[] = [];
    let o = 0;
    for (const c of counts) {
      if (o + c > idx.length) throw new Error(`Alembic: ${path} has more face vertices than indices`);
      const pts: number[] = [];
      for (let k = c - 1; k >= 0; k--) order.push(o + k), pts.push(idx[o + k]);
      if (pts.some((p) => !(p >= 0 && p < g.numPoints))) throw new Error(`Alembic: ${path} refers to a missing point`);
      if (c >= 3) g.prims.push({ pts, closed: true });
      else order.length -= c; // degenerate faces are dropped with their face-varying data
      o += c;
    }
    const arb = find('.arbGeomParams');
    for (const p of [find('N'), find('uv'), ...(arb ? this.props(arb) : [])]) if (p) this.param(g, p, time, order, counts);
    g.addStringAttrib('prim', 'path', path);
    return g;
  }

  /** A geometry parameter (plain array, or indexed: .vals + .indices) as a point / vertex / prim attribute by its scope. */
  private param(g: Geometry, p: Prop, time: number | undefined, order: number[], counts: number[]) {
    const nFaces = counts.length;
    let vals: number[], scope = p.meta.geoScope, arr = p;
    if (p.kind === 0) {
      const ps = this.props(p), v = ps.find((q) => q.name === '.vals'), ix = ps.find((q) => q.name === '.indices');
      if (!v || !ix || v.kind !== 2 || v.pod > 11 || !v.extent) return;
      const raw = this.values(v, time);
      vals = this.values(ix, time).flatMap((i) => raw.slice(i * v.extent, i * v.extent + v.extent));
      scope ??= v.meta.geoScope;
      arr = v;
    } else {
      if (p.kind !== 2 || p.pod > 11 || !p.extent) return;
      vals = this.values(p, time);
    }
    const width = arr.extent;
    const n = vals.length / width, nv = counts.reduce((a, b) => a + b, 0);
    const cls: AttribClass | null = scope === 'fvr' ? 'vertex' : scope === 'uni' ? 'prim' : scope === 'vtx' || scope === 'var' ? 'point' : n === nv ? 'vertex' : n === g.numPoints ? 'point' : n === nFaces ? 'prim' : null;
    const expect = cls === 'vertex' ? nv : cls === 'prim' ? nFaces : g.numPoints;
    if (!cls || n !== expect) return; // constant (detail) params and mismatched counts are skipped
    const src = cls === 'vertex' ? order : cls === 'prim' ? counts.flatMap((c, f) => (c >= 3 ? [f] : [])) : null;
    const size = p.name === 'uv' && width === 2 ? 3 : width, count = src ? src.length : n, data = new Array<number>(count * size).fill(0);
    for (let e = 0; e < count; e++) for (let k = 0; k < width; k++) data[e * size + k] = vals[(src ? src[e] : e) * width + k];
    g.attribs(cls)[p.name] = arr.pod < 9 ? { size, data, type: 'int' } : { size, data };
  }
}

/** First sample (or the sample nearest `time` seconds) as geometry. */
export function readAlembic(bytes: Uint8Array, time?: number): Geometry {
  return new AlembicArchive(bytes).geometry(time);
}

// ==================================================================== writer

export type AbcMeshSample = { P: ArrayLike<number>; counts: number[]; indices: number[]; N?: number[]; uv?: number[] };
/** An Xform (with `xform` matrix samples, identity when absent) or a PolyMesh (`mesh` samples, counter-clockwise faces). */
export type AbcObject = { name: string; xform?: Matrix4[]; mesh?: AbcMeshSample[]; children?: AbcObject[] };
type WProp = { name: string; meta?: string; kind: 0; children: WProp[] } | { name: string; meta?: string; kind: 1 | 2; pod: number; extent: number; samples: Uint8Array[] };

const BOOL = 0, U8 = 1, U32 = 5, I32 = 6, F32 = 10, F64 = 11;
const bytesOf = (a: ArrayLike<number>, T: Float32ArrayConstructor | Float64ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor) => new Uint8Array(T.from(a).buffer);
const u32 = (v: number) => new Uint8Array(new Uint32Array([v]).buffer);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** 128-bit content key (4 independent FNV-1a style lanes): readers compare keys to share or skip unchanged samples. */
function key(b: Uint8Array): Uint8Array {
  let h0 = 0x811c9dc5, h1 = 0x9e3779b9, h2 = 0x85ebca6b, h3 = 0xc2b2ae35;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    h0 = Math.imul(h0 ^ c, 0x01000193), h1 = Math.imul(h1 ^ c, 0x5bd1e995), h2 = Math.imul(h2 ^ c, 0x27d4eb2f), h3 = Math.imul(h3 ^ c, 0x165667b1);
  }
  return new Uint8Array(new Uint32Array([h0 ^ b.length, h1, h2, h3]).buffer);
}

class OgawaWriter {
  parts: Uint8Array[] = [new Uint8Array(16)];
  size = 16;
  private push(b: Uint8Array): number {
    this.parts.push(b);
    return (this.size += b.length) - b.length;
  }
  data(b: Uint8Array): Ref {
    if (!b.length) return { data: true, pos: 0 };
    const h = new Uint8Array(8);
    view(h).setUint32(0, b.length, true);
    return { data: true, pos: this.push(concat([h, b])) };
  }
  group(kids: Ref[]): Ref {
    if (!kids.length) return { data: false, pos: 0 };
    const b = new Uint8Array(8 + kids.length * 8), dv = view(b);
    dv.setUint32(0, kids.length, true);
    kids.forEach((k, i) => (dv.setUint32(8 + i * 8, k.pos % 2 ** 32, true), dv.setUint32(12 + i * 8, Math.floor(k.pos / 2 ** 32) + (k.data ? 0x80000000 : 0), true)));
    return { data: false, pos: this.push(b) };
  }
  finish(root: Ref): Uint8Array {
    const h = this.parts[0], dv = view(h);
    h.set([0x4f, 0x67, 0x61, 0x77, 0x61, 0xff, 0, 1]); // "Ogawa", frozen, version 1
    dv.setUint32(8, root.pos % 2 ** 32, true), dv.setUint32(12, Math.floor(root.pos / 2 ** 32), true);
    return concat(this.parts);
  }
}

/** Writes a property (recursively for compounds); returns its group, header bytes and content hash. */
function writeProp(w: OgawaWriter, p: WProp, maxSamples: number[]): { ref: Ref; header: Uint8Array; hash: Uint8Array } {
  const name = new TextEncoder().encode(p.name), meta = new TextEncoder().encode(p.meta ?? '');
  let info = 0, ref: Ref, hash: Uint8Array, fields: number[] = [];
  if (p.kind === 0) {
    const kids = p.children.map((c) => writeProp(w, c, maxSamples));
    ref = w.group(kids.length ? [...kids.map((k) => k.ref), w.data(concat(kids.map((k) => k.header)))] : []);
    hash = key(concat(kids.map((k) => k.hash)));
  } else {
    const s = p.samples, n = s.length, ts = n > 1 ? 1 : 0, el = p.extent * (p.pod === F64 ? 8 : p.pod === BOOL || p.pod === U8 ? 1 : 4);
    let first = 0, last = 0;
    for (let i = 1; i < n; i++) if (!same(s[i], s[i - 1])) (first ||= i), (last = i);
    const stored = [s[0], ...(first ? s.slice(first, last + 1) : [])], keys = stored.map(key);
    ref = w.group(stored.flatMap((b, i) => {
      const d = w.data(b.length ? concat([keys[i], b]) : b);
      return p.kind === 2 ? [d, w.data(new Uint8Array(0))] : [d]; // empty dimensions: rank 1, size from the data
    }));
    hash = key(concat(keys));
    maxSamples[ts] = Math.max(maxSamples[ts] ?? 1, n);
    info = (p.kind === 1 ? 1 : s.every((b) => b.length === el) ? 3 : 2) | (p.pod << 4) | (p.extent << 12);
    if (ts) info |= 0x100;
    if (s.every((b) => b.length === s[0].length)) info |= 0x400; // homogenous
    fields = [n];
    if (first === 0 && last === 0) info |= 0x800; // constant
    else if (first !== 1 || last !== n - 1) (info |= 0x200), fields.push(first, last);
    if (ts) fields.push(ts);
  }
  const all = [...fields, name.length, ...(meta.length ? [meta.length] : [])], hint = Math.max(...all) < 256 ? 0 : Math.max(...all) < 65536 ? 1 : 2;
  info |= (hint << 2) | ((meta.length ? 255 : 0) << 20);
  const uint = (v: number) => (hint === 0 ? new Uint8Array([v]) : hint === 1 ? new Uint8Array(new Uint16Array([v]).buffer) : u32(v));
  const header = concat([u32(info), ...fields.map(uint), uint(name.length), name, ...(meta.length ? [uint(meta.length), meta] : [])]);
  return { ref, header, hash };
}

const XFORM_META = 'schema=AbcGeom_Xform_v3;schemaObjTitle=AbcGeom_Xform_v3:.xform', MESH_META = 'schema=AbcGeom_PolyMesh_v1;schemaBaseType=AbcGeom_GeomBase_v1;schemaObjTitle=AbcGeom_PolyMesh_v1:.geom';
const scalar = (name: string, pod: number, extent: number, samples: Uint8Array[], meta?: string): WProp => ({ name, kind: 1, pod, extent, samples, meta });
const array = (name: string, pod: number, extent: number, samples: Uint8Array[], meta?: string): WProp => ({ name, kind: 2, pod, extent, samples, meta });

function xformProps(mats: Matrix4[]): WProp[] {
  const props = [scalar('.inherits', BOOL, 1, mats.map(() => new Uint8Array([1])))];
  if (mats.every((m) => m.equals(new Matrix4()))) return props;
  return [...props, scalar('.ops', U8, 1, mats.map(() => new Uint8Array([0x30]))), scalar('.vals', F64, 16, mats.map((m) => bytesOf(m.elements, Float64Array))), scalar('.isNotConstantIdentity', BOOL, 1, [new Uint8Array([1])])];
}

function meshProps(samples: AbcMeshSample[]): WProp[] {
  // faces reversed to Alembic's clockwise order, face-varying data alike
  const rev = samples.map((s) => {
    const idx: number[] = [], N: number[] = [], uv: number[] = [], P = Array.from(s.P), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    let o = 0;
    for (const c of s.counts) {
      for (let k = o + c - 1; k >= o; k--) {
        idx.push(s.indices[k]);
        if (s.N) N.push(s.N[k * 3], s.N[k * 3 + 1], s.N[k * 3 + 2]);
        if (s.uv) uv.push(s.uv[k * 2], s.uv[k * 2 + 1]);
      }
      o += c;
    }
    P.forEach((v, i) => ((lo[i % 3] = Math.min(lo[i % 3], v)), (hi[i % 3] = Math.max(hi[i % 3], v))));
    return { P, idx, N, uv, bounds: P.length ? [...lo, ...hi] : [Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE] };
  });
  const props = [
    scalar('.selfBnds', F64, 6, rev.map((s) => bytesOf(s.bounds, Float64Array)), 'interpretation=box'),
    array('P', F32, 3, rev.map((s) => bytesOf(s.P, Float32Array)), 'geoScope=vtx;interpretation=point'),
    array('.faceIndices', I32, 1, rev.map((s) => bytesOf(s.idx, Int32Array))),
    array('.faceCounts', I32, 1, samples.map((s) => bytesOf(s.counts, Int32Array))),
  ];
  const meta = (ext: number, interp: string) => `arrayExtent=1;geoScope=fvr;interpretation=${interp};isGeomParam=true;podExtent=${ext};podName=float32_t`;
  if (samples.some((s) => s.N)) props.push(array('N', F32, 3, rev.map((s) => bytesOf(s.N, Float32Array)), meta(3, 'normal')));
  if (samples.some((s) => s.uv)) {
    // indexed, as Maya and Houdini write uvs: unique values in .vals, one index per face vertex
    const vals: Uint8Array[] = [], indices: Uint8Array[] = [];
    for (const { uv } of rev) {
      const at = new Map<string, number>(), v: number[] = [], ix: number[] = [];
      for (let i = 0; i < uv.length; i += 2) {
        const k = `${uv[i]},${uv[i + 1]}`;
        if (!at.has(k)) at.set(k, at.size), v.push(uv[i], uv[i + 1]);
        ix.push(at.get(k)!);
      }
      vals.push(bytesOf(v, Float32Array)), indices.push(bytesOf(ix, Uint32Array));
    }
    props.push({ name: 'uv', kind: 0, meta: meta(2, 'vector'), children: [array('.vals', F32, 2, vals, meta(2, 'vector')), array('.indices', U32, 1, indices)] });
  }
  return props;
}

/** Ogawa .abc bytes. Objects with more than one sample use a uniform time sampling: `start` + i · `step` seconds. */
export function writeAbc(roots: AbcObject[], start = 0, step = 1 / 24): Uint8Array {
  const w = new OgawaWriter(), maxSamples: number[] = [1];
  const obj = (o: AbcObject, meta: string, props: WProp[]): { ref: Ref; header: Uint8Array; hashes: Uint8Array } => {
    const pr = writeProp(w, { name: '', kind: 0, children: props }, maxSamples);
    const kids = (o.children ?? []).map((c) => (c.mesh ? obj(c, MESH_META, [{ name: '.geom', kind: 0, meta: 'schema=AbcGeom_PolyMesh_v1;schemaBaseType=AbcGeom_GeomBase_v1', children: meshProps(c.mesh) }]) : obj(c, XFORM_META, [{ name: '.xform', kind: 0, meta: 'schema=AbcGeom_Xform_v3', children: xformProps(c.xform?.length ? c.xform : [new Matrix4()]) }])));
    const childHash = key(concat(kids.flatMap((k) => [k.header, k.hashes])));
    const name = new TextEncoder().encode(o.name.replace(/\//g, '_')), md = new TextEncoder().encode(meta);
    const header = concat([u32(name.length), name, new Uint8Array([md.length ? 255 : 0]), ...(md.length ? [u32(md.length), md] : [])]);
    const hashes = concat([pr.hash, childHash]); // properties hash, children hash: the last 32 bytes of the headers data
    return { ref: w.group([pr.ref, ...kids.map((k) => k.ref), w.data(concat([...kids.map((k) => k.header), hashes]))]), header, hashes };
  };
  const top = obj({ name: 'ABC', children: roots }, '', []);
  const times = concat(maxSamples.map((max, i) => concat([u32(max), bytesOf([i ? step : 1], Float64Array), u32(1), bytesOf([i ? start : 0], Float64Array)])));
  const version = (v: number) => new Uint8Array(new Int32Array([v]).buffer);
  return w.finish(w.group([w.data(version(0)), w.data(version(10709)), top.ref, w.data(new TextEncoder().encode('_ai_Application=Nodeforge')), w.data(times), w.data(new Uint8Array(0))]));
}

/**
 * Geometry frames → PolyMesh objects, one per `path` (else `name`) prim attribute value; leading path components become
 * Xforms. Point or vertex N and uv are written face-varying. Meshes missing from a frame get an empty sample.
 */
export function geometryToAbc(frames: Geometry[], fallback = 'mesh'): AbcObject[] {
  const roots: AbcObject[] = [], index = new Map<string, AbcObject>();
  const objAt = (path: string): AbcObject => {
    let o = index.get(path);
    if (o) return o;
    const parts = path.split('/').filter(Boolean), parent = parts.length > 1 ? objAt('/' + parts.slice(0, -1).join('/')) : null;
    o = { name: parts.at(-1) ?? fallback, children: [] };
    (parent ? parent.children! : roots).push(o);
    index.set(path, o);
    return o;
  };
  frames.forEach((geo, f) => {
    const g = geo.unpack(), off = g.vertexOffsets(), N = g.vertexOrPoint('N'), UV = g.vertexOrPoint('uv');
    const attr = [g.primAttribs.path, g.primAttribs.name].find((a) => a?.type === 'string'), groups = new Map<string, number[]>();
    g.prims.forEach((p, i) => {
      if (!p.closed || p.pts.length < 3) return; // shortcut: polylines are not written (no Curves schema)
      const k = '/' + (String(attr?.data[i] ?? '').split('/').filter(Boolean).join('/') || fallback);
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(i);
    });
    for (const [path, prims] of groups) {
      const remap = new Map<number, number>(), P: number[] = [], s: AbcMeshSample = { P, counts: [], indices: [], ...(N ? { N: [] } : {}), ...(UV ? { uv: [] } : {}) };
      for (const pi of prims) {
        s.counts.push(g.prims[pi].pts.length);
        g.prims[pi].pts.forEach((pt, k) => {
          if (!remap.has(pt)) remap.set(pt, remap.size), P.push(g.P[pt * 3], g.P[pt * 3 + 1], g.P[pt * 3 + 2]);
          s.indices.push(remap.get(pt)!);
          if (N) s.N!.push(...N(pt, off[pi] + k).slice(0, 3));
          if (UV) s.uv!.push(...UV(pt, off[pi] + k).slice(0, 2));
        });
      }
      (objAt(path).mesh ??= [])[f] = s;
    }
  });
  for (const o of index.values()) if (o.mesh) for (let f = 0; f < frames.length; f++) o.mesh[f] ??= { P: [], counts: [], indices: [] };
  return roots;
}

/** Registry writer: one frame, prims grouped into PolyMeshes by `path` / `name`. */
export const writeAlembic = (geo: Geometry): Uint8Array => writeAbc(geometryToAbc([geo]));
