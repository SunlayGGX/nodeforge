// Bounding volume hierarchy over triangles (binned SAH build, flat typed arrays, stack traversal).

const LEAF = 4, BINS = 12;

export class BVH {
  /** 6 floats per node: min xyz, max xyz. */
  bounds: Float32Array;
  /** Inner node: index of the left child (right = left + 1). Leaf: first entry in `order`. */
  child: Int32Array;
  /** Triangles in a leaf (0 for inner nodes). */
  count: Int32Array;
  /** Triangle indices in leaf order. */
  order: Uint32Array;
  nodes = 1;
  /** Per ordered triangle: v0, edge1, edge2. */
  private tv: Float32Array;
  private stack = new Int32Array(512);
  // last hit (set by intersect)
  t = Infinity;
  u = 0;
  v = 0;
  tri = -1;

  /** `pos`: 9 floats per triangle. With `boxes` (min xyz, max xyz per primitive) it builds over those instead; then
   * only the build arrays are valid (intersect() is for triangle BVHs). `leaf`: max primitives per leaf. */
  constructor(pos: Float32Array, boxes?: Float32Array, leaf = LEAF) {
    const n = boxes ? boxes.length / 6 : pos.length / 9;
    const cen = new Float32Array(n * 3), tb = boxes ?? new Float32Array(n * 6);
    for (let i = 0; i < n; i++) {
      for (let a = 0; a < 3; a++) {
        if (!boxes) {
          const x = pos[i * 9 + a], y = pos[i * 9 + 3 + a], z = pos[i * 9 + 6 + a];
          tb[i * 6 + a] = Math.min(x, y, z);
          tb[i * 6 + 3 + a] = Math.max(x, y, z);
        }
        cen[i * 3 + a] = (tb[i * 6 + a] + tb[i * 6 + 3 + a]) / 2;
      }
    }
    this.order = Uint32Array.from({ length: n }, (_, i) => i);
    const maxNodes = Math.max(1, 2 * n);
    this.bounds = new Float32Array(maxNodes * 6);
    this.child = new Int32Array(maxNodes);
    this.count = new Int32Array(maxNodes);
    const ord = this.order, B = this.bounds;
    const binCnt = new Int32Array(BINS), binB = new Float32Array(BINS * 6), rightArea = new Float32Array(BINS), rightCnt = new Int32Array(BINS), acc = new Float32Array(6);
    const area = (b: Float32Array, k: number) => {
      const dx = b[k + 3] - b[k], dy = b[k + 4] - b[k + 1], dz = b[k + 5] - b[k + 2];
      return dx < 0 ? 0 : dx * dy + dy * dz + dz * dx;
    };
    const empty = (b: Float32Array, k: number) => { b[k] = b[k + 1] = b[k + 2] = Infinity; b[k + 3] = b[k + 4] = b[k + 5] = -Infinity; };
    const grow = (b: Float32Array, k: number, i: number) => {
      for (let a = 0; a < 3; a++) {
        if (tb[i * 6 + a] < b[k + a]) b[k + a] = tb[i * 6 + a];
        if (tb[i * 6 + 3 + a] > b[k + 3 + a]) b[k + 3 + a] = tb[i * 6 + 3 + a];
      }
    };
    const todo: number[] = [0, 0, n]; // node, start, end
    while (todo.length) {
      const end = todo.pop()!, start = todo.pop()!, node = todo.pop()!;
      empty(B, node * 6);
      let cmin0 = Infinity, cmin1 = Infinity, cmin2 = Infinity, cmax0 = -Infinity, cmax1 = -Infinity, cmax2 = -Infinity;
      for (let j = start; j < end; j++) {
        const i = ord[j];
        grow(B, node * 6, i);
        const x = cen[i * 3], y = cen[i * 3 + 1], z = cen[i * 3 + 2];
        if (x < cmin0) cmin0 = x; if (x > cmax0) cmax0 = x;
        if (y < cmin1) cmin1 = y; if (y > cmax1) cmax1 = y;
        if (z < cmin2) cmin2 = z; if (z > cmax2) cmax2 = z;
      }
      const cnt = end - start;
      const ext = [cmax0 - cmin0, cmax1 - cmin1, cmax2 - cmin2], cmin = [cmin0, cmin1, cmin2];
      const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
      if (cnt <= leaf || (ext[axis] <= 0 && leaf > 1)) { // leaf 1: coincident centroids split in half below
        this.child[node] = start;
        this.count[node] = cnt;
        continue;
      }
      // binned SAH along the longest centroid axis
      const scale = BINS / ext[axis];
      const binOf = (i: number) => Math.min(BINS - 1, ((cen[i * 3 + axis] - cmin[axis]) * scale) | 0);
      binCnt.fill(0);
      for (let b = 0; b < BINS; b++) empty(binB, b * 6);
      for (let j = start; j < end; j++) {
        const b = binOf(ord[j]);
        binCnt[b]++;
        grow(binB, b * 6, ord[j]);
      }
      empty(acc, 0);
      let rc = 0;
      for (let b = BINS - 1; b > 0; b--) {
        for (let a = 0; a < 3; a++) { acc[a] = Math.min(acc[a], binB[b * 6 + a]); acc[a + 3] = Math.max(acc[a + 3], binB[b * 6 + a + 3]); }
        rc += binCnt[b];
        rightCnt[b] = rc;
        rightArea[b] = area(acc, 0);
      }
      empty(acc, 0);
      let lc = 0, best = Infinity, split = -1;
      for (let b = 0; b < BINS - 1; b++) {
        for (let a = 0; a < 3; a++) { acc[a] = Math.min(acc[a], binB[b * 6 + a]); acc[a + 3] = Math.max(acc[a + 3], binB[b * 6 + a + 3]); }
        lc += binCnt[b];
        const cost = lc * area(acc, 0) + rightCnt[b + 1] * rightArea[b + 1];
        if (lc && rightCnt[b + 1] && cost < best) best = cost, split = b;
      }
      let mid = start;
      if (split >= 0) {
        for (let j = start; j < end; j++) if (binOf(ord[j]) <= split) { const t = ord[j]; ord[j] = ord[mid]; ord[mid++] = t; }
      }
      if (mid === start || mid === end) mid = (start + end) >> 1; // all centroids in one bin: split in half
      const left = this.nodes;
      this.nodes += 2;
      this.child[node] = left;
      this.count[node] = 0;
      todo.push(left, start, mid, left + 1, mid, end);
    }
    this.tv = new Float32Array(boxes ? 0 : n * 9);
    for (let j = 0; j < (boxes ? 0 : n); j++) {
      const s = ord[j] * 9, d = j * 9;
      for (let a = 0; a < 3; a++) {
        this.tv[d + a] = pos[s + a];
        this.tv[d + 3 + a] = pos[s + 3 + a] - pos[s + a];
        this.tv[d + 6 + a] = pos[s + 6 + a] - pos[s + a];
      }
    }
  }

