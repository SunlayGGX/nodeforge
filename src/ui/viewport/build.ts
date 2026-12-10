// Geometry → three.js conversion for the Scene View: typed, indexed buffers, GPU instancing of packed prims, a cache of
// built buffers between rebuilds (keyed by geometry uid), and the object-space data used for picking.
import * as THREE from 'three';
import type { Attrib, Geometry } from '../../core/geometry.ts';
import { colorOverride, findAttrib, type ColorVis } from './vis.ts';

export type Shading = 'smoothwire' | 'smooth' | 'wire' | 'flat' | 'flatwire' | 'hidden' | 'matcap';
export type DisplayOpts = {
  shading: Shading; points: boolean; normals: boolean; pointSize: number; wireOpacity: number; ghostOpacity: number; backface: boolean;
  /** See-through surfaces with the wire drawn on top. */
  xray?: boolean;
  shadows?: boolean;
  colorVis?: ColorVis | null;
  /** Vector visualizer: lines along a vec3 attribute, scaled. */
  vecAttr?: string;
  vecScale?: number;
};

/** The instances of one payload in a drawn geometry: instance i is packed prim prims[i], with transform mats[i*16..]. */
export type InstPick = { mesh: THREE.InstancedMesh | null; geo: THREE.BufferGeometry | null; prims: Int32Array; mats: Float32Array; box: THREE.Box3 };

/** Object-space data kept per drawn geometry for picking, highlights and number labels. */
export type PickData = {
  P: Float32Array;
  /** Unit prim normals (zero for open prims) and prim centroids. */
  fn: Float32Array;
  cen: Float32Array;
  /** 1 = prim drawn as a face. */
  closed: Uint8Array;
  /** Closed prims of each point (CSR: inc[incStart[i] .. incStart[i+1]]). */
  incStart: Int32Array;
  inc: Int32Array;
  /** Unique edges as point pairs (all prims). */
  edges: Uint32Array;
  /** Triangle → prim of `mesh`. */
  triPrim: Int32Array;
  mesh: THREE.Mesh | null;
  /** Packed prims drawn as GPU instances, one entry per payload. */
  inst: InstPick[];
  /** Wireframes (plain and instanced), for selection highlights. */
  wires: THREE.LineSegments[];
};

export const EDGE_KEY = 67108864; // 2^26: edge key = a * EDGE_KEY + b (a < b), exact in a double
const GREY = [0.72, 0.72, 0.72], WHITE = [1, 1, 1];
const POINT_COLOR = new THREE.Color(0.55, 0.8, 1);
const HIDDEN_FACE = 0x34373b;
const CUSP = Math.cos((60 * Math.PI) / 180);
// shortcut: instanced wireframes are skipped above this many line segments (GPU line cost); add a wire LOD if needed
const WIRE_BUDGET = 3e6;
const vec3Data = (a?: Attrib) => (a?.size === 3 && a.type !== 'string' ? a.data : null);
const hasCd = (g: Geometry) => !!(vec3Data(g.points.Cd) || vec3Data(g.primAttribs.Cd) || vec3Data(g.vertexAttribs.Cd));

// nested packs fall back to unpacking: the payload is unpacked once (cached) and its pieces are instanced
const unpacked = new WeakMap<Geometry, Geometry>();
const flatPayload = (g: Geometry) => {
  if (!g.hasPacked()) return g;
  let u = unpacked.get(g);
  if (!u) unpacked.set(g, (u = g.unpack()));
  return u;
};

type Colors = { pt: ArrayLike<number> | null; pr: ArrayLike<number> | null; vt: ArrayLike<number> | null; def: number[]; line: number };

/** Built buffers of one geometry; shared by every rebuild while the geometry (uid) and the buffer options stay the same. */
type Core = {
  P: Float32Array; fn: Float32Array; cen: Float32Array; closed: Uint8Array; incStart: Int32Array; inc: Int32Array;
  edges: Uint32Array; nWire: number; triPrim: Int32Array; loose: Uint32Array; box: THREE.Box3;
  posAttr: THREE.BufferAttribute; ptCol: THREE.BufferAttribute | null;
  mesh: THREE.BufferGeometry | null; wire: THREE.BufferGeometry | null; lines: THREE.BufferGeometry | null;
  /** Open polylines as segment end points (and colours), kept for instancing. */
  linePos: Float32Array; lineCol: Float32Array;
  groups: Group[];
  /** Lazily built extras (points, normals, vectors), freed with the core. */
  extra: Map<string, THREE.BufferGeometry>;
};
type Group = { pay: Core; payKey: string; prims: Int32Array; mats: Float32Array; cols: Float32Array | null; box: THREE.Box3; sphere: THREE.Sphere };

