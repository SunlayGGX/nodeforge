// Sparse level sets and grid operations (no DOM): polygons and particles to narrow-band SDFs, surface nets over the
// leaves, re-distancing, filtering, CSG, resampling, clipping, activation, segmentation and fracturing.
// Conventions as in grid.ts: distances are negative inside; fog is 1 inside, 0 outside.
import { Geometry } from '../core/geometry.ts';
import { isSdf, triangles } from './grid.ts';
import { constTile, gather, isOn, NB6, SparseVolume, tileCoord, tileKey, type Tile, type V3 } from './sparse.ts';

const SQ3 = Math.sqrt(3);
/** Largest distance from a tile's center to one of its voxel centers, in voxels. */
const HALF_DIAG = 3.5 * SQ3;
const rowKey = (j: number, k: number) => (k + 2 ** 20) * 2 ** 21 + j + 2 ** 20;
/** Index into a gather(…, 1, …) block (10³) of local voxel (x,y,z), each in [-1, 8]. */
const at = (x: number, y: number, z: number) => x + 1 + (y + 1) * 10 + (z + 1) * 100;
const leafOf = (data: Float32Array, on = new Uint8Array(64)): Tile => ({ data, on, value: 0 });
const sameLattice = (a: SparseVolume, b: SparseVolume) => a.vs === b.vs && a.origin.every((x, i) => x === b.origin[i]);

/** Number of sorted crossings below x. */
function countBelow(row: number[], x: number): number {
  let a = 0, b = row.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (row[m] < x) a = m + 1;
    else b = m;
  }
  return a;
}

/** Active = narrow band (|v| < |background|) for distance grids, v != background otherwise. */
export function activateByValue(sv: SparseVolume, sdf = isSdf(sv)): SparseVolume {
  const bg = sv.background, abg = Math.abs(bg);
  for (const t of sv.tiles.values()) {
    if (!t.data) continue;
    const on = t.on!.fill(0);
    for (let l = 0; l < 512; l++) if (sdf ? Math.abs(t.data[l]) < abg : t.data[l] !== bg) on[l >> 3] |= 1 << (l & 7);
  }
  return sv.touch();
}

/** New grid with every value mapped (leaves, constant tiles and background), active where `on(v)`, pruned. */
export function remap(sv: SparseVolume, fn: (v: number) => number, on: (v: number) => boolean, name = sv.name): SparseVolume {
  const out = new SparseVolume(name, sv.vs, fn(sv.background), [...sv.origin]), consts = new Map<number, Tile>();
  for (const [key, t] of sv.tiles) {
    if (!t.data) {
      const v = Math.fround(fn(t.value));
      if (!consts.has(v)) consts.set(v, constTile(v));
      out.tiles.set(key, consts.get(v)!);
      continue;
    }
    const d = new Float32Array(512), m = new Uint8Array(64);
    for (let l = 0; l < 512; l++) if (on((d[l] = fn(t.data[l])))) m[l >> 3] |= 1 << (l & 7);
    out.tiles.set(key, leafOf(d, m));
  }
  return out.prune();
}

// ------------------------------------------------------------------------------------ polygons / particles -> SDF

/**
 * Narrow-band SDF of the closed polygons of `g` on a world-aligned lattice: exact distances (closest triangle) within
 * `band` voxels on both sides, ±band voxels beyond, interior tiles constant. Inside/outside is ray parity along +x per
 * voxel row; interior tiles are filled by the same test along tile rows (a scanline flood fill).
 * shortcut: needs a closed mesh, like meshToSdf; use winding numbers for open ones.
 */
