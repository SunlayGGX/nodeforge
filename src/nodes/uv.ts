// Node pack: uv (registers node types at import time). Algorithms live in src/uv/uv.ts.
import type { Geometry } from '../core/geometry.ts';
import { defineSop, P, type CookContext } from '../core/scene.ts';
import { examples, buildObject } from '../core/examples.ts';
import { groupMask } from '../core/groups.ts';
import { registerIcon } from '../ui/icons.ts';
import { appendToObject, registerShelfTool } from '../ui/shelf_registry.ts';
import { autoSeams, flattenUV, fuseUV, islandPrims, packIslands, parseSeams, primVertexMask, readUV, seamVertexMask, splitPoints, uvIslands, writeUV } from '../uv/uv.ts';

type SopDef = Omit<Parameters<typeof defineSop>[0], 'inputs' | 'category'> & { category?: string };
const sop = (d: SopDef) => defineSop({ category: 'Texture', inputs: 1, minInputs: 1, icon: d.type, ...d });
const primMask = (g: Geometry, p: Record<string, any>, ctx: CookContext) => groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
const DEG = Math.PI / 180;

function flattenCook([src]: Geometry[], p: Record<string, any>, ctx: CookContext): Geometry {
  const g = src.clone(), use = primMask(g, p, ctx);
  const seams = p.method === 'auto' ? autoSeams(g, p.angle, use) : parseSeams(g, p.seams);
  const r = flattenUV(g, seams, use, p.padding);
  if (r.closed) ctx.warn(`${r.closed} island(s) have no boundary and fold over: add seams (or use Automatic seams)`);
  writeUV(g, r.uv);
  return g;
}
const flattenParms = (method: string) => [
  P.group({ help: 'Primitives to flatten; others keep their uv' }),
  P.menu('method', 'Seams', ['edges', 'auto'], { menuLabels: ['From Seam Edges', 'Automatic (by angle)'], default: method }),
  P.string('seams', 'Seam Edges', '', { help: 'Edges to cut: p0-1-2 (edges 0-1 and 1-2) and/or vertex groups such as "seams" from UV Auto Seam', hideWhen: (p) => p.method !== 'edges' }),
  P.float('angle', 'Chart Angle', 45, { min: 1, max: 90, help: "Charts grow while face normals stay within this angle of the chart's first face", hideWhen: (p) => p.method !== 'auto' }),
  P.float('padding', 'Padding', 0.01, { min: 0, max: 0.2 }),
];
const FLAT_HELP = 'Cuts the mesh along the seams, flattens every island with a least-squares conformal map (angle preserving, two pinned vertices per island) and packs the islands into the 0–1 square. Writes vertex uv.';
sop({ type: 'uvflatten', label: 'UV Flatten', parms: flattenParms('edges'), help: FLAT_HELP, cook: flattenCook });
sop({ type: 'uvunwrap', label: 'UV Unwrap', parms: flattenParms('auto'), help: FLAT_HELP + ' Seams default to automatic charts by angle.', cook: flattenCook });

sop({
  type: 'uvlayout', label: 'UV Layout',
  parms: [P.group(), P.float('padding', 'Padding', 0.01, { min: 0, max: 0.2 }), P.toggle('rotate', 'Rotate to Minimal Bounds', true), P.toggle('scale3d', 'Scale Islands by 3D Area', true)],
  help: 'Packs uv islands (prims connected through shared uvs) into the 0–1 square without overlap: each island can be scaled so its uv area follows its 3D area and turned to its smallest bounding box, then the boxes are shelf-packed with padding.',
  cook([src], p, ctx) {
    const g = src.clone(), uv = readUV(g), use = primMask(g, p, ctx);
    packIslands(g, uv, islandPrims(uvIslands(g, uv, 1e-5, use)), { padding: p.padding, rotate: p.rotate, scale3d: p.scale3d });
    writeUV(g, uv, primVertexMask(g, use));
    return g;
  },
});