function disposeCore(c: Core): void {
  for (const g of [c.mesh, c.wire, c.lines, ...c.extra.values()]) g?.dispose();
}

/** Built buffers kept between rebuilds. Call sweep() after each rebuild to free what was not drawn. */
export class BuildCache {
  private entries = new Map<string, { core: Core; used: boolean }>();
  core(key: string, make: () => Core): Core {
    let e = this.entries.get(key);
    if (!e) this.entries.set(key, (e = { core: make(), used: true }));
    this.touch(e);
    return e.core;
  }
  // a reused geometry keeps its payloads alive too
  private touch(e: { core: Core; used: boolean }): void {
    e.used = true;
    for (const g of e.core.groups) {
      const p = this.entries.get(g.payKey);
      if (p && !p.used) this.touch(p);
    }
  }
  sweep(): void {
    for (const [k, e] of this.entries) {
      if (e.used) e.used = false;
      else this.entries.delete(k), disposeCore(e.core);
    }
  }
  clear(): void {
    for (const e of this.entries.values()) disposeCore(e.core);
    this.entries.clear();
  }
  get size(): number {
    return this.entries.size;
  }
}

function colorsOf(geo: Geometry, vis: ColorVis | null, white: boolean): Colors {
  if (white) return { pt: null, pr: null, vt: null, def: WHITE, line: 1 };
  const ov = vis ? colorOverride(geo, vis) : null;
  if (ov) return { pt: ov.cls === 'point' ? ov.rgb : null, pr: ov.cls === 'prim' ? ov.rgb : null, vt: ov.cls === 'vertex' ? ov.rgb : null, def: GREY, line: 0.9 };
  return { pt: vec3Data(geo.points.Cd), pr: vec3Data(geo.primAttribs.Cd), vt: vec3Data(geo.vertexAttribs.Cd), def: GREY, line: 0.9 };
}

/** Unique undirected edges, closed prims first (they form the wire). Per-point buckets instead of a sort: O(edges). */
export function uniqueEdges(prims: Geometry['prims'], np: number, closed: Uint8Array): { edges: Uint32Array; nWire: number } {
  const out: Uint32Array[] = [];
  for (const wantClosed of [1, 0]) {
    const start = new Int32Array(np + 1);
    for (let pi = 0; pi < prims.length; pi++) {
      if (closed[pi] !== wantClosed || prims[pi].packed) continue;
      const pts = prims[pi].pts, n = pts.length;
      for (let k = 0; k < (wantClosed ? n : n - 1); k++) start[Math.min(pts[k], pts[(k + 1) % n]) + 1]++;
    }
    for (let i = 0; i < np; i++) start[i + 1] += start[i];
    const fill = start.slice(0, np), other = new Int32Array(start[np]);
    let total = 0;
    for (let pi = 0; pi < prims.length; pi++) {
      if (closed[pi] !== wantClosed || prims[pi].packed) continue;
      const pts = prims[pi].pts, n = pts.length;
      next: for (let k = 0; k < (wantClosed ? n : n - 1); k++) {
        const a = pts[k], b = pts[(k + 1) % n], lo = a < b ? a : b, hi = a < b ? b : a;
        if (lo === hi) continue;
        for (let j = start[lo]; j < fill[lo]; j++) if (other[j] === hi) continue next;
        other[fill[lo]++] = hi;
        total++;
      }
    }
    const e = new Uint32Array(total * 2);
    let o = 0;
    for (let a = 0; a < np; a++) for (let j = start[a]; j < fill[a]; j++) (e[o++] = a), (e[o++] = other[j]);
    out.push(e);
  }
  const edges = new Uint32Array(out[0].length + out[1].length);
  edges.set(out[0]), edges.set(out[1], out[0].length);
  return { edges, nWire: out[0].length };
}

