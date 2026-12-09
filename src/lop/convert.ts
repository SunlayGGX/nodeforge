// Conversions between the stage and the rest of Nodeforge: SOP geometry → prims, MAT descriptions → Material
// prims, and stage traversal (drawables, lights, cameras) shared by the Scene View and the path tracer.
import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import type { Geometry } from '../core/geometry.ts';
import { DEFAULT_MATERIAL, type MaterialDesc } from '../nodes/mat.ts';
import type { RCamera, RLight, RenderScene } from '../render/scene_export.ts';
import { addTransform, attrAt, cleanPath, LIGHT_TYPES, localMatrix, parentOf, Stage, type PrimSpec } from './stage.ts';

// ===================================================================================== SOP import

/**
 * Adds geometry under `prefix` (an Xform). Prims are split into one Mesh per value of the first string prim
 * attribute in `pathAttrs` (absolute values are prim paths, others are relative to the prefix), else one
 * `mesh_0`. Open polylines become BasisCurves, point-only geometry a Points prim. Returns the created paths.
 */
export function importGeometry(s: Stage, src: Geometry, prefix: string, pathAttrs = 'path name', xform?: Matrix4 | null): string[] {
  const g = src.unpack(); // shortcut: packed prims are unpacked, not turned into native instances; upgrade with a PointInstancer per packed geo
  const root = cleanPath(prefix || '/sopimport');
  s.ensure(root, 'Xform');
  if (xform && !xform.equals(new Matrix4())) addTransform(s, root, '', xform);
  const made: string[] = [];
  if (!g.prims.length) {
    if (g.numPoints) made.push(points(s, g, root + '/points_0'));
    return made;
  }
  const key = pathAttrs.split(/[\s,]+/).find((n) => g.primAttribs[n]?.type === 'string');
  const pieces = new Map<string, number[]>();
  g.prims.forEach((_, i) => {
    const l = key ? String(g.primAttribs[key].data[i] ?? '') : '';
    (pieces.get(l) ?? pieces.set(l, []).get(l)!).push(i);
  });
  for (const [label, prims] of pieces) {
    const path = !label ? root + '/mesh_0' : label.startsWith('/') ? cleanPath(label) : cleanPath(root + '/' + label);
    const closed = prims.filter((i) => g.prims[i].closed && g.prims[i].pts.length > 2), open = prims.filter((i) => !g.prims[i].closed);
    if (closed.length) made.push(polys(s, g, closed, path, 'Mesh'));
    if (open.length) made.push(polys(s, g, open, closed.length ? path + '_curves' : path, 'BasisCurves'));
  }
  return made;
}

/** Mesh or linear BasisCurves prim from a subset of polygons, with displayColor / st / normals primvars. */
function polys(s: Stage, g: Geometry, prims: number[], path: string, type: 'Mesh' | 'BasisCurves'): string {
  const curves = type === 'BasisCurves', counts = prims.map((pi) => g.prims[pi].pts.length), verts = prims.flatMap((pi) => g.prims[pi].pts);
  const remap = new Map<number, number>();
  const idx = verts.map((pt) => remap.get(pt) ?? (remap.set(pt, remap.size), remap.size - 1));
  // curves have no index buffer: their points are listed per vertex, curve after curve
  const used = curves ? verts : [...remap.keys()], P = used.flatMap((pt) => [g.P[pt * 3], g.P[pt * 3 + 1], g.P[pt * 3 + 2]]);
  s.define(path, type);
  s.set(path, 'points', 'point3f[]', P);
  s.set(path, 'extent', 'float3[]', extent(P));
  if (type === 'Mesh') {
    s.set(path, 'faceVertexCounts', 'int[]', counts);
    s.set(path, 'faceVertexIndices', 'int[]', idx);
    s.set(path, 'subdivisionScheme', 'token', 'none', { uniform: true });
  } else {
    s.set(path, 'curveVertexCounts', 'int[]', counts);
    s.set(path, 'type', 'token', 'linear', { uniform: true });
  }
  const off = g.vertexOffsets();
  const primvar = (name: string, usd: string, type: string, size: number) => {
    const va = g.vertexAttribs[name], pa = g.points[name], ra = g.primAttribs[name];
    const take = (a: { size: number; data: any[] }, i: number) => Array.from({ length: size }, (_, k) => +a.data[i * a.size + k] || 0);
    let data: number[] | null = null, interp = '';
    if (va && va.type !== 'string' && va.size >= size) (data = prims.flatMap((pi) => g.prims[pi].pts.flatMap((_, k) => take(va, off[pi] + k)))), (interp = curves ? 'vertex' : 'faceVarying');
    else if (pa && pa.type !== 'string' && pa.size >= size) (data = used.flatMap((pt) => take(pa, pt))), (interp = 'vertex');
    else if (ra && ra.type !== 'string' && ra.size >= size) (data = prims.flatMap((pi) => take(ra, pi))), (interp = 'uniform');
    if (data) s.set(path, usd, type, data, { meta: { interpolation: interp } });
  };
  primvar('Cd', 'primvars:displayColor', 'color3f[]', 3);
  primvar('uv', 'primvars:st', 'texCoord2f[]', 2);
  if (type === 'Mesh') primvar('N', 'normals', 'normal3f[]', 3);
  return path;
}

