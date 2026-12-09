// Vellum grains: PBD particle-particle contacts with static/kinetic friction (Macklin et al. 2014,
// "Unified Particle Physics for Real-Time Applications"). Used by VellumSim for points with i@isgrain.

const hash = (x: number, y: number, z: number, mask: number) => (Math.imul(x, 92837111) ^ Math.imul(y, 689287499) ^ Math.imul(z, 283923481)) & mask;

export class GrainContacts {
  /** Point indices of the grains. */
  readonly idx: Int32Array;
  private pairs = new Int32Array(1024);
  np = 0;
  private start = new Int32Array(0);
  private items: Int32Array;
  private cellOf: Int32Array;
  /** Inverse-mass scale per point: lower grains act heavier in contacts (shock propagation), so stacks don't creep. */
  private ws = new Float64Array(0);

  constructor(idx: ArrayLike<number>) {
    this.idx = Int32Array.from(idx);
    this.items = new Int32Array(this.idx.length);
    this.cellOf = new Int32Array(this.idx.length);
  }

  /** Candidate pairs closer than r_i + r_j + margin (once per substep; positions move little within it). */
  findPairs(x: Float64Array, r: Float64Array, margin: number) {
    const G = this.idx, n = G.length;
    let rmax = 0, ymin = Infinity;
    for (let k = 0; k < n; k++) (rmax = Math.max(rmax, r[G[k]])), (ymin = Math.min(ymin, x[G[k] * 3 + 1]));
    if (this.ws.length < x.length / 3) this.ws = new Float64Array(x.length / 3);
    for (let k = 0; k < n; k++) this.ws[G[k]] = Math.exp(Math.min(30, (0.25 * (x[G[k] * 3 + 1] - ymin)) / (2 * rmax || 1)));
    const cell = Math.max(1e-6, 2 * rmax + margin), size = 1 << Math.ceil(Math.log2(Math.max(64, n * 2))), mask = size - 1;
    if (this.start.length !== size + 1) this.start = new Int32Array(size + 1);
    const start = this.start.fill(0), C = this.cellOf, it = this.items;
    for (let k = 0; k < n; k++) {
      const j = G[k] * 3;
      C[k] = hash(Math.floor(x[j] / cell), Math.floor(x[j + 1] / cell), Math.floor(x[j + 2] / cell), mask);
      start[C[k] + 1]++;
    }
    for (let h = 0; h < size; h++) start[h + 1] += start[h];
    const fill = start.slice(0, size);
    for (let k = 0; k < n; k++) it[fill[C[k]]++] = k;
    let np = 0;
    const seen = new Int32Array(27);
    for (let a = 0; a < n; a++) {
      const i = G[a], ja = i * 3, cx = Math.floor(x[ja] / cell), cy = Math.floor(x[ja + 1] / cell), cz = Math.floor(x[ja + 2] / cell);
      let ns = 0;
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            const h = hash(cx + dx, cy + dy, cz + dz, mask);
            // neighbor cells may share a bucket: visit each bucket once
            let dup = false;
            for (let q = 0; q < ns; q++) if (seen[q] === h) dup = true;
            if (dup) continue;
            seen[ns++] = h;
            for (let s = start[h], e = start[h + 1]; s < e; s++) {
              const b = it[s];
              if (b <= a) continue;
              const k = G[b], jb = k * 3, rr = r[i] + r[k] + margin;
              const ex = x[ja] - x[jb], ey = x[ja + 1] - x[jb + 1], ez = x[ja + 2] - x[jb + 2];
              if (ex * ex + ey * ey + ez * ez >= rr * rr) continue;
              if (np * 2 + 2 > this.pairs.length) {
                const grown = new Int32Array(this.pairs.length * 2);
                grown.set(this.pairs);
                this.pairs = grown;
              }
              this.pairs[np * 2] = i, this.pairs[np * 2 + 1] = k, np++;
            }
          }
    }
    this.np = np;
  }

  /** One Gauss-Seidel pass: separates overlapping grains, then cancels relative sliding by Coulomb friction. */
  solve(x: Float64Array, prev: Float64Array, w: Float64Array, r: Float64Array, mu: number) {
    const P = this.pairs, muS = mu, muK = mu * 0.8;
    for (let c = 0; c < this.np; c++) {
      const a = P[c * 2], b = P[c * 2 + 1], wa = w[a] * this.ws[a], wb = w[b] * this.ws[b], ws = wa + wb;
      if (ws === 0) continue;
      const ja = a * 3, jb = b * 3;
      const ex = x[ja] - x[jb], ey = x[ja + 1] - x[jb + 1], ez = x[ja + 2] - x[jb + 2], d = Math.sqrt(ex * ex + ey * ey + ez * ez);
      const pen = r[a] + r[b] - d;
      if (pen <= 0 || d < 1e-12) continue;
      const nx = ex / d, ny = ey / d, nz = ez / d, s = pen / ws;
      x[ja] += nx * s * wa, x[ja + 1] += ny * s * wa, x[ja + 2] += nz * s * wa;
      x[jb] -= nx * s * wb, x[jb + 1] -= ny * s * wb, x[jb + 2] -= nz * s * wb;
      // relative tangential motion over the substep
      const rx = x[ja] - prev[ja] - (x[jb] - prev[jb]), ry = x[ja + 1] - prev[ja + 1] - (x[jb + 1] - prev[jb + 1]), rz = x[ja + 2] - prev[ja + 2] - (x[jb + 2] - prev[jb + 2]);
      const rn = rx * nx + ry * ny + rz * nz, tx = rx - rn * nx, ty = ry - rn * ny, tz = rz - rn * nz, tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tl < 1e-12) continue;
      const k = tl < muS * pen ? 1 : Math.min(1, (muK * pen) / tl), f = k / ws;
      x[ja] -= tx * f * wa, x[ja + 1] -= ty * f * wa, x[ja + 2] -= tz * f * wa;
      x[jb] += tx * f * wb, x[jb + 1] += ty * f * wb, x[jb + 2] += tz * f * wb;
    }
  }

  /** Keeps grains above the ground plane inside the iterations (so stacks rest on it), with the same Coulomb friction. */
  ground(x: Float64Array, prev: Float64Array, w: Float64Array, r: Float64Array, y0: number, mu: number) {
    for (const i of this.idx) {
      const j = i * 3, pen = y0 + r[i] - x[j + 1];
      if (w[i] === 0 || pen <= 0) continue;
      x[j + 1] = y0 + r[i];
      const tx = x[j] - prev[j], tz = x[j + 2] - prev[j + 2], tl = Math.sqrt(tx * tx + tz * tz);
      if (tl < 1e-12) continue;
      const k = tl < mu * pen ? 1 : Math.min(1, (mu * 0.8 * pen) / tl);
      (x[j] -= tx * k), (x[j + 2] -= tz * k);
    }
  }
}
