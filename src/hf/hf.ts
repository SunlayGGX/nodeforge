// Heightfield helpers (no DOM).
// Convention: a heightfield is a set of 2D layers stored as `Volume`s with a 1-voxel Y resolution on the XZ plane:
// res = [nx, 1, nz], square cells of size `spacing`, Y range [-spacing/2, spacing/2] (voxel centers at y = 0).
// Cell (i, k) is data[k * nx + i], centered at world (min.x + (i + 0.5) h, min.z + (k + 0.5) h).
// 'height' holds world-space heights, 'mask' weights in [0,1]; erosion adds 'flow', 'sediment', 'debris', 'water'.
// A missing or all-zero mask means "no mask" (nodes act everywhere), as with a fresh HeightField.
import { Geometry, Volume } from '../core/geometry.ts';
import { noise3 } from '../core/expr.ts';
import { likeVolume, sameGrid, triangles } from '../vol/grid.ts';

const MAX_CELLS = 4e6;

export const isLayer = (v: Volume) => v.res[1] === 1;
export const hfLayers = (g: Geometry) => (layer(g, 'height') ? g.volumes.filter(isLayer) : []);
export const layer = (g: Geometry, name: string) => g.volumes.find((v) => isLayer(v) && v.name === name) ?? null;
export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function makeLayer(name: string, size: number[], spacing: number, center: number[] = [0, 0], fill = 0): Volume {
  const h = Math.max(spacing, 1e-4), nx = Math.max(2, Math.round(size[0] / h)), nz = Math.max(2, Math.round(size[1] / h));
  if (nx * nz > MAX_CELLS) throw new Error(`${nx} x ${nz} cells is too many; raise the grid spacing`);
  const v = new Volume(name, [nx, 1, nz], [center[0] - (nx * h) / 2, -h / 2, center[1] - (nz * h) / 2], [center[0] + (nx * h) / 2, h / 2, center[1] + (nz * h) / 2]);
  if (fill) v.data.fill(fill);
  return v;
}

export function heightLayer(g: Geometry): Volume {
  const h = layer(g, 'height');
  if (!h) throw new Error('Input has no heightfield (a 2D "height" volume)');
  return h;
}

/** Bilinear sample with clamped borders (heightfields have no background value). */
export function sample2(v: Volume, x: number, z: number): number {
  const nx = v.res[0], nz = v.res[2], h = v.voxelSize[0], d = v.data;
  const fx = Math.min(nx - 1, Math.max(0, (x - v.min[0]) / h - 0.5)), fz = Math.min(nz - 1, Math.max(0, (z - v.min[2]) / h - 0.5));
  const i = Math.max(0, Math.min(nx - 2, Math.floor(fx))), k = Math.max(0, Math.min(nz - 2, Math.floor(fz))), u = fx - i, w = fz - k, o = k * nx + i;
  return (d[o] * (1 - u) + d[o + 1] * u) * (1 - w) + (d[o + nx] * (1 - u) + d[o + nx + 1] * u) * w;
}

/** `src` sampled at the cell centers of `ref`. */
export function resample2(src: Volume, ref: Volume): Float32Array {
  if (sameGrid(src, ref)) return src.data.slice();
  const [nx, , nz] = ref.res, h = ref.voxelSize[0], out = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) out[k * nx + i] = sample2(src, ref.min[0] + (i + 0.5) * h, ref.min[2] + (k + 0.5) * h);
  return out;
}

/** Layer `name` on the grid of `ref` (created filled with `fill` when missing, resampled when on another grid). */
export function ensureLayer(g: Geometry, name: string, ref: Volume, fill = 0): Volume {
  const v = layer(g, name);
  if (v && sameGrid(v, ref)) return v;
  const nv = likeVolume(ref, name, fill);
  if (v) (nv.data = resample2(v, ref) as Float32Array<ArrayBuffer>), (g.volumes[g.volumes.indexOf(v)] = nv);
  else g.volumes.push(nv);
  return nv;
}

/** Mask weights in [0,1] from layer `name`, or null when it is missing, all zero, or `name` is empty (= act everywhere). */
export function maskOf(g: Geometry, name: string, ref: Volume): Float32Array | null {
  const m = name ? layer(g, name) : null;
  if (!m || !m.data.some((x) => x !== 0)) return null;
  return resample2(m, ref).map(clamp01);
}

/** dst = lerp(old, dst, mask), in place. */
export function applyMask(dst: Float32Array, old: Float32Array, mask: Float32Array | null): void {
  if (mask) for (let i = 0; i < dst.length; i++) dst[i] = old[i] + (dst[i] - old[i]) * mask[i];
}

/** Central-difference gradient (dh/dx, dh/dz), one-sided at the borders. */
export function gradient(v: Volume): [Float32Array, Float32Array] {
  const [nx, , nz] = v.res, h = v.voxelSize[0], d = v.data, gx = new Float32Array(d.length), gz = new Float32Array(d.length);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(nx - 1, i + 1), k0 = Math.max(0, k - 1), k1 = Math.min(nz - 1, k + 1);
    gx[k * nx + i] = (d[k * nx + i1] - d[k * nx + i0]) / ((i1 - i0) * h);
    gz[k * nx + i] = (d[k1 * nx + i] - d[k0 * nx + i]) / ((k1 - k0) * h);
  }
  return [gx, gz];
}

