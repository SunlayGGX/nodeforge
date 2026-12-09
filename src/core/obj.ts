import { Geometry } from './geometry.ts';

/** Parses Wavefront OBJ positions, faces (f) and polylines (l). Texture coords/normals are ignored. */
export function parseOBJ(text: string): Geometry {
  const g = new Geometry();
  text.split(/\r?\n/).forEach((line, ln) => {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'v') {
      const [x, y, z] = t.slice(1, 4).map(Number);
      if (![x, y, z].every(Number.isFinite)) throw new Error(`OBJ line ${ln + 1}: bad vertex`);
      g.addPoint(x, y, z);
    } else if (t[0] === 'f' || t[0] === 'l') {
      const pts = t.slice(1).map((tok) => {
        const i = parseInt(tok.split('/')[0], 10);
        const idx = i < 0 ? g.numPoints + i : i - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= g.numPoints) throw new Error(`OBJ line ${ln + 1}: bad index "${tok}"`);
        return idx;
      });
      if (pts.length >= (t[0] === 'f' ? 3 : 2)) g.addPrim(pts, t[0] === 'f');
    }
  });
  return g;
}

export function toOBJ(geo: Geometry): string {
  const g = geo.unpack();
  const out = ['# Nodeforge OBJ export'];
  const P = g.P;
  for (let i = 0; i < P.length; i += 3) out.push(`v ${P[i]} ${P[i + 1]} ${P[i + 2]}`);
  for (const p of g.prims) out.push((p.closed ? 'f ' : 'l ') + p.pts.map((i) => i + 1).join(' '));
  return out.join('\n') + '\n';
}
