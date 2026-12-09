// Bowyer-Watson Delaunay triangulation in 2D.

/**
 * Triangulates 2D points; returns CCW index triples. Points closer than eps to an earlier point are skipped.
 * shortcut: O(n^2) cavity search over all triangles, fine for a few thousand points; add a walk/grid locator for more.
 */
export function delaunay(xy: [number, number][], eps = 1e-9): number[][] {
  const n = xy.length;
  if (n < 3) return [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of xy) x0 = Math.min(x0, x), y0 = Math.min(y0, y), x1 = Math.max(x1, x), y1 = Math.max(y1, y);
  const m = Math.max(x1 - x0, y1 - y0, 1e-9), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const V: [number, number][] = [...xy, [cx - 20 * m, cy - m], [cx + 20 * m, cy - m], [cx, cy + 20 * m]];
  type Tri = { v: [number, number, number]; x: number; y: number; r2: number };
  const mk = (a: number, b: number, c: number): Tri => {
    const [ax, ay] = V[a], [bx, by] = V[b], [qx, qy] = V[c];
    const d = 2 * (ax * (by - qy) + bx * (qy - ay) + qx * (ay - by)) || 1e-300;
    const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = qx * qx + qy * qy;
    const x = (a2 * (by - qy) + b2 * (qy - ay) + c2 * (ay - by)) / d, y = (a2 * (qx - bx) + b2 * (ax - qx) + c2 * (bx - ax)) / d;
    return { v: [a, b, c], x, y, r2: (ax - x) ** 2 + (ay - y) ** 2 };
  };
  let tris: Tri[] = [mk(n, n + 1, n + 2)];
  for (let p = 0; p < n; p++) {
    const [px, py] = V[p];
    const bad = tris.filter((t) => (px - t.x) ** 2 + (py - t.y) ** 2 < t.r2 * (1 - 1e-12));
    if (bad.some((t) => t.v.some((q) => Math.abs(V[q][0] - px) <= eps && Math.abs(V[q][1] - py) <= eps))) continue;
    const edges = new Map<string, [number, number]>();
    for (const t of bad)
      for (let k = 0; k < 3; k++) {
        const a = t.v[k], b = t.v[(k + 1) % 3];
        if (edges.has(b + ',' + a)) edges.delete(b + ',' + a);
        else edges.set(a + ',' + b, [a, b]);
      }
    const dead = new Set(bad);
    tris = tris.filter((t) => !dead.has(t));
    for (const [a, b] of edges.values()) tris.push(mk(a, b, p));
  }
  return tris.filter((t) => t.v.every((q) => q < n)).map((t) => t.v);
}