export function meshToSparse(g: Geometry, name: string, vs: number, band: number): SparseVolume {
  const T = triangles(g), bg = band * vs, cap2 = bg * bg, sv = new SparseVolume(name, vs, bg);
  const lo = (x: number) => Math.ceil(x / vs - 0.5), hi = (x: number) => Math.floor(x / vs - 0.5);
  // tiny irrational offsets keep the parity rays off mesh edges and vertices
  const rows = new Map<number, number[]>(), ey = vs * 1.234567e-4, ez = vs * 2.718281e-4;
  for (let o = 0; o < T.length; o += 9) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let c = 0; c < 9; c += 3) {
      (x0 = Math.min(x0, T[o + c])), (x1 = Math.max(x1, T[o + c]));
      (y0 = Math.min(y0, T[o + c + 1])), (y1 = Math.max(y1, T[o + c + 1]));
      (z0 = Math.min(z0, T[o + c + 2])), (z1 = Math.max(z1, T[o + c + 2]));
    }
    // 1) squared distances to this triangle in every voxel of its band box, tile by tile. Same regions as triDist2
    // (Ericson 5.1.5), with the dot products precomputed per triangle and per row (only x varies along a row)
    const ax = T[o], ay = T[o + 1], az = T[o + 2], abx = T[o + 3] - ax, aby = T[o + 4] - ay, abz = T[o + 5] - az, acx = T[o + 6] - ax, acy = T[o + 7] - ay, acz = T[o + 8] - az;
    const aa = abx * abx + aby * aby + abz * abz, bc = abx * acx + aby * acy + abz * acz, cc = acx * acx + acy * acy + acz * acz;
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx, nn = nx * nx + ny * ny + nz * nz;
    const i0 = lo(x0 - bg), i1 = hi(x1 + bg), j0 = lo(y0 - bg), j1 = hi(y1 + bg), k0 = lo(z0 - bg), k1 = hi(z1 + bg);
    for (let tk = k0 >> 3; tk <= k1 >> 3; tk++)
      for (let tj = j0 >> 3; tj <= j1 >> 3; tj++)
        for (let ti = i0 >> 3; ti <= i1 >> 3; ti++) {
          const key = tileKey(ti, tj, tk);
          let t = sv.tiles.get(key);
          if (!t) sv.tiles.set(key, (t = leafOf(new Float32Array(512).fill(cap2))));
          const d = t.data!, ia = Math.max(i0, ti * 8), ib = Math.min(i1, ti * 8 + 7);
          for (let k = Math.max(k0, tk * 8); k <= Math.min(k1, tk * 8 + 7); k++)
            for (let j = Math.max(j0, tj * 8); j <= Math.min(j1, tj * 8 + 7); j++) {
              const qy = (j + 0.5) * vs - ay, qz = (k + 0.5) * vs - az, r = ((k & 7) << 6) | ((j & 7) << 3);
              const K1 = aby * qy + abz * qz, K2 = acy * qy + acz * qz, R = qy * qy + qz * qz, Kn = ny * qy + nz * qz;
              for (let i = ia; i <= ib; i++) {
                const dx = (i + 0.5) * vs - ax, d1 = abx * dx + K1, d2 = acx * dx + K2, ap2 = dx * dx + R;
                const d3 = d1 - aa, d4 = d2 - bc, d5 = d1 - bc, d6 = d2 - cc;
                let dd: number;
                if (d1 <= 0 && d2 <= 0) dd = ap2;
                else if (d3 >= 0 && d4 <= d3) dd = ap2 - 2 * d1 + aa;
                else if (d1 * d4 - d3 * d2 <= 0 && d1 >= 0 && d3 <= 0) {
                  const v = d1 / (d1 - d3);
                  dd = ap2 - 2 * v * d1 + v * v * aa;
                } else if (d6 >= 0 && d5 <= d6) dd = ap2 - 2 * d2 + cc;
                else if (d5 * d2 - d1 * d6 <= 0 && d2 >= 0 && d6 <= 0) {
                  const w = d2 / (d2 - d6);
                  dd = ap2 - 2 * w * d2 + w * w * cc;
                } else if (d3 * d6 - d5 * d4 <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                  const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                  dd = ap2 - 2 * d1 + aa - 2 * w * (d4 - d3) + w * w * (cc - 2 * bc + aa);
                } else {
                  const pn = nx * dx + Kn;
                  dd = (pn * pn) / nn;
                }
                if (dd < d[r | (i & 7)]) d[r | (i & 7)] = dd > 0 ? dd : 0;
              }
            }
        }
    // 2) parity crossings: rows whose (y,z) falls inside the triangle's yz projection
    const by = aby, bz = abz, cy = acy, cz = acz, den = by * cz - bz * cy;
    if (Math.abs(den) < 1e-20) continue;
    for (let k = lo(z0); k <= hi(z1); k++)
      for (let j = lo(y0); j <= hi(y1); j++) {
        const qy = (j + 0.5) * vs + ey - ay, qz = (k + 0.5) * vs + ez - az, u = (qy * cz - qz * cy) / den, v = (by * qz - bz * qy) / den;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const x = T[o] + u * (T[o + 3] - T[o]) + v * (T[o + 6] - T[o]), rk = rowKey(j, k), row = rows.get(rk);
        if (row) row.push(x);
        else rows.set(rk, [x]);
      }
  }
  for (const row of rows.values()) row.sort((a, b) => a - b);
  // 3) signed distances in the leaves; the band is active
  for (const [key, t] of sv.tiles) {
    const [ti, tj, tk] = tileCoord(key), d = t.data!, on = t.on!;
    for (let r = 0; r < 64; r++) {
      const row = rows.get(rowKey(tj * 8 + (r & 7), tk * 8 + (r >> 3)));
      let c = row ? countBelow(row, (ti * 8 + 0.5) * vs) : 0;
      for (let x = 0; x < 8; x++) {
        if (row) while (c < row.length && row[c] < (ti * 8 + x + 0.5) * vs) c++;
        const l = (r << 3) | x, dist = Math.sqrt(d[l]);
        d[l] = c & 1 ? -dist : dist;
        if (dist < bg) on[r] |= 1 << x;
      }
    }
  }
  // 4) interior tiles: within a tile row, missing tiles between leaves are inside or outside as a whole
  const spans = new Map<number, number[]>(), inside = constTile(-bg);
  for (const key of sv.tiles.keys()) {
    const [ti, tj, tk] = tileCoord(key), rk = tileKey(0, tj, tk), s = spans.get(rk);
    if (!s) spans.set(rk, [ti, ti]);
    else (s[0] = Math.min(s[0], ti)), (s[1] = Math.max(s[1], ti));
  }
  for (const [rk, [a, b]] of spans) {
    const [, tj, tk] = tileCoord(rk), row = rows.get(rowKey(tj * 8 + 4, tk * 8 + 4));
    if (row) for (let ti = a + 1; ti < b; ti++) if (!sv.tiles.has(tileKey(ti, tj, tk)) && countBelow(row, (ti * 8 + 4.5) * vs) & 1) sv.tiles.set(tileKey(ti, tj, tk), inside);
  }
  return sv.prune();
}

