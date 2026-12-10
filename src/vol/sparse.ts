// Sparse VDB-style grids (no DOM): 8³ leaf tiles in a Map keyed by tile coordinates, a uniform voxel size `vs`, a
// world `origin` (corner of voxel 0,0,0, so voxel i's center is at origin + (i + 0.5) * vs) and a background value.
// SparseVolume extends Volume so code written for dense grids keeps working: `res`, `min`, `max` and `data` describe
// the active bounding box and are built lazily on first use (downsampled past VIEW_CAP voxels), while sparse-aware
// code works on the tiles. That dense view is read-only: change the grid through the sparse API (or assign `data`).
import { Volume } from '../core/geometry.ts';
import { volumeCodecs } from '../core/scene.ts';
import { isSdf } from './grid.ts';

export type V3 = [number, number, number];
/**
 * 8³ voxels, x fastest (local index x | y << 3 | z << 6). A leaf has `data` and `on`, the active bits (byte y + 8z
 * holds the x-row). A constant tile has neither: every voxel holds `value` and is inactive (shortcut: VDB also has
 * active tiles; here active regions are always leaves). Constant tiles are shared between grids, never mutated.
 */
export type Tile = { data: Float32Array | null; on: Uint8Array | null; value: number };

/** Largest dense view built for legacy readers; bigger grids are point-sampled down to fit. */
export const VIEW_CAP = 8e6;
const OFF = 1 << 16, SPAN = 1 << 17;
/** Map key of tile (ti, tj, tk); tile coordinates must lie in [-65536, 65535] (±524288 voxels). */
export const tileKey = (ti: number, tj: number, tk: number) => ((tk + OFF) * SPAN + tj + OFF) * SPAN + ti + OFF;
export function tileCoord(key: number): V3 {
  const i = key % SPAN, r = (key - i) / SPAN, j = r % SPAN;
  return [i - OFF, j - OFF, (r - j) / SPAN - OFF];
}
/** Index of voxel (i,j,k) inside its tile. */
export const loc = (i: number, j: number, k: number) => (i & 7) | ((j & 7) << 3) | ((k & 7) << 6);
export const constTile = (value: number): Tile => ({ data: null, on: null, value: Math.fround(value) });
export const isOn = (t: Tile, l: number) => t.on !== null && ((t.on[l >> 3] >> (l & 7)) & 1) === 1;
const ZERO = new Uint8Array(64);
const pop8 = (b: number) => ((b = b - ((b >> 1) & 0x55)), (b = (b & 0x33) + ((b >> 2) & 0x33)), (b + (b >> 4)) & 0x0f);

type Window = { res: V3; min: V3; max: V3; lo: V3; f: number };

export class SparseVolume extends Volume {
  tiles = new Map<number, Tile>();
  vs: number;
  origin: V3;
  private win: Window | null = null;
  private view: Float32Array | null = null;
  private rd: ((i: number, j: number, k: number) => number) | null = null;

  constructor(name: string, vs: number, background = 0, origin: V3 = [0, 0, 0]) {
    super(name, [1, 1, 1], [0, 0, 0], [1, 1, 1], new Float32Array(1));
    this.vs = vs;
    this.origin = origin;
    this.background = Math.fround(background);
    // shortcut: Volume declares res/min/max/data as plain fields, so the lazy dense view replaces them per instance
    // (a core hook would be cleaner, see the pack report)
    const win = () => (this.win ??= this.window(VIEW_CAP));
    Object.defineProperties(this, {
      res: { get: () => win().res, configurable: true },
      min: { get: () => win().min, configurable: true },
      max: { get: () => win().max, configurable: true },
      data: {
        get: () => (this.view ??= this.fill(win())),
        set: (d: Float32Array) => {
          const w = win(), v = new Volume(this.name, w.res, w.min, w.max, d);
          v.background = this.background;
          const s = fromDense(v);
          (this.tiles = s.tiles), (this.vs = s.vs), (this.origin = s.origin), this.touch();
        },
        configurable: true,
      },
    });
  }

