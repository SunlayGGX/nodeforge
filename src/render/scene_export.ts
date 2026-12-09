// Flattens a Scene at a frame into world-space triangles, materials, lights and a camera for the path tracer.
// Plain data + typed arrays only, so it can be posted to the render worker.
import { Matrix3, Matrix4, Vector3 } from 'three';
import type { Geometry } from '../core/geometry.ts';
import type { Node, Scene } from '../core/scene.ts';
import { DEFAULT_MATERIAL, resolveMaterial, type MaterialDesc } from '../nodes/mat.ts';
import { isSdf, resampleTo } from '../vol/grid.ts';

export type RLight = {
  type: string; /** color × intensity × 2^exposure */ color: number[]; pos: number[];
  /** emission direction (object -Z) */ dir: number[];
  /** area light half-size axes */ u: number[]; v: number[];
  cosOuter: number; cosInner: number; shadow: boolean;
};
/** lens: thin-lens aperture radius (world units, 0/missing = pinhole); focus: distance of the sharp plane. */
export type RCamera = { pos: number[]; x: number[]; y: number[]; z: number[]; tanX: number; tanY: number; lens?: number; focus?: number };
/** Fog volume: `xf` maps world → grid uvw (row-major 3x4, box = [0,1]^3), fields are x-fastest voxel arrays. */
export type RVolume = {
  xf: number[]; res: number[];
  /** density (× sigma = extinction per world unit) */ density: Float32Array; sigma: number;
  /** emission driver (flame, or temperature × 0.3 in heat mode) on the same grid; fed through the fire ramp × emitScale */ emit: Float32Array | null; emitScale: number;
  /** single-scattering albedo */ color: number[];
};
export type RenderScene = {
  width: number; height: number;
  /** 9 floats per triangle (world space) */ pos: Float32Array;
  /** per-vertex normals, 9 per triangle */ nrm: Float32Array;
  /** per-vertex Cd (1 when missing), 9 per triangle */ col: Float32Array;
  /** per-vertex uv, 6 per triangle */ uv: Float32Array;
  /** material index per triangle */ mat: Int32Array;
  materials: MaterialDesc[]; lights: RLight[];
  /** env color × intensity; map = equirect image URL; rot = world→env 3x3 (row major) */
  env: { color: number[]; map: string; rot: number[] };
  camera: RCamera;
  /** fog volumes (optional so older producers stay valid) */ volumes?: RVolume[];
};
export type ExportOpts = {
  /** obj/cam path; ignored when it doesn't resolve to a camera */ camera?: string;
  /** camera world matrix (16, column major) + vertical fov in degrees, e.g. the Scene View camera */ view?: { matrix: number[]; fovY: number };
  resx?: number; resy?: number;
  /** depth of field from the camera's fstop/focus parms */ dof?: boolean;
};

const CUSP = Math.cos((60 * Math.PI) / 180);
const norm = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const col = (m: Matrix4, i: number) => m.elements.slice(i * 4, i * 4 + 3);

