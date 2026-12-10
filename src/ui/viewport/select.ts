// Screen-space component picking, group patterns and selection highlights for the Scene View.
import * as THREE from 'three';
import { EDGE_KEY, type PickData } from './build.ts';

export type CompMode = 'points' | 'edges' | 'prims';
/** A pick in view pixels: a click point or a box. */
export type PickRegion = { x0: number; y0: number; x1: number; y1: number; click: boolean };

/** Compact Houdini number pattern: [0,1,2,3,7,9,10] → "0-3 7 9-10". */
export function compactPattern(ids: Iterable<number>): string {
  const s = [...new Set(ids)].sort((a, b) => a - b), out: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(j > i ? `${s[i]}-${s[j]}` : `${s[i]}`);
    i = j + 1;
  }
  return out.join(' ');
}

/** Projects object-space xyz triples to view pixels (x, y; NaN when behind the camera). */
export function project(xyz: Float32Array, world: THREE.Matrix4, cam: THREE.Camera, w: number, h: number): Float32Array {
  const e = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(world).elements;
  const n = xyz.length / 3, out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
    const cw = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (cw <= 1e-6) { out[i * 2] = out[i * 2 + 1] = NaN; continue; }
    out[i * 2] = ((e[0] * x + e[4] * y + e[8] * z + e[12]) / cw + 1) * 0.5 * w;
    out[i * 2 + 1] = (1 - (e[1] * x + e[5] * y + e[9] * z + e[13]) / cw) * 0.5 * h;
  }
  return out;
}

/**
 * Prims facing the camera (open prims count as facing). Points are visible when any of their prims faces the camera.
 * shortcut: back-face test only (no occlusion), so hidden parts of concave shapes can be picked; use a depth/ID pass if that matters.
 */
export function facing(pd: PickData, world: THREE.Matrix4, cam: THREE.Camera): Uint8Array {
  const inv = world.clone().invert();
  const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld).applyMatrix4(inv);
  const dir = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld).transformDirection(inv);
  const ortho = (cam as THREE.OrthographicCamera).isOrthographicCamera;
  const { fn, cen, closed } = pd, out = new Uint8Array(closed.length);
  for (let i = 0; i < out.length; i++) {
    if (!closed[i]) { out[i] = 1; continue; }
    const vx = ortho ? dir.x : cen[i * 3] - eye.x, vy = ortho ? dir.y : cen[i * 3 + 1] - eye.y, vz = ortho ? dir.z : cen[i * 3 + 2] - eye.z;
    out[i] = fn[i * 3] * vx + fn[i * 3 + 1] * vy + fn[i * 3 + 2] * vz < 0 ? 1 : 0;
  }
  return out;
}

export function pointVisible(pd: PickData, face: Uint8Array, i: number): boolean {
  const a = pd.incStart[i], b = pd.incStart[i + 1];
  if (a === b) return true;
  for (let k = a; k < b; k++) if (face[pd.inc[k]]) return true;
  return false;
}

const inside = (r: PickRegion, x: number, y: number) => x >= Math.min(r.x0, r.x1) && x <= Math.max(r.x0, r.x1) && y >= Math.min(r.y0, r.y1) && y <= Math.max(r.y0, r.y1);

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** Components of one drawn geometry under a click or inside a box (view pixels). Edges come back as edge keys. */
export function pickComponents(pd: PickData, world: THREE.Matrix4, cam: THREE.Camera, w: number, h: number, mode: CompMode, r: PickRegion): number[] {
  const face = facing(pd, world, cam);
  if (mode === 'prims') {
    if (r.click) {
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2((r.x0 / w) * 2 - 1, 1 - (r.y0 / h) * 2), cam);
      const hit = ray.intersectObjects([pd.mesh, ...pd.inst.map((i) => i.mesh)].filter((m) => !!m), false)[0];
      if (!hit) return [];
      if (hit.object === pd.mesh) return hit.faceIndex != null ? [pd.triPrim[hit.faceIndex]] : [];
      const ip = pd.inst.find((i) => i.mesh === hit.object); // a packed prim drawn as an instance
      return ip && hit.instanceId != null ? [ip.prims[hit.instanceId]] : [];
    }
    const s = project(pd.cen, world, cam, w, h), out: number[] = [];
    for (let i = 0; i < face.length; i++) if (face[i] && inside(r, s[i * 2], s[i * 2 + 1])) out.push(i);
    return out;
  }
  const s = project(pd.P, world, cam, w, h);
  if (mode === 'points') {
    let best = -1, bd = 10;
    const out: number[] = [];
    for (let i = 0; i < s.length / 2; i++) {
      const x = s[i * 2], y = s[i * 2 + 1];
      if (Number.isNaN(x) || !pointVisible(pd, face, i)) continue;
      if (!r.click) { if (inside(r, x, y)) out.push(i); continue; }
      const d = Math.hypot(x - r.x0, y - r.y0);
      if (d < bd) bd = d, best = i;
    }
    return r.click ? (best >= 0 ? [best] : []) : out;
  }
  // edges: shortcut: visible when both end points are visible
  const E = pd.edges, out: number[] = [];
  let best = -1, bd = 7;
  for (let k = 0; k < E.length; k += 2) {
    const a = E[k], b = E[k + 1], ax = s[a * 2], ay = s[a * 2 + 1], bx = s[b * 2], by = s[b * 2 + 1];
    if (Number.isNaN(ax) || Number.isNaN(bx) || !pointVisible(pd, face, a) || !pointVisible(pd, face, b)) continue;
    if (!r.click) { if (inside(r, ax, ay) && inside(r, bx, by)) out.push(a * EDGE_KEY + b); continue; }
    const d = segDist(r.x0, r.y0, ax, ay, bx, by);
    if (d < bd) bd = d, best = a * EDGE_KEY + b;
  }
  return r.click ? (best >= 0 ? [best] : []) : out;
}