function buildCore(geo: Geometry, flat: boolean, vis: ColorVis | null, white: boolean, cache: BuildCache | null): Core {
  const np = geo.numPoints, prims = geo.prims, nprim = prims.length;
  const P = new Float32Array(geo.P);
  const cd = colorsOf(geo, vis, white), ptN = vec3Data(geo.points.N), vtN = vec3Data(geo.vertexAttribs.N), vo = geo.vertexOffsets();
  // uv (first 2 components) for textured previews: vertex uv wins over point uv, as in Houdini
  const vuv = geo.vertexAttribs.uv, vtUV = !!vuv && vuv.type !== 'string' && vuv.size >= 2;
  const uvA = vtUV ? vuv : geo.points.uv, uvs = uvA && uvA.type !== 'string' && uvA.size >= 2 ? uvA.size : 0;
  const fn = new Float32Array(nprim * 3), cen = new Float32Array(nprim * 3), closed = new Uint8Array(nprim), used = new Uint8Array(np);
  const incStart = new Int32Array(np + 1);
  let nTri = 0, nVert = 0;
  for (let pi = 0; pi < nprim; pi++) {
    const pts = prims[pi].pts, n = pts.length;
    let nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < n; k++) {
      const a = pts[k] * 3, b = pts[(k + 1) % n] * 3;
      nx += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
      ny += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
      nz += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
      cx += P[a], cy += P[a + 1], cz += P[a + 2];
      used[pts[k]] = 1;
    }
    if (n) cen[pi * 3] = cx / n, cen[pi * 3 + 1] = cy / n, cen[pi * 3 + 2] = cz / n;
    if (!prims[pi].closed || n < 3 || prims[pi].packed) continue;
    const len = Math.hypot(nx, ny, nz) || 1;
    fn[pi * 3] = nx / len, fn[pi * 3 + 1] = ny / len, fn[pi * 3 + 2] = nz / len;
    closed[pi] = 1;
    nTri += n - 2, nVert += n;
    for (const p of pts) incStart[p + 1]++;
  }
  for (let i = 0; i < np; i++) incStart[i + 1] += incStart[i];
  const inc = new Int32Array(incStart[np]), fill = incStart.slice(0, np);
  for (let pi = 0; pi < nprim; pi++) if (closed[pi]) for (const p of prims[pi].pts) inc[fill[p]++] = pi;

  // a point shares one vertex across its faces when all of them are within the cusp angle (keeps buffers indexed and small)
  const shareable = !flat && !cd.pr && !vtN && !cd.vt && !vtUV;
  const vid = new Int32Array(np).fill(-1); // -1 = shareable, not yet emitted; -2 = split per face
  if (shareable && !ptN)
    for (let i = 0; i < np; i++) {
      const e = incStart[i + 1];
      outer: for (let a = incStart[i]; a < e; a++) {
        const p = inc[a] * 3;
        for (let b = a + 1; b < e; b++) {
          const q = inc[b] * 3;
          if (fn[p] * fn[q] + fn[p + 1] * fn[q + 1] + fn[p + 2] * fn[q + 2] <= CUSP) { vid[i] = -2; break outer; }
        }
      }
    }
  // exact vertex count (shared points emit one vertex) so big meshes don't allocate and zero 4x what they use
  if (shareable) {
    nVert = 0;
    for (let i = 0; i < np; i++) {
      const k = incStart[i + 1] - incStart[i];
      if (k) nVert += vid[i] === -2 ? k : 1;
    }
  }
  const pos = new Float32Array(nVert * 3), nor = new Float32Array(nVert * 3), col = new Float32Array(nVert * 3), uv = new Float32Array(uvs ? nVert * 2 : 0);
  const index = new Uint32Array(nTri * 3), triPrim = new Int32Array(nTri);
  const c = cd.vt ?? cd.pr ?? cd.pt;
  let nv = 0, nt = 0;
  const vids: number[] = [];
  for (let pi = 0; pi < nprim; pi++) {
    if (!closed[pi]) continue;
    const pts = prims[pi].pts, f3 = pi * 3;
    vids.length = 0;
    for (let vk = 0; vk < pts.length; vk++) {
      const pt = pts[vk], vx = vo[pi] + vk;
      if (shareable && vid[pt] >= 0) { vids.push(vid[pt]); continue; }
      let nx = 0, ny = 0, nz = 0;
      if (flat) nx = fn[f3], ny = fn[f3 + 1], nz = fn[f3 + 2];
      else if (vtN) nx = vtN[vx * 3], ny = vtN[vx * 3 + 1], nz = vtN[vx * 3 + 2];
      else if (ptN) nx = ptN[pt * 3], ny = ptN[pt * 3 + 1], nz = ptN[pt * 3 + 2];
      else {
        for (let k = incStart[pt]; k < incStart[pt + 1]; k++) {
          const q = inc[k] * 3;
          if (fn[q] * fn[f3] + fn[q + 1] * fn[f3 + 1] + fn[q + 2] * fn[f3 + 2] > CUSP) nx += fn[q], ny += fn[q + 1], nz += fn[q + 2];
        }
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l, ny /= l, nz /= l;
      }
      const ci = cd.vt ? vx * 3 : cd.pr ? f3 : pt * 3, o = nv * 3;
      pos[o] = P[pt * 3], pos[o + 1] = P[pt * 3 + 1], pos[o + 2] = P[pt * 3 + 2];
      nor[o] = nx, nor[o + 1] = ny, nor[o + 2] = nz;
      if (c) col[o] = c[ci], col[o + 1] = c[ci + 1], col[o + 2] = c[ci + 2];
      else col[o] = cd.def[0], col[o + 1] = cd.def[1], col[o + 2] = cd.def[2];
      const ui = (vtUV ? vx : pt) * uvs;
      if (uvs) uv[nv * 2] = uvA!.data[ui], uv[nv * 2 + 1] = uvA!.data[ui + 1];
      if (shareable && vid[pt] === -1) vid[pt] = nv;
      vids.push(nv++);
    }
    // shortcut: fan triangulation assumes convex polygons; concave n-gons can render wrong
    for (let k = 1; k + 1 < vids.length; k++) {
      index[nt * 3] = vids[0], index[nt * 3 + 1] = vids[k], index[nt * 3 + 2] = vids[k + 1];
      triPrim[nt++] = pi;
    }
  }

  const { edges, nWire } = uniqueEdges(prims, np, closed);
  // open polylines as segments with point (else prim) colours
  const segPos: number[] = [], segCol: number[] = [], lc = cd.pt ?? cd.pr;
  for (let pi = 0; pi < nprim; pi++) {
    const pts = prims[pi].pts;
    if (closed[pi] || prims[pi].packed) continue;
    for (let k = 0; k + 1 < pts.length; k++)
      for (const i of [pts[k], pts[k + 1]]) {
        const ci = cd.pt ? i * 3 : pi * 3;
        segPos.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
        segCol.push(lc ? lc[ci] : cd.line, lc ? lc[ci + 1] : cd.line, lc ? lc[ci + 2] : cd.line);
      }
  }
  const linePos = Float32Array.from(segPos), lineCol = Float32Array.from(segCol);

  const posAttr = new THREE.BufferAttribute(P, 3);
  let mesh: THREE.BufferGeometry | null = null, wire: THREE.BufferGeometry | null = null, lines: THREE.BufferGeometry | null = null;
  if (nt) {
    mesh = new THREE.BufferGeometry();
    mesh.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, nv * 3), 3));
    mesh.setAttribute('normal', new THREE.BufferAttribute(nor.subarray(0, nv * 3), 3));
    mesh.setAttribute('color', new THREE.BufferAttribute(col.subarray(0, nv * 3), 3));
    if (uvs) mesh.setAttribute('uv', new THREE.BufferAttribute(uv.subarray(0, nv * 2), 2));
    mesh.setIndex(new THREE.BufferAttribute(index, 1));
  }
  if (nWire) {
    wire = new THREE.BufferGeometry();
    wire.setAttribute('position', posAttr);
    wire.setIndex(new THREE.BufferAttribute(edges.subarray(0, nWire), 1));
  }
  if (linePos.length) {
    lines = new THREE.BufferGeometry();
    lines.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
    lines.setAttribute('color', new THREE.BufferAttribute(lineCol, 3));
  }
  const loose: number[] = [];
  for (let i = 0; i < np; i++) if (!used[i]) loose.push(i);
  const core: Core = {
    P, fn, cen, closed, incStart, inc, edges, nWire, triPrim, loose: Uint32Array.from(loose), box: new THREE.Box3().setFromArray(P),
    posAttr, ptCol: cd.pt ? new THREE.BufferAttribute(Float32Array.from(cd.pt), 3) : null, mesh, wire, lines, linePos, lineCol, groups: [], extra: new Map(),
  };
  if (geo.hasPacked()) core.groups = packedGroups(geo, flat, cd, !!vis && !!findAttrib(geo, vis.attr), cache);
  return core;
}