  /** Forgets the cached dense view and reader; call after changing tiles. */
  touch(): this {
    this.win = this.view = this.rd = null;
    return this;
  }

  getValue(i: number, j: number, k: number): number {
    const t = this.tiles.get(tileKey(i >> 3, j >> 3, k >> 3));
    return t === undefined ? this.background : t.data ? t.data[loc(i, j, k)] : t.value;
  }
  isActive(i: number, j: number, k: number): boolean {
    const t = this.tiles.get(tileKey(i >> 3, j >> 3, k >> 3));
    return t !== undefined && isOn(t, loc(i, j, k));
  }
  /** The tile holding voxel (i,j,k), if any (VDB's probe). */
  probe(i: number, j: number, k: number): Tile | undefined {
    return this.tiles.get(tileKey(i >> 3, j >> 3, k >> 3));
  }
  setValue(i: number, j: number, k: number, v: number, active = true): void {
    const t = this.leaf(tileKey(i >> 3, j >> 3, k >> 3)), l = loc(i, j, k);
    t.data![l] = v;
    if (active) t.on![l >> 3] |= 1 << (l & 7);
    else t.on![l >> 3] &= ~(1 << (l & 7));
    this.touch();
  }
  /** Leaf at `key`, created from the constant tile or the background when needed. */
  leaf(key: number): Tile {
    let t = this.tiles.get(key);
    if (!t?.data) this.tiles.set(key, (t = { data: new Float32Array(512).fill(t ? t.value : this.background), on: new Uint8Array(64), value: 0 }));
    return t;
  }
  /** Fast random reads that cache the last tile; valid while the tiles don't change. */
  reader(): (i: number, j: number, k: number) => number {
    const tiles = this.tiles, bg = this.background;
    let key = NaN, t: Tile | undefined;
    return (i, j, k) => {
      const kk = tileKey(i >> 3, j >> 3, k >> 3);
      if (kk !== key) (key = kk), (t = tiles.get(kk));
      return t === undefined ? bg : t.data ? t.data[loc(i, j, k)] : t.value;
    };
  }
  /** Trilinear sample at a world position, straight from the tiles. */
  sample(x: number, y: number, z: number): number {
    const g = (this.rd ??= this.reader()), s = this.vs, o = this.origin;
    const fx = (x - o[0]) / s - 0.5, fy = (y - o[1]) / s - 0.5, fz = (z - o[2]) / s - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), u = fx - i, v = fy - j, w = fz - k;
    const l = (a: number, b: number, t: number) => a + (b - a) * t;
    const r = (b: number, c: number) => l(g(i, j + b, k + c), g(i + 1, j + b, k + c), u);
    return l(l(r(0, 0), r(1, 0), v), l(r(0, 1), r(1, 1), v), w);
  }
  /** World position of the center of index-space voxel (i,j,k). */
  world(i: number, j: number, k: number): V3 {
    const s = this.vs, o = this.origin;
    return [o[0] + (i + 0.5) * s, o[1] + (j + 0.5) * s, o[2] + (k + 0.5) * s];
  }

  activeCount(): number {
    let n = 0;
    for (const t of this.tiles.values()) if (t.on) for (let r = 0; r < 64; r++) n += pop8(t.on[r]);
    return n;
  }
  forEachActive(fn: (i: number, j: number, k: number, v: number) => void): void {
    for (const [key, t] of this.tiles) {
      if (!t.on) continue;
      const [ti, tj, tk] = tileCoord(key);
      for (let r = 0; r < 64; r++)
        for (let b = t.on[r]; b; b &= b - 1) {
          const x = 31 - Math.clz32(b & -b);
          fn(ti * 8 + x, tj * 8 + (r & 7), tk * 8 + (r >> 3), t.data![(r << 3) | x]);
        }
    }
  }
  leafCount(): number {
    let n = 0;
    for (const t of this.tiles.values()) if (t.data) n++;
    return n;
  }
  /** Approximate bytes held by the tiles (values, masks, object and map overhead). */
  memory(): number {
    let n = 0;
    for (const t of this.tiles.values()) n += t.data ? 2048 + 64 + 320 : 40;
    return n;
  }
  /** Index-space bounding box of the active voxels (or of all tiles when none is active). */
  activeBox(): { lo: V3; hi: V3 } | null {
    const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
    const add = (x0: number, x1: number, y: number, z: number) => {
      (lo[0] = Math.min(lo[0], x0)), (hi[0] = Math.max(hi[0], x1)), (lo[1] = Math.min(lo[1], y)), (hi[1] = Math.max(hi[1], y));
      (lo[2] = Math.min(lo[2], z)), (hi[2] = Math.max(hi[2], z));
    };
    for (const [key, t] of this.tiles) {
      if (!t.on) continue;
      const c = tileCoord(key);
      for (let r = 0; r < 64; r++) if (t.on[r]) add(c[0] * 8 + 31 - Math.clz32(t.on[r] & -t.on[r]), c[0] * 8 + 31 - Math.clz32(t.on[r]), c[1] * 8 + (r & 7), c[2] * 8 + (r >> 3));
    }
    if (lo[0] > hi[0]) for (const key of this.tiles.keys()) { const c = tileCoord(key); add(c[0] * 8, c[0] * 8 + 7, c[1] * 8, c[2] * 8), add(c[0] * 8, c[0] * 8, c[1] * 8 + 7, c[2] * 8 + 7); }
    return lo[0] <= hi[0] ? { lo, hi } : null;
  }

  private window(cap: number): Window {
    const b = this.activeBox() ?? { lo: [0, 0, 0] as V3, hi: [0, 0, 0] as V3 }, n = [0, 1, 2].map((a) => b.hi[a] - b.lo[a] + 1);
    let f = 1;
    while (Math.ceil(n[0] / f) * Math.ceil(n[1] / f) * Math.ceil(n[2] / f) > cap) f++;
    const res = n.map((x) => Math.ceil(x / f)) as V3, min = [0, 1, 2].map((a) => this.origin[a] + b.lo[a] * this.vs) as V3;
    return { res, min, max: [0, 1, 2].map((a) => min[a] + res[a] * f * this.vs) as V3, lo: b.lo, f };
  }
  /** Dense values of a window: view voxel c samples voxel lo + c*f + f/2 (point sampling when downsized). */
  private fill(w: Window): Float32Array {
    const [nx, ny, nz] = w.res, { lo, f } = w, h = f >> 1, out = new Float32Array(nx * ny * nz).fill(this.background);
    const r0 = [0, 0, 0], r1 = [0, 0, 0];
    for (const [key, t] of this.tiles) {
      const tc = tileCoord(key);
      let empty = false;
      for (let a = 0; a < 3; a++) {
        r0[a] = Math.max(0, Math.ceil((tc[a] * 8 - lo[a] - h) / f));
        r1[a] = Math.min(w.res[a], Math.ceil((tc[a] * 8 + 8 - lo[a] - h) / f));
        empty ||= r0[a] >= r1[a];
      }
      if (empty) continue;
      for (let z = r0[2]; z < r1[2]; z++) for (let y = r0[1]; y < r1[1]; y++) {
        const row = (z * ny + y) * nx, s = (((lo[2] + z * f + h) & 7) << 6) | (((lo[1] + y * f + h) & 7) << 3);
        if (!t.data) out.fill(t.value, row + r0[0], row + r1[0]);
        else for (let x = r0[0]; x < r1[0]; x++) out[row + x] = t.data[s | ((lo[0] + x * f + h) & 7)];
      }
    }
    return out;
  }
  /** Dense copy of the active bounding box, point-sampled down to at most `cap` voxels. */
  toDense(cap = VIEW_CAP): Volume {
    const w = this.window(cap), v = new Volume(this.name, [...w.res], [...w.min], [...w.max], this.fill(w));
    v.background = this.background;
    return v;
  }

  clone(): SparseVolume {
    const c = new SparseVolume(this.name, this.vs, this.background, [...this.origin]);
    for (const [k, t] of this.tiles) c.tiles.set(k, t.data ? { data: t.data.slice(), on: t.on!.slice(), value: 0 } : t);
    return c;
  }

  /** Grows (`n` > 0) the active set by face neighbors, `n` times; new active voxels keep their value. */
  dilate(n = 1): this {
    for (let i = 0; i < n; i++) this.morph(true);
    return this;
  }
  /** Shrinks the active set: voxels with an inactive face neighbor turn inactive, `n` times. */
  erode(n = 1): this {
    for (let i = 0; i < n; i++) this.morph(false);
    return this;
  }
  private morph(grow: boolean): void {
    const keys = new Set<number>(), masks = new Map<number, Uint8Array>(), sh = new Uint8Array(64);
    for (const [key, t] of this.tiles) {
      if (!t.on) continue;
      keys.add(key);
      if (grow) {
        const [i, j, k] = tileCoord(key);
        for (const [a, b, c] of NB6) keys.add(tileKey(i + a, j + b, k + c));
      }
    }
    for (const key of keys) {
      const own = this.tiles.get(key)?.on ?? ZERO, out = own.slice(), c = tileCoord(key);
      for (let a = 0; a < 3; a++)
        for (const s of [-1, 1]) {
          const q: V3 = [c[0], c[1], c[2]];
          q[a] += s;
          shifted(own, this.tiles.get(tileKey(q[0], q[1], q[2]))?.on ?? ZERO, a, s, sh);
          for (let r = 0; r < 64; r++) out[r] = grow ? out[r] | sh[r] : out[r] & sh[r];
        }
      masks.set(key, out);
    }
    for (const [key, m] of masks) if (m.some(Boolean) || this.tiles.get(key)?.on) this.leaf(key).on = m;
    this.touch();
  }

  /**
   * Collapses leaves without active voxels whose values agree within `tol` into constant tiles (dropped when equal
   * to the background). 'inactive' first resets inactive voxels to the background, 'levelset' to ±background by sign.
   */
  prune(mode: 'value' | 'inactive' | 'levelset' = 'value', tol = 0): this {
    const bg = this.background, abg = Math.abs(bg), shared = new Map<number, Tile>();
    for (const [key, t] of this.tiles) {
      if (!t.data) {
        if (Math.abs(t.value - bg) <= tol) this.tiles.delete(key);
        continue;
      }
      const d = t.data, on = t.on!;
      if (mode !== 'value')
        for (let l = 0; l < 512; l++) if (!((on[l >> 3] >> (l & 7)) & 1)) d[l] = mode === 'inactive' ? bg : d[l] < 0 ? -abg : abg;
      if (on.some(Boolean)) continue;
      let lo = d[0], hi = d[0];
      for (let l = 1; l < 512; l++) (lo = Math.min(lo, d[l])), (hi = Math.max(hi, d[l]));
      if (hi - lo > tol) continue;
      const v = d[0];
      if (Math.abs(v - bg) <= tol) this.tiles.delete(key);
      else {
        if (!shared.has(v)) shared.set(v, constTile(v));
        this.tiles.set(key, shared.get(v)!);
      }
    }
    return this.touch();
  }
}

