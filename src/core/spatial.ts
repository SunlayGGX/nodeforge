/** Uniform hash grid over a flat xyz array for radius / nearest queries. Rebuild when points move. */
export class PointIndex {
  readonly P: ArrayLike<number>;
  readonly cell: number;
  private grid = new Map<string, number[]>();

  constructor(P: ArrayLike<number>, cellSize?: number) {
    this.P = P;
    const n = P.length / 3;
    if (cellSize === undefined) {
      let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < P.length; i += 3)
        for (let a = 0; a < 3; a++) (min[a] = Math.min(min[a], P[i + a])), (max[a] = Math.max(max[a], P[i + a]));
      const ext = n ? Math.max(1e-6, ...[0, 1, 2].map((a) => max[a] - min[a])) : 1;
      cellSize = ext / Math.max(1, Math.cbrt(n));
    }
    this.cell = Math.max(1e-9, cellSize);
    for (let i = 0; i < n; i++) {
      const k = this.key(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      let b = this.grid.get(k);
      if (!b) this.grid.set(k, (b = []));
      b.push(i);
    }
  }

  private key(x: number, y: number, z: number) {
    return `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)},${Math.floor(z / this.cell)}`;
  }

  /** Indices within `radius` of (x,y,z), nearest first, at most `max`. */
  within(x: number, y: number, z: number, radius: number, max = Infinity): number[] {
    const r = Math.ceil(radius / this.cell), cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell), cz = Math.floor(z / this.cell);
    const r2 = radius * radius, P = this.P, found: [number, number][] = [];
    if ((2 * r + 1) ** 3 > this.grid.size * 4) {
      // radius covers most cells: scan all buckets instead
      for (const b of this.grid.values()) for (const i of b) push(i);
    } else {
      for (let i = -r; i <= r; i++)
        for (let j = -r; j <= r; j++)
          for (let k = -r; k <= r; k++) {
            const b = this.grid.get(`${cx + i},${cy + j},${cz + k}`);
            if (b) for (const idx of b) push(idx);
          }
    }
    function push(i: number) {
      const dx = P[i * 3] - x, dy = P[i * 3 + 1] - y, dz = P[i * 3 + 2] - z, d = dx * dx + dy * dy + dz * dz;
      if (d <= r2) found.push([d, i]);
    }
    found.sort((a, b) => a[0] - b[0]);
    return found.slice(0, max).map((f) => f[1]);
  }

  /** Nearest point index (or -1), optionally within maxDist. */
  nearest(x: number, y: number, z: number, maxDist = Infinity): number {
    const n = this.P.length / 3;
    if (!n) return -1;
    for (let r = this.cell; ; r *= 2) {
      const hit = this.within(x, y, z, Math.min(r, maxDist), 1);
      if (hit.length) return hit[0];
      if (r >= maxDist || r > this.cell * 1e6) return -1;
    }
  }
}
