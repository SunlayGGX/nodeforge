// Core SOPs: generators, basic modifiers, and network-structure nodes (subnet, solver, for-each …).
import { Matrix4, Quaternion, Vector3 } from 'three';
import { Geometry } from '../core/geometry.ts';
import { composeSRT, defineSop, P, type CookContext, type Node, type Scene } from '../core/scene.ts';
import { noise3, rand, rng, runSnippet } from '../core/expr.ts';
import { affectedPoints, groupMask, pointsOfPrims } from '../core/groups.ts';
import { readGeometryFile } from '../core/fileio.ts';

const TAU = Math.PI * 2;
const usesTime = (code: string) => /@(Frame|Time)\b|\$F\b|\$T\b/.test(code);
const CLS = ['point', 'prim'];
const CLS_LABELS = ['Points', 'Primitives'];

/** Adds a point copying every attribute of point `from` (same geometry), with a new position. */
export function copyPoint(g: Geometry, from: number, x: number, y: number, z: number): number {
  const i = g.addPoint(x, y, z);
  for (const [k, a] of Object.entries(g.points)) if (k !== 'P') for (let t = 0; t < a.size; t++) a.data[i * a.size + t] = a.data[from * a.size + t];
  return i;
}
export function copyPrimAttribs(g: Geometry, from: number, to: number): void {
  for (const a of Object.values(g.primAttribs)) for (let t = 0; t < a.size; t++) a.data[to * a.size + t] = a.data[from * a.size + t];
}
/** Sets the vertex attributes of the last added prim from flat vertices `from` (one per vertex of that prim). */
export function copyLastVertices(g: Geometry, from: number[]): void {
  for (const a of Object.values(g.vertexAttribs)) {
    const base = a.data.length / a.size - from.length;
    from.forEach((f, k) => { for (let t = 0; t < a.size; t++) a.data[(base + k) * a.size + t] = a.data[f * a.size + t]; });
  }
}

// ================================================================================ Generate

defineSop({
  type: 'box', label: 'Box', category: 'Primitive', inputs: 0, icon: 'box',
  parms: [P.vec3('size', 'Size', [1, 1, 1]), P.vec3('t', 'Center', [0, 0, 0]), P.float('scale', 'Uniform Scale', 1), P.vec3('divs', 'Axis Divisions', [2, 2, 2], { help: 'Points along each axis (2 = a simple box)' })],
  help: 'Creates a box, optionally subdivided along each axis.',
  cook(_, p) {
    const g = new Geometry();
    const d = p.divs.map((v: number) => Math.max(2, Math.round(v)));
    const s = p.size.map((v: number) => v * p.scale);
    if (d.every((v: number) => v === 2)) {
      for (let i = 0; i < 8; i++) g.addPoint(p.t[0] + (i & 1 ? 0.5 : -0.5) * s[0], p.t[1] + (i & 2 ? 0.5 : -0.5) * s[1], p.t[2] + (i & 4 ? 0.5 : -0.5) * s[2]);
      for (const f of [[0, 2, 3, 1], [4, 5, 7, 6], [0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3]]) g.addPrim(f);
      return g;
    }
    // subdivided box: one grid per face, shared points fused by key
    const ids = new Map<string, number>();
    const pt = (i: number, j: number, k: number) => {
      const key = `${i},${j},${k}`;
      let id = ids.get(key);
      if (id === undefined) ids.set(key, (id = g.addPoint(p.t[0] + (i / (d[0] - 1) - 0.5) * s[0], p.t[1] + (j / (d[1] - 1) - 0.5) * s[1], p.t[2] + (k / (d[2] - 1) - 0.5) * s[2])));
      return id;
    };
    const face = (axis: number, side: number, flip: boolean) => {
      const [u, v] = [0, 1, 2].filter((a) => a !== axis);
      for (let a = 0; a < d[u] - 1; a++)
        for (let b = 0; b < d[v] - 1; b++) {
          const at = (aa: number, bb: number) => { const c = [0, 0, 0]; c[axis] = side ? d[axis] - 1 : 0; c[u] = aa; c[v] = bb; return pt(c[0], c[1], c[2]); };
          const q = [at(a, b), at(a + 1, b), at(a + 1, b + 1), at(a, b + 1)];
          g.addPrim(flip ? q.reverse() : q);
        }
    };
    face(0, 0, true); face(0, 1, false); face(1, 0, false); face(1, 1, true); face(2, 0, true); face(2, 1, false);
    return g;
  },
});

defineSop({
  type: 'grid', label: 'Grid', category: 'Primitive', inputs: 0, icon: 'grid',
  parms: [P.menu('orient', 'Orientation', ['zx', 'xy', 'yz'], { menuLabels: ['ZX Plane', 'XY Plane', 'YZ Plane'] }), P.vec2('size', 'Size', [10, 10]), P.vec3('t', 'Center', [0, 0, 0]), P.int('rows', 'Rows', 10), P.int('cols', 'Columns', 10)],
  help: 'A flat grid of quads.',
  cook(_, p) {
    const g = new Geometry();
    const rows = Math.max(2, p.rows), cols = Math.max(2, p.cols);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const a = (c / (cols - 1) - 0.5) * p.size[0], b = (r / (rows - 1) - 0.5) * p.size[1];
        const v = p.orient === 'xy' ? [a, -b, 0] : p.orient === 'yz' ? [0, a, -b] : [a, 0, b];
        g.addPoint(p.t[0] + v[0], p.t[1] + v[1], p.t[2] + v[2]);
      }
    for (let r = 0; r < rows - 1; r++)
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c;
        g.addPrim([a, a + cols, a + cols + 1, a + 1]);
      }
    return g;
  },
});

defineSop({
  type: 'sphere', label: 'Sphere', category: 'Primitive', inputs: 0, icon: 'sphere',
  parms: [P.menu('type', 'Primitive Type', ['polymesh', 'polygon'], { menuLabels: ['Polygon Mesh (UV)', 'Polygon (Icosahedron)'] }), P.vec3('rad', 'Radius', [1, 1, 1]), P.vec3('t', 'Center', [0, 0, 0]), P.float('scale', 'Uniform Scale', 1), P.int('rows', 'Rows', 13, { hideWhen: (p) => p.type !== 'polymesh' }), P.int('cols', 'Columns', 24, { hideWhen: (p) => p.type !== 'polymesh' }), P.int('freq', 'Frequency', 2, { hideWhen: (p) => p.type !== 'polygon' })],
  help: 'UV sphere or geodesic (subdivided icosahedron) sphere.',
  cook(_, p) {
    const g = new Geometry();
    const R = p.rad.map((v: number) => v * p.scale), [cx, cy, cz] = p.t;
    if (p.type === 'polygon') return geodesic(Math.max(1, Math.min(7, p.freq)), R, p.t);
    const rows = Math.max(3, p.rows - 1), cols = Math.max(3, p.cols);
    const top = g.addPoint(cx, cy + R[1], cz);
    for (let r = 1; r < rows; r++) {
      const th = (Math.PI * r) / rows, rr = Math.sin(th);
      for (let c = 0; c < cols; c++) g.addPoint(cx + rr * Math.cos((TAU * c) / cols) * R[0], cy + Math.cos(th) * R[1], cz + rr * Math.sin((TAU * c) / cols) * R[2]);
    }
    const bot = g.addPoint(cx, cy - R[1], cz);
    const ring = (r: number, c: number) => 1 + (r - 1) * cols + (c % cols);
    for (let c = 0; c < cols; c++) {
      g.addPrim([top, ring(1, c + 1), ring(1, c)]);
      for (let r = 1; r < rows - 1; r++) g.addPrim([ring(r, c), ring(r, c + 1), ring(r + 1, c + 1), ring(r + 1, c)]);
      g.addPrim([ring(rows - 1, c), ring(rows - 1, c + 1), bot]);
    }
    return g;
  },
});