function points(s: Stage, g: Geometry, path: string): string {
  s.define(path, 'Points');
  s.set(path, 'points', 'point3f[]', g.P.slice());
  s.set(path, 'extent', 'float3[]', extent(g.P));
  const cd = g.points.Cd;
  if (cd?.size === 3 && cd.type !== 'string') s.set(path, 'primvars:displayColor', 'color3f[]', cd.data.slice(), { meta: { interpolation: 'vertex' } });
  const ps = g.points.pscale;
  if (ps?.size === 1) s.set(path, 'widths', 'float[]', ps.data.map((x: number) => 2 * x), { meta: { interpolation: 'vertex' } });
  return path;
}

function extent(P: number[]): number[] {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i++) (lo[i % 3] = Math.min(lo[i % 3], P[i])), (hi[i % 3] = Math.max(hi[i % 3], P[i]));
  return P.length ? [...lo, ...hi] : [0, 0, 0, 0, 0, 0];
}

// ===================================================================================== materials

/** MaterialDesc field ↔ UsdPreviewSurface input (non-preview fields are custom inputs). */
const MAT_INPUTS: [keyof MaterialDesc, string, string][] = [
  ['basecolor', 'diffuseColor', 'color3f'], ['rough', 'roughness', 'float'], ['metallic', 'metallic', 'float'], ['ior', 'ior', 'float'],
  ['opac', 'opacity', 'float'], ['emit', 'emissiveColor', 'color3f'], ['reflect', 'specular', 'float'], ['transmission', 'transmission', 'float'],
  ['usePointColor', 'usePointColor', 'bool'], ['texture', 'diffuseTexture', 'asset'], ['roughTexture', 'roughnessTexture', 'asset'],
];

/** Material prim with a UsdPreviewSurface Shader child named "surface". */
export function materialPrims(s: Stage, path: string, d: MaterialDesc): void {
  const sh = path + '/surface';
  s.define(path, 'Material');
  s.set(path, 'outputs:surface', 'token', undefined, { connect: [sh + '.outputs:surface'] });
  s.define(sh, 'Shader');
  s.set(sh, 'info:id', 'token', 'UsdPreviewSurface', { uniform: true });
  for (const [k, name, type] of MAT_INPUTS) if (d[k] !== '' && d[k] !== undefined) s.set(sh, 'inputs:' + name, type, Array.isArray(d[k]) ? [...(d[k] as number[])] : d[k]);
  s.set(sh, 'outputs:surface', 'token', undefined);
}

/** Reads a Material prim back into a MaterialDesc (null when `path` isn't a Material). */
export function materialDesc(f: Stage, path: string, time: number): MaterialDesc | null {
  const m = f.get(path);
  if (m?.type !== 'Material') return null;
  const conn = m.attrs['outputs:surface']?.connect?.[0];
  const shPath = conn ? conn.split('.')[0] : [...f.prims.keys()].find((k) => parentOf(k) === path && f.get(k)!.type === 'Shader');
  const sh = shPath ? f.get(shPath) : undefined;
  const d: any = { ...DEFAULT_MATERIAL };
  if (sh) for (const [k, name] of MAT_INPUTS) {
    const v = attrAt(sh.attrs['inputs:' + name], time);
    if (v !== undefined && v !== null) d[k] = v;
  }
  return d;
}

