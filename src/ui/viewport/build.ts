// Geometry → three.js conversion for the Scene View (typed, indexed buffers) plus the object-space data used for picking.
import * as THREE from 'three';
import type { Attrib, Geometry } from '../../core/geometry.ts';

// shortcut: packed prims draw by unpacking (cached per geometry); prim picking then counts unpacked prims. Use InstancedMesh when scenes get heavy.
const unpacked = new WeakMap<Geometry, Geometry>();
const forDisplay = (g: Geometry) => {
  if (!g.hasPacked()) return g;
  let u = unpacked.get(g);
  if (!u) unpacked.set(g, (u = g.unpack()));
  return u;
};

export type Shading = 'smoothwire' | 'smooth' | 'wire' | 'flat';
export type DisplayOpts = { shading: Shading; points: boolean; normals: boolean; pointSize: number; wireOpacity: number; ghostOpacity: number; backface: boolean };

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
  /** Wire of closed prims (always built; hidden unless a wire shading is on). */
  wire: THREE.LineSegments | null;
};

export const EDGE_KEY = 67108864; // 2^26: edge key = a * EDGE_KEY + b (a < b), exact in a double
const GREY = [0.72, 0.72, 0.72];
const POINT_COLOR = new THREE.Color(0.55, 0.8, 1);
const CUSP = Math.cos((60 * Math.PI) / 180);
const vec3Data = (a?: Attrib) => (a?.size === 3 && a.type !== 'string' ? a.data : null);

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

