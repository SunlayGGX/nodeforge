// Dense-volume helpers shared by the volume SOPs and the pyro solver (no DOM).
// Conventions: fog volumes hold density >= 0 (inside = value above the iso). SDF volumes are named 'surface'
// (or 'sdf*'), negative inside, in world units. Vector fields are three scalar volumes `<name>.x/.y/.z`.
import { Geometry, Volume } from '../core/geometry.ts';

export type V3 = [number, number, number];

export const isSdf = (v: Volume) => v.name === 'surface' || v.name.startsWith('sdf');
export const sameGrid = (a: Volume, b: Volume) => [0, 1, 2].every((i) => a.res[i] === b.res[i] && Math.abs(a.min[i] - b.min[i]) < 1e-6 && Math.abs(a.max[i] - b.max[i]) < 1e-6);

/** Space separated name patterns with `*`; a leading `^` excludes. Empty = all. */
export function nameMatch(name: string, pattern: string): boolean {
  const pats = pattern.trim().split(/\s+/).filter(Boolean);
  if (!pats.length) return true;
  let hit = pats[0].startsWith('^');
  for (const p of pats) {
    const neg = p.startsWith('^');
    const re = new RegExp('^' + (neg ? p.slice(1) : p).replace(/[.+?${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (re.test(name)) hit = !neg;
  }
  return hit;
}

/** Empty volume centered on [min,max] with cubic voxels; the voxel size grows until the grid fits `maxVoxels`. */
export function gridVolume(name: string, min: number[], max: number[], vs: number, maxVoxels = 4e6, minRes = 1): Volume {
  const size = [0, 1, 2].map((a) => Math.max(max[a] - min[a], 1e-6));
  vs = Math.max(vs, 1e-4);
  const resOf = () => size.map((s) => Math.max(minRes, Math.ceil(s / vs - 1e-6))) as V3;
  while (resOf().reduce((a, b) => a * b, 1) > maxVoxels) vs *= 1.05;
  const res = resOf();
  const c = [0, 1, 2].map((a) => (min[a] + max[a]) / 2);
  return new Volume(name, res, c.map((x, a) => x - (res[a] * vs) / 2) as V3, c.map((x, a) => x + (res[a] * vs) / 2) as V3);
}

/** Copy of `ref`'s grid layout with a new name (zero filled). */
export const likeVolume = (ref: Volume, name: string, fill = 0) => {
  const v = new Volume(name, [...ref.res], [...ref.min], [...ref.max]);
  if (fill) v.data.fill(fill);
  return v;
};

/** `src` sampled (trilinear) at the voxel centers of `ref`. */
export function resampleTo(src: Volume, ref: Volume): Float32Array {
  if (sameGrid(src, ref)) return src.data.slice();
  const out = new Float32Array(ref.data.length), [nx, ny, nz] = ref.res;
  let id = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const p = ref.pos(i, j, k);
    out[id++] = src.sample(p[0], p[1], p[2]);
  }
  return out;
}

/** Bounding box of points and volumes. */
export function bounds(g: Geometry): { min: V3; max: V3 } | null {
  const b = g.bbox(), min = b.min.toArray() as V3, max = b.max.toArray() as V3;
  for (const v of g.volumes) for (let a = 0; a < 3; a++) min[a] = Math.min(min[a], v.min[a]), max[a] = Math.max(max[a], v.max[a]);
  return min[0] <= max[0] ? { min, max } : null;
}

// ------------------------------------------------------------------------------------ mesh -> SDF

/** Triangles of the closed polygons (fan triangulated), 9 floats each; degenerate ones dropped. */
export function triangles(g: Geometry): Float64Array {
  const out: number[] = [], P = g.P;
  for (const pr of g.prims) {
    if (!pr.closed || pr.pts.length < 3) continue;
    for (let t = 1; t + 1 < pr.pts.length; t++) {
      const a = pr.pts[0] * 3, b = pr.pts[t] * 3, c = pr.pts[t + 1] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      if (cx * cx + cy * cy + cz * cz < 1e-24) continue;
      out.push(P[a], P[a + 1], P[a + 2], P[b], P[b + 1], P[b + 2], P[c], P[c + 1], P[c + 2]);
    }
  }
  return Float64Array.from(out);
}

/** Squared distance from p to triangle `o` of `T` (Ericson, Real-Time Collision Detection 5.1.5). */
function triDist2(px: number, py: number, pz: number, T: Float64Array, o: number): number {
  const ax = T[o], ay = T[o + 1], az = T[o + 2];
  const abx = T[o + 3] - ax, aby = T[o + 4] - ay, abz = T[o + 5] - az, acx = T[o + 6] - ax, acy = T[o + 7] - ay, acz = T[o + 8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let v = 0, w = 0;
  if (d1 <= 0 && d2 <= 0) v = w = 0;
  else {
    const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) (v = 1), (w = 0);
    else if (d6 >= 0 && d5 <= d6) (v = 0), (w = 1);
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) (v = d1 / (d1 - d3)), (w = 0);
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) (v = 0), (w = d2 / (d2 - d6));
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) (w = (d4 - d3) / (d4 - d3 + (d5 - d6))), (v = 1 - w);
    else {
      const den = 1 / (va + vb + vc);
      v = vb * den, w = vc * den;
    }
  }
  const dx = apx - abx * v - acx * w, dy = apy - aby * v - acy * w, dz = apz - abz * v - acz * w;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Fills `vol` with the signed distance to the closed mesh `g`: exact within `band` voxels of the surface,
 * clamped to ±band voxels elsewhere. Each triangle only visits voxels near its bounding box; the inside test
 * is ray parity along +x per voxel row (shortcut: needs a closed mesh; use winding numbers for open ones).
 */
export function meshToSdf(g: Geometry, vol: Volume, band = 3): Volume {
  const T = triangles(g), [nx, ny, nz] = vol.res, vs = vol.voxelSize[0], cap = Math.max(1, band) * vs;
  const d2 = new Float32Array(nx * ny * nz).fill(cap * cap);
  const [mx, my, mz] = vol.min;
  const lo = (x: number, m: number) => Math.max(0, Math.ceil((x - m) / vs - 0.5));
  const hi = (x: number, m: number, n: number) => Math.min(n - 1, Math.floor((x - m) / vs - 0.5));
  const rows: number[][] = Array.from({ length: ny * nz }, () => []);
  // tiny irrational offsets keep the parity rays off mesh edges and vertices
  const ey = vs * 1.234567e-4, ez = vs * 2.718281e-4;
  for (let o = 0; o < T.length; o += 9) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let c = 0; c < 9; c += 3) {
      x0 = Math.min(x0, T[o + c]), x1 = Math.max(x1, T[o + c]);
      y0 = Math.min(y0, T[o + c + 1]), y1 = Math.max(y1, T[o + c + 1]);
      z0 = Math.min(z0, T[o + c + 2]), z1 = Math.max(z1, T[o + c + 2]);
    }
    const i0 = lo(x0 - cap, mx), i1 = hi(x1 + cap, mx, nx), j0 = lo(y0 - cap, my), j1 = hi(y1 + cap, my, ny), k0 = lo(z0 - cap, mz), k1 = hi(z1 + cap, mz, nz);
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) {
      const py = my + (j + 0.5) * vs, pz = mz + (k + 0.5) * vs, row = (k * ny + j) * nx;
      for (let i = i0; i <= i1; i++) {
        const dd = triDist2(mx + (i + 0.5) * vs, py, pz, T, o);
        if (dd < d2[row + i]) d2[row + i] = dd;
      }
    }
    // parity crossings: rows whose (y,z) falls inside the triangle's yz projection
    const ay = T[o + 1], az = T[o + 2], by = T[o + 4] - ay, bz = T[o + 5] - az, cy = T[o + 7] - ay, cz = T[o + 8] - az;
    const den = by * cz - bz * cy;
    if (Math.abs(den) < 1e-20) continue;
    for (let k = lo(z0, mz); k <= hi(z1, mz, nz); k++) for (let j = lo(y0, my); j <= hi(y1, my, ny); j++) {
      const qy = my + (j + 0.5) * vs + ey - ay, qz = mz + (k + 0.5) * vs + ez - az;
      const u = (qy * cz - qz * cy) / den, v = (by * qz - bz * qy) / den;
      if (u < 0 || v < 0 || u + v > 1) continue;
      rows[k * ny + j].push(T[o] + u * (T[o + 3] - T[o]) + v * (T[o + 6] - T[o]));
    }
  }
  for (let r = 0; r < rows.length; r++) {
    const xs = rows[r].sort((a, b) => a - b), base = r * nx;
    let c = 0;
    for (let i = 0; i < nx; i++) {
      const x = mx + (i + 0.5) * vs;
      while (c < xs.length && xs[c] < x) c++;
      const d = Math.sqrt(d2[base + i]);
      vol.data[base + i] = c & 1 ? -d : d;
    }
  }
  vol.background = cap;
  return vol;
}