/**
 * Narrow-band SDF of a union of capsules: point i of P with radius rad(i), swept back along trail(i) (a world offset,
 * null = a sphere). The field is 1-Lipschitz, so whole tiles are classified from their center: far ones are skipped,
 * deep ones become constant interior tiles, and only tiles near the surface are evaluated per voxel.
 */
export function particlesToSparse(name: string, P: ArrayLike<number>, rad: (i: number) => number, trail: ((i: number) => number[] | null) | null, vs: number, band: number): SparseVolume {
  const bg = band * vs, sv = new SparseVolume(name, vs, bg), inside = constTile(-bg), hd = HALF_DIAG * vs;
  for (let p = 0; p < P.length / 3; p++) {
    const r = rad(p), tr = trail?.(p);
    if (!(r > 0)) continue;
    const ax = P[p * 3], ay = P[p * 3 + 1], az = P[p * 3 + 2], u = [-(tr?.[0] ?? 0), -(tr?.[1] ?? 0), -(tr?.[2] ?? 0)], len2 = u[0] ** 2 + u[1] ** 2 + u[2] ** 2;
    const dist = (x: number, y: number, z: number) => {
      let dx = x - ax, dy = y - ay, dz = z - az;
      if (len2 > 0) {
        const s = Math.min(1, Math.max(0, (dx * u[0] + dy * u[1] + dz * u[2]) / len2));
        (dx -= s * u[0]), (dy -= s * u[1]), (dz -= s * u[2]);
      }
      return Math.sqrt(dx * dx + dy * dy + dz * dz) - r;
    };
    const R = r + bg, c = [ax, ay, az];
    const t0 = c.map((x, a) => Math.ceil((x + Math.min(0, u[a]) - R) / vs - 0.5) >> 3), t1 = c.map((x, a) => Math.floor((x + Math.max(0, u[a]) + R) / vs - 0.5) >> 3);
    for (let tk = t0[2]; tk <= t1[2]; tk++)
      for (let tj = t0[1]; tj <= t1[1]; tj++)
        for (let ti = t0[0]; ti <= t1[0]; ti++) {
          const dc = dist((ti * 8 + 4) * vs, (tj * 8 + 4) * vs, (tk * 8 + 4) * vs);
          if (dc - hd >= bg) continue;
          const key = tileKey(ti, tj, tk), t = sv.tiles.get(key);
          if (t && !t.data) continue; // already interior
          if (dc + hd <= -bg) {
            sv.tiles.set(key, inside);
            continue;
          }
          const d = (t ?? sv.leaf(key)).data!;
          for (let l = 0; l < 512; l++) {
            const v = dist((ti * 8 + (l & 7) + 0.5) * vs, (tj * 8 + ((l >> 3) & 7) + 0.5) * vs, (tk * 8 + (l >> 6) + 0.5) * vs);
            if (v < d[l]) d[l] = Math.max(v, -bg);
          }
        }
  }
  return activateByValue(sv, true).prune();
}

// ------------------------------------------------------------------------------------ SDF -> polygons

const QUAD = [[-1, -1], [0, -1], [0, 0], [-1, 0]];

/**
 * Iso surface as quads with smooth normals (surface nets, matching volumeToMesh), over the leaves only: constant
 * tiles have no sign change inside, so every crossing cell starts in a leaf or in the tile just below one.
 * Inside = below `iso` for distance grids, above it for fog.
 */