export const NB6: V3[] = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];

/** out bit (x,y,z) = active bit of voxel (x,y,z) + s along axis `a`, reading `nb` (the next tile that way) past the edge. */
function shifted(own: Uint8Array, nb: Uint8Array, a: number, s: number, out: Uint8Array): void {
  for (let r = 0; r < 64; r++) {
    const y = r & 7, z = r >> 3;
    if (a === 0) out[r] = s > 0 ? (own[r] >> 1) | ((nb[r] & 1) << 7) : ((own[r] << 1) & 255) | (nb[r] >> 7);
    else if (a === 1) out[r] = y + s >= 0 && y + s < 8 ? own[r + s] : nb[(z << 3) | ((y + s) & 7)];
    else out[r] = z + s >= 0 && z + s < 8 ? own[r + 8 * s] : nb[(((z + s) & 7) << 3) | y];
  }
}

/**
 * Values of voxels [8t - p, 8t + 8 + p) on each axis around tile t (p <= 8) into `out` (x fastest, row length
 * 8 + 2p), reading neighbor tiles, constant tiles and the background. With `faces`, edge and corner neighbors are
 * skipped (enough for 6-neighbor stencils).
 */
export function gather(sv: SparseVolume, ti: number, tj: number, tk: number, p: number, out: Float32Array, faces = false): Float32Array {
  const n = 8 + 2 * p, bg = sv.background, lo = (d: number) => Math.max(-p, d * 8), hi = (d: number) => Math.min(8 + p, d * 8 + 8);
  for (let dz = -1; dz <= 1; dz++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const x0 = lo(dx), x1 = hi(dx), y0 = lo(dy), y1 = hi(dy), z0 = lo(dz), z1 = hi(dz);
        if (x0 >= x1 || y0 >= y1 || z0 >= z1 || (faces && (dx && dy || dy && dz || dx && dz))) continue;
        const t = sv.tiles.get(tileKey(ti + dx, tj + dy, tk + dz)), d = t?.data, c = t ? t.value : bg;
        for (let z = z0; z < z1; z++)
          for (let y = y0; y < y1; y++) {
            const o = ((z + p) * n + y + p) * n + p, s = ((z & 7) << 6) | ((y & 7) << 3);
            if (!d) out.fill(c, o + x0, o + x1);
            else for (let x = x0; x < x1; x++) out[o + x] = d[s | (x & 7)];
          }
      }
  return out;
}

