// Quadric error metric edge-collapse simplification (Garland & Heckbert) on triangle meshes.

/**
 * Collapses edges until at most `target` triangles remain. `P` (flat xyz) is updated in place for surviving points.
 * With `lockBorder`, points on open boundaries never move. Returns the triangles, null where collapsed.
 */
export function qemReduce(P: number[], tris: number[][], target: number, lockBorder: boolean): (number[] | null)[] {
  const nv = P.length / 3, Q = new Float64Array(nv * 10);
  const T = tris.map((t) => t.slice()), aliveT = T.map(() => true);
  const vt: Set<number>[] = Array.from({ length: nv }, () => new Set());
  const pos = (i: number) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
  const normal = (a: number[], b: number[], c: number[]) => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  };
  T.forEach((t, ti) => {
    t.forEach((v) => vt[v].add(ti));
    const n = normal(pos(t[0]), pos(t[1]), pos(t[2])), l = Math.hypot(n[0], n[1], n[2]);
    if (!l) return;
    const [a, b, c] = [n[0] / l, n[1] / l, n[2] / l], p0 = pos(t[0]), d = -(a * p0[0] + b * p0[1] + c * p0[2]), w = l / 2;
    const K = [a * a, a * b, a * c, a * d, b * b, b * c, b * d, c * c, c * d, d * d];
    for (const v of t) for (let k = 0; k < 10; k++) Q[v * 10 + k] += K[k] * w;
  });
  const locked = new Uint8Array(nv), dead = new Uint8Array(nv), ver = new Uint32Array(nv);
  if (lockBorder) {
    const cnt = new Map<string, number>();
    for (const t of T) for (let k = 0; k < 3; k++) { const a = t[k], b = t[(k + 1) % 3], key = a < b ? a + ',' + b : b + ',' + a; cnt.set(key, (cnt.get(key) ?? 0) + 1); }
    for (const [key, c] of cnt) if (c === 1) for (const v of key.split(',')) locked[+v] = 1;
  }
  const err = (q: Float64Array, x: number[]) =>
    q[0] * x[0] * x[0] + 2 * q[1] * x[0] * x[1] + 2 * q[2] * x[0] * x[2] + 2 * q[3] * x[0] + q[4] * x[1] * x[1] + 2 * q[5] * x[1] * x[2] + 2 * q[6] * x[1] + q[7] * x[2] * x[2] + 2 * q[8] * x[2] + q[9];

  type Cand = { cost: number; u: number; v: number; vu: number; vv: number; x: number[] };
  const heap: Cand[] = [];
  const push = (c: Cand) => {
    heap.push(c);
    for (let i = heap.length - 1; i > 0; ) { const p = (i - 1) >> 1; if (heap[p].cost <= heap[i].cost) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].cost < heap[m].cost) m = l;
        if (r < heap.length && heap[r].cost < heap[m].cost) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  const consider = (u: number, v: number) => {
    if (locked[u] && locked[v]) return;
    const q = new Float64Array(10);
    for (let k = 0; k < 10; k++) q[k] = Q[u * 10 + k] + Q[v * 10 + k];
    const pu = pos(u), pv = pos(v);
    let x: number[] | null = locked[u] ? pu : locked[v] ? pv : null;
    if (!x) {
      // solve the 3x3 system for the optimal point; fall back to ends / midpoint when ill-conditioned
      const [a, b, c, d, e, f, g, h, i] = [q[0], q[1], q[2], q[1], q[4], q[5], q[2], q[5], q[7]];
      const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
      const L = Math.hypot(pu[0] - pv[0], pu[1] - pv[1], pu[2] - pv[2]);
      if (Math.abs(det) > 1e-12 * Math.max(1e-30, (a + e + i) ** 3)) {
        const r = [-q[3], -q[6], -q[8]];
        const s = [
          (r[0] * (e * i - f * h) - b * (r[1] * i - f * r[2]) + c * (r[1] * h - e * r[2])) / det,
          (a * (r[1] * i - f * r[2]) - r[0] * (d * i - f * g) + c * (d * r[2] - r[1] * g)) / det,
          (a * (e * r[2] - r[1] * h) - b * (d * r[2] - r[1] * g) + r[0] * (d * h - e * g)) / det,
        ];
        const mid = [(pu[0] + pv[0]) / 2, (pu[1] + pv[1]) / 2, (pu[2] + pv[2]) / 2];
        if (s.every(Number.isFinite) && Math.hypot(s[0] - mid[0], s[1] - mid[1], s[2] - mid[2]) <= L) x = s;
      }
      if (!x) {
        const mid = [(pu[0] + pv[0]) / 2, (pu[1] + pv[1]) / 2, (pu[2] + pv[2]) / 2];
        x = [pu, pv, mid].reduce((best, c) => (err(q, c) < err(q, best) ? c : best));
      }
    }
    push({ cost: err(q, x), u, v, vu: ver[u], vv: ver[v], x });
  };
  const edgesOf = (u: number) => {
    const nb = new Set<number>();
    for (const t of vt[u]) for (const w of T[t]) if (w !== u) nb.add(w);
    return nb;
  };
  for (let u = 0; u < nv; u++) for (const w of edgesOf(u)) if (u < w) consider(u, w);

  let alive = T.length;
  while (alive > target && heap.length) {
    const c = pop();
    const { u, v, x } = c;
    if (dead[u] || dead[v] || ver[u] !== c.vu || ver[v] !== c.vv) continue;
    // link condition: an interior edge has exactly 2 common neighbours (prevents non-manifold pinches)
    const nu = edgesOf(u), nv2 = edgesOf(v);
    if (!nu.has(v)) continue;
    let common = 0;
    for (const w of nu) if (nv2.has(w)) common++;
    let shared = 0;
    for (const t of vt[u]) if (vt[v].has(t)) shared++;
    if (common > shared) continue;
    // reject collapses that flip a surviving triangle
    let flips = false;
    for (const t of [...vt[u], ...vt[v]]) {
      const tri = T[t];
      if (tri.includes(u) && tri.includes(v)) continue;
      const before = normal(pos(tri[0]), pos(tri[1]), pos(tri[2]));
      const after = normal(...(tri.map((w) => (w === u || w === v ? x : pos(w))) as [number[], number[], number[]]));
      if (before[0] * after[0] + before[1] * after[1] + before[2] * after[2] <= 0) { flips = true; break; }
    }
    if (flips) continue;
    P[u * 3] = x[0], P[u * 3 + 1] = x[1], P[u * 3 + 2] = x[2];
    for (let k = 0; k < 10; k++) Q[u * 10 + k] += Q[v * 10 + k];
    locked[u] = locked[u] | locked[v];
    for (const t of vt[v]) {
      const tri = T[t];
      if (tri.includes(u)) {
        aliveT[t] = false, alive--;
        for (const w of tri) if (w !== v) vt[w].delete(t);
      } else {
        tri[tri.indexOf(v)] = u;
        vt[u].add(t);
      }
    }
    vt[v].clear();
    dead[v] = 1;
    ver[u]++;
    for (const w of edgesOf(u)) consider(u, w);
  }
  return T.map((t, i) => (aliveT[i] ? t : null));
}