// ===================================================================================== traversal

export type Draw = { path: string; spec: PrimSpec; world: Matrix4; mat: MaterialDesc | null };
export type Lux = { path: string; spec: PrimSpec; world: Matrix4 };
export type Collected = { flat: Stage; draws: Draw[]; lights: Lux[]; cameras: Lux[] };

/**
 * Walks the composed stage at `time`: Mesh / Points / BasisCurves with world matrices and bound materials,
 * plus lights and cameras. Skips inactive, invisible, `skip` purposes and `hidden` paths; expands PointInstancers.
 */
export function collect(stage: Stage, time: number, o: { skip?: string[]; hidden?: Set<string> } = {}): Collected {
  const f = stage.flat(), kids = f.children(), skip = o.skip ?? ['guide', 'proxy'];
  const res: Collected = { flat: f, draws: [], lights: [], cameras: [] };
  const mats = new Map<string, MaterialDesc | null>();
  const bound = (path: string): MaterialDesc | null => {
    for (let p = path; p !== '/'; p = parentOf(p)) {
      const t = f.get(p)?.rels['material:binding']?.[0];
      if (!t) continue;
      if (!mats.has(t)) mats.set(t, materialDesc(f, t, time));
      return mats.get(t)!;
    }
    return null;
  };
  const visit = (path: string, parent: Matrix4, depth: number) => {
    const p = f.get(path);
    if (!p || p.spec === 'class' || p.meta.active === false || o.hidden?.has(path) || depth > 64) return;
    if (attrAt(p.attrs.visibility, time) === 'invisible' || skip.includes(attrAt(p.attrs.purpose, time))) return;
    const world = parent.clone().multiply(localMatrix(p, time));
    if (p.type === 'Mesh' || p.type === 'Points' || p.type === 'BasisCurves') res.draws.push({ path, spec: p, world, mat: bound(path) });
    else if (LIGHT_TYPES.includes(p.type)) res.lights.push({ path, spec: p, world });
    else if (p.type === 'Camera') res.cameras.push({ path, spec: p, world });
    else if (p.type === 'PointInstancer') return instances(p, world, (proto, m) => visit(proto, m, depth + 1));
    for (const c of kids.get(path) ?? []) visit(c, world, depth + 1);
  };
  for (const c of kids.get('/') ?? []) visit(c, new Matrix4(), 0);
  return res;

  function instances(p: PrimSpec, world: Matrix4, each: (proto: string, m: Matrix4) => void) {
    const protos = p.rels.prototypes ?? [], idx: number[] = attrAt(p.attrs.protoIndices, time) ?? [];
    const pos: number[] = attrAt(p.attrs.positions, time) ?? [], q: number[] | undefined = attrAt(p.attrs.orientations, time), sc: number[] | undefined = attrAt(p.attrs.scales, time);
    const v = new Vector3(), r = new Quaternion(), s = new Vector3(), m = new Matrix4();
    for (let i = 0; i < idx.length; i++) {
      const proto = protos[idx[i]];
      if (!proto) continue;
      v.fromArray(pos, i * 3);
      q ? r.set(q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3], q[i * 4]) : r.identity(); // USD quats are (real, i, j, k)
      sc ? s.fromArray(sc, i * 3) : s.set(1, 1, 1);
      // the prototype's parent transforms are replaced by the instancer's, its own local transform still applies
      each(proto, world.clone().multiply(m.compose(v, r, s)));
    }
  }
}

/** Per-triangle-vertex arrays in prim space (normals smoothed below a 60° cusp, like the SOP export). */
export type Tris = { pos: number[]; nrm: number[]; col: number[] | null; uv: number[] | null };
const CUSP = Math.cos((60 * Math.PI) / 180);

