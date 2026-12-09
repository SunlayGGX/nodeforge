// BSP-tree constructive solid geometry on convex polygons (the classic csg.js approach, iterative to avoid deep recursion).
import { type V3, dot, lerp, newell, norm, len } from './vec.ts';

type Plane = { n: V3; w: number };
export type CPoly = { v: V3[]; plane: Plane; src: number };

export function cpoly(v: V3[], src: number): CPoly | null {
  const n = newell(v);
  if (len(n) < 1e-20) return null;
  const u = norm(n);
  return { v, plane: { n: u, w: dot(u, v[0]) }, src };
}
const flipPoly = (p: CPoly): CPoly => ({ v: p.v.slice().reverse(), plane: { n: [-p.plane.n[0], -p.plane.n[1], -p.plane.n[2]], w: -p.plane.w }, src: p.src });

/** Splits `p` by `pl` into the four lists (coplanar polygons go to cf/cb by facing). */
function split(pl: Plane, p: CPoly, eps: number, cf: CPoly[], cb: CPoly[], f: CPoly[], b: CPoly[]) {
  let type = 0;
  const types = p.v.map((v) => {
    const t = dot(pl.n, v) - pl.w, k = t < -eps ? 2 : t > eps ? 1 : 0;
    type |= k;
    return k;
  });
  if (type === 0) (dot(pl.n, p.plane.n) > 0 ? cf : cb).push(p);
  else if (type === 1) f.push(p);
  else if (type === 2) b.push(p);
  else {
    const fv: V3[] = [], bv: V3[] = [];
    for (let i = 0; i < p.v.length; i++) {
      const j = (i + 1) % p.v.length, ti = types[i], tj = types[j], vi = p.v[i], vj = p.v[j];
      if (ti !== 2) fv.push(vi);
      if (ti !== 1) bv.push(vi);
      if ((ti | tj) === 3) {
        const t = (pl.w - dot(pl.n, vi)) / dot(pl.n, [vj[0] - vi[0], vj[1] - vi[1], vj[2] - vi[2]]), x = lerp(vi, vj, t);
        fv.push(x), bv.push(x);
      }
    }
    if (fv.length >= 3) f.push({ v: fv, plane: p.plane, src: p.src });
    if (bv.length >= 3) b.push({ v: bv, plane: p.plane, src: p.src });
  }
}

class BSP {
  plane: Plane | null = null;
  front: BSP | null = null;
  back: BSP | null = null;
  polys: CPoly[] = [];
  eps: number;
  constructor(eps: number, polys?: CPoly[]) {
    this.eps = eps;
    if (polys) this.build(polys);
  }
  nodes(): BSP[] {
    const out: BSP[] = [], st: BSP[] = [this];
    while (st.length) {
      const n = st.pop()!;
      out.push(n);
      if (n.front) st.push(n.front);
      if (n.back) st.push(n.back);
    }
    return out;
  }
  invert(): void {
    for (const n of this.nodes()) {
      n.polys = n.polys.map(flipPoly);
      if (n.plane) n.plane = { n: [-n.plane.n[0], -n.plane.n[1], -n.plane.n[2]], w: -n.plane.w };
      [n.front, n.back] = [n.back, n.front];
    }
  }
  /** Removes the parts of `polys` inside this solid. */
  clip(polys: CPoly[]): CPoly[] {
    const out: CPoly[] = [], st: [BSP, CPoly[]][] = [[this, polys]];
    while (st.length) {
      const [n, list] = st.pop()!;
      if (!n.plane) { out.push(...list); continue; }
      const f: CPoly[] = [], b: CPoly[] = [];
      for (const p of list) split(n.plane, p, this.eps, f, b, f, b);
      if (n.front) st.push([n.front, f]); else out.push(...f);
      if (n.back) st.push([n.back, b]);
    }
    return out;
  }
  clipTo(o: BSP): void {
    for (const n of this.nodes()) n.polys = o.clip(n.polys);
  }
  all(): CPoly[] {
    return this.nodes().flatMap((n) => n.polys);
  }
  build(polys: CPoly[]): void {
    const st: [BSP, CPoly[]][] = [[this, polys]];
    while (st.length) {
      const [n, list] = st.pop()!;
      if (!list.length) continue;
      n.plane ??= list[0].plane;
      const f: CPoly[] = [], b: CPoly[] = [];
      for (const p of list) split(n.plane, p, this.eps, n.polys, n.polys, f, b);
      if (f.length) st.push([(n.front ??= new BSP(this.eps)), f]);
      if (b.length) st.push([(n.back ??= new BSP(this.eps)), b]);
    }
  }
}

export type CsgOp = 'union' | 'intersect' | 'subtract';
/** Boolean of two closed polygon sets (outward CCW). `eps` is the plane thickness. */
export function csg(A: CPoly[], B: CPoly[], op: CsgOp, eps: number): CPoly[] {
  const a = new BSP(eps, A), b = new BSP(eps, B);
  if (op === 'union') {
    a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.all());
  } else if (op === 'subtract') {
    a.invert(); a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.all()); a.invert();
  } else {
    a.invert(); b.clipTo(a); b.invert(); a.clipTo(b); b.clipTo(a); a.build(b.all()); a.invert();
  }
  return a.all();
}

