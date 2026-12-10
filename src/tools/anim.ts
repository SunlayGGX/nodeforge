// Time and export tools: seamless loops, vertex animation textures (VAT) and flow maps.
import { Geometry } from '../core/geometry.ts';
import { defineSop, P, type Node, type Scene } from '../core/scene.ts';
import { type V3, add, dot, mul, norm, sub, v3 } from '../geo/vec.ts';
import { readUV } from '../uv/uv.ts';
import { CAT, download, polylines } from './common.ts';
import { encodePNG } from './png.ts';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const fileName = (s: string, def: string) => (s.split(/[\\/]/).pop() || def).replace(/[^\w.-]+/g, '_');

/** Linear blend of the float point attributes of two geometries with the same points (w = 0 gives a, 1 gives b). */
export function blendPoints(a: Geometry, b: Geometry, w: number): Geometry {
  const g = b.clone();
  for (const [k, at] of Object.entries(g.points)) {
    const o = a.points[k];
    if (!o || o.size !== at.size || at.type === 'string' || at.type === 'int' || k.startsWith('group:')) continue;
    for (let i = 0; i < at.data.length; i++) at.data[i] = o.data[i] + (at.data[i] - o.data[i]) * w;
  }
  return g;
}

// ================================================================================ make loop

defineSop({
  type: 'makeloop', label: 'Make Loop', category: CAT, icon: 'makeloop', inputs: 1, minInputs: 1,
  parms: [P.vec2('range', 'Frame Range', [1, 48]), P.float('blend', 'Blend Frames', 12, { min: 0 })],
  timeDependent: () => true,
  help: 'Turns an animated frame range into a seamless cycle: the output repeats with a period of (range length − blend frames), and over the first Blend Frames of each cycle it cross-fades from the animation one period later (the end of the range) into the start, so the last frame flows into the first. Point attributes (P, N, Cd …) are blended; the point count must not change over the range. Frames outside the range loop too.',
  cook(_, p, ctx) {
    const [a, b] = p.range as number[], B = Math.max(0, p.blend), T = b - a - B;
    if (!(T > 0)) throw new Error('The frame range must be longer than the blend');
    const ph = (((ctx.frame - a) % T) + T) % T, f = a + ph, cur = ctx.input(0, f) as Geometry;
    if (ph >= B) return cur;
    const late = ctx.input(0, f + T) as Geometry;
    if (late.numPoints !== cur.numPoints) {
      ctx.warn('The point count changes over the range: not blended');
      return cur;
    }
    return blendPoints(late, cur, ph / B);
  },
});

// ================================================================================ vertex animation textures

export type VatBake = { width: number; height: number; rows: number; frames: number; points: number; min: V3; max: V3; pos: Uint16Array; nrm: Uint8Array };

/**
 * Bakes per-frame point offsets from the first frame (16-bit, normalized to their bounds) and point normals (8-bit) into
 * RGBA texture data: point i of frame f is pixel (i % width, f·rows + floor(i / width)), rows from the top.
 */
// shortcut: soft-body mode only (constant point count) with 16-bit positions; add rigid-piece / fluid modes and float (EXR) output when engines need them
export function bakeVAT(frames: Geometry[], maxWidth = 4096): VatBake {
  const n = frames[0]?.numPoints ?? 0;
  if (!n) throw new Error('Nothing to bake: no points');
  if (frames.some((g) => g.numPoints !== n)) throw new Error('The point count changes over the range (VAT needs a constant topology)');
  const width = Math.min(n, maxWidth), rows = Math.ceil(n / width), height = rows * frames.length, rest = frames[0].P;
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const g of frames) for (let i = 0; i < n * 3; i++) (min[i % 3] = Math.min(min[i % 3], g.P[i] - rest[i])), (max[i % 3] = Math.max(max[i % 3], g.P[i] - rest[i]));
  const pos = new Uint16Array(width * height * 4), nrm = new Uint8Array(width * height * 4);
  frames.forEach((g, f) => {
    const N = g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals();
    for (let i = 0; i < n; i++) {
      const px = ((f * rows + Math.floor(i / width)) * width + (i % width)) * 4;
      for (let k = 0; k < 3; k++) {
        const span = max[k] - min[k];
        pos[px + k] = span > 0 ? Math.round(((g.P[i * 3 + k] - rest[i * 3 + k] - min[k]) / span) * 65535) : 0;
        nrm[px + k] = Math.round(clamp(N[i * 3 + k] * 0.5 + 0.5, 0, 1) * 255);
      }
      (pos[px + 3] = 65535), (nrm[px + 3] = 255);
    }
  });
  return { width, height, rows, frames: frames.length, points: n, min, max, pos, nrm };
}

