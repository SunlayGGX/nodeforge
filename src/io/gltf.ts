// glTF 2.0: reads .gltf (embedded data: URI buffers) and .glb; writes .glb. Each glTF vertex becomes a point with
// N / uv / Cd / Alpha point attributes; node transforms are baked; every mesh instance gets a `name` prim attribute
// (node name, else mesh name). The writer makes one mesh per `name` value, splitting points where vertex attributes differ.
import { Matrix4, Quaternion, Vector3 } from 'three';
import { fileBytes } from '../core/fileio.ts';
import { Geometry } from '../core/geometry.ts';
import { concat, head, utf8, view } from './util.ts';

const COMPONENT: Record<number, [bytes: number, get: (d: DataView, o: number) => number, normalize: number]> = {
  5120: [1, (d, o) => d.getInt8(o), 127],
  5121: [1, (d, o) => d.getUint8(o), 255],
  5122: [2, (d, o) => d.getInt16(o, true), 32767],
  5123: [2, (d, o) => d.getUint16(o, true), 65535],
  5125: [4, (d, o) => d.getUint32(o, true), 0],
  5126: [4, (d, o) => d.getFloat32(o, true), 0],
};
const WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;

export const isGLB = (b: Uint8Array): boolean => head(b, 4) === 'glTF';