/** Points touched by a component selection (edges → their end points, prims → their points). */
export function selectionPoints(prims: { pts: number[] }[], mode: CompMode, ids: Iterable<number>): number[] {
  const out = new Set<number>();
  for (const id of ids) {
    if (mode === 'points') out.add(id);
    else if (mode === 'edges') out.add(Math.floor(id / EDGE_KEY)).add(id % EDGE_KEY);
    else for (const p of prims[id]?.pts ?? []) out.add(p);
  }
  return [...out];
}

const SEL = 0xffd23a;

/** Yellow highlight objects (object space) for a component selection. */
export function buildHighlight(pd: PickData, prims: { pts: number[] }[], mode: CompMode, ids: Set<number>, pointSize: number): THREE.Object3D[] {
  const P = pd.P, xyz = (i: number, out: number[]) => out.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  const geo = (arr: number[]) => new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  // transparent so they draw after the (transparent) wireframe instead of under it
  const lineMat = () => new THREE.LineBasicMaterial({ color: SEL, depthFunc: THREE.LessEqualDepth, transparent: true });
  const out: THREE.Object3D[] = [];
  if (mode === 'points') {
    const p: number[] = [];
    for (const i of ids) xyz(i, p);
    out.push(new THREE.Points(geo(p), new THREE.PointsMaterial({ color: SEL, size: pointSize + 2, sizeAttenuation: false, transparent: true })));
  } else if (mode === 'edges') {
    const p: number[] = [];
    for (const k of ids) xyz(Math.floor(k / EDGE_KEY), p), xyz(k % EDGE_KEY, p);
    out.push(new THREE.LineSegments(geo(p), lineMat()));
  } else {
    const tri: number[] = [], lines: number[] = [];
    for (const pi of ids) {
      const pts = prims[pi]?.pts ?? [];
      if (pd.closed[pi]) for (let k = 1; k + 1 < pts.length; k++) xyz(pts[0], tri), xyz(pts[k], tri), xyz(pts[k + 1], tri);
      const n = pts.length, segs = pd.closed[pi] ? n : n - 1;
      for (let k = 0; k < segs; k++) xyz(pts[k], lines), xyz(pts[(k + 1) % n], lines);
    }
    const fill = () => new THREE.MeshBasicMaterial({ color: 0xffa726, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    if (tri.length) out.push(new THREE.Mesh(geo(tri), fill()));
    out.push(new THREE.LineSegments(geo(lines), lineMat()));
    // selected packed prims: their instances again, tinted
    for (const ip of pd.inst) {
      const sel: number[] = [];
      ip.prims.forEach((pi, i) => ids.has(pi) && sel.push(i));
      if (!ip.geo || !sel.length) continue;
      const im = new THREE.InstancedMesh(ip.geo, fill(), sel.length);
      sel.forEach((i, k) => im.instanceMatrix.array.set(ip.mats.subarray(i * 16, i * 16 + 16), k * 16));
      im.userData.shared = true; // the payload geometry belongs to the build cache
      out.push(im);
    }
  }
  for (const o of out) o.renderOrder = 5;
  return out;
}

/** World bounds of a component selection; selected packed prims count with their whole instance. */
export function selectionBounds(pd: PickData, prims: { pts: number[] }[], mode: CompMode, ids: Set<number>, world: THREE.Matrix4, box: THREE.Box3): THREE.Box3 {
  const v = new THREE.Vector3(), m = new THREE.Matrix4(), b = new THREE.Box3();
  for (const i of selectionPoints(prims, mode, ids)) box.expandByPoint(v.fromArray(pd.P, i * 3).applyMatrix4(world));
  if (mode === 'prims')
    for (const ip of pd.inst) ip.prims.forEach((pi, i) => ids.has(pi) && !ip.box.isEmpty() && box.union(b.copy(ip.box).applyMatrix4(m.fromArray(ip.mats, i * 16).premultiply(world))));
  return box;
}

/** The point of P (object space) whose projection is nearest to view pixel (x, y), within maxPx; -1 when none. */
export function nearestPoint(P: Float32Array, world: THREE.Matrix4, cam: THREE.Camera, w: number, h: number, x: number, y: number, maxPx: number): number {
  const e = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).multiply(world).elements;
  let best = -1, bd = maxPx * maxPx;
  for (let i = 0; i < P.length; i += 3) {
    const px = P[i], py = P[i + 1], pz = P[i + 2], cw = e[3] * px + e[7] * py + e[11] * pz + e[15];
    if (cw <= 1e-6) continue;
    const sx = ((e[0] * px + e[4] * py + e[8] * pz + e[12]) / cw + 1) * 0.5 * w - x, sy = (1 - (e[1] * px + e[5] * py + e[9] * pz + e[13]) / cw) * 0.5 * h - y;
    if (sx * sx + sy * sy < bd) (bd = sx * sx + sy * sy), (best = i / 3);
  }
  return best;
}