function vatFrames(scene: Scene, node: Node): number[] {
  const [a, b] = scene.parm(node, 'range') as number[], out: number[] = [];
  for (let f = Math.round(a); f <= Math.round(b); f++) if (out.push(f) > 2000) throw new Error('Frame range too long (max 2000 frames)');
  if (!out.length) throw new Error('The frame range is empty');
  return out;
}

defineSop({
  type: 'vat', label: 'Vertex Animation Texture', category: CAT, icon: 'vat', inputs: 1, minInputs: 1, inputLabels: ['Animated Geometry'],
  parms: [
    P.button('export', 'Export Textures'), P.vec2('range', 'Frame Range', [1, 24]), P.int('maxwidth', 'Max Texture Width', 4096, { min: 1 }),
    P.string('basename', 'File Name', '$OS'),
  ],
  help: 'Vertex animation textures for game engines (soft-body mode: the point count must stay constant). Export Textures cooks the input over the frame range and downloads <name>_pos.png (16-bit RGBA: each point\'s offset from the first frame, normalized to the bounds), <name>_nrm.png (8-bit normals, n·0.5+0.5) and <name>.json (frames, fps, size, bounds). The SOP outputs the geometry with a point uv2 that addresses each point\'s pixel in frame 0; a shader adds frame × rows / height to v and decodes offset = min + rgb × (max − min). Precision note: 16-bit PNG gives (max − min) / 65535 steps, about 0.15 mm on a 10 m move; there is no float (EXR) output, so split huge motions into parts or use smaller ranges.',
  cook([src], p) {
    const g = src.clone(), n = g.numPoints, w = Math.max(1, Math.min(n, p.maxwidth)), rows = Math.ceil(n / w), frames = Math.max(1, Math.round(p.range[1]) - Math.round(p.range[0]) + 1);
    const uv2 = g.addAttrib('point', 'uv2', 3);
    for (let i = 0; i < n; i++) (uv2.data[i * 3] = ((i % w) + 0.5) / w), (uv2.data[i * 3 + 1] = (Math.floor(i / w) + 0.5) / (rows * frames));
    return g;
  },
  buttons: {
    export(node, scene) {
      const c = node.inputConn(0);
      if (!c) throw new Error('Connect the animated geometry');
      const fr = vatFrames(scene, node), geos = fr.map((f) => scene.cook(c.node, f, c.out) as Geometry);
      const v = bakeVAT(geos, Math.max(1, scene.parm(node, 'maxwidth'))), name = fileName(scene.parm(node, 'basename'), 'vat');
      download(`${name}_pos.png`, encodePNG(v.width, v.height, v.pos, 16), 'image/png');
      download(`${name}_nrm.png`, encodePNG(v.width, v.height, v.nrm, 8), 'image/png');
      const meta = {
        mode: 'softbody', frames: v.frames, startFrame: fr[0], fps: scene.fps, points: v.points, width: v.width, height: v.height, rowsPerFrame: v.rows,
        boundsMin: v.min, boundsMax: v.max, positions: 'offset from frame 0 = boundsMin + rgb * (boundsMax - boundsMin), 16-bit', normals: 'rgb * 2 - 1, 8-bit',
        rowOrder: 'top to bottom: frame f, point i at pixel (i % width, f * rowsPerFrame + floor(i / width))',
      };
      download(`${name}.json`, JSON.stringify(meta, null, 2), 'application/json');
    },
  },
});