export function readGLTF(bytes: Uint8Array, text: () => string): Geometry {
  let json: any, bin: Uint8Array | undefined;
  if (isGLB(bytes)) {
    const dv = view(bytes);
    for (let o = 12; o + 8 <= bytes.length; o += 8 + dv.getUint32(o, true)) {
      const chunk = bytes.subarray(o + 8, o + 8 + dv.getUint32(o, true)), type = dv.getUint32(o + 4, true);
      if (type === JSON_CHUNK) json = JSON.parse(utf8(chunk));
      else if (type === BIN_CHUNK) bin = chunk;
    }
    if (!json) throw new Error('GLB without a JSON chunk');
  } else json = JSON.parse(text());
  for (const e of ['KHR_draco_mesh_compression', 'EXT_meshopt_compression'])
    if (json.extensionsRequired?.includes(e)) throw new Error(`glTF: ${e} is not supported (export without mesh compression)`);
  const buffers: (Uint8Array | undefined)[] = (json.buffers ?? []).map((b: any) => (b.uri === undefined ? bin : b.uri.startsWith('data:') ? fileBytes(b.uri) : undefined));

  const readView = (bvi: number, offset: number, ct: number, n: number, count: number): number[] => {
    const bv = json.bufferViews[bvi], buf = buffers[bv.buffer], [size, get] = COMPONENT[ct];
    if (!buf) throw new Error('glTF: buffer data missing (external .bin files are not supported: use .glb or embedded buffers)');
    const dv = new DataView(buf.buffer, buf.byteOffset + (bv.byteOffset ?? 0) + offset), stride = bv.byteStride || n * size, out = new Array<number>(count * n);
    for (let e = 0; e < count; e++) for (let k = 0; k < n; k++) out[e * n + k] = get(dv, e * stride + k * size);
    return out;
  };
  const accessor = (i: number): number[] => {
    const a = json.accessors[i], n = WIDTH[a.type];
    const out = a.bufferView === undefined ? new Array<number>(a.count * n).fill(0) : readView(a.bufferView, a.byteOffset ?? 0, a.componentType, n, a.count);
    if (a.sparse) {
      const s = a.sparse, idx = readView(s.indices.bufferView, s.indices.byteOffset ?? 0, s.indices.componentType, 1, s.count);
      const val = readView(s.values.bufferView, s.values.byteOffset ?? 0, a.componentType, n, s.count);
      idx.forEach((e, j) => { for (let k = 0; k < n; k++) out[e * n + k] = val[j * n + k]; });
    }
    const norm = a.normalized ? COMPONENT[a.componentType][2] : 0;
    return norm ? out.map((v) => Math.max(v / norm, -1)) : out;
  };

  const piece = (prim: any, name: string): Geometry => {
    const g = new Geometry(), at = prim.attributes ?? {};
    if (at.POSITION === undefined) return g;
    g.points.P.data = accessor(at.POSITION);
    const n = g.numPoints;
    if (at.NORMAL !== undefined) g.points.N = { size: 3, data: accessor(at.NORMAL) };
    if (at.TEXCOORD_0 !== undefined) {
      const t = accessor(at.TEXCOORD_0), uv = new Array<number>(n * 3);
      for (let i = 0; i < n; i++) (uv[i * 3] = t[i * 2]), (uv[i * 3 + 1] = 1 - t[i * 2 + 1]), (uv[i * 3 + 2] = 0); // glTF v points down
      g.points.uv = { size: 3, data: uv };
    }
    if (at.COLOR_0 !== undefined) {
      const c = accessor(at.COLOR_0), w = WIDTH[json.accessors[at.COLOR_0].type];
      g.points.Cd = { size: 3, data: Array.from({ length: n * 3 }, (_, k) => c[Math.floor(k / 3) * w + (k % 3)]) };
      if (w === 4) g.points.Alpha = { size: 1, data: Array.from({ length: n }, (_, i) => c[i * 4 + 3]) };
    }
    const ix = prim.indices !== undefined ? accessor(prim.indices) : Array.from({ length: n }, (_, i) => i), mode = prim.mode ?? 4;
    if (ix.some((i) => !(i >= 0 && i < n))) throw new Error(`glTF: mesh "${name}" has out-of-range indices`);
    const tri = (a: number, b: number, c: number) => a !== b && b !== c && a !== c && g.addPrim([a, b, c]);
    if (mode === 4) for (let t = 0; t + 2 < ix.length; t += 3) tri(ix[t], ix[t + 1], ix[t + 2]);
    else if (mode === 5) for (let t = 0; t + 2 < ix.length; t++) t % 2 ? tri(ix[t + 1], ix[t], ix[t + 2]) : tri(ix[t], ix[t + 1], ix[t + 2]);
    else if (mode === 6) for (let t = 1; t + 1 < ix.length; t++) tri(ix[0], ix[t], ix[t + 1]);
    else if (mode === 1)
      for (let t = 0; t + 1 < ix.length; t += 2) {
        const last = g.prims.at(-1); // chain consecutive segments back into polylines
        if (last?.pts.at(-1) === ix[t]) last.pts.push(ix[t + 1]);
        else g.addPrim([ix[t], ix[t + 1]], false);
      }
    else if ((mode === 2 || mode === 3) && ix.length > 1) g.addPrim(mode === 2 ? [...ix, ix[0]] : ix, false);
    g.addStringAttrib('prim', 'name', name);
    return g;
  };

  const out = new Geometry(), nodes: any[] = json.nodes ?? [], meshes: any[] = json.meshes ?? [];
  const addMesh = (mi: number, name: string | undefined, m: Matrix4) => {
    for (const p of meshes[mi]?.primitives ?? []) out.append(piece(p, name ?? meshes[mi].name ?? `mesh${mi}`).transform(m));
  };
  const visit = (i: number, parent: Matrix4, depth: number) => {
    const n = nodes[i];
    if (!n || depth > 100) return;
    const local = n.matrix ? new Matrix4().fromArray(n.matrix) : new Matrix4().compose(new Vector3().fromArray(n.translation ?? [0, 0, 0]), new Quaternion().fromArray(n.rotation ?? [0, 0, 0, 1]), new Vector3().fromArray(n.scale ?? [1, 1, 1]));
    const m = parent.clone().multiply(local);
    if (n.mesh !== undefined) addMesh(n.mesh, n.name, m);
    for (const c of n.children ?? []) visit(c, m, depth + 1);
  };
  const isChild = new Set(nodes.flatMap((n) => n.children ?? []));
  const roots: number[] = json.scenes?.[json.scene ?? 0]?.nodes ?? nodes.map((_, i) => i).filter((i) => !isChild.has(i));
  roots.forEach((r) => visit(r, new Matrix4(), 0));
  if (!nodes.length) meshes.forEach((_, i) => addMesh(i, undefined, new Matrix4()));
  return out;
}