export function sparseToMesh(sv: SparseVolume, iso: number, sdf = isSdf(sv)): Geometry {
  const vs = sv.vs, o = sv.origin, g = new Geometry(), P = g.P, N: number[] = [], b = new Float32Array(1000), corner = new Float64Array(8);
  const block = (ti: number, tj: number, tk: number) => {
    gather(sv, ti, tj, tk, 1, b);
    for (let i = 0; i < 1000; i++) b[i] = sdf ? b[i] - iso : iso - b[i];
  };
  const cellTiles = new Set<number>();
  for (const [key, t] of sv.tiles) {
    if (!t.data) continue;
    const [i, j, k] = tileCoord(key);
    for (let c = 0; c < 8; c++) cellTiles.add(tileKey(i - (c & 1), j - ((c >> 1) & 1), k - (c >> 2)));
  }
  // one vertex per sign-changing cell (cell = 8 voxels from its lowest corner), ids per tile
  const ids = new Map<number, Int32Array>();
  for (const key of cellTiles) {
    const [ti, tj, tk] = tileCoord(key);
    block(ti, tj, tk);
    let arr: Int32Array | null = null;
    for (let l = 0; l < 512; l++) {
      const x = l & 7, y = (l >> 3) & 7, z = l >> 6;
      let mask = 0;
      for (let c = 0; c < 8; c++) if ((corner[c] = b[at(x + (c & 1), y + ((c >> 1) & 1), z + (c >> 2))]) < 0) mask |= 1 << c;
      if (mask === 0 || mask === 255) continue;
      let sx = 0, sy = 0, sz = 0, cnt = 0;
      for (let c = 0; c < 8; c++)
        for (let d = 0; d < 3; d++) {
          const e = c | (1 << d);
          if (e === c || ((mask >> c) & 1) === ((mask >> e) & 1)) continue;
          const t = corner[c] / (corner[c] - corner[e]);
          (sx += (c & 1) + (d === 0 ? t : 0)), (sy += ((c >> 1) & 1) + (d === 1 ? t : 0)), (sz += (c >> 2) + (d === 2 ? t : 0)), cnt++;
        }
      const u = sx / cnt, v = sy / cnt, w = sz / cnt;
      // gradient of the cell's trilinear interpolant: points outward
      let gx = 0, gy = 0, gz = 0;
      for (let c = 0; c < 8; c++) {
        const a = c & 1, bb = (c >> 1) & 1, cc = c >> 2, fa = a ? u : 1 - u, fb = bb ? v : 1 - v, fc = cc ? w : 1 - w;
        (gx += corner[c] * (a ? 1 : -1) * fb * fc), (gy += corner[c] * (bb ? 1 : -1) * fa * fc), (gz += corner[c] * (cc ? 1 : -1) * fa * fb);
      }
      const gl = Math.hypot(gx, gy, gz) || 1;
      (arr ??= new Int32Array(512).fill(-1))[l] = P.length / 3;
      P.push(o[0] + (ti * 8 + x + 0.5 + u) * vs, o[1] + (tj * 8 + y + 0.5 + v) * vs, o[2] + (tk * 8 + z + 0.5 + w) * vs);
      N.push(gx / gl, gy / gl, gz / gl);
    }
    if (arr) ids.set(key, arr);
  }
  // one quad per sign-changing voxel edge, joining the 4 cells around it (cyclic axes keep CCW = outward)
  const nb: (Int32Array | undefined)[] = new Array(8), q = [0, 0, 0], s = [0, 0, 0];
  for (const [key, t] of sv.tiles) {
    if (!t.data) continue;
    const [ti, tj, tk] = tileCoord(key);
    block(ti, tj, tk);
    for (let c = 0; c < 8; c++) nb[c] = ids.get(tileKey(ti - (c & 1), tj - ((c >> 1) & 1), tk - (c >> 2)));
    for (let l = 0; l < 512; l++) {
      const x = l & 7, y = (l >> 3) & 7, z = l >> 6, in0 = b[at(x, y, z)] < 0;
      for (let a = 0; a < 3; a++) {
        (q[0] = x), (q[1] = y), (q[2] = z), q[a]++;
        if (in0 === b[at(q[0], q[1], q[2])] < 0) continue;
        const ab = (a + 1) % 3, ac = (a + 2) % 3, quad: number[] = [];
        for (const [db, dc] of QUAD) {
          (s[0] = x), (s[1] = y), (s[2] = z), (s[ab] += db), (s[ac] += dc);
          quad.push(nb[(s[0] < 0 ? 1 : 0) | (s[1] < 0 ? 2 : 0) | (s[2] < 0 ? 4 : 0)]?.[(s[0] & 7) | ((s[1] & 7) << 3) | ((s[2] & 7) << 6)] ?? -1);
        }
        if (!quad.includes(-1)) g.prims.push({ pts: in0 ? quad : quad.reverse(), closed: true });
      }
    }
  }
  g.points.N = { size: 3, data: N };
  return g;
}

// ------------------------------------------------------------------------------------ re-distancing

const BIG = 1e30;
/** First-order Eikonal update from the smallest neighbor distance along each axis (spacing h). */
function eikonal(a: number, b: number, c: number, h: number): number {
  if (a > b) [a, b] = [b, a];
  if (b > c) [b, c] = [c, b];
  if (a > b) [a, b] = [b, a];
  let u = a + h;
  if (u <= b) return u;
  u = (a + b + Math.sqrt(2 * h * h - (a - b) ** 2)) / 2;
  if (u <= c) return u;
  const s = a + b + c, q = a * a + b * b + c * c;
  return (s + Math.sqrt(Math.max(0, s * s - 3 * (q - h * h)))) / 3;
}

/**
 * Rebuilds the distance band out to `width` voxels on both sides of the zero crossing (signs from `src`) by
 * Gauss-Seidel sweeps of the first-order Eikonal equation over the dilated band. Seeds: with `keep`, the band values
 * of `src` (|v| < background) stay as they are; otherwise voxels next to a sign change get their distance from the
 * crossings along each axis. `grow` voxels of dilation give the band room (the default covers `width` from the
 * seeds; 1 is enough when src's active band already has the width). Returns a narrow band of `width` voxels.
 */