export function exportScene(scene: Scene, frame = scene.frame, o: ExportOpts = {}): RenderScene {
  const P: number[] = [], N: number[] = [], C: number[] = [], UV: number[] = [], M: number[] = [];
  const materials: MaterialDesc[] = [DEFAULT_MATERIAL];
  const lights: RLight[] = [];
  const volumes: RVolume[] = [];
  let env: RenderScene['env'] | null = null;
  const parm = (n: Node, name: string, def: any) => (n.parmDef(name) ? scene.parm(n, name, frame) : def);
  const v = new Vector3();

  for (const obj of scene.objects()) {
    const world = scene.worldTransform(obj, frame);
    const type = obj.def.type;
    if (obj.net?.context === 'sop') {
      if (!obj.flags.display || !parm(obj, 'tdisplay', true)) continue;
      const geo = scene.objectGeometry(obj, frame)?.unpack();
      if (!geo) continue;
      const vol = exportVolume(geo, world);
      if (vol) volumes.push(vol);
      if (!geo.prims.length) continue;
      // world positions and face normals
      const np = geo.numPoints, wp = new Float64Array(np * 3);
      for (let i = 0; i < np; i++) v.fromArray(geo.P, i * 3).applyMatrix4(world).toArray(wp, i * 3);
      const fn = geo.prims.map((p) => {
        if (!p.closed || p.pts.length < 3) return null;
        let nx = 0, ny = 0, nz = 0;
        for (let i = 0; i < p.pts.length; i++) {
          const a = p.pts[i] * 3, b = p.pts[(i + 1) % p.pts.length] * 3;
          nx += (wp[a + 1] - wp[b + 1]) * (wp[a + 2] + wp[b + 2]);
          ny += (wp[a + 2] - wp[b + 2]) * (wp[a] + wp[b]);
          nz += (wp[a] - wp[b]) * (wp[a + 1] + wp[b + 1]);
        }
        return nx || ny || nz ? norm([nx, ny, nz]) : null;
      });
      const vecAttr = (name: string, size: number) => (geo.vertexAttribs[name]?.size ?? geo.points[name]?.size ?? 0) >= size ? geo.vertexOrPoint(name) : null;
      const ptN = vecAttr('N', 3), off = geo.vertexOffsets();
      const nm = new Matrix3().getNormalMatrix(world);
      const inc: number[][] = ptN ? [] : Array.from({ length: np }, () => []);
      if (!ptN) fn.forEach((f, i) => f && geo.prims[i].pts.forEach((pt) => inc[pt].push(i)));
      const cd = (a?: { size: number; type?: string; data: any[] }) => (a?.size === 3 && a.type !== 'string' ? a.data : null);
      const prCd = cd(geo.primAttribs.Cd), ptCd = cd(geo.points.Cd);
      const uvA = vecAttr('uv', 2);
      // materials: prim shop_materialpath, else the object's Material parm
      const objMat = parm(obj, 'shop_materialpath', '');
      const sa = geo.primAttribs.shop_materialpath, strs = sa?.type === 'string' ? sa.data : null;
      const byPath = new Map<string, number>();
      const matOf = (pi: number) => {
        const path: string = (strs?.[pi] as string) || objMat;
        let idx = byPath.get(path);
        if (idx === undefined) {
          const d = resolveMaterial(scene, path, obj, frame);
          idx = d ? materials.indexOf(d) : 0;
          if (idx < 0) idx = materials.push(d!) - 1;
          byPath.set(path, idx);
        }
        return idx;
      };
      geo.prims.forEach((prim, pi) => {
        const f = fn[pi];
        if (!f) return; // shortcut: open polylines and lone points don't render, add curve/point primitives when needed
        const pts = prim.pts, mi = matOf(pi);
        const vn = pts.map((i, j) => {
          if (ptN) return norm(v.fromArray(ptN(i, off[pi] + j)).applyMatrix3(nm).toArray());
          let x = 0, y = 0, z = 0;
          for (const q of inc[i]) { const g = fn[q]!; if (g[0] * f[0] + g[1] * f[1] + g[2] * f[2] > CUSP) x += g[0], y += g[1], z += g[2]; }
          return norm([x, y, z]);
        });
        // shortcut: fan triangulation assumes convex polygons, like the viewport
        for (let k = 1; k + 1 < pts.length; k++) {
          for (const j of [0, k, k + 1]) {
            const i = pts[j];
            P.push(wp[i * 3], wp[i * 3 + 1], wp[i * 3 + 2]);
            N.push(...vn[j]);
            const c = prCd ? prCd.slice(pi * 3, pi * 3 + 3) : ptCd ? ptCd.slice(i * 3, i * 3 + 3) : [1, 1, 1];
            C.push(c[0], c[1], c[2]);
            const t = uvA?.(i, off[pi] + j);
            UV.push(t?.[0] ?? 0, t?.[1] ?? 0);
          }
          M.push(mi);
        }
      });
    } else if (type === 'hlight') {
      const I = parm(obj, 'light_intensity', 1) * 2 ** parm(obj, 'light_exposure', 0);
      const size = parm(obj, 'areasize', [1, 1]), half = ((parm(obj, 'coneangle', 45) / 2) * Math.PI) / 180;
      lights.push({
        type: parm(obj, 'light_type', 'point'), color: parm(obj, 'light_color', [1, 1, 1]).map((c: number) => c * I),
        pos: col(world, 3), dir: norm(col(world, 2).map((x) => -x)),
        u: col(world, 0).map((x) => (x * size[0]) / 2), v: col(world, 1).map((x) => (x * size[1]) / 2),
        cosOuter: Math.cos(half), cosInner: Math.cos(half * 0.8), shadow: parm(obj, 'shadow', true),
      });
    } else if (type === 'envlight') {
      const I = parm(obj, 'light_intensity', 1);
      const rot = [0, 1, 2].flatMap((a) => norm(col(world, a))); // rows = object axes, so rot·d maps world → env space
      env = { color: parm(obj, 'light_color', [1, 1, 1]).map((c: number) => c * I), map: parm(obj, 'env_map', ''), rot };
    }
  }

  const pos = Float32Array.from(P);
  // shortcut: a scene without lights gets a soft sky and a key light so it isn't black, like the viewport headlight
  if (!lights.length && !env) {
    env = { color: [0.4, 0.42, 0.45], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] };
    lights.push({ type: 'distant', color: [1.5, 1.5, 1.5], pos: [0, 0, 0], dir: norm([-0.4, -0.8, -0.5]), u: [0, 0, 0], v: [0, 0, 0], cosOuter: 0, cosInner: 0, shadow: true });
  }

  // camera
  const camNode = o.camera ? scene.node(o.camera) : null;
  let width = o.resx ?? 640, height = o.resy ?? 360, camera: RCamera;
  const basis = (m: number[] | Float32Array | Matrix4['elements'], tanX: number, tanY: number): RCamera => ({
    pos: [m[12], m[13], m[14]], x: norm([m[0], m[1], m[2]]), y: norm([m[4], m[5], m[6]]), z: norm([m[8], m[9], m[10]]), tanX, tanY,
  });
  if (camNode?.def.type === 'cam') {
    width = o.resx ?? scene.parm(camNode, 'resx', frame);
    height = o.resy ?? scene.parm(camNode, 'resy', frame);
    const tanX = scene.parm(camNode, 'aperture', frame) / 2 / scene.parm(camNode, 'focal', frame);
    camera = basis(scene.worldTransform(camNode, frame).elements, tanX, (tanX * height) / width);
    const fstop = parm(camNode, 'fstop', 0);
    if (o.dof && fstop > 0) {
      camera.lens = (scene.parm(camNode, 'focal', frame) * 0.001) / (2 * fstop); // focal length is in mm, scene units are meters
      camera.focus = Math.max(1e-3, parm(camNode, 'focus', 5));
    }
  } else if (o.view) {
    const tanY = Math.tan((o.view.fovY * Math.PI) / 360);
    camera = basis(o.view.matrix, (tanY * width) / height, tanY);
  } else {
    // default camera looking at the scene bounds
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i++) { const a = i % 3; lo[a] = Math.min(lo[a], pos[i]); hi[a] = Math.max(hi[a], pos[i]); }
    const c = pos.length ? lo.map((x, a) => (x + hi[a]) / 2) : [0, 0, 0];
    const r = pos.length ? Math.max(0.5, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2) : 5;
    const z = norm([0.6, 0.45, 1]), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    const tanY = Math.tan((45 * Math.PI) / 360);
    camera = { pos: c.map((ci, a) => ci + z[a] * r * 2.8), x, y, z, tanX: (tanY * width) / height, tanY };
  }
  return {
    width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)),
    pos, nrm: Float32Array.from(N), col: Float32Array.from(C), uv: Float32Array.from(UV), mat: Int32Array.from(M),
    materials, lights, env: env ?? { color: [0, 0, 0], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, camera, volumes,
  };
}