export function triangulate(p: PrimSpec, time: number): Tris {
  const P: number[] = attrAt(p.attrs.points, time) ?? [], counts: number[] = attrAt(p.attrs.faceVertexCounts, time) ?? [];
  const idx: number[] = attrAt(p.attrs.faceVertexIndices, time) ?? [], flip = attrAt(p.attrs.orientation, time) === 'leftHanded';
  const pv = (name: string, n: number) => {
    const a = p.attrs[name], d: number[] | undefined = attrAt(a, time);
    if (!d?.length) return null;
    const interp = a.meta?.interpolation ?? (d.length === n ? 'constant' : 'vertex');
    return (face: number, pt: number, fv: number) => {
      const i = interp === 'constant' ? 0 : interp === 'uniform' ? face : interp === 'faceVarying' ? fv : pt;
      return d.slice(i * n, i * n + n);
    };
  };
  const cd = pv('primvars:displayColor', 3), st = pv('primvars:st', 2);
  const fn: number[][] = [], pn = new Float64Array(P.length);
  let o = 0;
  for (const c of counts) {
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < c; k++) {
      const a = idx[o + k] * 3, b = idx[o + ((k + 1) % c)] * 3;
      x += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
      y += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
      z += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
    }
    if (flip) (x = -x), (y = -y), (z = -z);
    for (let k = 0; k < c; k++) (pn[idx[o + k] * 3] += x), (pn[idx[o + k] * 3 + 1] += y), (pn[idx[o + k] * 3 + 2] += z);
    fn.push(unit([x, y, z]));
    o += c;
  }
  const t: Tris = { pos: [], nrm: [], col: cd ? [] : null, uv: st ? [] : null };
  o = 0;
  counts.forEach((c, face) => {
    const n = fn[face];
    // shortcut: fan triangulation assumes convex polygons, like the viewport
    for (let k = 1; k + 1 < c; k++)
      for (const j of flip ? [0, k + 1, k] : [0, k, k + 1]) {
        const pt = idx[o + j];
        t.pos.push(P[pt * 3], P[pt * 3 + 1], P[pt * 3 + 2]);
        const q = unit([pn[pt * 3], pn[pt * 3 + 1], pn[pt * 3 + 2]]);
        t.nrm.push(...(q[0] * n[0] + q[1] * n[1] + q[2] * n[2] > CUSP ? q : n));
        if (cd) t.col!.push(...cd(face, pt, o + j));
        if (st) t.uv!.push(...st(face, pt, o + j));
      }
    o += c;
  });
  return t;
}

const unit = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const column = (m: Matrix4, i: number) => m.elements.slice(i * 4, i * 4 + 3);

// ===================================================================================== rendering

export type StageRenderOpts = {
  /** Camera prim path (else the first Camera prim, else framing the scene). */
  camera?: string;
  resx?: number; resy?: number;
  /** Explicit view (world matrix + vertical fov), e.g. the Scene View camera. */
  view?: { matrix: number[]; fovY: number };
};

/** Render settings authored by the Render Settings LOP. */
export function renderSettings(stage: Stage, path: string, time: number): { camera: string; resx: number; resy: number; spp: number; maxDepth: number } {
  const p = stage.flat().get(path), res: number[] = attrAt(p?.attrs.resolution, time) ?? [1280, 720];
  return {
    camera: p?.rels.camera?.[0] ?? '', resx: res[0], resy: res[1],
    spp: attrAt(p?.attrs['nodeforge:samples'], time) ?? 64, maxDepth: attrAt(p?.attrs['nodeforge:maxDepth'], time) ?? 6,
  };
}