function geodesic(freq: number, R: number[], t: number[]): Geometry {
  const g = new Geometry();
  const f = (1 + Math.sqrt(5)) / 2;
  let verts = [[-1, f, 0], [1, f, 0], [-1, -f, 0], [1, -f, 0], [0, -1, f], [0, 1, f], [0, -1, -f], [0, 1, -f], [f, 0, -1], [f, 0, 1], [-f, 0, -1], [-f, 0, 1]].map((v) => new Vector3(...v).normalize());
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let it = 1; it < freq; it++) {
    const mid = new Map<string, number>();
    const m = (a: number, b: number) => {
      const k = a < b ? a + ',' + b : b + ',' + a;
      let i = mid.get(k);
      if (i === undefined) mid.set(k, (i = verts.push(verts[a].clone().add(verts[b]).normalize()) - 1));
      return i;
    };
    faces = faces.flatMap(([a, b, c]) => { const ab = m(a, b), bc = m(b, c), ca = m(c, a); return [[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]]; });
  }
  for (const v of verts) g.addPoint(t[0] + v.x * R[0], t[1] + v.y * R[1], t[2] + v.z * R[2]);
  for (const fc of faces) g.addPrim(fc);
  return g;
}

defineSop({
  type: 'tube', label: 'Tube', category: 'Primitive', inputs: 0, icon: 'tube',
  parms: [P.float('rad1', 'Radius Top', 0.5), P.float('rad2', 'Radius Bottom', 0.5), P.float('height', 'Height', 1), P.vec3('t', 'Center', [0, 0, 0]), P.int('rows', 'Rows', 2), P.int('cols', 'Columns', 24), P.toggle('cap', 'End Caps', true)],
  help: 'A cylinder or cone.',
  cook(_, p) {
    const g = new Geometry();
    const rows = Math.max(2, p.rows), cols = Math.max(3, p.cols), [cx, cy, cz] = p.t;
    for (let r = 0; r < rows; r++) {
      const u = r / (rows - 1), rad = p.rad1 + (p.rad2 - p.rad1) * u;
      for (let c = 0; c < cols; c++) g.addPoint(cx + rad * Math.cos((TAU * c) / cols), cy + p.height * (0.5 - u), cz + rad * Math.sin((TAU * c) / cols));
    }
    const at = (r: number, c: number) => r * cols + (c % cols);
    for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols; c++) g.addPrim([at(r, c), at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]);
    if (p.cap) {
      g.addPrim(Array.from({ length: cols }, (_, c) => at(0, cols - c)));
      g.addPrim(Array.from({ length: cols }, (_, c) => at(rows - 1, c)));
    }
    return g;
  },
});

defineSop({
  type: 'torus', label: 'Torus', category: 'Primitive', inputs: 0, icon: 'torus',
  parms: [P.vec2('rad', 'Radius', [1, 0.3]), P.vec3('t', 'Center', [0, 0, 0]), P.int('rows', 'Rows', 12), P.int('cols', 'Columns', 24)],
  help: 'A donut.',
  cook(_, p) {
    const g = new Geometry();
    const rows = Math.max(3, p.rows), cols = Math.max(3, p.cols), [cx, cy, cz] = p.t, [R, r] = p.rad;
    for (let u = 0; u < cols; u++)
      for (let v = 0; v < rows; v++) {
        const a = (TAU * u) / cols, b = (TAU * v) / rows, d = R + r * Math.cos(b);
        g.addPoint(cx + d * Math.cos(a), cy + r * Math.sin(b), cz + d * Math.sin(a));
      }
    const at = (u: number, v: number) => (u % cols) * rows + (v % rows);
    for (let u = 0; u < cols; u++) for (let v = 0; v < rows; v++) g.addPrim([at(u, v), at(u, v + 1), at(u + 1, v + 1), at(u + 1, v)]);
    return g;
  },
});

defineSop({
  type: 'line', label: 'Line', category: 'Primitive', inputs: 0, icon: 'line',
  parms: [P.vec3('origin', 'Origin', [0, 0, 0]), P.vec3('dir', 'Direction', [0, 1, 0]), P.float('dist', 'Length', 1), P.int('points', 'Points', 2)],
  help: 'A straight polyline.',
  cook(_, p) {
    const g = new Geometry();
    const n = Math.max(2, p.points), d = new Vector3(...p.dir).normalize().multiplyScalar(p.dist);
    g.addPrim(Array.from({ length: n }, (_, i) => g.addPoint(p.origin[0] + (d.x * i) / (n - 1), p.origin[1] + (d.y * i) / (n - 1), p.origin[2] + (d.z * i) / (n - 1))), false);
    return g;
  },
});

defineSop({
  type: 'circle', label: 'Circle', category: 'Primitive', inputs: 0, icon: 'circle',
  parms: [P.menu('type', 'Primitive Type', ['poly', 'polyline'], { menuLabels: ['Polygon', 'Open Polyline'] }), P.menu('orient', 'Orientation', ['zx', 'xy', 'yz'], { menuLabels: ['ZX Plane', 'XY Plane', 'YZ Plane'] }), P.vec2('rad', 'Radius', [1, 1]), P.vec3('t', 'Center', [0, 0, 0]), P.int('divs', 'Divisions', 12), P.toggle('arc', 'Arc', false), P.vec2('angle', 'Arc Angles', [0, 360], { hideWhen: (p) => !p.arc })],
  help: 'A circle, polygon or arc.',
  cook(_, p) {
    const g = new Geometry();
    const n = Math.max(3, p.divs);
    const a0 = p.arc ? (p.angle[0] * Math.PI) / 180 : 0, a1 = p.arc ? (p.angle[1] * Math.PI) / 180 : TAU;
    const count = p.arc ? n + 1 : n;
    const pts = Array.from({ length: count }, (_, i) => {
      // decreasing angle = CCW seen from the plane normal (+Y for ZX)
      const a = -(a0 + ((a1 - a0) * i) / n), x = Math.cos(a) * p.rad[0], y = Math.sin(a) * p.rad[1];
      const v = p.orient === 'xy' ? [x, -y, 0] : p.orient === 'yz' ? [0, x, -y] : [x, 0, y];
      return g.addPoint(p.t[0] + v[0], p.t[1] + v[1], p.t[2] + v[2]);
    });
    g.addPrim(pts, p.type === 'poly' && !p.arc);
    return g;
  },
});

defineSop({
  type: 'file', label: 'File', category: 'Import', inputs: 0, icon: 'file',
  parms: [P.file('file', 'Geometry File', '', { help: 'Loaded with the Load button and embedded in the scene (browsers cannot read disk paths). The format is detected from the content.' })],
  help: 'Loads geometry from a file embedded in the scene. OBJ is always available; other formats register readers in src/core/fileio.ts.',
  cook(_, p) {
    if (!p.file) throw new Error('No file loaded: use the Load button');
    return readGeometryFile(p.file);
  },
});

// ================================================================================ Modify

defineSop({
  type: 'xform', label: 'Transform', category: 'Manipulate', inputs: 1, minInputs: 1, icon: 'xform',
  parms: [P.group(), P.menu('grouptype', 'Group Type', CLS, { menuLabels: CLS_LABELS }), P.vec3('t', 'Translate', [0, 0, 0]), P.vec3('r', 'Rotate', [0, 0, 0]), P.vec3('s', 'Scale', [1, 1, 1]), P.vec3('shear', 'Shear', [0, 0, 0]), P.float('scale', 'Uniform Scale', 1), P.vec3('p', 'Pivot Translate', [0, 0, 0]), P.toggle('invertxform', 'Invert Transformation', false)],
  help: 'Moves, rotates and scales geometry (or a group of it).',
  cook([src], p, ctx) {
    let m = composeSRT(p.t, p.r, p.s.map((v: number) => v * p.scale), p.p);
    if (p.shear.some((v: number) => v)) m = m.multiply(new Matrix4().makeShear(p.shear[0], 0, p.shear[1], 0, p.shear[2], 0));
    if (p.invertxform) m = m.invert();
    const g = src.clone();
    if (!p.group) return g.transform(m);
    const mask = affectedPoints(g, p.grouptype, p.group, ctx.frame, ctx.time);
    const sub = new Geometry();
    sub.points.P.data = g.P.slice();
    if (g.points.N) sub.points.N = { size: 3, data: g.points.N.data.slice() };
    sub.transform(m);
    for (let i = 0; i < mask.length; i++)
      if (mask[i]) for (let k = 0; k < 3; k++) {
        g.P[i * 3 + k] = sub.P[i * 3 + k];
        if (g.points.N) g.points.N.data[i * 3 + k] = sub.points.N.data[i * 3 + k];
      }
    return g;
  },
});