// ================================================================================ flow map

/**
 * Flow per vertex in uv space (2 floats): near guide curves (within `radius`), the distance-weighted curve tangent,
 * mapped through the uv Jacobian of the vertex's corner and normalized, scaled by the falloff (1 on the curve, 0 at the radius).
 */
// shortcut: every point tests every guide segment (points × segments); index the segments when guides get long
export function flowField(g: Geometry, guides: Geometry, radius: number): Float64Array {
  const uv = readUV(g), out = new Float64Array(g.numVertices * 2), segs: [V3, V3, V3][] = [], R = Math.max(1e-9, radius);
  for (const pl of polylines(guides)) for (let k = 0; k + 1 < (pl.closed ? pl.pts.length + 1 : pl.pts.length); k++) {
    const a = pl.pts[k], b = pl.pts[(k + 1) % pl.pts.length], t = norm(sub(b, a));
    if (dot(t, t) > 0) segs.push([a, b, t]);
  }
  const flow3 = Array.from({ length: g.numPoints }, (_, i): [V3, number] => {
    const q = v3(g.P, i);
    let f: V3 = [0, 0, 0], ws = 0, best = 0;
    for (const [a, b, t] of segs) {
      const d = sub(b, a), s = clamp(dot(sub(q, a), d) / dot(d, d), 0, 1), e = sub(q, add(a, mul(d, s))), dist = Math.sqrt(dot(e, e));
      if (dist >= R) continue;
      const w = (1 - dist / R) ** 2;
      (f = add(f, mul(t, w))), (ws += w), (best = Math.max(best, w));
    }
    return [ws > 0 ? norm(f) : f, best];
  });
  let v = 0;
  g.prims.forEach((pr) => {
    const m = pr.pts.length;
    for (let k = 0; k < m; k++, v++) {
      const [f, s] = flow3[pr.pts[k]];
      if (!pr.closed || m < 3 || !s) continue;
      const o = v - k, i0 = o + k, i1 = o + ((k + 1) % m), i2 = o + ((k + m - 1) % m);
      const E1 = sub(v3(g.P, pr.pts[(k + 1) % m]), v3(g.P, pr.pts[k])), E2 = sub(v3(g.P, pr.pts[(k + m - 1) % m]), v3(g.P, pr.pts[k]));
      const du1 = uv[i1 * 2] - uv[i0 * 2], dv1 = uv[i1 * 2 + 1] - uv[i0 * 2 + 1], du2 = uv[i2 * 2] - uv[i0 * 2], dv2 = uv[i2 * 2 + 1] - uv[i0 * 2 + 1], det = du1 * dv2 - du2 * dv1;
      if (Math.abs(det) < 1e-20) continue;
      const Tu = mul(sub(mul(E1, dv2), mul(E2, dv1)), 1 / det), Tv = mul(sub(mul(E2, du1), mul(E1, du2)), 1 / det); // dP/du, dP/dv
      const a11 = dot(Tu, Tu), a12 = dot(Tu, Tv), a22 = dot(Tv, Tv), b1 = dot(Tu, f), b2 = dot(Tv, f), dd = a11 * a22 - a12 * a12;
      if (Math.abs(dd) < 1e-30) continue;
      const fu = (b1 * a22 - b2 * a12) / dd, fv = (a11 * b2 - a12 * b1) / dd, l = Math.hypot(fu, fv);
      if (l > 0) (out[v * 2] = (fu / l) * s), (out[v * 2 + 1] = (fv / l) * s);
    }
  });
  return out;
}