/**
 * Sparse copy of a dense volume: voxel i maps to index i, the origin is `min` (shortcut: assumes cubic voxels, as all
 * grids built here have). Voxels that differ from the background are active; distance volumes (by name) keep only
 * their narrow band |d| < background active, and get the largest |d| as background when they have none.
 */
export function fromDense(v: Volume, sdf = isSdf(v)): SparseVolume {
  if (v instanceof SparseVolume) return v.clone();
  const [nx, ny, nz] = v.res, d = v.data;
  let bg = v.background;
  if (sdf && !(bg > 0)) for (let i = 0; i < d.length; i++) bg = Math.max(bg, Math.abs(d[i]));
  const s = new SparseVolume(v.name, v.voxelSize[0], bg, [...v.min]);
  bg = s.background;
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const x = d[(k * ny + j) * nx + i];
        if (x === bg) continue;
        const t = s.leaf(tileKey(i >> 3, j >> 3, k >> 3)), l = loc(i, j, k);
        t.data![l] = x;
        if (sdf ? Math.abs(x) < bg : true) t.on![l >> 3] |= 1 << (l & 7);
      }
  return s.prune();
}

/** The grid as sparse (dense volumes are converted, sparse ones returned as they are). */
export const asSparse = (v: Volume): SparseVolume => (v instanceof SparseVolume ? v : fromDense(v));
/** The grid as a plain dense volume (sparse ones go through their capped dense view). */
export const asDense = (v: Volume): Volume => (v instanceof SparseVolume ? v.toDense() : v);

// Scene files keep sparse grids sparse: tiles as [key, value, base64 Float32 data, base64 active bits] (constant tiles: [key, value]).
const toB64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
type TileJSON = [number, number] | [number, number, string, string];

volumeCodecs.push({
  kind: 'sparse',
  encode: (v) => {
    if (!(v instanceof SparseVolume)) return null;
    const tiles: TileJSON[] = [];
    for (const [key, t] of v.tiles)
      tiles.push(t.data && t.on ? [key, t.value, toB64(new Uint8Array(t.data.buffer, t.data.byteOffset, t.data.byteLength)), toB64(t.on)] : [key, t.value]);
    return { name: v.name, vs: v.vs, origin: v.origin, background: v.background, tiles };
  },
  decode: (j) => {
    const s = new SparseVolume(String(j.name), Number(j.vs), Number(j.background), j.origin as V3);
    for (const [key, value, data, on] of j.tiles as TileJSON[])
      s.tiles.set(key, data !== undefined && on !== undefined ? { data: new Float32Array(fromB64(data).buffer), on: fromB64(on), value } : constTile(value));
    return s.touch();
  },
});