defineSop({
  type: 'merge', label: 'Merge', category: 'Utility', inputs: Infinity, icon: 'merge',
  parms: [], help: 'Combines all inputs into one geometry.',
  cook: (inputs) => Geometry.merge(inputs),
});

defineSop({
  type: 'switch', label: 'Switch', category: 'Utility', inputs: Infinity, icon: 'switch',
  parms: [P.int('input', 'Select Input', 0)], help: 'Passes through one of its inputs (0-based index; expressions welcome).',
  cook: (inputs, p) => (inputs.length ? inputs[Math.min(inputs.length - 1, Math.max(0, p.input))] : new Geometry()),
});

defineSop({
  type: 'null', label: 'Null', category: 'Utility', inputs: 1, icon: 'null',
  parms: [], help: 'Does nothing; a stable named reference point (e.g. OUT).', cook: ([src]) => src,
});

defineSop({
  type: 'copytopoints', label: 'Copy to Points', category: 'Copy', inputs: 2, minInputs: 2, inputLabels: ['Geometry to copy', 'Target points'], icon: 'copy',
  parms: [P.string('targetgroup', 'Target Points', '', { help: 'Group pattern on the target points' }), P.toggle('usenormal', 'Orient to N (+Z along N)', true), P.toggle('transform', 'Transform Using Target Point Orientations', true), P.string('copyattribs', 'Attributes from Target', '*', { help: 'Space-separated names or * (Cd, pscale … are copied onto each copy)' }), P.toggle('pack', 'Pack and Instance', false, { help: 'Each copy becomes one packed primitive sharing the source geometry (fast, low memory)' })],
  help: 'Copies the first input onto each point of the second, using P, N/up or orient, pscale and scale.',
  cook([src, tgt], p, ctx) {
    const out = new Geometry();
    const m = new Matrix4(), look = new Matrix4(), q = new Quaternion(), s = new Vector3(), pos = new Vector3(), n = new Vector3(), up = new Vector3(), tmp = new Vector3();
    const origin = new Vector3();
    const { N, up: UP, orient: OR, pscale: PS, scale: SC } = tgt.points;
    const skip = new Set(['P', 'N', 'up', 'orient', 'pscale', 'scale', 'v']);
    const want = String(p.copyattribs).trim().split(/\s+/);
    const carry = Object.entries(tgt.points).filter(([k]) => !skip.has(k) && !k.startsWith('group:') && (want.includes('*') || want.includes(k)));
    const mask = groupMask(tgt, 'point', p.targetgroup, ctx.frame, ctx.time);
    for (let i = 0; i < tgt.numPoints; i++) {
      if (!mask[i]) continue;
      pos.fromArray(tgt.P, i * 3);
      q.identity();
      if (p.transform && OR?.size === 4) q.fromArray(OR.data, i * 4).normalize();
      else if (p.transform && p.usenormal && N?.size === 3 && n.fromArray(N.data, i * 3).lengthSq() > 0) {
        up.set(0, 1, 0);
        if (UP?.size === 3) up.fromArray(UP.data, i * 3);
        q.setFromRotationMatrix(look.lookAt(n, origin, up));
      }
      const ps = p.transform && PS?.size === 1 ? PS.data[i] : 1;
      s.set(ps, ps, ps);
      if (p.transform && SC?.size === 3) s.multiply(tmp.fromArray(SC.data, i * 3));
      if (p.pack) {
        const e = m.compose(origin, q, s).elements;
        out.addPacked(src, pos.x, pos.y, pos.z, [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]]);
        const pt = out.numPoints - 1;
        for (const [k, a] of carry) {
          const d = a.type === 'string' ? out.addStringAttrib('point', k) : out.addAttrib('point', k, a.size);
          for (let t = 0; t < a.size; t++) d.data[pt * a.size + t] = a.data[i * a.size + t];
        }
        out.addAttrib('prim', 'copynum', 1, [], 'int').data[out.prims.length - 1] = i;
        continue;
      }
      const c = src.clone().transform(m.compose(pos, q, s));
      for (const [k, a] of carry) {
        if (a.type === 'string') {
          const d = c.addStringAttrib('point', k);
          d.data.fill(a.data[i]);
          continue;
        }
        const d = c.addAttrib('point', k, a.size);
        for (let j = 0; j < c.numPoints; j++) for (let t = 0; t < a.size; t++) d.data[j * a.size + t] = a.data[i * a.size + t];
      }
      c.addAttrib('prim', 'copynum', 1, [i], 'int');
      out.append(c);
    }
    return out;
  },
});

defineSop({
  type: 'scatter', label: 'Scatter', category: 'Points', inputs: 1, minInputs: 1, icon: 'scatter',
  parms: [P.group({ help: 'Primitives to scatter on' }), P.int('npts', 'Force Total Count', 1000), P.int('seed', 'Global Seed', 0), P.string('densityattrib', 'Density Attribute', '', { help: 'Point attribute scaling the density (optional)' })],
  help: 'Scatters points over polygon surfaces, area weighted. Points get the face normal N.',
  cook([src], p, ctx) {
    const tris: number[] = [], triPrim: number[] = [], cdf: number[] = [];
    const P_ = src.P, a = new Vector3(), b = new Vector3(), c = new Vector3();
    const mask = groupMask(src, 'prim', p.group, ctx.frame, ctx.time);
    const dens = p.densityattrib ? src.points[p.densityattrib] : undefined;
    let total = 0;
    src.prims.forEach((prim, pi) => {
      if (!mask[pi] || !prim.closed || prim.pts.length < 3) return;
      for (let k = 1; k < prim.pts.length - 1; k++) {
        const t = [prim.pts[0], prim.pts[k], prim.pts[k + 1]];
        a.fromArray(P_, t[0] * 3), b.fromArray(P_, t[1] * 3).sub(a), c.fromArray(P_, t[2] * 3).sub(a);
        const w = dens ? Math.max(0, (dens.data[t[0]] + dens.data[t[1]] + dens.data[t[2]]) / 3) : 1;
        total += (b.cross(c).length() / 2) * w;
        tris.push(...t), triPrim.push(pi), cdf.push(total);
      }
    });
    if (total <= 0) throw new Error('Input has no polygons to scatter on');
    const out = new Geometry();
    const attrs = Object.entries(src.points).filter(([k, at]) => k !== 'P' && k !== 'N' && at.type !== 'string' && !k.startsWith('group:'));
    for (const [k, at] of attrs) out.addAttrib('point', k, at.size);
    const ON = out.addAttrib('point', 'N', 3).data;
    const r = rng(p.seed), n = new Vector3();
    for (let i = 0; i < Math.max(0, p.npts); i++) {
      const u = r() * total;
      let lo = 0, hi = cdf.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid] < u) lo = mid + 1; else hi = mid; }
      const [i0, i1, i2] = [tris[lo * 3], tris[lo * 3 + 1], tris[lo * 3 + 2]];
      const su = Math.sqrt(r()), r2 = r(), w = [1 - su, su * (1 - r2), su * r2];
      const lerp = (d: number[], size: number, k: number) => w[0] * d[i0 * size + k] + w[1] * d[i1 * size + k] + w[2] * d[i2 * size + k];
      const idx = out.addPoint(lerp(P_, 3, 0), lerp(P_, 3, 1), lerp(P_, 3, 2));
      for (const [k, at] of attrs) for (let t = 0; t < at.size; t++) out.points[k].data[idx * at.size + t] = lerp(at.data, at.size, t);
      src.primNormal(triPrim[lo], n).normalize().toArray(ON, idx * 3);
    }
    return out;
  },
});