export function buildObjects(geoIn: Geometry, o: DisplayOpts, ghost: boolean, material: THREE.Material | null): { objs: THREE.Object3D[]; pick: PickData } {
  const geo = forDisplay(geoIn);
  const np = geo.numPoints, prims = geo.prims, nprim = prims.length;
  const P = new Float32Array(geo.P);
  const ptCd = vec3Data(geo.points.Cd), prCd = vec3Data(geo.primAttribs.Cd), ptN = vec3Data(geo.points.N);
  const vtN = vec3Data(geo.vertexAttribs.N), vtCd = vec3Data(geo.vertexAttribs.Cd), vo = geo.vertexOffsets();
  // uv (first 2 components) for textured previews: vertex uv wins over point uv, as in Houdini
  const vuv = geo.vertexAttribs.uv, vtUV = !!vuv && vuv.type !== 'string' && vuv.size >= 2;
  const uvA = vtUV ? vuv : geo.points.uv, uvs = uvA && uvA.type !== 'string' && uvA.size >= 2 ? uvA.size : 0;
  const flat = o.shading === 'flat';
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
    if (!prims[pi].closed || n < 3) continue;
    const len = Math.hypot(nx, ny, nz) || 1;
    fn[pi * 3] = nx / len, fn[pi * 3 + 1] = ny / len, fn[pi * 3 + 2] = nz / len;
    closed[pi] = 1;
    nTri += n - 2, nVert += n;
    for (const p of pts) incStart[p + 1]++;
  }
  for (let i = 0; i < np; i++) incStart[i + 1] += incStart[i];
  const inc = new Int32Array(incStart[np]), fill = incStart.slice(0, np);
  for (let pi = 0; pi < nprim; pi++) if (closed[pi]) for (const p of prims[pi].pts) inc[fill[p]++] = pi;
  const dot = (a: number, b: number) => fn[a * 3] * fn[b * 3] + fn[a * 3 + 1] * fn[b * 3 + 1] + fn[a * 3 + 2] * fn[b * 3 + 2];

  // a point shares one vertex across its faces when all of them are within the cusp angle (keeps buffers indexed and small)
  const shareable = !flat && !prCd && !vtN && !vtCd && !vtUV;
  const vid = new Int32Array(np).fill(-1); // -1 = shareable, not yet emitted; -2 = split per face
  if (shareable && !ptN)
    for (let i = 0; i < np; i++) {
      outer: for (let a = incStart[i]; a < incStart[i + 1]; a++)
        for (let b = a + 1; b < incStart[i + 1]; b++) if (dot(inc[a], inc[b]) <= CUSP) { vid[i] = -2; break outer; }
    }
  const pos = new Float32Array(nVert * 3), nor = new Float32Array(nVert * 3), col = new Float32Array(nVert * 3), uv = new Float32Array(uvs ? nVert * 2 : 0);
  const index = new Uint32Array(nTri * 3), triPrim = new Int32Array(nTri);
  let nv = 0, nt = 0;
  const vids: number[] = [];
  for (let pi = 0; pi < nprim; pi++) {
    if (!closed[pi]) continue;
    const pts = prims[pi].pts;
    vids.length = 0;
    for (let vk = 0; vk < pts.length; vk++) {
      const pt = pts[vk], vx = vo[pi] + vk;
      if (shareable && vid[pt] >= 0) { vids.push(vid[pt]); continue; }
      let nx = 0, ny = 0, nz = 0;
      if (flat) nx = fn[pi * 3], ny = fn[pi * 3 + 1], nz = fn[pi * 3 + 2];
      else if (vtN) nx = vtN[vx * 3], ny = vtN[vx * 3 + 1], nz = vtN[vx * 3 + 2];
      else if (ptN) nx = ptN[pt * 3], ny = ptN[pt * 3 + 1], nz = ptN[pt * 3 + 2];
      else {
        for (let k = incStart[pt]; k < incStart[pt + 1]; k++) {
          const q = inc[k];
          if (dot(q, pi) > CUSP) nx += fn[q * 3], ny += fn[q * 3 + 1], nz += fn[q * 3 + 2];
        }
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l, ny /= l, nz /= l;
      }
      const c = vtCd ?? prCd ?? ptCd, ci = vtCd ? vx * 3 : prCd ? pi * 3 : pt * 3;
      pos[nv * 3] = P[pt * 3], pos[nv * 3 + 1] = P[pt * 3 + 1], pos[nv * 3 + 2] = P[pt * 3 + 2];
      nor[nv * 3] = nx, nor[nv * 3 + 1] = ny, nor[nv * 3 + 2] = nz;
      col[nv * 3] = c ? c[ci] : GREY[0], col[nv * 3 + 1] = c ? c[ci + 1] : GREY[1], col[nv * 3 + 2] = c ? c[ci + 2] : GREY[2];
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

  // unique edges (sorted keys; a Set of non-Smi keys is ~10x slower): closed-prim edges first (they form the wire), then polyline segments
  const wireKeys = new Float64Array(nVert), openKeys: number[] = [], lines: number[] = [], lineCol: number[] = [];
  let nk = 0;
  for (let pi = 0; pi < nprim; pi++) {
    const pts = prims[pi].pts, n = pts.length;
    for (let k = 0; k < (closed[pi] ? n : n - 1); k++) {
      const a = pts[k], b = pts[(k + 1) % n], key = Math.min(a, b) * EDGE_KEY + Math.max(a, b);
      if (closed[pi]) { wireKeys[nk++] = key; continue; }
      openKeys.push(key);
      for (const i of [a, b]) {
        lines.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
        const c = ptCd ?? prCd, ci = ptCd ? i * 3 : pi * 3;
        lineCol.push(c ? c[ci] : 0.9, c ? c[ci + 1] : 0.9, c ? c[ci + 2] : 0.9);
      }
    }
  }
  const uniq = (keys: Float64Array) => {
    keys.sort();
    let n = 0;
    for (let i = 0; i < keys.length; i++) if (i === 0 || keys[i] !== keys[i - 1]) keys[n++] = keys[i];
    return keys.subarray(0, n);
  };
  const wk = uniq(wireKeys), ok = uniq(Float64Array.from(openKeys)), nWire = wk.length * 2;
  const edges = new Uint32Array(nWire + ok.length * 2);
  let ne = 0;
  for (const keys of [wk, ok]) for (const k of keys) (edges[ne++] = Math.floor(k / EDGE_KEY)), (edges[ne++] = k % EDGE_KEY);

  const objs: THREE.Object3D[] = [];
  const posAttr = new THREE.BufferAttribute(P, 3);
  const shaded = o.shading !== 'wire';
  let mesh: THREE.Mesh | null = null;
  if (nt) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, nv * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor.subarray(0, nv * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(col.subarray(0, nv * 3), 3));
    if (uvs) g.setAttribute('uv', new THREE.BufferAttribute(uv.subarray(0, nv * 2), 2));
    g.setIndex(new THREE.BufferAttribute(index, 1));
    const mat = material ?? shadedMaterial(o.backface && !ghost);
    Object.assign(mat, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    if (ghost) Object.assign(mat, { transparent: true, opacity: o.ghostOpacity, depthWrite: false });
    mesh = new THREE.Mesh(g, mat);
    mesh.visible = shaded; // kept in wire mode for prim picking
    objs.push(mesh);
  }
  let wire: THREE.LineSegments | null = null;
  if (nWire) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', posAttr);
    g.setIndex(new THREE.BufferAttribute(edges.slice(0, nWire), 1));
    const opacity = ghost ? 0.15 : shaded ? o.wireOpacity : 0.9;
    wire = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: shaded ? 0x101010 : 0xcfcfcf, transparent: opacity < 1, opacity }));
    wire.visible = o.shading === 'smoothwire' || o.shading === 'wire';
    objs.push(wire);
  }
  const seg = (p: ArrayLike<number>, c: ArrayLike<number> | null, color: number, opacity: number) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(p), 3));
    if (c) g.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(c), 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: !!c, color: c ? 0xffffff : color, transparent: opacity < 1, opacity }));
  };
  if (lines.length) objs.push(seg(lines, lineCol, 0xffffff, ghost ? 0.3 : 1));
  if (o.normals && !ghost && np) {
    const N = ptN ?? geo.computePointNormals(), nl = new Float32Array(np * 6);
    const b = geo.bbox(), len = Math.max(0.02, b.max.distanceTo(b.min) * 0.03);
    for (let i = 0; i < np; i++) for (let k = 0; k < 3; k++) nl[i * 6 + k] = P[i * 3 + k], nl[i * 6 + 3 + k] = P[i * 3 + k] + N[i * 3 + k] * len;
    objs.push(seg(nl, null, 0x66ccff, 1));
  }
  if (!ghost && np) {
    const loose: number[] = [];
    if (!o.points) for (let i = 0; i < np; i++) if (!used[i]) loose.push(i);
    if (o.points || loose.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', posAttr);
      if (!o.points) g.setIndex(loose);
      if (ptCd) g.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(ptCd), 3));
      objs.push(new THREE.Points(g, new THREE.PointsMaterial({ size: o.points ? o.pointSize : o.pointSize - 1, sizeAttenuation: false, vertexColors: !!ptCd, color: ptCd ? 0xffffff : POINT_COLOR })));
    }
  }
  return { objs, pick: { P, fn, cen, closed, incStart, inc, edges, triPrim, mesh, wire } };
}

/** Disposes geometries and materials below `root` (objects flagged userData.shared keep their geometry) and empties it. */
export function disposeTree(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (o === root) return;
    const m = o as THREE.Mesh;
    if (!o.userData.shared) m.geometry?.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
    else mat?.dispose();
  });
  root.clear();
}
