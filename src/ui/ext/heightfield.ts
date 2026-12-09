// Scene View drawing for heightfields: a lit terrain mesh through the 'height' layer, shaded by height and tinted red
// by 'mask' (or colored through heightfield_visualize's hf_vis settings). Imported from src/ui/panes/extra.ts.
// shortcut: one vertex per cell, rebuilt on every viewport rebuild; add LOD/caching if multi-million-cell terrains get slow.
import * as THREE from 'three';
import type { Geometry } from '../../core/geometry.ts';
import { evalRamp, type Ramp } from '../../core/parms.ts';
import { layer, resample2 } from '../../hf/hf.ts';
import { viewportHooks, type DrawContext } from '../viewport_hooks.ts';

type Vis = { layer: string; ramp: Ramp; range: number[] | null; mask: boolean };

viewportHooks.geometry.push((geo: Geometry, ctx: DrawContext) => {
  const h = layer(geo, 'height');
  if (!h) return [];
  const [nx, , nz] = h.res, hs = h.voxelSize[0], n = nx * nz, vis = geo.detail.hf_vis as Vis | undefined;
  const src = vis ? layer(geo, vis.layer) : null, cd = src ? resample2(src, h) : h.data;
  let lo = Infinity, hi = -Infinity;
  for (let c = 0; c < n; c++) (lo = Math.min(lo, cd[c])), (hi = Math.max(hi, cd[c]));
  if (vis?.range) [lo, hi] = vis.range;
  const span = hi - lo || 1, m = vis?.mask === false ? null : layer(geo, 'mask'), md = m ? resample2(m, h) : null;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), H = h.data;
  for (let k = 0, c = 0; k < nz; k++) for (let i = 0; i < nx; i++, c++) {
    pos[c * 3] = h.min[0] + (i + 0.5) * hs, pos[c * 3 + 1] = H[c], pos[c * 3 + 2] = h.min[2] + (k + 0.5) * hs;
    const t = Math.min(1, Math.max(0, (cd[c] - lo) / span));
    let [r, g, b] = vis ? (evalRamp(vis.ramp, t) as number[]) : [0.3 + 0.55 * t, 0.3 + 0.53 * t, 0.29 + 0.5 * t];
    const w = md ? Math.min(1, Math.max(0, md[c])) * 0.7 : 0;
    if (w) (r += (0.95 - r) * w), (g *= 1 - w * 0.8), (b *= 1 - w * 0.8);
    // baked low sun so gullies and ridges read under the flat viewport headlight
    const gx = (H[k * nx + Math.min(nx - 1, i + 1)] - H[k * nx + Math.max(0, i - 1)]) / (2 * hs), gz = (H[Math.min(nz - 1, k + 1) * nx + i] - H[Math.max(0, k - 1) * nx + i]) / (2 * hs);
    const sun = 0.35 + 0.65 * Math.max(0, (-0.6 * gx + 0.75 - 0.3 * gz) / Math.hypot(gx, 1, gz) / 1.006);
    col[c * 3] = r * sun, col[c * 3 + 1] = g * sun, col[c * 3 + 2] = b * sun;
  }
  const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let o = 0;
  // (i,k) (i,k+1) (i+1,k+1) (i+1,k) winds CCW seen from +Y
  for (let k = 0; k + 1 < nz; k++) for (let i = 0; i + 1 < nx; i++) {
    const a = k * nx + i, b = a + nx, c = b + 1, d = a + 1;
    idx[o++] = a, idx[o++] = b, idx[o++] = c, idx[o++] = a, idx[o++] = c, idx[o++] = d;
  }
  const bg = new THREE.BufferGeometry();
  bg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  bg.setAttribute('color', new THREE.BufferAttribute(col, 3));
  bg.setIndex(new THREE.BufferAttribute(idx, 1));
  bg.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide, transparent: ctx.ghost, opacity: ctx.ghost ? 0.3 : 1, depthWrite: !ctx.ghost });
  return [new THREE.Mesh(bg, mat)];
});
