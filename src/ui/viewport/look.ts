// Scene View backdrop: gradient backgrounds and construction-plane grids with coloured axis lines.
import * as THREE from 'three';

/** Background presets: [top, bottom] colours. */
export const BACKGROUNDS: Record<string, [string, string]> = {
  'Gradient dark': ['#2b2d30', '#63676c'],
  'Gradient light': ['#8c9096', '#d2d4d7'],
  'Solid grey': ['#3a3a3a', '#3a3a3a'],
  Black: ['#000000', '#000000'],
};

export function gradientTexture([top, bottom]: [string, string]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 2;
  c.height = 256;
  const g = c.getContext('2d')!;
  const gr = g.createLinearGradient(0, 0, 0, 256);
  gr.addColorStop(0, top);
  gr.addColorStop(1, bottom);
  g.fillStyle = gr;
  g.fillRect(0, 0, 2, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export type Plane = 'xz' | 'xy' | 'yz';
const rgb = (css: string) => new THREE.Color(css).toArray(); // css (sRGB) → linear vertex colour
const AXIS = { x: rgb('#c8433d'), y: rgb('#4fae4a'), z: rgb('#4a6fd0') };

/** Grid on a construction plane: `size` wide, lines every `spacing`, brighter every 5th line, axis lines in red/green/blue. */
export function makeGrid(plane: Plane, size: number, spacing: number, light: boolean): THREE.LineSegments {
  const half = size / 2, n = Math.max(1, Math.min(1000, Math.round(half / spacing)));
  const [ua, va] = plane === 'xz' ? (['x', 'z'] as const) : plane === 'xy' ? (['x', 'y'] as const) : (['z', 'y'] as const);
  const minor = rgb(light ? '#a9acb0' : '#55585c'), major = rgb(light ? '#8e9196' : '#6c7075');
  const pos: number[] = [], col: number[] = [];
  const put = (u: number, v: number) => {
    const p = { x: 0, y: 0, z: 0 };
    p[ua] = u, p[va] = v;
    pos.push(p.x, p.y, p.z);
  };
  for (let i = -n; i <= n; i++) {
    const t = i * spacing, g = i % 5 ? minor : major;
    const cu = i === 0 ? AXIS[va] : g, cv = i === 0 ? AXIS[ua] : g;
    put(t, -half), put(t, half), col.push(...cu, ...cu); // line along v at u = t (the v axis when t = 0)
    put(-half, t), put(half, t), col.push(...cv, ...cv);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const grid = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false }));
  grid.renderOrder = -1;
  return grid;
}