/** Rasterizes the vertex flow (2 per vertex) into an RGBA8 image in uv space: R = u, G = v (0.5 = no flow), rows from the top (v = 1). */
export function bakeFlowmap(g: Geometry, flow: ArrayLike<number>, res: number): Uint8Array {
  const uv = readUV(g), img = new Uint8Array(res * res * 4);
  for (let i = 0; i < res * res; i++) img.set([128, 128, 0, 255], i * 4);
  let o = 0;
  for (const pr of g.prims) {
    const m = pr.pts.length;
    if (pr.closed && m >= 3)
      for (let t = 1; t + 1 < m; t++) {
        const c = [o, o + t, o + t + 1], X = c.map((v) => uv[v * 2] * res - 0.5), Y = c.map((v) => (1 - uv[v * 2 + 1]) * res - 0.5);
        const den = (X[1] - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (Y[1] - Y[0]);
        if (Math.abs(den) < 1e-12) continue;
        for (let y = Math.max(0, Math.ceil(Math.min(...Y))); y <= Math.min(res - 1, Math.floor(Math.max(...Y))); y++)
          for (let x = Math.max(0, Math.ceil(Math.min(...X))); x <= Math.min(res - 1, Math.floor(Math.max(...X))); x++) {
            const b1 = ((x - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (y - Y[0])) / den, b2 = ((X[1] - X[0]) * (y - Y[0]) - (x - X[0]) * (Y[1] - Y[0])) / den, b0 = 1 - b1 - b2;
            if (b0 < -1e-9 || b1 < -1e-9 || b2 < -1e-9) continue;
            for (let k = 0; k < 2; k++) img[(y * res + x) * 4 + k] = Math.round(clamp((b0 * flow[c[0] * 2 + k] + b1 * flow[c[1] * 2 + k] + b2 * flow[c[2] * 2 + k]) * 0.5 + 0.5, 0, 1) * 255);
          }
      }
    o += m;
  }
  return img;
}

defineSop({
  type: 'flowmap', label: 'Flow Map', category: CAT, icon: 'flowmap', inputs: 2, minInputs: 2, inputLabels: ['Mesh with UVs', 'Guide Curves'],
  parms: [
    P.button('export', 'Export Flow Map PNG'), P.float('radius', 'Influence Radius', 2), P.toggle('visualize', 'Visualize as Color', true),
    P.int('res', 'Texture Resolution', 512, { min: 8, max: 4096 }), P.string('filename', 'File Name', 'flowmap_$OS.png'),
  ],
  help: 'Builds a flow map (for water, lava, wind on grass …) from guide curves drawn over a mesh with uvs: near the curves each vertex gets the curve direction (weighted by distance, fading to zero at the radius), converted into uv space through the surface\'s uv layout. Writes a vertex "flow" (u, v, 0) in -1..1 and, optionally, Cd in flow-map colors. Export Flow Map PNG rasterizes it into the 0–1 uv square (R = u, G = v, 0.5 = still).',
  cook([src, guides], p) {
    const g = src.clone();
    if (!readUV(g).some((x) => x !== 0)) throw new Error('The mesh needs uvs (e.g. Auto UV or UV Flatten first)');
    const f = flowField(g, guides, p.radius), fl = g.addAttrib('vertex', 'flow', 3);
    for (let v = 0; v < f.length / 2; v++) (fl.data[v * 3] = f[v * 2]), (fl.data[v * 3 + 1] = f[v * 2 + 1]);
    if (p.visualize) {
      const Cd = g.addAttrib('vertex', 'Cd', 3);
      for (let v = 0; v < f.length / 2; v++) (Cd.data[v * 3] = f[v * 2] * 0.5 + 0.5), (Cd.data[v * 3 + 1] = f[v * 2 + 1] * 0.5 + 0.5), (Cd.data[v * 3 + 2] = 0);
    }
    return g;
  },
  buttons: {
    export(node, scene) {
      const g = scene.cook(node) as Geometry, fl = g.vertexAttribs.flow;
      if (node.error || !fl) throw new Error(node.error ?? 'Nothing to export');
      const res = Math.max(8, Math.min(4096, scene.parm(node, 'res'))), flow = new Float64Array(fl.data.length / 3 * 2);
      for (let v = 0; v < flow.length / 2; v++) (flow[v * 2] = fl.data[v * 3]), (flow[v * 2 + 1] = fl.data[v * 3 + 1]);
      download(fileName(scene.parm(node, 'filename'), 'flow.png'), encodePNG(res, res, bakeFlowmap(g, flow, res), 8), 'image/png');
    },
  },
});