sop({
  type: 'uvtransform', label: 'UV Transform',
  parms: [P.group(), P.vec2('t', 'Translate', [0, 0]), P.float('r', 'Rotate', 0), P.vec2('s', 'Scale', [1, 1]), P.vec2('p', 'Pivot', [0.5, 0.5])],
  help: 'Moves, rotates (degrees) and scales the uvs of a primitive group around a pivot.',
  cook([src], p, ctx) {
    const g = src.clone(), uv = readUV(g), c = Math.cos(p.r * DEG), s = Math.sin(p.r * DEG), vm = primVertexMask(g, primMask(g, p, ctx));
    for (let v = 0; v < vm.length; v++) {
      if (!vm[v]) continue;
      const x = (uv[v * 2] - p.p[0]) * p.s[0], y = (uv[v * 2 + 1] - p.p[1]) * p.s[1];
      uv[v * 2] = c * x - s * y + p.p[0] + p.t[0], uv[v * 2 + 1] = s * x + c * y + p.p[1] + p.t[1];
    }
    writeUV(g, uv, vm);
    return g;
  },
});

sop({
  type: 'uvfuse', label: 'UV Fuse',
  parms: [P.group(), P.float('dist', 'Distance', 0.001, { min: 0 })],
  help: 'Merges the uvs of vertices that share a point and lie within the distance of each other in uv space (to their average), closing small uv gaps.',
  cook([src], p, ctx) {
    const g = src.clone(), vm = primVertexMask(g, primMask(g, p, ctx));
    if (!g.vertexAttribs.uv) return ctx.warn('No vertex uv to fuse'), g;
    writeUV(g, fuseUV(g, readUV(g), Math.max(0, p.dist), vm), vm);
    return g;
  },
});

sop({
  type: 'uvautoseam', label: 'UV Auto Seam',
  parms: [P.group(), P.float('angle', 'Chart Angle', 45, { min: 1, max: 90 }), P.string('groupname', 'Seam Group', 'seams')],
  help: 'Finds seams: charts grow over connected faces while normals stay within the chart angle, and the edges between charts are written to a vertex (half-edge) group that UV Flatten reads as seam edges.',
  cook([src], p, ctx) {
    const g = src.clone(), name = String(p.groupname).trim();
    if (!name) throw new Error('Seam group name is empty');
    g.setGroup('vertex', name, seamVertexMask(g, autoSeams(g, p.angle, primMask(g, p, ctx))));
    return g;
  },
});

sop({
  type: 'uvquickshade', label: 'UV Quick Shade',
  parms: [P.vec2('uvscale', 'UV Repeat', [1, 1])],
  help: 'Previews uvs with a numbered checker texture in the Scene View (sets the detail attribute uvquickshade = repeat).',
  cook([src], p) {
    const g = src.clone();
    g.detail.uvquickshade = [p.uvscale[0], p.uvscale[1]];
    return g;
  },
});

sop({
  type: 'uvvisualize', label: 'UV Visualize',
  parms: [P.float('blend', 'Blend to UV Space', 1, { min: 0, max: 1 }), P.float('scale', 'UV Space Size', 1, { min: 0.01 }), P.toggle('colorislands', 'Color Islands', true)],
  help: 'Shows the uv layout in 3D: points are split along uv seams and moved toward (u, v, 0) by the blend amount. Optionally colors each uv island.',
  cook([src], p) {
    const g = src.vertexAttribs.uv ? splitPoints(src, 'uv', 1e-6, false) : src.clone(), uv = readUV(g), b = Math.min(1, Math.max(0, p.blend));
    const done = new Uint8Array(g.numPoints);
    let v = 0;
    for (const pr of g.prims)
      for (const pt of pr.pts) {
        if (!done[pt]) {
          done[pt] = 1;
          const t = [uv[v * 2] * p.scale, uv[v * 2 + 1] * p.scale, 0];
          for (let k = 0; k < 3; k++) g.P[pt * 3 + k] += (t[k] - g.P[pt * 3 + k]) * b;
        }
        v++;
      }
    if (p.colorislands) {
      const isl = uvIslands(g, uv), cd = g.addAttrib('prim', 'Cd', 3);
      isl.island.forEach((id, i) => { for (let k = 0; k < 3; k++) cd.data[i * 3 + k] = id < 0 ? 0.7 : 0.55 + 0.35 * Math.cos((id * 0.618034 + k / 3) * Math.PI * 2); });
    }
    return g;
  },
});

sop({
  type: 'vertexsplit', label: 'Vertex Split', category: 'Attribute',
  parms: [P.string('attribname', 'Attribute', 'uv'), P.float('tol', 'Tolerance', 0.001, { min: 0 }), P.toggle('promote', 'Promote to Point Attribute', true)],
  help: 'Splits points whose vertices have different values of a vertex attribute (beyond the tolerance), so each point has one value, and optionally promotes the attribute to points.',
  cook([src], p, ctx) {
    const name = String(p.attribname).trim();
    if (!src.vertexAttribs[name]) ctx.warn(`No vertex attribute "${name}"`);
    return splitPoints(src, name, Math.max(0, p.tol), p.promote);
  },
});

