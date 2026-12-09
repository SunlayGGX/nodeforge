import { Matrix3, Matrix4, Vector3 } from 'three';

/**
 * Flat attribute storage: `size` values per element.
 * Numeric attributes hold numbers; `type: 'string'` attributes hold one string per element (size 1).
 * Groups are int attributes named `group:<name>` (0/1), so every operation carries them automatically.
 */
export type Attrib = { size: number; data: any[]; type?: 'float' | 'int' | 'string' };
/**
 * Packed primitive payload: shared, never-mutated geometry placed at the prim's single point.
 * `m` is the 3x3 linear transform (row-major) applied before translating to the point.
 */
export type PackedRef = { geo: Geometry; m: number[] };
/**
 * Polygon (closed) or polyline (open) referencing point indices. Winding is CCW = front face.
 * A packed prim has one point and a `packed` payload.
 */
export type Prim = { pts: number[]; closed: boolean; packed?: PackedRef };
/** Vertex attributes are indexed by flat vertex number: vertex k of prim p = vertexOffsets()[p] + k. */
export type AttribClass = 'point' | 'prim' | 'vertex';

const IDENTITY3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
// Houdini's attribute defaults, used when elements gain an attribute they never had (e.g. merging geometry without Cd)
const DEFAULTS: Record<string, number[]> = { Cd: [1, 1, 1], Alpha: [1], pscale: [1], scale: [1, 1, 1], orient: [0, 0, 0, 1], rot: [0, 0, 0, 1], up: [0, 1, 0] };
const fill = (name: string, a: Attrib, k: number) => (a.type === 'string' ? '' : (DEFAULTS[name]?.[k % a.size] ?? 0));
// point attributes that describe the packed transform itself, so unpacking doesn't copy them onto the pieces
const PACK_SKIP = new Set(['P', 'N', 'up', 'orient', 'pscale', 'scale', 'v', 'w', 'rot', 'trans', 'pivot', 'transform']);
const copyPrim = (p: Prim): Prim => (p.packed ? { pts: p.pts.slice(), closed: p.closed, packed: { geo: p.packed.geo, m: p.packed.m.slice() } } : { pts: p.pts.slice(), closed: p.closed });

export const GROUP_PREFIX = 'group:';

/** Dense scalar voxel grid (Houdini volume / VDB stand-in). Voxel (i,j,k) center = min + (i+0.5)*size. */
export class Volume {
  name: string;
  res: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  data: Float32Array;
  /** Value outside the grid. */
  background = 0;

  constructor(name: string, res: [number, number, number], min: [number, number, number], max: [number, number, number], data?: Float32Array) {
    this.name = name;
    this.res = res;
    this.min = min;
    this.max = max;
    this.data = data ?? new Float32Array(res[0] * res[1] * res[2]);
  }
  get voxelSize(): [number, number, number] {
    return [0, 1, 2].map((a) => (this.max[a] - this.min[a]) / this.res[a]) as [number, number, number];
  }
  index(i: number, j: number, k: number): number {
    return (k * this.res[1] + j) * this.res[0] + i;
  }
  get(i: number, j: number, k: number): number {
    if (i < 0 || j < 0 || k < 0 || i >= this.res[0] || j >= this.res[1] || k >= this.res[2]) return this.background;
    return this.data[this.index(i, j, k)];
  }
  /** World position of a voxel center. */
  pos(i: number, j: number, k: number): [number, number, number] {
    const s = this.voxelSize;
    return [this.min[0] + (i + 0.5) * s[0], this.min[1] + (j + 0.5) * s[1], this.min[2] + (k + 0.5) * s[2]];
  }
  /** Trilinear sample at a world position. */
  sample(x: number, y: number, z: number): number {
    const s = this.voxelSize;
    const fx = (x - this.min[0]) / s[0] - 0.5, fy = (y - this.min[1]) / s[1] - 0.5, fz = (z - this.min[2]) / s[2] - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), u = fx - i, v = fy - j, w = fz - k;
    const g = (a: number, b: number, c: number) => this.get(i + a, j + b, k + c);
    const l = (a: number, b: number, t: number) => a + (b - a) * t;
    return l(l(l(g(0, 0, 0), g(1, 0, 0), u), l(g(0, 1, 0), g(1, 1, 0), u), v), l(l(g(0, 0, 1), g(1, 0, 1), u), l(g(0, 1, 1), g(1, 1, 1), u), v), w);
  }
  clone(): Volume {
    const v = new Volume(this.name, [...this.res], [...this.min], [...this.max], this.data.slice());
    v.background = this.background;
    return v;
  }
}

