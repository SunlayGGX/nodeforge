// Grid erosion on heightfield arrays (typed, in place). Both passes only move material between cells, so the sum of
// heights is kept (up to float error). shortcut: closed borders (water and sediment never leave the grid), iteration
// based rather than time based; use a pipe-model solver with open borders if eroded edges look wrong.

const NB = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
const DIST = NB.map(([a, b]) => Math.hypot(a, b));

export type HydroOpts = { rain: number; capacity: number; erode: number; deposit: number; evaporation: number };

/** Per-cell 8-neighbor offsets (-1 = outside the grid), built once per grid size. */
function neighbors(nx: number, nz: number): Int32Array {
  const nb = new Int32Array(nx * nz * 8);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++)
    for (let n = 0; n < 8; n++) {
      const a = i + NB[n][0], b = k + NB[n][1];
      nb[(k * nx + i) * 8 + n] = a >= 0 && b >= 0 && a < nx && b < nz ? b * nx + a : -1;
    }
  return nb;
}

/**
 * Thermal weathering: wherever the drop to a neighbor exceeds the talus slope, `rate` of the excess (halved, so the pair
 * never overshoots) slides downhill, split by excess. Mask scales what leaves a cell. Returns the per-cell change.
 */
export function thermal(H: Float32Array, nx: number, nz: number, spacing: number, iterations: number, talusDeg: number, rate: number, mask: Float32Array | null): Float32Array {
  const nb = neighbors(nx, nz), n = nx * nz, dH = new Float32Array(n), total = new Float32Array(n), ex = new Float64Array(8);
  const lim = DIST.map((d) => Math.tan((Math.min(89.9, Math.max(0, talusDeg)) * Math.PI) / 180) * d * spacing);
  for (let it = 0; it < iterations; it++) {
    dH.fill(0);
    for (let c = 0; c < n; c++) {
      let sum = 0, mx = 0;
      for (let q = 0; q < 8; q++) {
        const o = nb[c * 8 + q];
        const e = o < 0 ? 0 : H[c] - H[o] - lim[q];
        ex[q] = e > 0 ? e : 0, sum += ex[q], mx = Math.max(mx, ex[q]);
      }
      if (sum <= 0) continue;
      const move = Math.min(1, rate) * mx * 0.5 * (mask ? mask[c] : 1);
      for (let q = 0; q < 8; q++) if (ex[q] > 0) dH[nb[c * 8 + q]] += (move * ex[q]) / sum;
      dH[c] -= move;
    }
    for (let c = 0; c < n; c++) (H[c] += dH[c]), (total[c] += dH[c]);
  }
  return total;
}

/**
 * Hydraulic erosion (Musgrave-style grid model): rain adds water; each cell sends water (and its suspended sediment) to
 * lower neighbors, at most half the steepest water-surface drop; the water moved sets the carrying capacity; excess
 * sediment is deposited, a shortfall erodes the bed (scaled by the mask, never below the lowest neighbor). Water then
 * evaporates and any sediment still suspended at the end is dropped where it is.
 */
export function hydraulic(H: Float32Array, nx: number, nz: number, iterations: number, o: HydroOpts, mask: Float32Array | null) {
  const nb = neighbors(nx, nz), n = nx * nz, W = new Float32Array(n), S = new Float32Array(n), dW = new Float32Array(n), dS = new Float32Array(n);
  const moved = new Float32Array(n), low = new Float32Array(n), flow = new Float32Array(n), change = new Float32Array(n), d = new Float64Array(8);
  for (let it = 0; it < iterations; it++) {
    for (let c = 0; c < n; c++) W[c] += o.rain;
    dW.fill(0), dS.fill(0);
    for (let c = 0; c < n; c++) {
      const t = H[c] + W[c];
      let sum = 0, mx = 0, lo = H[c];
      for (let q = 0; q < 8; q++) {
        const b = nb[c * 8 + q];
        if (b < 0) { d[q] = 0; continue; }
        lo = Math.min(lo, H[b]);
        const e = t - H[b] - W[b];
        d[q] = e > 0 ? e : 0, sum += d[q], mx = Math.max(mx, d[q]);
      }
      low[c] = lo;
      const out = Math.min(W[c], mx * 0.5);
      moved[c] = out;
      if (out <= 0) continue;
      const sOut = (S[c] * out) / W[c];
      for (let q = 0; q < 8; q++) if (d[q] > 0) {
        const b = nb[c * 8 + q], f = d[q] / sum;
        dW[b] += out * f, dS[b] += sOut * f;
      }
      dW[c] -= out, dS[c] -= sOut;
    }
    for (let c = 0; c < n; c++) {
      W[c] += dW[c], S[c] = Math.max(0, S[c] + dS[c]), flow[c] += moved[c];
      const cap = o.capacity * moved[c];
      let dh: number;
      if (S[c] > cap) dh = o.deposit * (S[c] - cap);
      else dh = -Math.min(o.erode * (cap - S[c]) * (mask ? mask[c] : 1), Math.max(0, (H[c] - low[c]) * 0.5));
      H[c] += dh, S[c] -= dh, change[c] += dh;
      W[c] *= 1 - o.evaporation;
    }
  }
  for (let c = 0; c < n; c++) (H[c] += S[c]), (change[c] += S[c]);
  // flow layer: water passed through each cell, log-scaled to [0,1]
  let fmax = 0;
  const unit = Math.max(o.rain * iterations, 1e-9);
  for (let c = 0; c < n; c++) fmax = Math.max(fmax, (flow[c] = Math.log1p(flow[c] / unit)));
  if (fmax > 0) for (let c = 0; c < n; c++) flow[c] /= fmax;
  return { flow, water: W, change };
}