  /** Nearest hit with t in (0, tmax). Sets t/u/v/tri (original triangle index); `anyHit` stops at the first one. */
  intersect(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tmax = Infinity, anyHit = false): boolean {
    if (!this.order.length) return false;
    const ix = 1 / (dx || 1e-20), iy = 1 / (dy || 1e-20), iz = 1 / (dz || 1e-20);
    const B = this.bounds, tv = this.tv, st = this.stack;
    const ax = axisOf(dx, dy, dz), neg = (ax === 0 ? dx : ax === 1 ? dy : dz) < 0;
    let best = tmax, hit = -1, bu = 0, bv = 0, sp = 0;
    st[sp++] = 0;
    while (sp) {
      const node = st[--sp], k = node * 6;
      let t0 = (B[k] - ox) * ix, t1 = (B[k + 3] - ox) * ix;
      let lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
      t0 = (B[k + 1] - oy) * iy; t1 = (B[k + 4] - oy) * iy;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      t0 = (B[k + 2] - oz) * iz; t1 = (B[k + 5] - oz) * iz;
      lo = Math.max(lo, t0 < t1 ? t0 : t1); hi = Math.min(hi, t0 < t1 ? t1 : t0);
      if (!(hi >= lo && hi > 0 && lo < best)) continue;
      const c = this.count[node];
      if (!c) {
        const l = this.child[node];
        // push the far child first so the near one is visited first
        const nearLeft = (B[l * 6 + ax] <= B[(l + 1) * 6 + ax]) !== neg;
        if (nearLeft) st[sp++] = l + 1, st[sp++] = l;
        else st[sp++] = l, st[sp++] = l + 1;
        continue;
      }
      for (let j = this.child[node], e = j + c; j < e; j++) {
        const q = j * 9;
        const e1x = tv[q + 3], e1y = tv[q + 4], e1z = tv[q + 5], e2x = tv[q + 6], e2y = tv[q + 7], e2z = tv[q + 8];
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-14 && det < 1e-14) continue;
        const inv = 1 / det;
        const tx = ox - tv[q], ty = oy - tv[q + 1], tz = oz - tv[q + 2];
        const u = (tx * px + ty * py + tz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > 0 && t < best) {
          best = t, hit = j, bu = u, bv = v;
          if (anyHit) { this.tri = this.order[j]; this.t = t; return true; }
        }
      }
    }
    if (hit < 0) return false;
    this.t = best;
    this.u = bu;
    this.v = bv;
    this.tri = this.order[hit];
    return true;
  }
}

/** Dominant axis of a direction (for front-to-back child ordering). */
function axisOf(dx: number, dy: number, dz: number): number {
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
  return ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
}