export function redistance(src: SparseVolume, width: number, keep = false, grow = Math.ceil(width * SQ3) + 1): SparseVolume {
  const vs = src.vs, out = new SparseVolume(src.name, vs, BIG, [...src.origin]), fixed = new Map<number, Uint8Array>();
  const pos = constTile(BIG), neg = constTile(-BIG), b = new Float32Array(1000), abg = Math.abs(src.background);
  for (const [key, t] of src.tiles) {
    if (!t.data) {
      out.tiles.set(key, t.value < 0 ? neg : pos);
      continue;
    }
    const [ti, tj, tk] = tileCoord(key), d = new Float32Array(512), on = new Uint8Array(64), fx = new Uint8Array(512);
    if (!keep) gather(src, ti, tj, tk, 1, b);
    for (let l = 0; l < 512; l++) {
      const v = t.data[l];
      let seed = -1;
      if (keep) seed = Math.abs(v) < abg ? Math.abs(v) : -1;
      else {
        const c = at(l & 7, (l >> 3) & 7, l >> 6);
        let inv = 0;
        for (const st of [1, 10, 100]) {
          let m = Infinity;
          for (const n of [b[c - st], b[c + st]]) if (n < 0 !== v < 0) m = Math.min(m, v / (v - n));
          if (m < Infinity) inv += 1 / Math.max(m * m, 1e-12);
        }
        if (inv) seed = vs / Math.sqrt(inv);
      }
      d[l] = (v < 0 ? -1 : 1) * (seed >= 0 ? seed : BIG);
      if (seed >= 0) (fx[l] = 1), (on[l >> 3] |= 1 << (l & 7));
    }
    out.tiles.set(key, leafOf(d, on));
    fixed.set(key, fx);
  }
  // room to fill: src's band plus `grow` face dilations (Manhattan distance, hence sqrt(3) * width by default)
  for (const [key, t] of src.tiles) if (t.on) for (let r = 0, on = out.tiles.get(key)!.on!; r < 64; r++) on[r] |= t.on[r];
  const h3 = vs / SQ3, lim = (width + 1) * vs;
  out.dilate(grow);
  // sweep only tiles that changed last time, or touch one that did
  let todo = new Set<number>(out.tiles.keys());
  for (let it = 0; todo.size && it < 4 * (width + grow) + 8; it++) {
    const next = new Set<number>();
    for (const key of todo) {
      const t = out.tiles.get(key);
      if (!t?.data) continue;
      const [ti, tj, tk] = tileCoord(key), d = t.data, on = t.on!, fx = fixed.get(key);
      let changed = false;
      gather(out, ti, tj, tk, 1, b, true);
      for (let i = 0; i < 1000; i++) b[i] = Math.abs(b[i]); // magnitudes; signs stay in d
      // the 8 octant orders in turn (fast sweeping): xor flips x, y and/or z
      const flip = (it & 1 ? 7 : 0) | (it & 2 ? 56 : 0) | (it & 4 ? 448 : 0);
      for (let s = 0; s < 512; s++) {
        const l = s ^ flip;
        if ((fx && fx[l]) || !((on[l >> 3] >> (l & 7)) & 1)) continue;
        const c = at(l & 7, (l >> 3) & 7, l >> 6), cur = b[c];
        const mx = b[c - 1] < b[c + 1] ? b[c - 1] : b[c + 1], my = b[c - 10] < b[c + 10] ? b[c - 10] : b[c + 10], mz = b[c - 100] < b[c + 100] ? b[c - 100] : b[c + 100];
        const m = Math.min(mx, my, mz);
        if (m + h3 >= cur || m >= lim) continue; // can't beat the current value, or past the band (clamped later)
        const u = eikonal(mx, my, mz, vs);
        if (u >= cur) continue;
        changed ||= u < cur - 1e-2 * vs; // smaller gains don't need another sweep
        b[c] = u;
        d[l] = d[l] < 0 ? -u : u;
      }
      if (changed) {
        next.add(key);
        for (const [a, bb, cc] of NB6) next.add(tileKey(ti + a, tj + bb, tk + cc));
      }
    }
    todo = next;
  }
  const bg = width * vs;
  return remap(out, (v) => Math.min(bg, Math.max(-bg, v)), (v) => Math.abs(v) < bg);
}

/** Distance grid offset by `o` (positive grows the shape), keeping the input's band width. */
export function offsetSdf(sv: SparseVolume, o: number): SparseVolume {
  const bg = sv.background, e = redistance(sv, (bg + Math.abs(o)) / sv.vs + 1, true);
  return remap(e, (v) => Math.min(bg, Math.max(-bg, v - o)), (v) => Math.abs(v) < bg);
}

/** Fog (1 inside, 0 outside, one-voxel soft edge at distance `iso`) from a distance grid; interior tiles become constant 1. */
export const sdfToFogSparse = (sv: SparseVolume, name = 'density', iso = 0) => remap(sv, (v) => Math.min(1, Math.max(0, 0.5 - (v - iso) / sv.vs)), (v) => v > 0, name);
/** Distance grid of the fog's iso surface (crossings interpolated linearly, then re-distanced). */
export const fogToSdfSparse = (sv: SparseVolume, iso: number, band: number, name = 'surface') => redistance(remap(sv, (v) => iso - v, () => false, name), band);

// ------------------------------------------------------------------------------------ filtering

/** `times` separable passes of the symmetric `kernel` over the active voxels; inactive voxels keep their value. */
export function filterSparse(sv: SparseVolume, kernel: number[], times: number): SparseVolume {
  const r = (kernel.length - 1) >> 1, n = 8 + 2 * r, blk = new Float32Array(n ** 3), ws = kernel.reduce((a, b) => a + b, 0), cur = sv.clone();
  for (let t = 0; t < times; t++)
    for (let a = 0; a < 3; a++) {
      const next = new Map<number, Float32Array>(), st = a === 0 ? 1 : a === 1 ? n : n * n;
      for (const [key, tile] of cur.tiles) {
        if (!tile.data) continue;
        const [ti, tj, tk] = tileCoord(key), d = tile.data.slice();
        gather(cur, ti, tj, tk, r, blk);
        for (let l = 0; l < 512; l++) {
          if (!isOn(tile, l)) continue;
          const o = ((l >> 6) + r) * n * n + (((l >> 3) & 7) + r) * n + (l & 7) + r;
          let s = 0;
          for (let q = -r; q <= r; q++) s += blk[o + q * st] * kernel[q + r];
          d[l] = s / ws;
        }
        next.set(key, d);
      }
      for (const [key, d] of next) cur.tiles.get(key)!.data = d;
    }
  return cur.touch();
}

