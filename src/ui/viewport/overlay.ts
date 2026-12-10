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

/**
 * Labels at the visible points (or prim centroids) of one geometry inside `r`: their numbers, or `text(i)` (attribute
 * text markers). Returns how many were drawn (at most `budget`).
 */
export function drawLabels(g: CanvasRenderingContext2D, pd: PickData, world: THREE.Matrix4, cam: THREE.Camera, r: Rect, pts: boolean, prims: boolean, budget: number, text: (i: number) => string = String, color?: string): number {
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
    const t = text(i);
    g.fillStyle = color;
    g.strokeText(t, r.x + x + dx, r.y + y - 2);
    g.fillText(t, r.x + x + dx, r.y + y - 2);
    n++;
  };
  if (pts) {
    const s = project(pd.P, world, cam, r.w, r.h);
    for (let i = 0; i < s.length / 2 && n < budget; i++) if (pointVisible(pd, face, i)) put(s, i, color ?? '#a8dcff', 3);
  }
  if (prims) {
    const s = project(pd.cen, world, cam, r.w, r.h);
    for (let i = 0; i < face.length && n < budget; i++) if (face[i]) put(s, i, color ?? '#ffd27a', -4);
  }
  return n;
}

/** A boxed text label centred at (x, y) (measure distances). */
export function drawTag(g: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  g.font = 'bold 11px sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const w = g.measureText(text).width + 10;
  g.fillStyle = 'rgba(20,20,20,0.85)';
  g.fillRect(x - w / 2, y - 9, w, 18);
  g.strokeStyle = '#ffd23a';
  g.lineWidth = 1;
  g.strokeRect(x - w / 2 + 0.5, y - 8.5, w - 1, 17);
  g.fillStyle = '#ffe9a6';
  g.fillText(text, x, y + 0.5);
}

/** Colour visualizer legend: the ramp as a bar with its range, bottom right of `r`. */
export function drawLegend(g: CanvasRenderingContext2D, r: Rect, keys: number[][], lo: number, hi: number, label: string): void {
  const w = 140, h = 10, x = r.x + r.w - w - 14, y = r.y + r.h - 30;
  const gr = g.createLinearGradient(x, 0, x + w, 0), css = (c: number[]) => `rgb(${c.map((v) => Math.round(255 * Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.2))).join(',')})`;
  keys.forEach((k, i) => gr.addColorStop(i / (keys.length - 1), css(k)));
  g.fillStyle = gr;
  g.fillRect(x, y, w, h);
  g.strokeStyle = 'rgba(0,0,0,0.6)';
  g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  g.font = '10px sans-serif';
  g.fillStyle = '#e8e8e8';
  g.textBaseline = 'top';
  const f = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toPrecision(3));
  g.textAlign = 'left';
  g.fillText(f(lo), x, y + h + 3);
  g.textAlign = 'right';
  g.fillText(f(hi), x + w, y + h + 3);
  g.textAlign = 'center';
  g.textBaseline = 'bottom';
  g.fillText(label, x + w / 2, y - 3);
}