let nextUid = 1;

/** Houdini-style geometry: points with attributes, primitives with attributes, detail values. */
export class Geometry {
  /** Changes whenever a node produces new geometry; used as cook-cache key downstream. */
  uid = nextUid++;
  points: Record<string, Attrib> = { P: { size: 3, data: [] } };
  prims: Prim[] = [];
  primAttribs: Record<string, Attrib> = {};
  vertexAttribs: Record<string, Attrib> = {};
  detail: Record<string, unknown> = {};
  volumes: Volume[] = [];

  get numPoints(): number {
    return this.points.P.data.length / 3;
  }
  get P(): number[] {
    return this.points.P.data;
  }

  get numVertices(): number {
    let n = 0;
    for (const p of this.prims) n += p.pts.length;
    return n;
  }
  /** Prefix sums of prim vertex counts (length = prims + 1). */
  vertexOffsets(): Int32Array {
    const o = new Int32Array(this.prims.length + 1);
    for (let i = 0; i < this.prims.length; i++) o[i + 1] = o[i] + this.prims[i].pts.length;
    return o;
  }

  attribs(cls: AttribClass): Record<string, Attrib> {
    return cls === 'point' ? this.points : cls === 'prim' ? this.primAttribs : this.vertexAttribs;
  }
  count(cls: AttribClass): number {
    return cls === 'point' ? this.numPoints : cls === 'prim' ? this.prims.length : this.numVertices;
  }

  addPoint(x: number, y: number, z: number): number {
    const i = this.numPoints;
    for (const [name, a] of Object.entries(this.points)) {
      if (name === 'P') a.data.push(x, y, z);
      else for (let k = 0; k < a.size; k++) a.data.push(fill(name, a, k));
    }
    return i;
  }

  addPrim(pts: number[], closed = true): number {
    for (const [name, a] of Object.entries(this.primAttribs)) for (let k = 0; k < a.size; k++) a.data.push(fill(name, a, k));
    for (const [name, a] of Object.entries(this.vertexAttribs)) for (let k = 0; k < a.size * pts.length; k++) a.data.push(fill(name, a, k));
    return this.prims.push({ pts, closed }) - 1;
  }

  /** Adds a packed prim showing `geo` at (x,y,z) with 3x3 transform `m`. `geo` is shared, so never mutate it afterwards. */
  addPacked(geo: Geometry, x: number, y: number, z: number, m: number[] = IDENTITY3): number {
    const pi = this.addPrim([this.addPoint(x, y, z)], false);
    this.prims[pi].packed = { geo, m: m.slice() };
    return pi;
  }
  hasPacked(): boolean {
    return this.prims.some((p) => p.packed);
  }

  /** Full 4x4 transform of a packed prim (3x3 intrinsic + its point position). */
  packedTransform(pi: number, out = new Matrix4()): Matrix4 {
    const m = this.prims[pi].packed?.m ?? IDENTITY3, P = this.P, i = this.prims[pi].pts[0] * 3;
    return out.set(m[0], m[1], m[2], P[i], m[3], m[4], m[5], P[i + 1], m[6], m[7], m[8], P[i + 2], 0, 0, 0, 1);
  }