// ------------------------------------------------------------------------------------ CSG, resampling, clipping

/**
 * Voxel-wise f(A, B) over the union of both tile sets (active = either active); B is resampled onto A's lattice when
 * the transforms differ. With `levelSet`, voxels outside the result's band are deactivated and pruned. `aOnly` visits
 * A's tiles only, for ops where B can't matter outside them (SDF intersection and difference).
 */
export function combineSparse(A: SparseVolume, B: SparseVolume, f: (a: number, b: number) => number, levelSet: boolean, aOnly = false): SparseVolume {
  if (!sameLattice(A, B)) B = resampleSparse(B, A.vs, A.origin, isSdf(B), aOnly ? A.tiles : undefined);
  const out = new SparseVolume(A.name, A.vs, f(A.background, B.background), [...A.origin]), consts = new Map<number, Tile>();
  const val = (t: Tile | undefined, l: number, bg: number) => (t ? (t.data ? t.data[l] : t.value) : bg);
  for (const key of aOnly ? A.tiles.keys() : new Set([...A.tiles.keys(), ...B.tiles.keys()])) {
    const ta = A.tiles.get(key), tb = B.tiles.get(key);
    if (!ta?.data && !tb?.data) {
      const v = Math.fround(f(val(ta, 0, A.background), val(tb, 0, B.background)));
      if (v === out.background) continue;
      if (!consts.has(v)) consts.set(v, constTile(v));
      out.tiles.set(key, consts.get(v)!);
      continue;
    }
    const d = new Float32Array(512), on = new Uint8Array(64);
    for (let l = 0; l < 512; l++) d[l] = f(val(ta, l, A.background), val(tb, l, B.background));
    for (let r = 0; r < 64; r++) on[r] = (ta?.on?.[r] ?? 0) | (tb?.on?.[r] ?? 0);
    out.tiles.set(key, leafOf(d, on));
  }
  if (!levelSet) return out.prune();
  const bg = Math.abs(out.background);
  for (const t of out.tiles.values()) if (t.data) for (let l = 0; l < 512; l++) if (Math.abs(t.data[l]) >= bg) t.on![l >> 3] &= ~(1 << (l & 7));
  return out.prune('levelset');
}

/** The value shared by every source voxel in index box [lo, hi] when they all sit in constant tiles or the background, else NaN. */
function uniformValue(sv: SparseVolume, lo: number[], hi: number[]): number {
  let v: number | null = null;
  for (let tk = lo[2] >> 3; tk <= hi[2] >> 3; tk++)
    for (let tj = lo[1] >> 3; tj <= hi[1] >> 3; tj++)
      for (let ti = lo[0] >> 3; ti <= hi[0] >> 3; ti++) {
        const t = sv.tiles.get(tileKey(ti, tj, tk)), x = t ? t.value : sv.background;
        if (t?.data || (v !== null && x !== v)) return NaN;
        v = x;
      }
  return v ?? NaN;
}

/**
 * `src` sampled (trilinear) on the lattice (vs, origin). Target tiles whose support lies in one constant value stay
 * constant; active = narrow band for distance grids, non-background otherwise.
 */
export function resampleSparse(src: SparseVolume, vs: number, origin: V3, sdf = isSdf(src), only?: Map<number, Tile>): SparseVolume {
  const out = new SparseVolume(src.name, vs, src.background, [...origin]), s = src.vs, so = src.origin, cand = new Set<number>(), consts = new Map<number, Tile>();
  // shortcut: candidate tiles are collected per source tile (with a one-voxel margin), heavy for huge interiors
  for (const key of src.tiles.keys()) {
    const c = tileCoord(key), r0 = [0, 0, 0], r1 = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      r0[a] = Math.floor((so[a] + (c[a] * 8 - 1) * s - origin[a]) / vs - 0.5) >> 3;
      r1[a] = Math.ceil((so[a] + (c[a] * 8 + 9) * s - origin[a]) / vs - 0.5) >> 3;
    }
    for (let tk = r0[2]; tk <= r1[2]; tk++)
      for (let tj = r0[1]; tj <= r1[1]; tj++) for (let ti = r0[0]; ti <= r1[0]; ti++) if (!only || only.has(tileKey(ti, tj, tk))) cand.add(tileKey(ti, tj, tk));
  }
  const abg = Math.abs(src.background), bg = out.background;
  for (const key of cand) {
    const c = tileCoord(key), lo = [0, 0, 0], hi = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.floor((origin[a] + (c[a] * 8 + 0.5) * vs - so[a]) / s - 0.5);
      hi[a] = Math.floor((origin[a] + (c[a] * 8 + 7.5) * vs - so[a]) / s - 0.5) + 1;
    }
    const u = uniformValue(src, lo, hi);
    if (!Number.isNaN(u)) {
      if (!consts.has(u)) consts.set(u, constTile(u));
      if (u !== bg) out.tiles.set(key, consts.get(u)!);
      continue;
    }
    const d = new Float32Array(512), on = new Uint8Array(64);
    for (let l = 0; l < 512; l++) {
      const v = (d[l] = src.sample(origin[0] + (c[0] * 8 + (l & 7) + 0.5) * vs, origin[1] + (c[1] * 8 + ((l >> 3) & 7) + 0.5) * vs, origin[2] + (c[2] * 8 + (l >> 6) + 0.5) * vs));
      if (sdf ? Math.abs(v) < abg : v !== bg) on[l >> 3] |= 1 << (l & 7);
    }
    out.tiles.set(key, leafOf(d, on));
  }
  return out.prune();
}