defineSop({
  type: 'mountain', label: 'Mountain', category: 'Deform', inputs: 1, minInputs: 1, icon: 'mountain',
  parms: [P.group(), P.float('height', 'Height', 1), P.float('elementsize', 'Element Size', 1), P.vec3('offset', 'Offset', [0, 0, 0]), P.int('octaves', 'Max Octaves', 3), P.float('roughness', 'Roughness', 0.5), P.toggle('alongnormal', 'Displace Along Normal', true)],
  help: 'Displaces points with fractal noise, along N (computed if missing) or Y.',
  cook([src], p, ctx) {
    const g = src.clone();
    const N = !p.alongnormal ? null : g.points.N?.size === 3 ? g.points.N.data : g.computePointNormals();
    const P_ = g.P, es = p.elementsize || 1;
    const mask = affectedPoints(g, 'point', p.group, ctx.frame, ctx.time);
    for (let i = 0; i < P_.length; i += 3) {
      if (!mask[i / 3]) continue;
      let h = 0, amp = 1, f = 1;
      for (let o = 0; o < Math.max(1, p.octaves); o++, amp *= p.roughness, f *= 2)
        h += amp * noise3((P_[i] / es + p.offset[0]) * f, (P_[i + 1] / es + p.offset[1]) * f, (P_[i + 2] / es + p.offset[2]) * f);
      h *= p.height;
      if (N) P_[i] += N[i] * h, P_[i + 1] += N[i + 1] * h, P_[i + 2] += N[i + 2] * h;
      else P_[i + 1] += h;
    }
    return g;
  },
});

defineSop({
  type: 'polyextrude', label: 'PolyExtrude', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'polyextrude',
  parms: [P.group(), P.float('dist', 'Distance', 0.2), P.float('inset', 'Inset', 0), P.toggle('outputfront', 'Output Front', true), P.toggle('outputback', 'Output Back', false), P.toggle('outputside', 'Output Side', true), P.string('frontgroup', 'Front Group', 'extrudeFront'), P.string('sidegroup', 'Side Group', 'extrudeSide')],
  help: 'Extrudes faces along their normals, each face individually, with inset. Creates front/side groups.',
  // shortcut: extrudes each face individually (Houdini's "individual elements"); connected-region extrude not supported
  cook([src], p, ctx) {
    const g = src.clone(), P_ = g.P, n = new Vector3(), c = new Vector3(), v = new Vector3();
    const count = g.prims.length;
    const mask = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    const front = new Set<number>(), side = new Set<number>(), dropFront: number[] = [], off = g.vertexOffsets();
    for (let pi = 0; pi < count; pi++) {
      const prim = g.prims[pi];
      if (!mask[pi] || !prim.closed || prim.pts.length < 3) continue;
      g.primNormal(pi, n).normalize();
      g.primCentroid(pi, c);
      const old = prim.pts.slice();
      const nu = old.map((i) => {
        v.fromArray(P_, i * 3);
        const toC = c.clone().sub(v), len = toC.length();
        if (len > 0) v.addScaledVector(toC, Math.min(p.inset / len, 1));
        v.addScaledVector(n, p.dist);
        return copyPoint(g, i, v.x, v.y, v.z);
      });
      const v0 = off[pi];
      if (p.outputside)
        for (let k = 0; k < old.length; k++) {
          const k1 = (k + 1) % old.length, s = g.addPrim([old[k], old[k1], nu[k1], nu[k]]);
          copyPrimAttribs(g, pi, s);
          copyLastVertices(g, [v0 + k, v0 + k1, v0 + k1, v0 + k]);
          side.add(s);
        }
      if (p.outputback) copyPrimAttribs(g, pi, g.addPrim(old.slice().reverse())), copyLastVertices(g, old.map((_, k) => v0 + old.length - 1 - k));
      prim.pts = nu;
      front.add(pi);
      if (!p.outputfront) dropFront.push(pi);
    }
    if (p.frontgroup) g.setGroup('prim', p.frontgroup, g.prims.map((_, i) => front.has(i)));
    if (p.sidegroup) g.setGroup('prim', p.sidegroup, g.prims.map((_, i) => side.has(i)));
    if (dropFront.length) g.keepPrimsOnly(g.prims.map((_, i) => !dropFront.includes(i)));
    return g;
  },
});

defineSop({
  type: 'subdivide', label: 'Subdivide', category: 'Polygon', inputs: 1, minInputs: 1, icon: 'subdivide',
  parms: [P.int('iterations', 'Depth', 1, { min: 0, max: 6 })],
  help: 'Catmull-Clark subdivision surface. Point attributes are interpolated.',
  cook([src], p) {
    let g = src;
    for (let i = 0; i < Math.min(6, Math.max(0, p.iterations)); i++) g = catmullClark(g);
    return g === src ? src.clone() : g;
  },
});

defineSop({
  type: 'normal', label: 'Normal', category: 'Attribute', inputs: 1, minInputs: 1, icon: 'normal',
  parms: [
    P.menu('type', 'Add Normals To', ['point', 'vertex', 'prim', 'detail'], { menuLabels: ['Points', 'Vertices', 'Primitives', 'Detail'], default: 'vertex' }),
    P.float('cuspangle', 'Cusp Angle', 60, { min: 0, max: 180, hideWhen: (p) => p.type !== 'vertex' }),
  ],
  help: 'Computes N on points (area-weighted average), vertices (averaged only over faces within the cusp angle, so hard edges stay sharp), primitives (face normals) or detail (overall normal). N on other classes is removed.',
  cook([src], p) {
    const g = src.clone();
    for (const c of ['point', 'vertex', 'prim'] as const) delete g.attribs(c).N;
    delete g.detail.N;
    const fn = g.prims.map((_, i) => g.primNormal(i));
    if (p.type === 'point') g.addAttrib('point', 'N', 3).data = g.computePointNormals();
    else if (p.type === 'vertex') g.addAttrib('vertex', 'N', 3).data = vertexNormals(g, fn, p.cuspangle);
    else if (p.type === 'prim') {
      const a = g.addAttrib('prim', 'N', 3);
      fn.forEach((n, i) => n.clone().normalize().toArray(a.data, i * 3));
    } else g.detail.N = fn.reduce((s, n) => s.add(n), new Vector3()).normalize().toArray();
    return g;
  },
});