  /**
   * Replaces packed prims (those where `mask` is true, default all) with their transformed contents, recursively.
   * Prim attributes, and point attributes of the packed point, are copied onto the pieces unless the piece has them.
   */
  unpack(mask?: boolean[]): Geometry {
    const sel = this.prims.map((p, i) => !!p.packed && (!mask || !!mask[i]));
    if (!sel.some(Boolean)) return this;
    const out = this.clone();
    const otherUse = new Array<boolean>(this.numPoints).fill(false), packUse = new Array<boolean>(this.numPoints).fill(false);
    this.prims.forEach((p, i) => p.pts.forEach((pt) => ((sel[i] ? packUse : otherUse)[pt] = true)));
    out.keepPrimsOnly(sel.map((s) => !s));
    out.keepPoints(packUse.map((u, i) => !u || otherUse[i]));
    const m = new Matrix4();
    this.prims.forEach((p, pi) => {
      if (!sel[pi]) return;
      const piece = p.packed!.geo.unpack().clone().transform(this.packedTransform(pi, m));
      const pt = p.pts[0];
      for (const [k, a] of Object.entries(this.primAttribs)) if (!piece.primAttribs[k]) fillAttrib(piece, 'prim', k, a, pi);
      for (const [k, a] of Object.entries(this.points)) if (!PACK_SKIP.has(k) && !piece.points[k]) fillAttrib(piece, 'point', k, a, pt);
      out.append(piece);
    });
    return out;
  }

  /** Returns the attribute, creating it (filled with `def`) if missing or of a different size. */
  addAttrib(cls: AttribClass, name: string, size: number, def: number[] = [], type?: 'float' | 'int'): Attrib {
    const set = this.attribs(cls);
    const ex = set[name];
    if (ex && ex.size === size && ex.type !== 'string') return ex;
    const n = this.count(cls);
    const data = new Array<number>(n * size);
    for (let i = 0; i < n; i++) for (let k = 0; k < size; k++) data[i * size + k] = def[k] ?? 0;
    return (set[name] = type ? { size, data, type } : { size, data });
  }

  /** Returns a string attribute (one string per element), creating it filled with `def` if missing. */
  addStringAttrib(cls: AttribClass, name: string, def = ''): Attrib {
    const set = this.attribs(cls);
    const ex = set[name];
    if (ex?.type === 'string') return ex;
    return (set[name] = { size: 1, type: 'string', data: new Array(this.count(cls)).fill(def) });
  }

  // ------------------------------------------------------------------ groups

  groupNames(cls: AttribClass): string[] {
    return Object.keys(this.attribs(cls)).filter((k) => k.startsWith(GROUP_PREFIX)).map((k) => k.slice(GROUP_PREFIX.length));
  }
  /** Membership mask of a named group, or null if the group doesn't exist. */
  group(cls: AttribClass, name: string): boolean[] | null {
    const a = this.attribs(cls)[GROUP_PREFIX + name];
    return a ? a.data.map((v) => !!v) : null;
  }
  setGroup(cls: AttribClass, name: string, mask: ArrayLike<boolean | number>): void {
    const n = this.count(cls);
    const data = new Array<number>(n);
    for (let i = 0; i < n; i++) data[i] = mask[i] ? 1 : 0;
    this.attribs(cls)[GROUP_PREFIX + name] = { size: 1, data, type: 'int' };
  }
  deleteGroup(cls: AttribClass, name: string): void {
    delete this.attribs(cls)[GROUP_PREFIX + name];
  }

  clone(): Geometry {
    const g = new Geometry();
    g.points = cloneAttribs(this.points);
    g.primAttribs = cloneAttribs(this.primAttribs);
    g.vertexAttribs = cloneAttribs(this.vertexAttribs);
    g.prims = this.prims.map(copyPrim);
    g.detail = structuredClone(this.detail);
    g.volumes = this.volumes.map((v) => v.clone());
    return g;
  }