/** Laplacian (positive in valleys / concave areas), borders clamped. */
export function laplacian(v: Volume): Float32Array {
  const [nx, , nz] = v.res, h2 = v.voxelSize[0] ** 2, d = v.data, out = new Float32Array(d.length);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const c = d[k * nx + i];
    out[k * nx + i] = (d[k * nx + Math.max(0, i - 1)] + d[k * nx + Math.min(nx - 1, i + 1)] + d[Math.max(0, k - 1) * nx + i] + d[Math.min(nz - 1, k + 1) * nx + i] - 4 * c) / h2;
  }
  return out;
}

// ------------------------------------------------------------------------------------ noise

export const NOISE_MODES = ['perlin', 'ridged', 'billow', 'worley'];
export const NOISE_LABELS = ['Perlin (fBm)', 'Ridged', 'Billow', 'Worley Cellular'];

function hash(i: number, j: number, k: number, s: number): number {
  let h = (Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(k, 1440662683) + s) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Distance to the nearest jittered feature point (one per unit cell), in [0, ~1]. */
function worley(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  let best = 9;
  for (let c = -1; c <= 1; c++) for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
    const i = xi + a, j = yi + b, k = zi + c;
    const dx = i + hash(i, j, k, 1) - x, dy = j + hash(i, j, k, 2) - y, dz = k + hash(i, j, k, 3) - z;
    best = Math.min(best, dx * dx + dy * dy + dz * dz);
  }
  return Math.sqrt(best);
}

/** Fractal noise, roughly in [-1, 1]. Coordinates are in element units. */
export function fractal(mode: string, x: number, y: number, z: number, octaves: number, rough: number, lacunarity: number): number {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < Math.max(1, octaves); o++) {
    const px = x * f + o * 17.31, py = y * f + o * 5.17, pz = z * f - o * 11.73; // per-octave shift hides the lattice origin
    let n = mode === 'worley' ? 1 - 2 * Math.min(1, worley(px, py, pz)) : noise3(px, py, pz);
    if (mode === 'ridged') n = 2 * (1 - Math.abs(n)) ** 2 - 1;
    else if (mode === 'billow') n = 2 * Math.abs(n) - 1;
    sum += n * amp, norm += amp, amp *= rough, f *= lacunarity;
  }
  return sum / norm;
}

// ------------------------------------------------------------------------------------ geometry <-> layers

/**
 * Per cell, the Y of the closed polygons of `g` above the cell center (max, or min with `useMin`); NaN where nothing
 * covers the cell. Geometry without polygons rasterizes its points into the nearest cell.
 */
export function rasterize(g: Geometry, ref: Volume, useMin: boolean): Float32Array {
  const [nx, , nz] = ref.res, h = ref.voxelSize[0], [mx, , mz] = ref.min, out = new Float32Array(nx * nz).fill(NaN);
  const put = (c: number, y: number) => void (out[c] = Number.isNaN(out[c]) ? y : useMin ? Math.min(out[c], y) : Math.max(out[c], y));
  const T = triangles(g);
  if (!T.length) {
    for (let p = 0; p < g.numPoints; p++) {
      const i = Math.floor((g.P[p * 3] - mx) / h), k = Math.floor((g.P[p * 3 + 2] - mz) / h);
      if (i >= 0 && k >= 0 && i < nx && k < nz) put(k * nx + i, g.P[p * 3 + 1]);
    }
    return out;
  }
  for (let o = 0; o < T.length; o += 9) {
    const ax = T[o], az = T[o + 2], bx = T[o + 3] - ax, bz = T[o + 5] - az, cx = T[o + 6] - ax, cz = T[o + 8] - az, den = bx * cz - bz * cx;
    if (Math.abs(den) < 1e-14) continue; // vertical in XZ: covers no cell centers
    const i0 = Math.max(0, Math.ceil((Math.min(ax, ax + bx, ax + cx) - mx) / h - 0.5)), i1 = Math.min(nx - 1, Math.floor((Math.max(ax, ax + bx, ax + cx) - mx) / h - 0.5));
    const k0 = Math.max(0, Math.ceil((Math.min(az, az + bz, az + cz) - mz) / h - 0.5)), k1 = Math.min(nz - 1, Math.floor((Math.max(az, az + bz, az + cz) - mz) / h - 0.5));
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
      const qx = mx + (i + 0.5) * h - ax, qz = mz + (k + 0.5) * h - az;
      const u = (qx * cz - qz * cx) / den, v = (bx * qz - bz * qx) / den;
      if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue;
      put(k * nx + i, T[o + 1] + u * (T[o + 4] - T[o + 1]) + v * (T[o + 7] - T[o + 1]));
    }
  }
  return out;
}

/** Polygon grid through the cell centers at the height values; other layers on the same grid become point attributes. */
export function toPolygons(height: Volume, layers: Volume[]): Geometry {
  const [nx, , nz] = height.res, h = height.voxelSize[0], g = new Geometry(), P = g.P;
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) P.push(height.min[0] + (i + 0.5) * h, height.data[k * nx + i], height.min[2] + (k + 0.5) * h);
  for (const v of layers) if (v !== height) g.points[v.name] = { size: 1, data: Array.from(resample2(v, height)) };
  // (i,k) (i,k+1) (i+1,k+1) (i+1,k) winds CCW seen from +Y
  for (let k = 0; k + 1 < nz; k++) for (let i = 0; i + 1 < nx; i++) g.prims.push({ pts: [k * nx + i, (k + 1) * nx + i, (k + 1) * nx + i + 1, k * nx + i + 1], closed: true });
  return g;
}