defineSop({
  type: 'color', label: 'Color', category: 'Attribute', inputs: 1, minInputs: 1, icon: 'color',
  parms: [P.group(), P.menu('class', 'Class', ['point', 'vertex', 'prim'], { menuLabels: ['Points', 'Vertices', 'Primitives'] }), P.menu('colortype', 'Color Type', ['constant', 'random', 'ramp'], { menuLabels: ['Constant', 'Random', 'Ramp from Attribute'] }), P.color('color', 'Color', [1, 1, 1], { hideWhen: (p) => p.colortype !== 'constant' }), P.int('seed', 'Seed', 0, { hideWhen: (p) => p.colortype !== 'random' }), P.string('rampattribute', 'Attribute', 'P', { hideWhen: (p) => p.colortype !== 'ramp' }), P.int('rampcomponent', 'Component', 1, { hideWhen: (p) => p.colortype !== 'ramp' }), P.vec2('range', 'Range', [0, 1], { hideWhen: (p) => p.colortype !== 'ramp' }), P.ramp('ramp', 'Color Ramp', true, { hideWhen: (p) => p.colortype !== 'ramp' })],
  help: 'Sets Cd on points, vertices or primitives: constant, random per element, or a color ramp over an attribute.',
  cook([src], p, ctx) {
    const g = src.clone(), cls = p.class, a = g.addAttrib(cls, 'Cd', 3, [1, 1, 1]);
    const mask = groupMask(g, cls, p.group, ctx.frame, ctx.time);
    // a vertex color ramp may read a point attribute (e.g. P) through each vertex's point
    let ra = g.attribs(cls)[p.rampattribute], elem = (i: number) => i;
    if (!ra && cls === 'vertex' && g.points[p.rampattribute]) {
      const ptOf = g.prims.flatMap((pr) => pr.pts);
      (ra = g.points[p.rampattribute]), (elem = (i) => ptOf[i]);
    }
    const evalR = (t: number) => evalRampColor(p.ramp, t);
    for (let i = 0; i < g.count(cls); i++) {
      if (!mask[i]) continue;
      let c: number[];
      if (p.colortype === 'random') c = [0, 1, 2].map((k) => rand(i * 3.17 + k * 101.3 + p.seed * 7.7));
      else if (p.colortype === 'ramp') {
        const k = Math.min(ra?.size ?? 1, Math.max(0, p.rampcomponent)) % (ra?.size ?? 1);
        const v = ra ? +ra.data[elem(i) * ra.size + k] : 0;
        c = evalR((v - p.range[0]) / (p.range[1] - p.range[0] || 1));
      } else c = p.color;
      for (let k = 0; k < 3; k++) a.data[i * 3 + k] = c[k];
    }
    return g;
  },
});

/** Vertex normals: area-weighted sum of the faces around the point whose normals are within `cusp` degrees of the vertex's own face. */
function vertexNormals(g: Geometry, fn: Vector3[], cusp: number): number[] {
  const inc: number[][] = Array.from({ length: g.numPoints }, () => []), c = Math.cos((cusp * Math.PI) / 180) - 1e-9;
  const un = fn.map((n) => n.clone().normalize()), out: number[] = [], s = new Vector3();
  g.prims.forEach((pr, i) => pr.closed && pr.pts.length >= 3 && pr.pts.forEach((v) => inc[v].push(i)));
  g.prims.forEach((pr, i) => pr.pts.forEach((v) => {
    s.set(0, 0, 0);
    for (const q of inc[v]) if (q === i || un[q].dot(un[i]) >= c) s.add(fn[q]);
    (s.lengthSq() > 0 ? s.normalize() : s.set(0, 1, 0)).toArray(out, out.length);
  }));
  return out;
}

function evalRampColor(r: any, t: number): number[] {
  const keys = [...(r?.keys ?? [])].sort((a: any, b: any) => a.t - b.t);
  if (!keys.length) return [t, t, t];
  t = Math.min(1, Math.max(0, t));
  if (t <= keys[0].t) return [...keys[0].v];
  for (let i = 0; i < keys.length - 1; i++)
    if (t <= keys[i + 1].t) {
      const u = (t - keys[i].t) / (keys[i + 1].t - keys[i].t || 1);
      return keys[i].v.map((x: number, k: number) => x + (keys[i + 1].v[k] - x) * u);
    }
  return [...keys[keys.length - 1].v];
}

defineSop({
  type: 'attribwrangle', label: 'Attribute Wrangle', category: 'Attribute', inputs: 4, minInputs: 1, icon: 'wrangle',
  inputLabels: ['Geometry', 'Input 2', 'Input 3', 'Input 4'],
  parms: [P.string('group', 'Group', ''), P.menu('class', 'Run Over', ['point', 'vertex', 'prim', 'detail'], { menuLabels: ['Points', 'Vertices', 'Primitives', 'Detail (only once)'] }), P.code('snippet', 'VEXpression', '@P.y += sin(@P.x * 2 + @Frame * 0.1) * 0.2;')],
  timeDependent: (p) => usesTime(p.snippet),
  help: 'Runs a VEX snippet over points, vertices, primitives or once. Supports point()/nearpoints()/addpoint()/removeprim()/setpointattrib() etc. Spare parameters are read with ch("name").',
  cook(inputs, p, ctx) {
    const g = inputs[0].clone();
    const ch = (name: string) => ctx.parm(name);
    if (p.group && p.class !== 'detail') {
      // run on a copy and keep results only for grouped elements
      const mask = groupMask(g, p.class, p.group, ctx.frame, ctx.time);
      const before = g.clone();
      runSnippet(g, p.class, p.snippet, 'stmt', ctx.frame, ctx.time, { inputs, ch, dt: 1 / ctx.fps, warn: (m) => ctx.warn(m) });
      if (g.count(p.class) === before.count(p.class))
        for (const [k, a] of Object.entries(g.attribs(p.class))) {
          const b = before.attribs(p.class)[k];
          if (!b) continue;
          for (let i = 0; i < mask.length; i++) if (!mask[i]) for (let t = 0; t < a.size; t++) a.data[i * a.size + t] = b.data[i * a.size + t];
        }
      return g;
    }
    runSnippet(g, p.class, p.snippet, 'stmt', ctx.frame, ctx.time, { inputs, ch, dt: 1 / ctx.fps, warn: (m) => ctx.warn(m) });
    return g;
  },
});

defineSop({
  type: 'blast', label: 'Blast', category: 'Utility', inputs: 1, minInputs: 1, icon: 'blast',
  parms: [P.group(), P.menu('grouptype', 'Group Type', CLS, { menuLabels: CLS_LABELS }), P.toggle('negate', 'Delete Non Selected', false), P.toggle('removegrp', 'Delete Unused Groups', false)],
  help: 'Deletes the elements in a group (or keeps only them).',
  cook([src], p, ctx) {
    const g = src.clone();
    const keep = groupMask(g, p.grouptype, p.group || '*', ctx.frame, ctx.time).map((hit) => hit === p.negate);
    return p.grouptype === 'point' ? g.keepPoints(keep) : g.keepPrims(keep);
  },
});

defineSop({
  type: 'delete', label: 'Delete', category: 'Utility', inputs: 1, minInputs: 1, icon: 'delete',
  parms: [P.menu('entity', 'Entity', CLS, { menuLabels: CLS_LABELS }), P.string('filter', 'Filter Expression', '@P.y<0', { help: 'Elements where this is true are deleted (e.g. @P.y<0, @ptnum%2==0)' }), P.toggle('negate', 'Keep Instead', false)],
  timeDependent: (p) => usesTime(p.filter),
  help: 'Deletes elements matching an expression.',
  cook([src], p, ctx) {
    const g = src.clone();
    const keep = runSnippet(g, p.entity, p.filter, 'expr', ctx.frame, ctx.time).map((hit) => hit === p.negate);
    return p.entity === 'point' ? g.keepPoints(keep) : g.keepPrims(keep);
  },
});

// ================================================================================ Simulate (simple POP)

