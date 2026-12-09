// UI extensions of the curves pack: the Scene View draws spline prims smoothly (their hulls stay the normal wire).
import * as THREE from 'three';
import { Geometry } from '../../core/geometry.ts';
import { viewportHooks } from '../viewport_hooks.ts';
import { type Carried, checkSpline, cvs, evalPrim, hasSplines, isSurf, readSpline, snake } from '../../geo2/spline.ts';

const CURVE_COLOR = 0x9cc3ff, HULL_COLOR = 0xe6e6e6, GREY = 0.72;

viewportHooks.geometry.push((geo, ctx) => {
  if (!hasSplines(geo)) return [];
  const t = new Geometry(), attrs: Carried = geo.points.Cd?.size === 3 && geo.points.Cd.type !== 'string' ? [['Cd', 3]] : [];
  const lines: number[] = [], hull: number[] = [], quads: number[][] = [], P = (g: Geometry, i: number) => [g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2]];
  geo.prims.forEach((pr, pi) => {
    const s = readSpline(geo, pi);
    if (!s || checkSpline(s, pr.pts.length)) return;
    for (const q of evalPrim(t, s, cvs(geo, pr.pts, attrs), isSurf(s) ? 8 : 16, attrs)) {
      if (isSurf(s)) { quads.push(q.pts); continue; }
      for (let k = 0; k < (q.closed ? q.pts.length : q.pts.length - 1); k++) lines.push(...P(t, q.pts[k]), ...P(t, q.pts[(k + 1) % q.pts.length]));
    }
    // hull columns the snake-ordered polyline doesn't already draw
    if (isSurf(s))
      for (let j = 0; j < s.vcount - 1; j++)
        for (let i = 0; i < s.ucount; i++) if (i !== (j % 2 ? 0 : s.ucount - 1)) hull.push(...P(geo, pr.pts[snake(i, j, s.ucount)]), ...P(geo, pr.pts[snake(i, j + 1, s.ucount)]));
  });
  const out: THREE.Object3D[] = [], opacity = ctx.ghost ? 0.3 : 1;
  const seg = (pos: number[], color: number) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
  };
  if (lines.length) out.push(seg(lines, CURVE_COLOR));
  if (hull.length) out.push(seg(hull, HULL_COLOR));
  if (quads.length) {
    const N = (t.prims = quads.map((pts) => ({ pts, closed: true })), t.computePointNormals()), Cd = t.points.Cd?.data;
    const idx: number[] = [];
    for (const q of quads) idx.push(q[0], q[1], q[2], q[0], q[2], q[3]);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(t.P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(Cd ?? new Array(t.P.length).fill(GREY), 3));
    g.setIndex(idx);
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.6, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 });
    out.push(new THREE.Mesh(g, m));
  }
  return out;
});