/** Fog (0 outside, 1 inside, 0.5 on the surface, one voxel soft edge) from a signed distance value. */
export const sdfToFog = (sdf: number, vs: number) => Math.min(1, Math.max(0, 0.5 - sdf / vs));
/** Inverse of sdfToFog inside the transition (approximate SDF from fog). */
export const fogToSdf = (fog: number, vs: number) => (0.5 - fog) * vs;

// ------------------------------------------------------------------------------------ splatting

/** Adds `val(i) * coverage` of a sphere of radius `rad(i)` around each point (soft one-voxel edge). */
export function splatSpheres(vol: Volume, P: ArrayLike<number>, rad: (i: number) => number, val: (i: number) => number, add = true): void {
  const [nx, ny, nz] = vol.res, vs = vol.voxelSize[0], [mx, my, mz] = vol.min, data = vol.data;
  for (let p = 0; p < P.length / 3; p++) {
    const r = Math.max(rad(p), 0), x = P[p * 3], y = P[p * 3 + 1], z = P[p * 3 + 2], s = val(p), R = r + vs;
    const i0 = Math.max(0, Math.ceil((x - R - mx) / vs - 0.5)), i1 = Math.min(nx - 1, Math.floor((x + R - mx) / vs - 0.5));
    const j0 = Math.max(0, Math.ceil((y - R - my) / vs - 0.5)), j1 = Math.min(ny - 1, Math.floor((y + R - my) / vs - 0.5));
    const k0 = Math.max(0, Math.ceil((z - R - mz) / vs - 0.5)), k1 = Math.min(nz - 1, Math.floor((z + R - mz) / vs - 0.5));
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const dx = mx + (i + 0.5) * vs - x, dy = my + (j + 0.5) * vs - y, dz = mz + (k + 0.5) * vs - z;
      const w = Math.min(1, Math.max(0, (r - Math.sqrt(dx * dx + dy * dy + dz * dz)) / vs + 0.5));
      if (w <= 0) continue;
      const id = (k * ny + j) * nx + i;
      data[id] = add ? data[id] + w * s : Math.max(data[id], w * s);
    }
  }
}