defineSop({
  type: 'popnet', label: 'POP Network', category: 'Particles', inputs: 1, minInputs: 1, icon: 'pop',
  parms: [
    P.int('startframe', 'Start Frame', 1, { folder: 'Simulation' }), P.int('substeps', 'Substeps', 1, { folder: 'Simulation' }),
    P.float('birthrate', 'Birth Rate / Frame', 20, { folder: 'Source' }), P.float('life', 'Life Expectancy', 3, { folder: 'Source' }), P.float('lifevar', 'Life Variance', 0.5, { folder: 'Source' }),
    P.vec3('vel', 'Initial Velocity', [0, 5, 0], { folder: 'Source' }), P.float('spread', 'Velocity Variance', 1.5, { folder: 'Source' }), P.toggle('inheritnormal', 'Add Velocity Along N', false, { folder: 'Source' }),
    P.vec3('gravity', 'Gravity', [0, -9.8, 0], { folder: 'Forces' }), P.float('drag', 'Air Resistance', 0.1, { folder: 'Forces' }),
    P.float('turb', 'Turbulence Amplitude', 0, { folder: 'Forces' }), P.float('turbfreq', 'Turbulence Swirl Size', 1, { folder: 'Forces' }),
    P.toggle('ground', 'Ground Plane Collision', true, { folder: 'Collision' }), P.float('bounce', 'Bounce', 0.5, { folder: 'Collision' }), P.float('friction', 'Friction', 0.1, { folder: 'Collision' }),
    P.int('seed', 'Seed', 0, { folder: 'Source' }),
  ],
  timeDependent: () => true,
  help: 'A self-contained particle simulation: emits from input points, applies gravity, drag and turbulence, bounces on the ground. Outputs points with v, age, life, id.',
  cook([src], p, ctx) {
    const key = JSON.stringify(p) + '|' + ctx.scene.version;
    let s = ctx.node.state;
    if (!s || s.key !== key || ctx.frame < s.frame)
      s = ctx.node.state = { key, frame: p.startframe - 1, P: [] as number[], v: [] as number[], age: [] as number[], life: [] as number[], id: [] as number[], next: 0, r: rng(p.seed) };
    const np = src.numPoints, sub = Math.max(1, p.substeps), dt = 1 / ctx.fps / sub, SN = src.points.N;
    while (s.frame < ctx.frame) {
      s.frame++;
      const k = s.frame - p.startframe;
      const births = np ? Math.floor((k + 1) * p.birthrate) - Math.floor(k * p.birthrate) : 0;
      for (let e = 0; e < births; e++) {
        const pi = Math.floor(s.r() * np);
        const z = 2 * s.r() - 1, a = TAU * s.r(), rr = Math.sqrt(1 - z * z), m = Math.cbrt(s.r()) * p.spread;
        const nv = p.inheritnormal && SN ? [SN.data[pi * 3], SN.data[pi * 3 + 1], SN.data[pi * 3 + 2]] : [0, 0, 0];
        s.P.push(src.P[pi * 3], src.P[pi * 3 + 1], src.P[pi * 3 + 2]);
        s.v.push(p.vel[0] + rr * Math.cos(a) * m + nv[0], p.vel[1] + rr * Math.sin(a) * m + nv[1], p.vel[2] + z * m + nv[2]);
        s.age.push(0), s.life.push(Math.max(0.01, p.life + (s.r() - 0.5) * 2 * p.lifevar)), s.id.push(s.next++);
      }
      for (let st = 0; st < sub; st++) {
        const P_: number[] = s.P, v: number[] = s.v, f = p.turbfreq || 1;
        for (let i = 0; i < s.age.length; i++) {
          const j = i * 3;
          for (let c = 0; c < 3; c++) {
            const turb = p.turb ? p.turb * noise3(P_[j] / f + c * 31.7, P_[j + 1] / f, P_[j + 2] / f + ctx.time) : 0;
            v[j + c] += (p.gravity[c] + turb - p.drag * v[j + c]) * dt;
            P_[j + c] += v[j + c] * dt;
          }
          if (p.ground && P_[j + 1] < 0) {
            P_[j + 1] = 0;
            v[j + 1] = -v[j + 1] * p.bounce;
            v[j] *= 1 - p.friction, v[j + 2] *= 1 - p.friction;
          }
          s.age[i] += dt;
        }
      }
      let w = 0;
      for (let i = 0; i < s.age.length; i++) {
        if (s.age[i] >= s.life[i]) continue;
        for (let c = 0; c < 3; c++) s.P[w * 3 + c] = s.P[i * 3 + c], s.v[w * 3 + c] = s.v[i * 3 + c];
        s.age[w] = s.age[i], s.life[w] = s.life[i], s.id[w] = s.id[i], w++;
      }
      s.P.length = s.v.length = w * 3;
      s.age.length = s.life.length = s.id.length = w;
    }
    const g = new Geometry();
    g.points.P.data = s.P.slice();
    g.points.v = { size: 3, data: s.v.slice() };
    g.points.age = { size: 1, data: s.age.slice() };
    g.points.life = { size: 1, data: s.life.slice() };
    g.points.id = { size: 1, data: s.id.slice(), type: 'int' };
    return g;
  },
});

// ================================================================================ network structure

/** Shared cook for SOP subnets and digital assets: the child network's Output node. */
const subnetCook = (_i: any[], _p: any, ctx: CookContext) => ctx.child(0);

function initSubnet(node: Node, inputs: number, extra?: (net: NonNullable<Node['net']>) => void) {
  const net = node.net!;
  for (let i = 0; i < inputs; i++) net.add('subinput', { name: `input${i + 1}`, x: i * 160, y: 0, parms: { input: i } });
  extra?.(net);
  const out = net.add('output', { name: 'output0', x: 0, y: 160 });
  if (net.byName('input1')) net.connect(net.byName('input1')!, out, 0);
  net.setDisplay(out);
}

defineSop({
  type: 'subnet', label: 'Subnetwork', category: 'Utility', inputs: 4, icon: 'subnet',
  inputLabels: ['Input 1', 'Input 2', 'Input 3', 'Input 4'], parms: [], childContext: 'sop',
  initChildren: (n) => initSubnet(n, 1),
  cook: subnetCook,
  help: 'Contains a SOP network. Subnet Input nodes read the subnet\'s inputs; the Output node (or display node) is the result. Promote parameters to the subnet and turn it into a Digital Asset from the Assets menu.',
});

defineSop({
  type: 'subinput', label: 'Subnet Input', category: 'Utility', inputs: 0, icon: 'subinput',
  parms: [P.int('input', 'Input Index', 0)], noCache: true,
  help: 'Outputs one of the containing subnet\'s inputs. In a Solver, input 0 is the previous frame (Prev_Frame) and input N is the solver\'s input N-1; in a For-Each, input 0 is the current piece.',
  cook: (_i, p, ctx) => {
    const net = ctx.node.parent!, owner = net.owner, kind = owner.def.type;
    if (kind === 'solver') return p.input === 0 ? owner.state?.prev ?? ctx.scene.cookOwnerInput(net, 0, ctx.frame) : ctx.scene.cookOwnerInput(net, p.input - 1, ctx.frame);
    if (kind === 'foreach' && p.input === 0 && owner.state?.piece) return owner.state.piece;
    return ctx.scene.cookOwnerInput(net, p.input, ctx.frame);
  },
});

defineSop({
  type: 'output', label: 'Output', category: 'Utility', inputs: 1, icon: 'output',
  parms: [P.int('outputidx', 'Output Index', 0)], cook: ([src]) => src,
  help: 'Marks the output of a subnet or digital asset.',
});

defineSop({
  type: 'solver', label: 'Solver', category: 'Simulation', inputs: 4, minInputs: 1, icon: 'solver',
  inputLabels: ['Initial', 'Input 2', 'Input 3', 'Input 4'],
  parms: [P.int('startframe', 'Start Frame', 1), P.int('substep', 'Sub Steps', 1), P.button('resetsim', 'Reset Simulation')],
  childContext: 'sop', noCache: true,
  initChildren: (n) => {
    const net = n.net!;
    net.add('subinput', { name: 'Prev_Frame', x: 0, y: 0, parms: { input: 0 } });
    net.add('subinput', { name: 'Input_1', x: 180, y: 0, parms: { input: 1 } });
    const out = net.add('output', { name: 'output0', x: 0, y: 160 });
    net.connect(net.byName('Prev_Frame')!, out, 0);
    net.setDisplay(out);
  },
  buttons: { resetsim: (n) => { n.state = undefined; n.scene.touch(); } },
  help: 'Feedback simulation: the network inside receives the previous frame\'s result (Prev_Frame) and computes the next one. At the start frame it outputs the initial input.',
  cook([init], p, ctx) {
    const key = JSON.stringify(p) + '|' + ctx.scene.version;
    let s = ctx.node.state;
    const f = Math.round(ctx.frame);
    if (!s || s.key !== key || f < s.frame) s = ctx.node.state = { key, frame: p.startframe, geo: init, prev: null };
    if (f <= p.startframe) return init;
    while (s.frame < f) {
      s.frame++;
      for (let k = 0; k < Math.max(1, p.substep); k++) {
        s.prev = s.geo;
        s.geo = ctx.child(0, s.frame);
      }
    }
    return s.geo;
  },
});