/** Index range of voxel centers inside the world interval [a, b] on axis `ax`. */
const span = (sv: SparseVolume, a: number, b: number, ax: number) => [Math.ceil((a - sv.origin[ax]) / sv.vs - 0.5), Math.floor((b - sv.origin[ax]) / sv.vs - 0.5)];

/** Keeps voxels whose centers lie inside the world box [lo, hi] (outside with `invert`); the rest become background. */
export function clipSparse(sv: SparseVolume, lo: number[], hi: number[], invert: boolean): SparseVolume {
  const out = new SparseVolume(sv.name, sv.vs, sv.background, [...sv.origin]), r = [0, 1, 2].map((a) => span(sv, lo[a], hi[a], a));
  const inBox = (i: number, j: number, k: number) => i >= r[0][0] && i <= r[0][1] && j >= r[1][0] && j <= r[1][1] && k >= r[2][0] && k <= r[2][1];
  for (const [key, t] of sv.tiles) {
    const [ti, tj, tk] = tileCoord(key), x = ti * 8, y = tj * 8, z = tk * 8;
    const all = inBox(x, y, z) && inBox(x + 7, y + 7, z + 7), none = !(x + 7 >= r[0][0] && x <= r[0][1] && y + 7 >= r[1][0] && y <= r[1][1] && z + 7 >= r[2][0] && z <= r[2][1]);
    if (invert ? none : all) {
      out.tiles.set(key, t.data ? leafOf(t.data.slice(), t.on!.slice()) : t);
      continue;
    }
    if (invert ? all : none) continue;
    const d = t.data ? t.data.slice() : new Float32Array(512).fill(t.value), on = t.on ? t.on.slice() : new Uint8Array(64);
    for (let l = 0; l < 512; l++) if (inBox(x + (l & 7), y + ((l >> 3) & 7), z + (l >> 6)) === invert) (d[l] = sv.background), (on[l >> 3] &= ~(1 << (l & 7)));
    out.tiles.set(key, leafOf(d, on));
  }
  return out.prune();
}

/** Activates every voxel whose center lies in the world box (values unchanged). */
export function activateBox(sv: SparseVolume, lo: number[], hi: number[]): SparseVolume {
  const out = sv.clone(), r = [0, 1, 2].map((a) => span(sv, lo[a], hi[a], a)), nt = r.reduce((m, [a, b]) => m * Math.max(0, (b >> 3) - (a >> 3) + 1), 1);
  if (nt > 2e5) throw new Error(`Activating ${nt.toLocaleString()} tiles is too many; use a smaller box or a larger voxel size`);
  for (let tk = r[2][0] >> 3; tk <= r[2][1] >> 3; tk++)
    for (let tj = r[1][0] >> 3; tj <= r[1][1] >> 3; tj++)
      for (let ti = r[0][0] >> 3; ti <= r[0][1] >> 3; ti++) {
        const on = out.leaf(tileKey(ti, tj, tk)).on!;
        for (let l = 0; l < 512; l++) {
          const i = ti * 8 + (l & 7), j = tj * 8 + ((l >> 3) & 7), k = tk * 8 + (l >> 6);
          if (i >= r[0][0] && i <= r[0][1] && j >= r[1][0] && j <= r[1][1] && k >= r[2][0] && k <= r[2][1]) on[l >> 3] |= 1 << (l & 7);
        }
      }
  return out.touch();
}

// ------------------------------------------------------------------------------------ segmentation and fracture

/**
 * Splits a grid into face-connected pieces, largest first: distance grids by their interior (v < 0), each piece then
 * taking the source values within the band width of its interior (shortcut: pieces closer than the band share those
 * voxels); other grids by their non-background voxels.
 */
