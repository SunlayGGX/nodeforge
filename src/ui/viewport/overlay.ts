// 2D overlay drawing for the Scene View: corner axis triad and point / prim number labels.
import * as THREE from 'three';
import type { PickData } from './build.ts';
import { facing, pointVisible, project } from './select.ts';

export type Rect = { x: number; y: number; w: number; h: number };

const AXES: [THREE.Vector3, string, string][] = [
  [new THREE.Vector3(1, 0, 0), 'x', '#e8534f'],
  [new THREE.Vector3(0, 1, 0), 'y', '#62d35b'],
  [new THREE.Vector3(0, 0, 1), 'z', '#5b8cf0'],
];

/** Small orientation triad centred at (cx, cy). */
export function drawTriad(g: CanvasRenderingContext2D, cam: THREE.Camera, cx: number, cy: number, len = 22): void {
  const v = AXES.map(([a, name, color]) => ({ d: a.clone().transformDirection(cam.matrixWorldInverse), name, color }));
  v.sort((a, b) => a.d.z - b.d.z); // farthest first
  g.lineWidth = 2;
  g.font = 'bold 10px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (const { d, name, color } of v) {
    const x = cx + d.x * len, y = cy - d.y * len;
    g.strokeStyle = g.fillStyle = color;
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(x, y);
    g.stroke();
    g.fillText(name, cx + d.x * (len + 8), cy - d.y * (len + 8));
  }
}

/** Point and/or prim numbers of one geometry inside `r`; returns how many labels were drawn (at most `budget`). */
export function drawLabels(g: CanvasRenderingContext2D, pd: PickData, world: THREE.Matrix4, cam: THREE.Camera, r: Rect, pts: boolean, prims: boolean, budget: number): number {
  const face = facing(pd, world, cam);
  let n = 0;
  g.font = '10px sans-serif';
  g.textAlign = 'left';
  g.textBaseline = 'bottom';
  g.lineWidth = 2.5;
  g.strokeStyle = 'rgba(0,0,0,0.75)';
  const put = (s: Float32Array, i: number, color: string, dx: number) => {
    const x = s[i * 2], y = s[i * 2 + 1];
    if (!(x >= 0 && y >= 0 && x <= r.w && y <= r.h)) return; // also rejects NaN
    g.fillStyle = color;
    g.strokeText(String(i), r.x + x + dx, r.y + y - 2);
    g.fillText(String(i), r.x + x + dx, r.y + y - 2);
    n++;
  };
  if (pts) {
    const s = project(pd.P, world, cam, r.w, r.h);
    for (let i = 0; i < s.length / 2 && n < budget; i++) if (pointVisible(pd, face, i)) put(s, i, '#a8dcff', 3);
  }
  if (prims) {
    const s = project(pd.cen, world, cam, r.w, r.h);
    for (let i = 0; i < face.length && n < budget; i++) if (face[i]) put(s, i, '#ffd27a', -4);
  }
  return n;
}
