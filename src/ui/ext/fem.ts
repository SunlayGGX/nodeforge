// UI extensions of the fem pack: the Scene View shades bare tet meshes and draws muscle fibers. Shelf tools are
// registered by the node pack (src/nodes/fem.ts).
import * as THREE from 'three';
import type { Geometry } from '../../core/geometry.ts';
import { boundaryFaces, tetPrims, tetsOf } from '../../fem/tet.ts';
import { viewportHooks } from '../viewport_hooks.ts';

function draw(geo: Geometry, ghost: boolean): THREE.Object3D[] {
  const tp = tetPrims(geo);
  if (!tp.length) return [];
  const out: THREE.Object3D[] = [], T = tetsOf(geo, tp), P = geo.P;
  // tets are open prims (drawn as lines), so a tet mesh without surface polygons gets its boundary shaded
  if (!geo.prims.some((p) => p.closed)) {
    const F = boundaryFaces(T), pos = new Float32Array(F.length * 3);
    F.forEach((i, k) => pos.set([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]], k * 3));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const m = new THREE.MeshStandardMaterial({ color: 0xa8a8a8, roughness: 0.7, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    if (ghost) Object.assign(m, { transparent: true, opacity: 0.3, depthWrite: false });
    out.push(new THREE.Mesh(g, m));
  }
  // muscle fibers: a short line through each tet center, white when relaxed, red when active
  const fib = geo.primAttribs.fiber, act = geo.primAttribs.activation;
  if (fib?.size !== 3 || ghost) return out;
  const seg = new Float32Array(tp.length * 6), col = new Float32Array(tp.length * 6);
  tp.forEach((pi, t) => {
    const c = [0, 0, 0];
    let edge = 0;
    for (let k = 0; k < 4; k++) {
      const a = T[t * 4 + k] * 3, b = T[t * 4 + ((k + 1) % 4)] * 3;
      for (let j = 0; j < 3; j++) c[j] += P[a + j] / 4;
      edge += Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]) / 4;
    }
    const a = Math.min(1, Math.max(0, act ? +act.data[pi] : 0)), h = edge * 0.3;
    for (let j = 0; j < 3; j++) (seg[t * 6 + j] = c[j] - fib.data[pi * 3 + j] * h), (seg[t * 6 + 3 + j] = c[j] + fib.data[pi * 3 + j] * h);
    col.set([1, 1 - 0.85 * a, 1 - 0.85 * a, 1, 1 - 0.85 * a, 1 - 0.85 * a], t * 6);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(seg, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.push(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: 0.9 })));
  return out;
}

viewportHooks.geometry.push((geo, ctx) => draw(geo, ctx.ghost));
