// Render-time displacement for both engines: triangles whose material has graph.displacement are split into 4^level
// pieces and moved along their interpolated normals by the graph's value; normals are then re-smoothed over welded
// positions (cusp edges stay sharp). Shared edges split identically (dyadic barycentrics), so there are no cracks
// except across uv seams of texture displacement. No DOM.
import type { MaterialDesc } from '../nodes/mat.ts';
import { mxCompile, type MxCtx } from './mx.ts';
import type { RGeo, RenderScene } from './scene_export.ts';

const MAX_TRIS = 2_000_000;

export function displaceGeo(g: RGeo, mats: MaterialDesc[], img: MxCtx['img']): RGeo {
  const nt = g.mat.length, fns = mats.map((m) => (m.graph?.displacement ? mxCompile(m.graph.displacement) : null));
  let extra = 0;
  for (let i = 0; i < nt; i++) if (fns[g.mat[i]]) extra += 4 ** Math.max(0, Math.min(5, mats[g.mat[i]].dispLevel ?? 2)) - 1;
  if (!extra) return g;
  const cut = Math.max(0, Math.ceil(Math.log(Math.max(1, (nt + extra) / MAX_TRIS)) / Math.log(4))); // shortcut: levels drop to stay under MAX_TRIS
  const P: number[] = [], N: number[] = [], C: number[] = [], UV: number[] = [], M: number[] = [], O: number[] = [], V: number[] = [];
  const ON: number[] = []; // pre-displacement normals: the weld key keeps cusps sharp
  const ctx: MxCtx = { P: [0, 0, 0], N: [0, 0, 0], uv: [0, 0], Cd: [1, 1, 1], T: [0, 0, 0], B: [0, 0, 0], dattr: 0, img };
  const lerp3 = (a: ArrayLike<number>, s: number, w: number, u: number, v: number, k: number) => a[s + k] * w + a[s + 3 + k] * u + a[s + 6 + k] * v;
  for (let i = 0; i < nt; i++) {
    const f = fns[g.mat[i]], s = i * 9;
    if (!f) {
      for (let k = 0; k < 9; k++) P.push(g.pos[s + k]), N.push(g.nrm[s + k]), C.push(g.col[s + k]), ON.push(NaN), V.push(g.vel?.[s + k] ?? 0);
      for (let k = 0; k < 6; k++) UV.push(g.uv[i * 6 + k]);
      M.push(g.mat[i]), O.push(g.obj?.[i] ?? -1);
      continue;
    }
    const L = Math.max(0, Math.min(5, mats[g.mat[i]].dispLevel ?? 2) - cut), n = 2 ** L;
    // vertices on the barycentric grid, displaced once each
    const grid: number[][] = [];
    for (let a = 0; a <= n; a++) for (let b = 0; a + b <= n; b++) {
      const u = a / n, v = b / n, w = 1 - u - v;
      const p = [0, 1, 2].map((k) => lerp3(g.pos, s, w, u, v, k)), nr = [0, 1, 2].map((k) => lerp3(g.nrm, s, w, u, v, k));
      const l = Math.hypot(nr[0], nr[1], nr[2]) || 1;
      ctx.P = p, ctx.N = nr.map((x) => x / l), ctx.Cd = [0, 1, 2].map((k) => lerp3(g.col, s, w, u, v, k));
      ctx.uv = [0, 1].map((k) => g.uv[i * 6 + k] * w + g.uv[i * 6 + 2 + k] * u + g.uv[i * 6 + 4 + k] * v);
      ctx.dattr = g.dattr ? g.dattr[i * 3] * w + g.dattr[i * 3 + 1] * u + g.dattr[i * 3 + 2] * v : 0;
      const h = f(ctx)[0] || 0;
      grid.push([...p.map((x, k) => x + ctx.N[k] * h), ...ctx.N, ...ctx.Cd, ...ctx.uv, ...[0, 1, 2].map((k) => (g.vel ? lerp3(g.vel, s, w, u, v, k) : 0))]);
    }
    const id = (a: number, b: number) => (a * (2 * n + 3 - a)) / 2 + b; // index of (a, b) in the grid above
    const tri = (x: number, y: number, z: number) => {
      for (const q of [x, y, z]) {
        const r = grid[q];
        P.push(r[0], r[1], r[2]), ON.push(r[3], r[4], r[5]), N.push(r[3], r[4], r[5]), C.push(r[6], r[7], r[8]), UV.push(r[9], r[10]), V.push(r[11], r[12], r[13]);
      }
      M.push(g.mat[i]), O.push(g.obj?.[i] ?? -1);
    };
    for (let a = 0; a < n; a++) for (let b = 0; a + b < n; b++) {
      tri(id(a, b), id(a + 1, b), id(a, b + 1));
      if (a + b + 1 < n) tri(id(a + 1, b), id(a + 1, b + 1), id(a, b + 1));
    }
  }
  // smooth normals of the displaced triangles: area-weighted face normals summed per (position, original normal)
  const acc = new Map<string, number[]>(), keys: string[] = [];
  for (let t = 0; t < M.length; t++) {
    const s = t * 9;
    if (Number.isNaN(ON[s])) { keys.push('', '', ''); continue; }
    const e1 = [0, 1, 2].map((k) => P[s + 3 + k] - P[s + k]), e2 = [0, 1, 2].map((k) => P[s + 6 + k] - P[s + k]);
    const fn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (let j = 0; j < 3; j++) {
      const q = s + j * 3, key = `${P[q]},${P[q + 1]},${P[q + 2]},${ON[q]},${ON[q + 1]},${ON[q + 2]}`;
      const a = acc.get(key) ?? acc.set(key, [0, 0, 0]).get(key)!;
      a[0] += fn[0], a[1] += fn[1], a[2] += fn[2];
      keys.push(key);
    }
  }
  keys.forEach((key, j) => {
    const a = key && acc.get(key);
    if (!a) return;
    const l = Math.hypot(a[0], a[1], a[2]);
    if (l > 0) N[j * 3] = a[0] / l, N[j * 3 + 1] = a[1] / l, N[j * 3 + 2] = a[2] / l;
  });
  return {
    ...g, pos: Float32Array.from(P), nrm: Float32Array.from(N), col: Float32Array.from(C), uv: Float32Array.from(UV), mat: Int32Array.from(M),
    obj: Int32Array.from(O), vel: g.vel ? Float32Array.from(V) : undefined, dattr: undefined,
  };
}

/** The scene with every geometry (world and payloads) displaced; the same object when nothing displaces. */
export function displaceScene(rs: RenderScene, img: MxCtx['img']): RenderScene {
  if (!rs.materials.some((m) => m.graph?.displacement)) return rs;
  return { ...rs, ...displaceGeo(rs, rs.materials, img), protos: rs.protos?.map((p) => displaceGeo(p, rs.materials, img)) };
}