/**
 * Packed prims grouped by payload, with instance transforms and (when the payload has no colour of its own) colours.
 * shortcut: loose points inside payloads are not drawn per instance; add an instanced Points pass if packed point clouds matter.
 */
function packedGroups(geo: Geometry, flat: boolean, cd: Colors, visOn: boolean, cache: BuildCache | null): Group[] {
  const by = new Map<Geometry, number[]>(), prims = geo.prims, vo = geo.vertexOffsets();
  for (let pi = 0; pi < prims.length; pi++) {
    const pk = prims[pi].packed;
    if (!pk) continue;
    const l = by.get(pk.geo);
    if (l) l.push(pi);
    else by.set(pk.geo, [pi]);
  }
  const out: Group[] = [], m = new THREE.Matrix4(), b = new THREE.Box3(), src = cd.vt ?? cd.pr ?? cd.pt;
  for (const [payload, list] of by) {
    const fp = flatPayload(payload);
    // payload colours win (as when unpacking) unless a colour visualizer is on; otherwise the payload is built white and tinted
    const own = hasCd(fp) && !visOn, payKey = `p${fp.uid}|${flat ? 'f' : 's'}|${own ? 'c' : 'w'}`;
    const make = () => buildCore(fp, flat, null, !own, cache);
    const pay = cache ? cache.core(payKey, make) : make();
    const n = list.length, mats = new Float32Array(n * 16), cols = own ? null : new Float32Array(n * 3), box = new THREE.Box3();
    for (let i = 0; i < n; i++) {
      const pi = list[i];
      geo.packedTransform(pi, m).toArray(mats, i * 16);
      if (!pay.box.isEmpty()) box.union(b.copy(pay.box).applyMatrix4(m));
      if (!cols) continue;
      const ci = cd.vt ? vo[pi] * 3 : cd.pr ? pi * 3 : prims[pi].pts[0] * 3;
      for (let k = 0; k < 3; k++) cols[i * 3 + k] = src ? src[ci + k] : GREY[k];
    }
    out.push({ pay, payKey, prims: Int32Array.from(list), mats, cols, box, sphere: box.getBoundingSphere(new THREE.Sphere()) });
  }
  return out;
}