export function segmentSparse(sv: SparseVolume, sdf = isSdf(sv)): SparseVolume[] {
  const bg = sv.background, base = new Map<number, number>();
  let n = 0;
  for (const [key, t] of sv.tiles) base.set(key, n), (n += t.data ? 512 : 1);
  const parent = new Int32Array(n).fill(-1); // -1: not a member
  const member = (t: Tile, l: number) => {
    const v = t.data ? t.data[l] : t.value;
    return sdf ? v < 0 : v !== bg;
  };
  const id = (key: number, t: Tile, l: number) => base.get(key)! + (t.data ? l : 0);
  const find = (x: number) => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const union = (a: number, b: number) => {
    (a = find(a)), (b = find(b));
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  for (const [key, t] of sv.tiles) for (let l = 0; l < (t.data ? 512 : 1); l++) if (member(t, l)) parent[id(key, t, l)] = id(key, t, l);
  for (const [key, t] of sv.tiles) {
    const [ti, tj, tk] = tileCoord(key);
    for (let a = 0; a < 3; a++) {
      const st = 1 << (3 * a), q = [ti, tj, tk];
      q[a]++;
      const nk = tileKey(q[0], q[1], q[2]), u = sv.tiles.get(nk);
      for (let l = 0; l < 512; l++) {
        if (!member(t, l)) continue;
        const c = (l >> (3 * a)) & 7;
        if (c < 7 && t.data && member(t, l + st)) union(id(key, t, l), id(key, t, l + st));
        else if (c === 7 && u && member(u, l - 7 * st)) union(id(key, t, l), id(nk, u, l - 7 * st));
      }
    }
  }
  const pieces = new Map<number, SparseVolume>(), size = new Map<number, number>();
  for (const [key, t] of sv.tiles)
    for (let l = 0; l < (t.data ? 512 : 1); l++) {
      if (!member(t, l)) continue;
      const root = find(id(key, t, l));
      let p = pieces.get(root);
      if (!p) pieces.set(root, (p = new SparseVolume(sv.name, sv.vs, bg, [...sv.origin])));
      size.set(root, (size.get(root) ?? 0) + (t.data ? 1 : 512));
      if (!t.data) p.tiles.set(key, t);
      else {
        const lf = p.leaf(key);
        lf.data![l] = t.data[l];
        lf.on![l >> 3] |= 1 << (l & 7);
      }
    }
  const out = [...pieces.keys()].sort((a, b) => size.get(b)! - size.get(a)!).map((k) => pieces.get(k)!);
  if (!sdf) return out.map((p) => p.touch());
  // distance pieces: grow each interior by the band width and copy the source values (and activity) there
  const rd = sv.reader(), nb = Math.ceil(Math.abs(bg) / sv.vs);
  return out.map((p) => {
    p.dilate(nb);
    for (const [key, t] of p.tiles) {
      if (!t.data) continue;
      const [ti, tj, tk] = tileCoord(key), st = sv.tiles.get(key);
      for (let l = 0; l < 512; l++) {
        if (!isOn(t, l)) continue;
        t.data[l] = rd(ti * 8 + (l & 7), tj * 8 + ((l >> 3) & 7), tk * 8 + (l >> 6));
        if (!st || !isOn(st, l)) t.on![l >> 3] &= ~(1 << (l & 7));
      }
    }
    return p.prune('levelset');
  });
}

/**
 * Cuts a distance grid into pieces, one per cell: piece = max(sdf, cell) where each cell is a 1-Lipschitz function,
 * negative inside (a Voronoi cell is the max of its bisector plane distances). Cut faces get a fresh band inside the
 * former interior tiles. Empty pieces are dropped.
 */
export function fractureSparse(sv: SparseVolume, cells: ((x: number, y: number, z: number) => number)[]): SparseVolume[] {
  const bg = sv.background, vs = sv.vs, o = sv.origin, hd = HALF_DIAG * vs, out: SparseVolume[] = [];
  for (const cell of cells) {
    const p = new SparseVolume(sv.name, vs, bg, [...o]);
    let inside = false;
    for (const [key, t] of sv.tiles) {
      const [ti, tj, tk] = tileCoord(key), c = cell(o[0] + (ti * 8 + 4) * vs, o[1] + (tj * 8 + 4) * vs, o[2] + (tk * 8 + 4) * vs);
      if (c - hd >= bg) continue;
      if (c + hd <= -bg) {
        p.tiles.set(key, t.data ? leafOf(t.data.slice(), t.on!.slice()) : t);
        inside ||= t.data ? t.data.some((v) => v < 0) : t.value < 0;
        continue;
      }
      const d = new Float32Array(512), on = new Uint8Array(64);
      for (let l = 0; l < 512; l++) {
        const w = cell(o[0] + (ti * 8 + (l & 7) + 0.5) * vs, o[1] + (tj * 8 + ((l >> 3) & 7) + 0.5) * vs, o[2] + (tk * 8 + (l >> 6) + 0.5) * vs);
        const v = (d[l] = Math.min(bg, Math.max(t.data ? t.data[l] : t.value, w)));
        if (Math.abs(v) < bg) on[l >> 3] |= 1 << (l & 7);
        inside ||= v < 0;
      }
      p.tiles.set(key, leafOf(d, on));
    }
    if (inside) out.push(p.prune('levelset'));
  }
  return out;
}

/** Voronoi cells of `seeds` (xyz triples) as max-of-bisector-plane distance functions. */
export function voronoiCells(seeds: ArrayLike<number>): ((x: number, y: number, z: number) => number)[] {
  const n = seeds.length / 3, cells: ((x: number, y: number, z: number) => number)[] = [];
  for (let i = 0; i < n; i++) {
    const planes: number[] = []; // nx, ny, nz, offset per neighbor seed
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const d = [0, 1, 2].map((a) => seeds[j * 3 + a] - seeds[i * 3 + a]), l = Math.hypot(d[0], d[1], d[2]);
      if (l < 1e-12) continue;
      const m = [0, 1, 2].map((a) => (seeds[j * 3 + a] + seeds[i * 3 + a]) / 2);
      planes.push(d[0] / l, d[1] / l, d[2] / l, -(d[0] * m[0] + d[1] * m[1] + d[2] * m[2]) / l);
    }
    cells.push((x, y, z) => {
      let v = -Infinity;
      for (let p = 0; p < planes.length; p += 4) v = Math.max(v, planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3]);
      return v;
    });
  }
  return cells;
}