/** Flattens the stage into the path tracer's RenderScene (world-space triangles, materials, lights, camera). */
export function stageToRenderScene(stage: Stage, time: number, o: StageRenderOpts = {}): RenderScene {
  const { draws, lights, cameras } = collect(stage, time, { skip: ['guide', 'proxy'] });
  const P: number[] = [], N: number[] = [], C: number[] = [], UV: number[] = [], M: number[] = [];
  const materials: MaterialDesc[] = [DEFAULT_MATERIAL], tris = new Map<PrimSpec, Tris>();
  const v = new Vector3(), nm = new Matrix3();
  for (const d of draws) {
    if (d.spec.type !== 'Mesh') continue; // shortcut: curves and points don't render (same as the SOP export), add when needed
    let t = tris.get(d.spec);
    if (!t) tris.set(d.spec, (t = triangulate(d.spec, time)));
    let mi = d.mat ? materials.indexOf(d.mat) : 0;
    if (mi < 0) mi = materials.push(d.mat!) - 1;
    nm.getNormalMatrix(d.world);
    for (let i = 0; i < t.pos.length; i += 3) {
      v.fromArray(t.pos, i).applyMatrix4(d.world).toArray(P, P.length);
      v.fromArray(t.nrm, i).applyMatrix3(nm).normalize().toArray(N, N.length);
      if (t.col) C.push(t.col[i], t.col[i + 1], t.col[i + 2]);
      else C.push(1, 1, 1);
      const u = (i / 3) * 2;
      UV.push(t.uv?.[u] ?? 0, t.uv?.[u + 1] ?? 0);
    }
    for (let i = 0; i < t.pos.length / 9; i++) M.push(mi);
  }

  const rl: RLight[] = [];
  let env: RenderScene['env'] | null = null;
  for (const l of lights) {
    const a = (n: string, def: any) => attrAt(l.spec.attrs['inputs:' + n], time) ?? def;
    const I = a('intensity', 1) * 2 ** a('exposure', 0), color = (a('color', [1, 1, 1]) as number[]).map((c) => c * I);
    if (l.spec.type === 'DomeLight') {
      env = { color, map: a('texture:file', ''), rot: [0, 1, 2].flatMap((i) => unit(column(l.world, i))) };
      continue;
    }
    const rect = l.spec.type === 'RectLight', disk = l.spec.type === 'DiskLight';
    const hu = rect ? a('width', 1) / 2 : a('radius', 0.5), hv = rect ? a('height', 1) / 2 : a('radius', 0.5);
    rl.push({
      // shortcut: sphere lights are points and disks are squares of the same radius; tracer has no such shapes yet
      type: l.spec.type === 'DistantLight' ? 'distant' : rect || disk ? 'area' : 'point',
      color, pos: column(l.world, 3), dir: unit(column(l.world, 2).map((x) => -x)),
      u: column(l.world, 0).map((x) => x * hu), v: column(l.world, 1).map((x) => x * hv), cosOuter: 0, cosInner: 0, shadow: a('shadow:enable', true),
    });
  }
  const pos = Float32Array.from(P);
  // same fallback as the SOP export: no lights at all gets a soft sky and a key light
  if (!rl.length && !env) {
    env = { color: [0.4, 0.42, 0.45], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] };
    rl.push({ type: 'distant', color: [1.5, 1.5, 1.5], pos: [0, 0, 0], dir: unit([-0.4, -0.8, -0.5]), u: [0, 0, 0], v: [0, 0, 0], cosOuter: 0, cosInner: 0, shadow: true });
  }

  const width = o.resx ?? 1280, height = o.resy ?? 720;
  let camera: RCamera;
  const cam = cameras.find((c) => c.path === o.camera) ?? (o.camera || o.view ? undefined : cameras[0]);
  const basis = (m: ArrayLike<number>, tanX: number, tanY: number): RCamera => ({
    pos: [m[12], m[13], m[14]], x: unit([m[0], m[1], m[2]]), y: unit([m[4], m[5], m[6]]), z: unit([m[8], m[9], m[10]]), tanX, tanY,
  });
  if (cam) {
    const tanX = (attrAt(cam.spec.attrs.horizontalAperture, time) ?? 20.955) / 2 / (attrAt(cam.spec.attrs.focalLength, time) ?? 50);
    camera = basis(cam.world.elements, tanX, (tanX * height) / width);
  } else if (o.view) {
    const tanY = Math.tan((o.view.fovY * Math.PI) / 360);
    camera = basis(o.view.matrix, (tanY * width) / height, tanY);
  } else {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i++) (lo[i % 3] = Math.min(lo[i % 3], pos[i])), (hi[i % 3] = Math.max(hi[i % 3], pos[i]));
    const c = pos.length ? lo.map((x, a) => (x + hi[a]) / 2) : [0, 0, 0];
    const r = pos.length ? Math.max(0.5, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2) : 5;
    const z = unit([0.6, 0.45, 1]), x = unit([z[2], 0, -z[0]]), y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const tanY = Math.tan((45 * Math.PI) / 360);
    camera = { pos: c.map((ci, a) => ci + z[a] * r * 2.8), x, y, z, tanX: (tanY * width) / height, tanY };
  }
  return {
    width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)),
    pos, nrm: Float32Array.from(N), col: Float32Array.from(C), uv: Float32Array.from(UV), mat: Int32Array.from(M),
    materials, lights: rl, env: env ?? { color: [0, 0, 0], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, camera,
  };
}