/** Metaball field: sum of weight * (1 - (d/r)^2)^3 for each ball. */
export function metaballField(vol: Volume, P: ArrayLike<number>, rad: (i: number) => number, weight: (i: number) => number): void {
  const [nx, ny, nz] = vol.res, vs = vol.voxelSize[0], [mx, my, mz] = vol.min;
  for (let p = 0; p < P.length / 3; p++) {
    const r = rad(p), wt = weight(p), x = P[p * 3], y = P[p * 3 + 1], z = P[p * 3 + 2];
    if (r <= 0) continue;
    const i0 = Math.max(0, Math.ceil((x - r - mx) / vs - 0.5)), i1 = Math.min(nx - 1, Math.floor((x + r - mx) / vs - 0.5));
    const j0 = Math.max(0, Math.ceil((y - r - my) / vs - 0.5)), j1 = Math.min(ny - 1, Math.floor((y + r - my) / vs - 0.5));
    const k0 = Math.max(0, Math.ceil((z - r - mz) / vs - 0.5)), k1 = Math.min(nz - 1, Math.floor((z + r - mz) / vs - 0.5));
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const dx = mx + (i + 0.5) * vs - x, dy = my + (j + 0.5) * vs - y, dz = mz + (k + 0.5) * vs - z;
      const q = 1 - (dx * dx + dy * dy + dz * dz) / (r * r);
      if (q > 0) vol.data[(k * ny + j) * nx + i] += wt * q * q * q;
    }
  }
}

// ------------------------------------------------------------------------------------ filtering

/** Separable convolution with a symmetric kernel, `times` passes; edge taps are renormalized. */
export function convolve(vol: Volume, kernel: number[], times: number): void {
  const r = (kernel.length - 1) / 2, [nx, ny, nz] = vol.res, n = [nx, ny, nz], st = [1, nx, nx * ny];
  let a: Float32Array = vol.data, b: Float32Array = new Float32Array(a.length);
  for (let t = 0; t < times; t++)
    for (let ax = 0; ax < 3; ax++) {
      if (n[ax] < 2) continue;
      let id = 0;
      for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) {
        const c = ax === 0 ? i : ax === 1 ? j : k;
        let s = 0, ws = 0;
        for (let o = -r; o <= r; o++) {
          const q = c + o;
          if (q < 0 || q >= n[ax]) continue;
          s += a[id + o * st[ax]] * kernel[o + r], ws += kernel[o + r];
        }
        b[id] = s / ws;
      }
      [a, b] = [b, a];
    }
  vol.data = a as Float32Array<ArrayBuffer>;
}