  /** Appends another geometry in place. Attributes missing on either side are zero-filled. */
  append(o: Geometry): this {
    const n0 = this.numPoints;
    mergeAttribs(this.points, o.points, n0, o.numPoints);
    mergeAttribs(this.primAttribs, o.primAttribs, this.prims.length, o.prims.length);
    if (Object.keys(this.vertexAttribs).length || Object.keys(o.vertexAttribs).length) mergeAttribs(this.vertexAttribs, o.vertexAttribs, this.numVertices, o.numVertices);
    for (const p of o.prims) {
      const q = copyPrim(p);
      for (let k = 0; k < q.pts.length; k++) q.pts[k] += n0;
      this.prims.push(q);
    }
    for (const [k, v] of Object.entries(o.detail)) if (!(k in this.detail)) this.detail[k] = structuredClone(v);
    for (const v of o.volumes) this.volumes.push(v.clone());
    return this;
  }

  static merge(geos: Geometry[]): Geometry {
    const g = new Geometry();
    for (const o of geos) g.append(o);
    return g;
  }

  transform(m: Matrix4): this {
    const v = new Vector3();
    const P = this.P;
    for (let i = 0; i < P.length; i += 3) v.fromArray(P, i).applyMatrix4(m).toArray(P, i);
    const nm = new Matrix3().getNormalMatrix(m);
    for (const N of [this.points.N, this.vertexAttribs.N])
      if (N?.size === 3) for (let i = 0; i < N.data.length; i += 3) v.fromArray(N.data, i).applyMatrix3(nm).normalize().toArray(N.data, i);
    const e = m.elements; // column-major
    for (const p of this.prims) {
      if (!p.packed) continue;
      const a = p.packed.m, r: number[] = [];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r.push(e[i] * a[j] + e[4 + i] * a[3 + j] + e[8 + i] * a[6 + j]);
      p.packed.m = r;
    }
    return this;
  }

  /** Newell normal of a primitive; length = 2 * area. Not normalized. */
  primNormal(pi: number, out = new Vector3()): Vector3 {
    const pts = this.prims[pi].pts;
    const P = this.P;
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i] * 3, b = pts[(i + 1) % pts.length] * 3;
      nx += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
      ny += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
      nz += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
    }
    return out.set(nx, ny, nz);
  }

  primCentroid(pi: number, out = new Vector3()): Vector3 {
    const pts = this.prims[pi].pts;
    out.set(0, 0, 0);
    for (const p of pts) out.x += this.P[p * 3], out.y += this.P[p * 3 + 1], out.z += this.P[p * 3 + 2];
    return pts.length ? out.divideScalar(pts.length) : out;
  }

  /** Area-weighted smooth point normals (flat array, 3 per point). */
  computePointNormals(): number[] {
    const N = new Array<number>(this.numPoints * 3).fill(0);
    const n = new Vector3();
    this.prims.forEach((p, pi) => {
      if (!p.closed || p.pts.length < 3) return;
      this.primNormal(pi, n);
      for (const i of p.pts) N[i * 3] += n.x, N[i * 3 + 1] += n.y, N[i * 3 + 2] += n.z;
    });
    for (let i = 0; i < N.length; i += 3) {
      n.fromArray(N, i);
      (n.lengthSq() > 0 ? n.normalize() : n.set(0, 1, 0)).toArray(N, i);
    }
    return N;
  }

  /** Keeps points where mask is true; prims referencing a removed point are removed too. */
  keepPoints(mask: boolean[]): this {
    const remap = new Int32Array(this.numPoints).fill(-1);
    let n = 0;
    for (let i = 0; i < remap.length; i++) if (mask[i]) remap[i] = n++;
    filterAttribs(this.points, mask);
    const keepPrim = this.prims.map((p) => p.pts.every((i) => remap[i] >= 0));
    this.keepPrimsOnly(keepPrim);
    for (const p of this.prims) for (let k = 0; k < p.pts.length; k++) p.pts[k] = remap[p.pts[k]];
    return this;
  }

  /** Keeps prims where mask is true; points are left alone. */
  keepPrimsOnly(mask: boolean[]): this {
    if (Object.keys(this.vertexAttribs).length) {
      const vm: boolean[] = [];
      this.prims.forEach((p, i) => p.pts.forEach(() => vm.push(!!mask[i])));
      filterAttribs(this.vertexAttribs, vm);
    }
    filterAttribs(this.primAttribs, mask);
    this.prims = this.prims.filter((_, i) => mask[i]).map(copyPrim);
    return this;
  }

  /** Drops vertex attributes whose length no longer matches the vertex count (a node rebuilt prims without them). */
  validateVertexAttribs(): this {
    const n = this.numVertices;
    for (const [k, a] of Object.entries(this.vertexAttribs)) if (a.data.length !== n * a.size) delete this.vertexAttribs[k];
    return this;
  }

  /** Point-or-vertex attribute value for vertex `v` (flat index) of point `pt`: vertex wins, as in Houdini. */
  vertexOrPoint(name: string): ((pt: number, v: number) => number[]) | null {
    const va = this.vertexAttribs[name], pa = this.points[name];
    if (va && va.type !== 'string') return (_pt, v) => va.data.slice(v * va.size, v * va.size + va.size);
    if (pa && pa.type !== 'string') return (pt) => pa.data.slice(pt * pa.size, pt * pa.size + pa.size);
    return null;
  }

  /** Keeps prims where mask is true, then drops points no longer used by any prim. */
  keepPrims(mask: boolean[]): this {
    this.keepPrimsOnly(mask);
    const used = new Array<boolean>(this.numPoints).fill(false);
    for (const p of this.prims) for (const i of p.pts) used[i] = true;
    return this.keepPoints(used);
  }

  bbox(): { min: Vector3; max: Vector3 } {
    const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3();
    for (let i = 0; i < this.P.length; i += 3) v.fromArray(this.P, i), min.min(v), max.max(v);
    const m = new Matrix4();
    this.prims.forEach((p, pi) => {
      if (!p.packed) return;
      const b = p.packed.geo.bbox();
      if (b.min.x > b.max.x) return;
      this.packedTransform(pi, m);
      for (let c = 0; c < 8; c++) v.set(c & 1 ? b.max.x : b.min.x, c & 2 ? b.max.y : b.min.y, c & 4 ? b.max.z : b.min.z).applyMatrix4(m), min.min(v), max.max(v);
    });
    return { min, max };
  }
}

