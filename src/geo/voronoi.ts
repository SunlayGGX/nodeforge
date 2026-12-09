// Voronoi cells of a closed polygon mesh: clip by bisector half-spaces (Sutherland-Hodgman) and cap each cut.
import { type V3, dist, dot, sub } from './vec.ts';

export type CellPoly = { v: V3[]; src: number; cap: boolean };

const key = (p: V3) => p[0] + ',' + p[1] + ',' + p[2];
const before = (a: V3, b: V3) => a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])));

/**
 * Clips a closed polygon set to the half-space dot(n,x) <= w and caps the opening with polygons built from the cut loops.
 * Intersections are computed from canonically ordered endpoints, so shared edges produce bit-identical points
 * and loops can be chained by exact keys.
 * shortcut: each cut loop becomes its own cap; nested loops (a cut through a hole) give overlapping caps. Upgrade with a 2D polygon-with-holes cap.
 */
export function clipClosed(polys: CellPoly[], n: V3, w: number, eps: number): CellPoly[] {
  const out: CellPoly[] = [];
  const onPlane = new Map<string, V3>(); // directed on-plane edges "a|b" -> b
  const edges: [V3, V3][] = [];
  for (const poly of polys) {
    const s = poly.v.map((p) => dot(n, p) - w);
    if (s.every((d) => d <= eps)) out.push(poly);
    else if (s.every((d) => d >= -eps)) continue;
    else {
      const v: V3[] = [];
      for (let i = 0; i < poly.v.length; i++) {
        const j = (i + 1) % poly.v.length, a = poly.v[i], b = poly.v[j];
        if (s[i] <= eps) v.push(a);
        if ((s[i] < -eps && s[j] > eps) || (s[i] > eps && s[j] < -eps)) {
          const [p, q, sp, sq] = before(a, b) ? [a, b, s[i], s[j]] : [b, a, s[j], s[i]];
          const t = sp / (sp - sq);
          v.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
        }
      }
      if (v.length >= 3) out.push({ v, src: poly.src, cap: poly.cap });
    }
  }
  // edges lying on the plane; unmatched ones bound the openings
  for (const poly of out)
    for (let i = 0; i < poly.v.length; i++) {
      const a = poly.v[i], b = poly.v[(i + 1) % poly.v.length];
      if (Math.abs(dot(n, a) - w) <= eps && Math.abs(dot(n, b) - w) <= eps) onPlane.set(key(a) + '|' + key(b), b), edges.push([a, b]);
    }
  const next = new Map<string, V3>(), pos = new Map<string, V3>();
  for (const [a, b] of edges)
    if (!onPlane.has(key(b) + '|' + key(a))) next.set(key(b), a), pos.set(key(b), b); // cap runs opposite to the cut edge
  while (next.size) {
    const start = next.keys().next().value!, loop: V3[] = [];
    for (let k: string | undefined = start; k !== undefined && next.has(k); ) {
      loop.push(pos.get(k)!);
      const nx: V3 = next.get(k)!;
      next.delete(k);
      k = key(nx);
    }
    if (loop.length >= 3) out.push({ v: loop, src: -1, cap: true });
  }
  return out;
}

/** One cell (polygon soup) per site; empty cells are returned as empty arrays. */
export function voronoiCells(polys: CellPoly[], sites: V3[], eps: number): CellPoly[][] {
  return sites.map((si, i) => {
    let cell = polys;
    const maxR = () => cell.reduce((m, p) => p.v.reduce((mm, v) => Math.max(mm, dist(v, si)), m), 0);
    let R = maxR();
    const order = sites.map((_, j) => j).filter((j) => j !== i).sort((a, b) => dist(sites[a], si) - dist(sites[b], si));
    for (const j of order) {
      const d = dist(sites[j], si);
      if (d / 2 > R + eps) break; // farther bisectors cannot touch the cell
      if (d <= eps) {
        if (j < i) return []; // duplicate site: the first one owns the cell
        continue;
      }
      const nn = sub(sites[j], si).map((x) => x / d) as V3;
      cell = clipClosed(cell, nn, dot(nn, si) + d / 2, eps);
      if (!cell.length) return [];
      R = maxR();
    }
    return cell;
  });
}