/** The object's fog volume as the Scene View draws it (vis_* detail attributes): density, plus flame/temperature glow. */
function exportVolume(geo: Geometry, world: Matrix4): RVolume | null {
  const det = geo.detail as Record<string, any>, mode = String(det.vis_mode ?? 'smoke');
  // shortcut: iso-surface display, SDFs and extra fog fields don't render; convert them to polygons, or add a field list when needed
  if (!geo.volumes.length || mode === 'off' || mode === 'iso') return null;
  const find = (n: string) => geo.volumes.find((x) => x.name === n);
  const fog = find(String(det.vis_density_field ?? 'density')), T = find('temperature'), F = find('flame');
  const dens = fog && !isSdf(fog) ? fog : undefined, src = mode === 'heat' ? T : F, ref = dens ?? src;
  if (!ref) return null;
  const density = dens ? dens.data : new Float32Array(ref.data.length);
  let emit = src ? resampleTo(src, ref) : null;
  if (emit && mode === 'heat') emit = emit.map((x) => x * 0.3);
  const size = [0, 1, 2].map((a) => ref.max[a] - ref.min[a] || 1);
  const m = new Matrix4().makeScale(1 / size[0], 1 / size[1], 1 / size[2])
    .multiply(new Matrix4().makeTranslation(-ref.min[0], -ref.min[1], -ref.min[2])).multiply(world.clone().invert());
  const e = m.elements; // column-major
  return {
    xf: [0, 1, 2].flatMap((r) => [e[r], e[4 + r], e[8 + r], e[12 + r]]), res: [...ref.res],
    density, sigma: 6 * +(det.vis_density_scale ?? 1), emit, emitScale: +(det.vis_emission_scale ?? 1),
    color: Array.isArray(det.vis_color) ? det.vis_color.slice(0, 3) : [0.85, 0.85, 0.85],
  };
}