function cloneAttribs(src: Record<string, Attrib>): Record<string, Attrib> {
  const out: Record<string, Attrib> = {};
  for (const [k, a] of Object.entries(src)) out[k] = { ...a, data: a.data.slice() };
  return out;
}

function mergeAttribs(dst: Record<string, Attrib>, src: Record<string, Attrib>, nDst: number, nSrc: number) {
  for (const [k, a] of Object.entries(src))
    if (!dst[k]) dst[k] = { ...a, data: Array.from({ length: nDst * a.size }, (_, i) => fill(k, a, i)) };
  for (const [k, d] of Object.entries(dst)) {
    const s = src[k];
    // push loop, not concat/spread: append is called in loops (copy to points) and must stay linear
    if (s && s.size === d.size && (s.type === 'string') === (d.type === 'string')) for (let i = 0; i < s.data.length; i++) d.data.push(s.data[i]);
    else for (let i = 0; i < nSrc * d.size; i++) d.data.push(fill(k, d, i));
  }
}

function fillAttrib(g: Geometry, cls: AttribClass, name: string, src: Attrib, i: number) {
  const n = g.count(cls), d = new Array(n * src.size);
  for (let e = 0; e < n; e++) for (let k = 0; k < src.size; k++) d[e * src.size + k] = src.data[i * src.size + k];
  g.attribs(cls)[name] = { ...src, data: d };
}

function filterAttribs(set: Record<string, Attrib>, mask: boolean[]) {
  for (const a of Object.values(set)) {
    const out: number[] = [];
    for (let i = 0; i < mask.length; i++) if (mask[i]) for (let k = 0; k < a.size; k++) out.push(a.data[i * a.size + k]);
    a.data = out;
  }
}