function shadedMaterial(backface: boolean): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.7 });
  if (backface) {
    m.onBeforeCompile = (s) => {
      s.fragmentShader = s.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\nif (!gl_FrontFacing) diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.15, 0.3, 0.95), 0.55);');
    };
    m.customProgramCacheKey = () => 'nf-backface';
  }
  return m;
}

let matcap: THREE.DataTexture | null = null;
/** Clay-like lit sphere for the Matcap shading mode (generated, no image file). */
export function matcapTexture(): THREE.DataTexture {
  if (matcap) return matcap;
  const n = 128, d = new Uint8Array(n * n * 4), L = new THREE.Vector3(-0.45, 0.6, 0.66).normalize();
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const u = ((x + 0.5) / n) * 2 - 1, v = ((y + 0.5) / n) * 2 - 1, z = Math.sqrt(1 - Math.min(1, u * u + v * v));
      const diff = Math.max(0, u * L.x + v * L.y + z * L.z), spec = Math.pow(Math.max(0, 2 * diff * z - L.z), 24);
      const s = 0.16 + 0.72 * diff + Math.pow(1 - z, 3) * 0.25, o = (y * n + x) * 4;
      d[o] = Math.min(255, 255 * (s * 0.93 + spec * 0.45));
      d[o + 1] = Math.min(255, 255 * (s * 0.86 + spec * 0.45));
      d[o + 2] = Math.min(255, 255 * (s * 0.78 + spec * 0.45));
      d[o + 3] = 255;
    }
  matcap = new THREE.DataTexture(d, n, n);
  matcap.colorSpace = THREE.SRGBColorSpace;
  matcap.needsUpdate = true;
  return matcap;
}

/**
 * Line material; `inst` 1 = per-instance transform (attribute instMat), 2 = also per-instance colour (instCol).
 * Lines can't use THREE.InstancedMesh, so instanced wires apply the instance matrix in the vertex shader.
 */