/** Binary glTF: one node + mesh per `name` prim attribute value; polygons as triangles (fan), polylines as lines. */
export function writeGLB(geo: Geometry): Uint8Array {
  const g = geo.unpack(), P = g.P, off = g.vertexOffsets();
  const names = g.primAttribs.name?.type === 'string' ? g.primAttribs.name.data : null;
  const groups = new Map<string, number[]>();
  g.prims.forEach((_, i) => {
    const k = names ? String(names[i] || 'mesh') : 'mesh';
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(i);
  });
  const N = g.vertexOrPoint('N'), UV = g.vertexOrPoint('uv'), CD = g.vertexOrPoint('Cd'), AL = g.vertexOrPoint('Alpha');
  const split = ['N', 'uv', 'Cd', 'Alpha'].some((k) => g.vertexAttribs[k]);
  const json: any = { asset: { version: '2.0', generator: 'Nodeforge' }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], accessors: [], bufferViews: [], buffers: [] };
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const accessor = (arr: Float32Array | Uint32Array, type: string, target: number, minmax = false): number => {
    chunks.push(new Uint8Array(arr.buffer));
    json.bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: arr.byteLength, target });
    byteLength += arr.byteLength; // 4-byte components keep every view aligned
    const n = WIDTH[type], a: any = { bufferView: json.bufferViews.length - 1, componentType: arr instanceof Float32Array ? 5126 : 5125, count: arr.length / n, type };
    if (minmax) {
      a.min = Array(n).fill(Infinity), a.max = Array(n).fill(-Infinity);
      arr.forEach((v, i) => ((a.min[i % n] = Math.min(a.min[i % n], v)), (a.max[i % n] = Math.max(a.max[i % n], v))));
    }
    return json.accessors.push(a) - 1;
  };
  const meshFor = (name: string, prims: number[]) => {
    const index = new Map<string, number>(), pos: number[] = [], nrm: number[] = [], tex: number[] = [], col: number[] = [];
    const vert = (pt: number, v: number): number => {
      const k = split ? `${pt}|${N?.(pt, v)}|${UV?.(pt, v)}|${CD?.(pt, v)}|${AL?.(pt, v)}` : String(pt);
      let i = index.get(k);
      if (i !== undefined) return i;
      index.set(k, (i = index.size));
      pos.push(P[pt * 3], P[pt * 3 + 1], P[pt * 3 + 2]);
      if (N) {
        const [x, y, z] = N(pt, v), l = Math.hypot(x, y, z);
        nrm.push(...(l > 0 ? [x / l, y / l, z / l] : [0, 1, 0])); // glTF requires unit normals
      }
      if (UV) tex.push(UV(pt, v)[0], 1 - UV(pt, v)[1]);
      if (CD) col.push(...CD(pt, v).slice(0, 3), ...(AL ? [AL(pt, v)[0]] : []));
      return i;
    };
    const tris: number[] = [], lines: number[] = [];
    for (const pi of prims) {
      const p = g.prims[pi], o = off[pi];
      if (p.closed && p.pts.length >= 3) for (let k = 1; k + 1 < p.pts.length; k++) tris.push(vert(p.pts[0], o), vert(p.pts[k], o + k), vert(p.pts[k + 1], o + k + 1));
      else if (!p.closed) for (let k = 0; k + 1 < p.pts.length; k++) lines.push(vert(p.pts[k], o + k), vert(p.pts[k + 1], o + k + 1));
    }
    if (!prims.length) for (let pt = 0; pt < g.numPoints; pt++) vert(pt, -1); // point cloud
    if (!pos.length) return;
    const attributes: any = { POSITION: accessor(new Float32Array(pos), 'VEC3', 34962, true) };
    if (N) attributes.NORMAL = accessor(new Float32Array(nrm), 'VEC3', 34962);
    if (UV) attributes.TEXCOORD_0 = accessor(new Float32Array(tex), 'VEC2', 34962);
    if (CD) attributes.COLOR_0 = accessor(new Float32Array(col), AL ? 'VEC4' : 'VEC3', 34962);
    const primitives: any[] = [];
    if (tris.length) primitives.push({ attributes, indices: accessor(new Uint32Array(tris), 'SCALAR', 34963), mode: 4 });
    if (lines.length) primitives.push({ attributes, indices: accessor(new Uint32Array(lines), 'SCALAR', 34963), mode: 1 });
    if (!primitives.length) primitives.push({ attributes, mode: 0 });
    json.meshes.push({ name, primitives });
    json.scenes[0].nodes.push(json.nodes.push({ name, mesh: json.meshes.length - 1 }) - 1);
  };
  if (!g.prims.length) meshFor('points', []);
  for (const [name, prims] of groups) meshFor(name, prims);
  if (byteLength) json.buffers.push({ byteLength });
  for (const k of ['nodes', 'meshes', 'accessors', 'bufferViews', 'buffers']) if (!json[k].length) delete json[k]; // glTF arrays may not be empty
  if (!json.nodes) delete json.scenes, delete json.scene;
  const js = new TextEncoder().encode(JSON.stringify(json)), jsPad = (4 - (js.length % 4)) % 4;
  const total = 12 + 8 + js.length + jsPad + (byteLength ? 8 + byteLength : 0);
  const hdr = new Uint8Array(20), dv = view(hdr);
  dv.setUint32(0, 0x46546c67, true), dv.setUint32(4, 2, true), dv.setUint32(8, total, true), dv.setUint32(12, js.length + jsPad, true), dv.setUint32(16, JSON_CHUNK, true);
  const parts: Uint8Array[] = [hdr, js, new Uint8Array(jsPad).fill(0x20)];
  if (byteLength) {
    const bh = new Uint8Array(8);
    view(bh).setUint32(0, byteLength, true), view(bh).setUint32(4, BIN_CHUNK, true);
    parts.push(bh, ...chunks);
  }
  return concat(parts);
}