// ================================================================================ icons, shelf, example

const UVC = '#9df0a6';
registerIcon('uvflatten', '<path d="M4 8l8-4 8 4-8 4z"/><path d="M4 15h16v5H4z"/><path d="M12 12v3"/>', UVC);
registerIcon('uvunwrap', '<path d="M5 5h6v6H5zM13 5h6v6h-6zM5 13h6v6H5z"/><path d="M15 15l4 4M19 15v4h-4"/>', UVC);
registerIcon('uvlayout', '<rect x="3" y="3" width="18" height="18"/><path d="M5 5h7v5H5zM14 5h5v9h-5zM5 12h7v7H5z"/>', UVC);
registerIcon('uvtransform', '<rect x="4" y="4" width="10" height="10"/><path d="M13 17a6 6 0 0 0 6-6M17 9l2 2 2-2"/>', UVC);
registerIcon('uvfuse', '<path d="M4 6h6v6H4zM14 12h6v6h-6z"/><circle cx="12" cy="12" r="1.6"/>', UVC);
registerIcon('uvautoseam', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M12 4v16" stroke-dasharray="2 2"/>', UVC);
registerIcon('uvquickshade', '<path d="M4 4h8v8H4zM12 12h8v8h-8z" fill="#9df0a6" fill-opacity=".5"/><rect x="4" y="4" width="16" height="16"/>', UVC);
registerIcon('uvvisualize', '<path d="M3 17l6-10 6 10z"/><path d="M14 6h6v6h-6z"/><path d="M10 12h4"/>', UVC);
registerIcon('vertexsplit', '<circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/><path d="M4 6l5 6-5 6M20 6l-5 6 5 6"/>', UVC);

for (const [label, type] of [['UV Unwrap', 'uvunwrap'], ['UV Flatten', 'uvflatten'], ['UV Auto Seam', 'uvautoseam'], ['UV Layout', 'uvlayout'], ['UV Transform', 'uvtransform'], ['UV Fuse', 'uvfuse'], ['UV Quick Shade', 'uvquickshade'], ['UV Visualize', 'uvvisualize'], ['Vertex Split', 'vertexsplit']])
  registerShelfTool({ shelf: 'Texture', label, icon: type, requires: `sop/${type}`, run: (app) => void appendToObject(app, type) });
// the shelf creates vertex uv, as Houdini does, while the parm default stays point (see sop_model2.ts)
registerShelfTool({ shelf: 'Texture', label: 'UV Project', icon: 'uvproject', requires: 'sop/uvproject', run: (app) => void appendToObject(app, 'uvproject', { class: 'vertex' }) });

/** Seam loops that cut a torus (point u * rows + v) into one rectangle: a ring around the tube and a loop around the hole. */
export function torusSeams(rows: number, cols: number): string {
  const ring = Array.from({ length: rows + 1 }, (_, v) => v % rows), around = Array.from({ length: cols + 1 }, (_, u) => (u % cols) * rows);
  return `p${ring.join('-')} p${around.join('-')}`;
}

examples['UV unwrap'] = (s) => {
  buildObject(s, 'uv_torus', {
    torus1: { type: 'torus', x: 0, y: 0, parms: { rad: [1, 0.45], rows: 16, cols: 32 } },
    uvflatten1: { type: 'uvflatten', x: 0, y: 70, parms: { seams: torusSeams(16, 32) }, inputs: ['torus1'] },
    uvlayout1: { type: 'uvlayout', x: 0, y: 140, inputs: ['uvflatten1'] },
    uvquickshade1: { type: 'uvquickshade', x: 0, y: 210, parms: { uvscale: [2, 2] }, inputs: ['uvlayout1'] },
  }, { t: [-1.6, 1, 0] });
  buildObject(s, 'uv_box', {
    box1: { type: 'box', x: 0, y: 0, parms: { divs: [3, 3, 3] } },
    uvunwrap1: { type: 'uvunwrap', x: 0, y: 70, inputs: ['box1'] },
    normal1: { type: 'normal', x: 0, y: 140, parms: { type: 'vertex' }, inputs: ['uvunwrap1'] },
    uvquickshade1: { type: 'uvquickshade', x: 0, y: 210, inputs: ['normal1'] },
  }, { t: [1.8, 0.6, 0] }, { x: 200, y: 0 });
};