export function lineMaterial(color: number, opacity: number, inst: 0 | 1 | 2 = 0, vertexColors = false, xray = false): THREE.LineBasicMaterial {
  const m = new THREE.LineBasicMaterial({ color, vertexColors: vertexColors || inst === 2, transparent: opacity < 1 || xray, opacity, depthTest: !xray });
  if (inst) {
    m.onBeforeCompile = (s) => {
      s.vertexShader = 'attribute mat4 instMat;\n' + (inst === 2 ? 'attribute vec3 instCol;\n' : '') + s.vertexShader
        .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (instMat * vec4(transformed, 1.0)).xyz;')
        .replace('#include <color_vertex>', '#include <color_vertex>\n' + (inst === 2 ? 'vColor.rgb *= instCol;' : ''));
    };
    m.customProgramCacheKey = () => 'nf-inst' + inst;
  }
  return m;
}

/** Instanced line segments of a payload (per-rebuild geometry with its own attributes, so disposing it is safe). */
function instLines(pos: Float32Array, index: Uint32Array | null, col: Float32Array | null, g: Group, mat: THREE.Material): THREE.LineSegments {
  const bg = new THREE.InstancedBufferGeometry();
  bg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (index) bg.setIndex(new THREE.BufferAttribute(index, 1));
  if (col) bg.setAttribute('color', new THREE.BufferAttribute(col, 3));
  bg.setAttribute('instMat', new THREE.InstancedBufferAttribute(g.mats, 16));
  if (col && g.cols) bg.setAttribute('instCol', new THREE.InstancedBufferAttribute(g.cols, 3));
  bg.instanceCount = g.prims.length;
  bg.boundingBox = g.box.clone();
  bg.boundingSphere = g.sphere.clone();
  return new THREE.LineSegments(bg, mat);
}

/** Lines from each point (or prim centroid) along a vec3 attribute (vector visualizer, normals display). */
function vectorLines(from: Float32Array, d: ArrayLike<number>, scale: number): THREE.BufferGeometry {
  const n = Math.min(from.length / 3, d.length / 3), out = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) (out[i * 6 + k] = from[i * 3 + k]), (out[i * 6 + 3 + k] = from[i * 3 + k] + d[i * 3 + k] * scale);
  return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(out, 3));
}

const shared = <T extends THREE.Object3D>(o: T): T => ((o.userData.shared = true), o);

/**
 * Display objects for one geometry. With a cache, buffers are reused while the geometry (uid) and the buffer-relevant
 * options (flat normals, colour visualizer) stay the same; only the cheap objects and materials are recreated.
 */