defineSop({
  type: 'foreach', label: 'For-Each Subnetwork', category: 'Utility', inputs: 4, minInputs: 1, icon: 'foreach',
  inputLabels: ['Pieces', 'Input 2', 'Input 3', 'Input 4'],
  parms: [P.menu('method', 'For', ['piece', 'connected', 'point', 'prim', 'count'], { menuLabels: ['Each Named Piece (attribute)', 'Each Connected Piece', 'Each Point', 'Each Primitive', 'Number of Iterations'] }), P.string('attrib', 'Piece Attribute', 'name', { hideWhen: (p) => p.method !== 'piece' }), P.int('iterations', 'Iterations', 10, { hideWhen: (p) => p.method !== 'count' }), P.toggle('feedback', 'Feedback Each Iteration', false, { hideWhen: (p) => p.method !== 'count' })],
  childContext: 'sop', noCache: true,
  initChildren: (n) => initSubnet(n, 2),
  help: 'Runs the network inside once per piece and merges the results (or feeds each result into the next iteration). Inside, input1 is the current piece; detail attribute "iteration" holds the iteration number.',
  cook([src], p, ctx) {
    const pieces = splitPieces(src, p.method, p.attrib, p.iterations);
    const results: Geometry[] = [];
    let cur = src;
    ctx.node.state ??= {};
    for (let i = 0; i < pieces.length; i++) {
      const piece = p.method === 'count' && p.feedback ? cur.clone() : pieces[i];
      piece.detail.iteration = i;
      piece.detail.numiterations = pieces.length;
      ctx.node.state.piece = piece;
      const out = ctx.child(0) as Geometry;
      if (p.method === 'count' && p.feedback) cur = out;
      else results.push(out);
    }
    ctx.node.state.piece = null;
    return p.method === 'count' && p.feedback ? cur : Geometry.merge(results);
  },
});

/** Splits geometry into pieces for for-each loops. */
export function splitPieces(src: Geometry, method: string, attrib = 'name', count = 1): Geometry[] {
  if (method === 'count') return Array.from({ length: Math.max(0, count) }, () => src.clone());
  if (method === 'point') return Array.from({ length: src.numPoints }, (_, i) => src.clone().keepPoints(Array.from({ length: src.numPoints }, (_, k) => k === i)));
  let labels: (string | number)[];
  if (method === 'prim') labels = src.prims.map((_, i) => i);
  else if (method === 'piece') {
    const a = src.primAttribs[attrib] ?? src.points[attrib];
    if (!a) throw new Error(`No attribute "${attrib}" to split by`);
    labels = src.primAttribs[attrib] ? a.data.filter((_, i) => i % a.size === 0) : src.prims.map((pr) => a.data[pr.pts[0] * a.size]);
  } else labels = connectedComponents(src);
  const uniq = [...new Set(labels)];
  return uniq.map((l) => src.clone().keepPrims(labels.map((x) => x === l)));
}

/** Connected component id per prim (prims sharing points are connected). */
export function connectedComponents(g: Geometry): number[] {
  const parent = Array.from({ length: g.numPoints }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const p of g.prims) for (let k = 1; k < p.pts.length; k++) parent[find(p.pts[k])] = find(p.pts[0]);
  const ids = new Map<number, number>();
  return g.prims.map((p) => {
    const r = p.pts.length ? find(p.pts[0]) : -1;
    if (!ids.has(r)) ids.set(r, ids.size);
    return ids.get(r)!;
  });
}

defineSop({
  type: 'timeshift', label: 'Time Shift', category: 'Utility', inputs: 1, minInputs: 1, icon: 'timeshift',
  parms: [P.float('frame', 'Frame', '$F'), P.toggle('clamp', 'Clamp to Range', false), P.vec2('range', 'Range', [1, 240], { hideWhen: (p) => !p.clamp })],
  noCache: true,
  help: 'Cooks its input at a different frame (e.g. $F-10, or a constant to freeze).',
  cook(_i, p, ctx) {
    const f = p.clamp ? Math.min(p.range[1], Math.max(p.range[0], p.frame)) : p.frame;
    return ctx.input(0, f);
  },
});

defineSop({
  type: 'trail', label: 'Trail', category: 'Particles', inputs: 1, minInputs: 1, icon: 'trail',
  parms: [P.menu('result', 'Result Type', ['polylines', 'preserve', 'velocity'], { menuLabels: ['Connect as Polygons (polylines)', 'Preserve Original (merge copies)', 'Compute Velocity'] }), P.int('length', 'Trail Length', 10), P.int('inc', 'Trail Increment', 1)],
  noCache: true,
  help: 'Draws trails of points over previous frames, or computes v from the previous frame. Points are matched by index (or id if present).',
  cook(_i, p, ctx) {
    const cur = ctx.input(0) as Geometry;
    if (p.result === 'velocity') {
      const prev = ctx.input(0, ctx.frame - 1) as Geometry, g = cur.clone(), v = g.addAttrib('point', 'v', 3);
      for (let i = 0; i < Math.min(g.numPoints, prev.numPoints) * 3; i++) v.data[i] = (cur.P[i] - prev.P[i]) * ctx.fps;
      return g;
    }
    const frames: Geometry[] = [];
    for (let k = 0; k < Math.max(1, p.length); k++) frames.push(ctx.input(0, ctx.frame - k * Math.max(1, p.inc)) as Geometry);
    if (p.result === 'preserve') return Geometry.merge(frames);
    const out = new Geometry();
    const byId = (g: Geometry) => { const id = g.points.id; const m = new Map<number, number>(); for (let i = 0; i < g.numPoints; i++) m.set(id ? id.data[i] : i, i); return m; };
    const maps = frames.map(byId);
    for (const key of maps[0].keys()) {
      const pts: number[] = [];
      frames.forEach((g, k) => { const i = maps[k].get(key); if (i !== undefined) pts.push(out.addPoint(g.P[i * 3], g.P[i * 3 + 1], g.P[i * 3 + 2])); });
      if (pts.length > 1) out.addPrim(pts, false);
    }
    return out;
  },
});

defineSop({
  type: 'object_merge', label: 'Object Merge', category: 'Import', inputs: 0, icon: 'objmerge',
  parms: [P.multi('numobj', 'Number of Objects', [P.path('objpath#', 'Object #', '')], { default: 1 }), P.menu('xformtype', 'Transform', ['none', 'object'], { menuLabels: ['None', 'Into This Object'] })],
  noCache: true,
  help: 'Fetches geometry from other objects or SOP nodes by path (e.g. /obj/geo2 or /obj/geo2/OUT).',
  cook(_i, p, ctx) {
    const sc = ctx.scene, me = ctx.node;
    const myObj = objectOf(me);
    const parts: Geometry[] = [];
    for (const { objpath: path } of p.numobj) {
      if (!path) continue;
      const n = sc.node(path, me);
      if (!n) throw new Error(`Object Merge: no node "${path}"`);
      if (n === me || (n.net && me.parent === n.net && n.net.displayNode() === me)) throw new Error('Object Merge would fetch itself');
      const srcObj = n.context === 'obj' ? n : objectOf(n);
      const g = (n.context === 'obj' ? sc.objectGeometry(n, ctx.frame) : sc.cook(n, ctx.frame))?.clone() ?? new Geometry();
      if (p.xformtype === 'object' && srcObj && myObj) g.transform(sc.worldTransform(myObj, ctx.frame).invert().multiply(sc.worldTransform(srcObj, ctx.frame)));
      parts.push(g);
    }
    return Geometry.merge(parts);
  },
});