// ------------------------------------------------------------------------------------ volume -> polygons

/**
 * Iso surface as quads (naive surface nets, a dual of marching cubes; shortcut: no adaptivity or sharp
 * features). Inside = value below `iso` for SDFs and above it for fog. Smooth N from the field gradient.
 * Out-of-grid voxels count as outside, so the result is always closed.
 */
export function volumeToMesh(vol: Volume, iso: number, sdf = isSdf(vol)): Geometry {
  const [nx, ny, nz] = vol.res, X = nx + 2, Y = ny + 2, Z = nz + 2, vs = vol.voxelSize;
  const f = new Float32Array(X * Y * Z).fill(sdf ? Math.max(vol.background - iso, 1e-6) : Math.max(iso - vol.background, 1e-6));
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const v = vol.data[(k * ny + j) * nx + i];
    f[((k + 1) * Y + j + 1) * X + i + 1] = sdf ? v - iso : iso - v;
  }
  const g = new Geometry(), P = g.P, N: number[] = [];
  const cX = nx + 1, cY = ny + 1, cells = new Int32Array(cX * cY * (nz + 1)).fill(-1);
  const corner = new Float64Array(8);
  for (let k = 0; k <= nz; k++) for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    let mask = 0;
    for (let c = 0; c < 8; c++) {
      const v = (corner[c] = f[((k + (c >> 2)) * Y + j + ((c >> 1) & 1)) * X + i + (c & 1)]);
      if (v < 0) mask |= 1 << c;
    }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, cnt = 0;
    for (let c = 0; c < 8; c++)
      for (let d = 0; d < 3; d++) {
        const e = c | (1 << d);
        if (e === c || ((mask >> c) & 1) === ((mask >> e) & 1)) continue;
        const t = corner[c] / (corner[c] - corner[e]);
        sx += (c & 1) + (d === 0 ? t : 0), sy += ((c >> 1) & 1) + (d === 1 ? t : 0), sz += (c >> 2) + (d === 2 ? t : 0), cnt++;
      }
    const u = sx / cnt, v = sy / cnt, w = sz / cnt;
    // gradient of the cell's trilinear interpolant at (u,v,w): points outward (towards +f)
    let gx = 0, gy = 0, gz = 0;
    for (let c = 0; c < 8; c++) {
      const a = c & 1, b = (c >> 1) & 1, cc = c >> 2, fa = a ? u : 1 - u, fb = b ? v : 1 - v, fc = cc ? w : 1 - w;
      gx += corner[c] * (a ? 1 : -1) * fb * fc, gy += corner[c] * (b ? 1 : -1) * fa * fc, gz += corner[c] * (cc ? 1 : -1) * fa * fb;
    }
    const gl = Math.hypot(gx / vs[0], gy / vs[1], gz / vs[2]) || 1;
    cells[(k * cY + j) * cX + i] = P.length / 3;
    // padded voxel X sits at world min + (X - 0.5) * voxel
    P.push(vol.min[0] + (i + u - 0.5) * vs[0], vol.min[1] + (j + v - 0.5) * vs[1], vol.min[2] + (k + w - 0.5) * vs[2]);
    N.push(gx / vs[0] / gl, gy / vs[1] / gl, gz / vs[2] / gl);
  }
  // one quad per sign-changing voxel edge, joining the 4 cells around it (cyclic axes keep CCW = outward)
  const cellAt = (i: number, j: number, k: number) => cells[(k * cY + j) * cX + i];
  const st = [1, X, X * Y];
  for (let k = 0; k <= nz; k++) for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    const id = (k * Y + j) * X + i, p = [i, j, k];
    for (let a = 0; a < 3; a++) {
      const b = (a + 1) % 3, c = (a + 2) % 3;
      if (p[b] === 0 || p[c] === 0) continue;
      const in0 = f[id] < 0, in1 = f[id + st[a]] < 0;
      if (in0 === in1) continue;
      const q: number[] = [];
      for (const [db, dc] of [[-1, -1], [0, -1], [0, 0], [-1, 0]]) {
        const o = [i, j, k];
        o[b] += db, o[c] += dc;
        q.push(cellAt(o[0], o[1], o[2]));
      }
      g.prims.push({ pts: in0 ? q : q.reverse(), closed: true });
    }
  }
  g.points.N = { size: 3, data: N };
  return g;
}