export function buildObjects(geo: Geometry, o: DisplayOpts, ghost: boolean, material: THREE.Material | null, cache?: BuildCache): { objs: THREE.Object3D[]; pick: PickData } {
  const flat = o.shading === 'flat' || o.shading === 'flatwire', vis = o.colorVis ?? null;
  const make = () => buildCore(geo, flat, vis, false, cache ?? null);
  const c = cache ? cache.core(`${geo.uid}|${flat ? 'f' : 's'}|${vis ? JSON.stringify(vis) : ''}`, make) : make();
  const shaded = o.shading !== 'wire', light = o.shading === 'wire' || o.shading === 'hidden';
  const wireOn = !!o.xray || light || o.shading === 'smoothwire' || o.shading === 'flatwire';
  const shadows = !!o.shadows && !ghost;
  const surface = (): THREE.Material => {
    const m = o.shading === 'hidden' ? new THREE.MeshBasicMaterial({ color: HIDDEN_FACE, side: THREE.DoubleSide })
      : material ?? (o.shading === 'matcap' ? new THREE.MeshMatcapMaterial({ matcap: matcapTexture(), vertexColors: true, side: THREE.DoubleSide }) : shadedMaterial(o.backface && !ghost));
    Object.assign(m, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    if (ghost || o.xray) Object.assign(m, { transparent: true, opacity: ghost ? o.ghostOpacity : 0.3, depthWrite: false });
    return m;
  };
  const wireColor = o.xray ? 0xa8c8ff : light ? 0xcfcfcf : 0x101010, wireOpacity = ghost ? 0.15 : o.xray ? 0.35 : light ? 0.9 : o.wireOpacity;
  const objs: THREE.Object3D[] = [], wires: THREE.LineSegments[] = [], inst: InstPick[] = [];
  let mesh: THREE.Mesh | null = null;
  if (c.mesh) {
    mesh = shared(new THREE.Mesh(c.mesh, surface()));
    mesh.visible = shaded; // kept in wire mode for prim picking
    mesh.castShadow = mesh.receiveShadow = shadows;
    objs.push(mesh);
  }
  if (c.wire) {
    const w = shared(new THREE.LineSegments(c.wire, lineMaterial(wireColor, wireOpacity, 0, false, !!o.xray)));
    w.visible = wireOn;
    objs.push(w);
    wires.push(w);
  }
  if (c.lines) objs.push(shared(new THREE.LineSegments(c.lines, lineMaterial(0xffffff, ghost ? 0.3 : 1, 0, true))));
  for (const g of c.groups) {
    const p = g.pay, n = g.prims.length;
    let im: THREE.InstancedMesh | null = null;
    if (p.mesh) {
      im = shared(new THREE.InstancedMesh(p.mesh, surface(), n));
      im.instanceMatrix = new THREE.InstancedBufferAttribute(g.mats, 16);
      if (g.cols) im.instanceColor = new THREE.InstancedBufferAttribute(g.cols, 3);
      im.boundingBox = g.box.clone();
      im.boundingSphere = g.sphere.clone();
      im.visible = shaded;
      im.castShadow = im.receiveShadow = shadows;
      objs.push(im);
    }
    inst.push({ mesh: im, geo: p.mesh, prims: g.prims, mats: g.mats, box: p.box });
    if (p.nWire && (n * p.nWire) / 2 <= WIRE_BUDGET) {
      const w = instLines(p.P, p.edges.subarray(0, p.nWire), null, g, lineMaterial(wireColor, wireOpacity, 1, false, !!o.xray));
      w.visible = wireOn;
      objs.push(w);
      wires.push(w);
    }
    if (p.linePos.length) objs.push(instLines(p.linePos, null, p.lineCol, g, lineMaterial(0xffffff, ghost ? 0.3 : 1, g.cols ? 2 : 1, true)));
  }
  const extra = (key: string, f: () => THREE.BufferGeometry | null): THREE.BufferGeometry | null => {
    if (!c.extra.has(key)) {
      const g = f();
      if (!g) return null;
      c.extra.set(key, g);
    }
    return c.extra.get(key)!;
  };
  const np = c.P.length / 3;
  if (o.normals && !ghost && np) {
    const g = extra('normals', () => {
      const b = c.box, len = Math.max(0.02, b.isEmpty() ? 0 : b.max.distanceTo(b.min) * 0.03);
      return vectorLines(c.P, vec3Data(geo.points.N) ?? geo.computePointNormals(), len);
    });
    if (g) objs.push(shared(new THREE.LineSegments(g, lineMaterial(0x66ccff, 1))));
  }
  if (o.vecAttr && !ghost) {
    const name = o.vecAttr, scale = o.vecScale ?? 1;
    const g = extra(`vec:${name}:${scale}`, () => {
      const f = findAttrib(geo, name, (a) => a.size === 3 && a.type !== 'string');
      return f && f.cls !== 'vertex' ? vectorLines(f.cls === 'prim' ? c.cen : c.P, f.a.data, scale) : null;
    });
    if (g) objs.push(shared(new THREE.LineSegments(g, lineMaterial(name === 'N' ? 0x66ccff : name === 'v' ? 0xffa040 : 0xe070ff, 1))));
  }
  if (!ghost && np && (o.points || c.loose.length)) {
    const g = extra(o.points ? 'points' : 'loose', () => {
      const g = new THREE.BufferGeometry().setAttribute('position', c.posAttr);
      if (!o.points) g.setIndex(new THREE.BufferAttribute(c.loose, 1));
      if (c.ptCol) g.setAttribute('color', c.ptCol);
      return g;
    })!;
    objs.push(shared(new THREE.Points(g, new THREE.PointsMaterial({ size: o.points ? o.pointSize : o.pointSize - 1, sizeAttenuation: false, vertexColors: !!c.ptCol, color: c.ptCol ? 0xffffff : POINT_COLOR }))));
  }
  return { objs, pick: { P: c.P, fn: c.fn, cen: c.cen, closed: c.closed, incStart: c.incStart, inc: c.inc, edges: c.edges, triPrim: c.triPrim, mesh, inst, wires } };
}

/** Disposes geometries and materials below `root` (objects flagged userData.shared keep their geometry) and empties it. */
export function disposeTree(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (o === root) return;
    const m = o as THREE.Mesh;
    if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose(); // frees the per-rebuild instance buffers
    if (!o.userData.shared) m.geometry?.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
    else mat?.dispose();
  });
  root.clear();
}