/** The object node containing a SOP node. */
export function objectOf(n: Node): Node | null {
  let cur: Node | null = n;
  while (cur && cur.context !== 'obj') cur = cur.parent?.owner ?? null;
  return cur;
}

defineSop({
  type: 'split', label: 'Split', category: 'Utility', inputs: 1, minInputs: 1, outputs: 2, outputLabels: ['Selected', 'Non-selected'], icon: 'split',
  parms: [P.group(), P.menu('grouptype', 'Group Type', CLS, { menuLabels: CLS_LABELS })],
  help: 'Splits geometry in two: the group goes to the first output, the rest to the second.',
  cook([src], p, ctx) {
    const m = groupMask(src, p.grouptype, p.group || '*', ctx.frame, ctx.time);
    const keep = (want: boolean) => {
      const g = src.clone(), mask = m.map((v) => v === want);
      return p.grouptype === 'point' ? g.keepPoints(mask) : g.keepPrims(mask);
    };
    return [keep(true), keep(false)];
  },
});

defineSop({
  type: 'filecache', label: 'File Cache', category: 'Utility', inputs: 1, minInputs: 1, icon: 'cache',
  parms: [P.vec2('f', 'Frame Range', [1, 240]), P.toggle('loadfromdisk', 'Load from Cache', false), P.button('execute', 'Save to Cache'), P.button('clear', 'Clear Cache')],
  noCache: true,
  buttons: {
    execute: (n, scene) => {
      const [a, b] = scene.parm(n, 'f');
      const c = n.inputConn(0);
      if (!c) throw new Error('File Cache has no input');
      n.state = { frames: new Map<number, Geometry>() };
      for (let f = Math.round(a); f <= b; f++) n.state.frames.set(f, scene.cook(c.node, f, c.out));
      scene.setParm(n, 'loadfromdisk', true);
    },
    clear: (n, scene) => { n.state = undefined; scene.setParm(n, 'loadfromdisk', false); },
  },
  help: 'Caches its input over a frame range in memory ("disk" here is RAM; the cache is not saved with the scene). Turn on Load from Cache to play back without recooking.',
  cook(_i, p, ctx) {
    const g = p.loadfromdisk ? ctx.node.state?.frames?.get(Math.round(Math.min(p.f[1], Math.max(p.f[0], ctx.frame)))) : null;
    if (p.loadfromdisk && !g) ctx.warn('Frame not cached; cooking live');
    return g ?? ctx.input(0);
  },
});

// ================================================================================ algorithms

/** One Catmull-Clark step. Point attributes are averaged; P uses the CC weights. Open prims are dropped. */
export function catmullClark(src: Geometry): Geometry {
  const polys = src.prims.map((p, i) => ({ pts: p.pts, i })).filter((_, i) => src.prims[i].closed && src.prims[i].pts.length >= 3);
  const out = new Geometry();
  out.points = {};
  for (const [k, a] of Object.entries(src.points)) out.points[k] = { ...a, data: a.data.slice() };
  for (const [k, a] of Object.entries(src.primAttribs)) out.primAttribs[k] = { ...a, data: [] };
  const avgPoint = (ids: number[]) => {
    const idx = out.numPoints;
    for (const a of Object.values(out.points))
      for (let t = 0; t < a.size; t++) {
        if (a.type === 'string') { a.data.push(a.data[ids[0]]); continue; }
        let sum = 0;
        for (const i of ids) sum += a.data[i * a.size + t];
        a.data.push(a.type === 'int' ? Math.round(sum / ids.length) : sum / ids.length);
      }
    return idx;
  };
  const P_ = src.P, n0 = src.numPoints;
  const facePt = polys.map((f) => avgPoint(f.pts));

  type Edge = { a: number; b: number; faces: number[]; idx: number };
  const edges = new Map<string, Edge>();
  const key = (a: number, b: number) => (a < b ? a + ',' + b : b + ',' + a);
  const vertFaces: number[][] = Array.from({ length: n0 }, () => []);
  const vertEdges: Edge[][] = Array.from({ length: n0 }, () => []);
  polys.forEach((f, fi) => {
    f.pts.forEach((a, k) => {
      const b = f.pts[(k + 1) % f.pts.length];
      vertFaces[a].push(fi);
      let e = edges.get(key(a, b));
      if (!e) {
        edges.set(key(a, b), (e = { a, b, faces: [], idx: -1 }));
        vertEdges[a].push(e), vertEdges[b].push(e);
      }
      e.faces.push(fi);
    });
  });
  const OP = out.P;
  for (const e of edges.values()) {
    e.idx = avgPoint([e.a, e.b]);
    if (e.faces.length === 2)
      for (let t = 0; t < 3; t++) {
        const f0 = facePt[e.faces[0]] * 3 + t, f1 = facePt[e.faces[1]] * 3 + t;
        OP[e.idx * 3 + t] = (P_[e.a * 3 + t] + P_[e.b * 3 + t] + OP[f0] + OP[f1]) / 4;
      }
  }
  for (let v = 0; v < n0; v++) {
    const fs = vertFaces[v], es = vertEdges[v], n = fs.length;
    if (!n) continue;
    const boundary = es.filter((e) => e.faces.length === 1);
    for (let t = 0; t < 3; t++) {
      const p = P_[v * 3 + t];
      if (boundary.length) {
        if (boundary.length !== 2) continue;
        const nb = boundary.reduce((s, e) => s + P_[(e.a === v ? e.b : e.a) * 3 + t], 0);
        OP[v * 3 + t] = (6 * p + nb) / 8;
      } else {
        const Fa = fs.reduce((s, fi) => s + OP[facePt[fi] * 3 + t], 0) / n;
        const Ra = es.reduce((s, e) => s + (P_[e.a * 3 + t] + P_[e.b * 3 + t]) / 2, 0) / es.length;
        OP[v * 3 + t] = (Fa + 2 * Ra + (n - 3) * p) / n;
      }
    }
  }
  // shortcut: vertex attributes (uv …) subdivide linearly per face, not with Catmull-Clark weights; smooth interior uvs when seams can be told apart
  const off = src.vertexOffsets(), vattrs = Object.entries(src.vertexAttribs).map(([k, a]) => [a, (out.vertexAttribs[k] = { ...a, data: [] as any[] }).data] as const);
  const avgV = (ids: number[]) => {
    for (const [a, d] of vattrs)
      for (let t = 0; t < a.size; t++) {
        if (a.type === 'string') { d.push(a.data[ids[0] * a.size + t]); continue; }
        let sum = 0;
        for (const i of ids) sum += a.data[i * a.size + t];
        d.push(a.type === 'int' ? Math.round(sum / ids.length) : sum / ids.length);
      }
  };
  polys.forEach((f, fi) => {
    const k = f.pts.length, o = off[f.i], all = f.pts.map((_, i) => o + i);
    for (let i = 0; i < k; i++) {
      const v = f.pts[i], next = f.pts[(i + 1) % k], prev = f.pts[(i + k - 1) % k];
      const q = out.prims.push({ pts: [v, edges.get(key(v, next))!.idx, facePt[fi], edges.get(key(prev, v))!.idx], closed: true }) - 1;
      for (const [name, a] of Object.entries(src.primAttribs))
        for (let t = 0; t < a.size; t++) out.primAttribs[name].data[q * a.size + t] = a.data[f.i * a.size + t];
      if (vattrs.length) avgV([o + i]), avgV([o + i, o + ((i + 1) % k)]), avgV(all), avgV([o + ((i + k - 1) % k), o + i]);
    }
  });
  return out;
}

export type { Scene };
