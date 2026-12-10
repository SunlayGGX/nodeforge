// Flattens a Scene at a frame into world-space triangles, spheres (points), tubes (open polylines), instances of shared
// payloads (packed prims), materials, lights and a camera for the path tracer.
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
  /** object path, for light linking */ path?: string;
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
/** Points rendered as spheres. p: center xyz + radius; col: Cd (3 each); vel: center motion over the shutter. */
export type RSpheres = { p: Float32Array; col: Float32Array; mat: Int32Array; obj: Int32Array; vel?: Float32Array };
/** Open polylines rendered as tubes, one per segment. p: p0 xyz r0, p1 xyz r1; col: Cd at both ends (6); vel: both ends (6). */
export type RTubes = { p: Float32Array; col: Float32Array; mat: Int32Array; obj: Int32Array; vel?: Float32Array };
/** Renderable geometry in one space: triangles (9 floats each in pos/nrm/col, 6 in uv), spheres and tubes. */
export type RGeo = {
  /** 9 floats per triangle */ pos: Float32Array;
  /** per-vertex normals, 9 per triangle */ nrm: Float32Array;
  /** per-vertex Cd (1 when missing), 9 per triangle */ col: Float32Array;
  /** per-vertex uv, 6 per triangle */ uv: Float32Array;
  /** material index per triangle */ mat: Int32Array;
  /** object index per triangle (into RenderScene.objects, for light linking) */ obj?: Int32Array;
  /** per-vertex motion over the shutter (point v × shutter time), 9 per triangle */ vel?: Float32Array;
  /** per-vertex value of the material's displacement attribute (MaterialDesc.dispAttrib), 3 per triangle */ dattr?: Float32Array;
  spheres?: RSpheres; tubes?: RTubes;
};
/** Packed prims: instance k shows protos[proto[k]] through xf (object → world, row-major 3x4; xf1 at shutter close). */
export type RInstances = {
  proto: Int32Array; xf: Float32Array; xf1?: Float32Array; obj: Int32Array;
  /** material override (-1 = the payload's own) */ mat: Int32Array;
  /** Cd tint (rgb), from the packed prim when its payload has no Cd */ cd: Float32Array;
};
export type RenderScene = RGeo & {
  width: number; height: number;
  materials: MaterialDesc[]; lights: RLight[];
  /** env color × intensity; map = equirect image URL; rot = world→env 3x3 (row major) */
  env: { color: number[]; map: string; rot: number[]; path?: string };
  camera: RCamera;
  /** fog volumes (optional so older producers stay valid) */ volumes?: RVolume[];
  /** shared payloads of `instances` (their own space) */ protos?: RGeo[];
  instances?: RInstances;
  /** object paths, indexed by the obj arrays */ objects?: string[];
  /** light path → object paths it lights (scene.extras.lightlink); lights without an entry light everything */
  lightlink?: Record<string, string[]>;
  /** vel / xf1 data present: every camera ray picks a shutter time */ motion?: boolean;
};
export type ExportOpts = {
  /** obj/cam path; ignored when it doesn't resolve to a camera */ camera?: string;
  /** camera world matrix (16, column major) + vertical fov in degrees, e.g. the Scene View camera */ view?: { matrix: number[]; fovY: number };
  resx?: number; resy?: number;
  /** depth of field from the camera's fstop/focus parms */ dof?: boolean;
  /** motion blur: shutter length in frames (0/missing = off) */ mblur?: number;
};

const CUSP = Math.cos((60 * Math.PI) / 180);
const norm = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const col = (m: Matrix4, i: number) => m.elements.slice(i * 4, i * 4 + 3);
/** Row-major 3x4 of a Matrix4. */
const rows34 = (m: Matrix4) => { const e = m.elements; return [0, 1, 2].flatMap((r) => [e[r], e[4 + r], e[8 + r], e[12 + r]]); };
const POINT_RADIUS = 0.05, CURVE_RADIUS = 0.005;

/** Growing arrays of one RGeo. */
class GeoBuf {
  P: number[] = []; N: number[] = []; C: number[] = []; UV: number[] = []; M: number[] = []; O: number[] = []; V: number[] = []; D: number[] = [];
  sp: number[] = []; sc: number[] = []; sm: number[] = []; so: number[] = []; sv: number[] = [];
  tp: number[] = []; tc: number[] = []; tm: number[] = []; to: number[] = []; tv: number[] = [];
  moving = false; disp = false;
  done(): RGeo {
    const g: RGeo = { pos: Float32Array.from(this.P), nrm: Float32Array.from(this.N), col: Float32Array.from(this.C), uv: Float32Array.from(this.UV), mat: Int32Array.from(this.M), obj: Int32Array.from(this.O) };
    if (this.moving) g.vel = Float32Array.from(this.V);
    if (this.disp) g.dattr = Float32Array.from(this.D);
    if (this.sm.length) g.spheres = { p: Float32Array.from(this.sp), col: Float32Array.from(this.sc), mat: Int32Array.from(this.sm), obj: Int32Array.from(this.so), ...(this.moving ? { vel: Float32Array.from(this.sv) } : {}) };
    if (this.tm.length) g.tubes = { p: Float32Array.from(this.tp), col: Float32Array.from(this.tc), mat: Int32Array.from(this.tm), obj: Int32Array.from(this.to), ...(this.moving ? { vel: Float32Array.from(this.tv) } : {}) };
    return g;
  }
}

export function exportScene(scene: Scene, frame = scene.frame, o: ExportOpts = {}): RenderScene {
  const base = new GeoBuf(), protos: RGeo[] = [], objects: string[] = [];
  const inst = { proto: [] as number[], xf: [] as number[], xf1: [] as number[], obj: [] as number[], mat: [] as number[], cd: [] as number[] };
  const materials: MaterialDesc[] = [DEFAULT_MATERIAL];
  const lights: RLight[] = [];
  const volumes: RVolume[] = [];
  let env: RenderScene['env'] | null = null;
  const parm = (n: Node, name: string, def: any) => (n.parmDef(name) ? scene.parm(n, name, frame) : def);
  const shutter = Math.max(0, o.mblur ?? 0), dt = shutter / scene.fps; // point v is per second
  const matIndex = (path: string, obj: Node) => {
    const d = resolveMaterial(scene, path, obj, frame);
    if (!d) return 0;
    const i = materials.indexOf(d);
    return i < 0 ? materials.push(d) - 1 : i;
  };

  /** Appends a geometry's non-packed prims and loose points through `xf` (world, or identity for payloads). */
  const addGeo = (b: GeoBuf, geo: Geometry, xf: Matrix4, obj: Node, oi: number) => {
    const np = geo.numPoints, wp = new Float64Array(np * 3), v = new Vector3();
    for (let i = 0; i < np; i++) v.fromArray(geo.P, i * 3).applyMatrix4(xf).toArray(wp, i * 3);
    const lin = new Matrix3().setFromMatrix4(xf), nm = new Matrix3().getNormalMatrix(xf);
    const vA = shutter && geo.points.v?.size === 3 ? geo.points.v.data : null;
    const wv = new Float64Array(vA ? np * 3 : 0);
    if (vA) for (let i = 0; i < np; i++) v.fromArray(vA, i * 3).applyMatrix3(lin).multiplyScalar(dt).toArray(wv, i * 3);
    if (vA) b.moving = true;
    const vel = (i: number) => (vA ? [wv[i * 3], wv[i * 3 + 1], wv[i * 3 + 2]] : [0, 0, 0]);
    const fn = geo.prims.map((p) => {
      if (!p.closed || p.pts.length < 3 || p.packed) return null;
      let nx = 0, ny = 0, nz = 0;
      for (let i = 0; i < p.pts.length; i++) {
        const a = p.pts[i] * 3, c = p.pts[(i + 1) % p.pts.length] * 3;
        nx += (wp[a + 1] - wp[c + 1]) * (wp[a + 2] + wp[c + 2]);
        ny += (wp[a + 2] - wp[c + 2]) * (wp[a] + wp[c]);
        nz += (wp[a] - wp[c]) * (wp[a + 1] + wp[c + 1]);
      }
      return nx || ny || nz ? norm([nx, ny, nz]) : null;
    });
    const vecAttr = (name: string, size: number) => (geo.vertexAttribs[name]?.size ?? geo.points[name]?.size ?? 0) >= size ? geo.vertexOrPoint(name) : null;
    const ptN = vecAttr('N', 3), off = geo.vertexOffsets();
    const inc: number[][] = ptN ? [] : Array.from({ length: np }, () => []);
    if (!ptN) fn.forEach((f, i) => f && geo.prims[i].pts.forEach((pt) => inc[pt].push(i)));
    const cd = (a?: { size: number; type?: string; data: any[] }) => (a?.size === 3 && a.type !== 'string' ? a.data : null);
    const prCd = cd(geo.primAttribs.Cd), ptCd = cd(geo.points.Cd);
    const cdOf = (pi: number, pt: number) => (prCd && pi >= 0 ? prCd.slice(pi * 3, pi * 3 + 3) : ptCd ? ptCd.slice(pt * 3, pt * 3 + 3) : [1, 1, 1]);
    const uvA = vecAttr('uv', 2);
    // materials: prim shop_materialpath, else the object's Material parm
    const objMat = parm(obj, 'shop_materialpath', '');
    const sa = geo.primAttribs.shop_materialpath, strs = sa?.type === 'string' ? sa.data : null;
    const byPath = new Map<string, number>();
    const matOf = (pi: number) => {
      const path: string = (strs?.[pi] as string) || objMat;
      let idx = byPath.get(path);
      if (idx === undefined) byPath.set(path, (idx = matIndex(path, obj)));
      return idx;
    };
    // radius of points and curves: width / 2, else pscale (point, then prim attribute), else a default
    const num1 = (a?: { size: number; type?: string; data: any[] }) => (a && a.type !== 'string' ? a : null);
    const wA = num1(geo.points.width), psA = num1(geo.points.pscale), wPr = num1(geo.primAttribs.width), psPr = num1(geo.primAttribs.pscale);
    const scale = Math.cbrt(Math.abs(lin.determinant()));
    const radius = (pt: number, pi: number, def: number) => scale * Math.max(1e-5,
      wA ? wA.data[pt * wA.size] / 2 : psA ? psA.data[pt * psA.size] : wPr && pi >= 0 ? wPr.data[pi * wPr.size] / 2 : psPr && pi >= 0 ? psPr.data[pi * psPr.size] : def);
    const dReaders = new Map<string, ((pt: number, vx: number) => ArrayLike<number>) | null>();
    const used = new Uint8Array(np);
    const at = (i: number) => [wp[i * 3], wp[i * 3 + 1], wp[i * 3 + 2]];
    geo.prims.forEach((prim, pi) => {
      const pts = prim.pts;
      for (const p of pts) used[p] = 1;
      if (prim.packed) return;
      const f = fn[pi];
      if (!f) {
        if (prim.closed || pts.length < 2) return; // shortcut: degenerate polygons don't render
        const mi = matOf(pi);
        for (let k = 0; k + 1 < pts.length; k++) {
          const a = pts[k], c = pts[k + 1];
          b.tp.push(...at(a), radius(a, pi, CURVE_RADIUS), ...at(c), radius(c, pi, CURVE_RADIUS));
          b.tc.push(...cdOf(pi, a), ...cdOf(pi, c));
          b.tm.push(mi), b.to.push(oi), b.tv.push(...vel(a), ...vel(c));
        }
        return;
      }
      const mi = matOf(pi), dName = materials[mi].dispAttrib;
      let dRead = dName ? dReaders.get(dName) : null;
      if (dName && dRead === undefined) dReaders.set(dName, (dRead = vecAttr(dName, 1)));
      if (dName) b.disp = true;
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
          b.P.push(wp[i * 3], wp[i * 3 + 1], wp[i * 3 + 2]);
          b.N.push(...vn[j]);
          b.C.push(...cdOf(pi, i));
          const t = uvA?.(i, off[pi] + j);
          b.UV.push(t?.[0] ?? 0, t?.[1] ?? 0);
          b.V.push(...vel(i));
          b.D.push(dRead ? +dRead(i, off[pi] + j)[0] || 0 : 0);
        }
        b.M.push(mi), b.O.push(oi);
      }
    });
    // points no prim uses render as spheres (particles)
    for (let i = 0; i < np; i++) {
      if (used[i]) continue;
      b.sp.push(...at(i), radius(i, -1, POINT_RADIUS));
      b.sc.push(...cdOf(-1, i)), b.sm.push(matOf(-1)), b.so.push(oi), b.sv.push(...vel(i));
    }
  };

  const ident = new Matrix4(), m = new Matrix4(), m1 = new Matrix4();
  const pushInst = (proto: number, xf: Matrix4, xf1: Matrix4, oi: number, mat: number, cd: number[]) => {
    inst.proto.push(proto), inst.xf.push(...rows34(xf)), inst.xf1.push(...rows34(xf1)), inst.obj.push(oi), inst.mat.push(mat), inst.cd.push(...cd);
  };

  for (const obj of scene.objects()) {
    const world = scene.worldTransform(obj, frame);
    const type = obj.def.type;
    if (obj.net?.context === 'sop') {
      if (!obj.flags.display || !parm(obj, 'tdisplay', true)) continue;
      const geo = scene.objectGeometry(obj, frame);
      if (!geo) continue;
      const vol = exportVolume(geo, world);
      if (vol) volumes.push(vol);
      if (!geo.numPoints) continue;
      const oi = objects.push(obj.path()) - 1;
      const world1 = shutter ? scene.worldTransform(obj, frame + shutter) : world, moving = !world1.equals(world);
      if (moving) {
        // transform blur: the object becomes an instance of itself, moving from world to world1
        const b = new GeoBuf();
        addGeo(b, geo, ident, obj, oi);
        pushInst(protos.push(b.done()) - 1, world, world1, oi, -1, [1, 1, 1]);
      } else addGeo(base, geo, world, obj, oi);
      // packed prims: instances of shared payloads (a payload converts once per object)
      const payloads = new Map<Geometry, number>();
      const sa = geo.primAttribs.shop_materialpath, strs = sa?.type === 'string' ? sa.data : null;
      const prCd = geo.primAttribs.Cd?.size === 3 ? geo.primAttribs.Cd.data : null, ptCd = geo.points.Cd?.size === 3 ? geo.points.Cd.data : null;
      const vA = shutter && geo.points.v?.size === 3 ? geo.points.v.data : null;
      geo.prims.forEach((p, pi) => {
        if (!p.packed) return;
        let proto = payloads.get(p.packed.geo);
        if (proto === undefined) {
          const b = new GeoBuf();
          addGeo(b, p.packed.geo.unpack(), ident, obj, oi); // shortcut: nested packed prims are flattened into their payload
          payloads.set(p.packed.geo, (proto = protos.push(b.done()) - 1));
        }
        const pt = p.pts[0], own = !!p.packed.geo.points.Cd || !!p.packed.geo.primAttribs.Cd;
        const cd = own ? [1, 1, 1] : prCd ? prCd.slice(pi * 3, pi * 3 + 3) : ptCd ? ptCd.slice(pt * 3, pt * 3 + 3) : [1, 1, 1];
        geo.packedTransform(pi, m);
        m1.copy(m);
        if (vA) m1.elements[12] += vA[pt * 3] * dt, m1.elements[13] += vA[pt * 3 + 1] * dt, m1.elements[14] += vA[pt * 3 + 2] * dt;
        pushInst(proto, m.premultiply(world), m1.premultiply(world1), oi, strs?.[pi] ? matIndex(strs[pi], obj) : -1, cd);
      });
    } else if (type === 'hlight') {
      const I = parm(obj, 'light_intensity', 1) * 2 ** parm(obj, 'light_exposure', 0);
      const size = parm(obj, 'areasize', [1, 1]), half = ((parm(obj, 'coneangle', 45) / 2) * Math.PI) / 180;
      lights.push({
        type: parm(obj, 'light_type', 'point'), color: parm(obj, 'light_color', [1, 1, 1]).map((c: number) => c * I),
        pos: col(world, 3), dir: norm(col(world, 2).map((x) => -x)),
        u: col(world, 0).map((x) => (x * size[0]) / 2), v: col(world, 1).map((x) => (x * size[1]) / 2),
        cosOuter: Math.cos(half), cosInner: Math.cos(half * 0.8), shadow: parm(obj, 'shadow', true), path: obj.path(),
      });
    } else if (type === 'envlight') {
      const I = parm(obj, 'light_intensity', 1);
      const rot = [0, 1, 2].flatMap((a) => norm(col(world, a))); // rows = object axes, so rot·d maps world → env space
      env = { color: parm(obj, 'light_color', [1, 1, 1]).map((c: number) => c * I), map: parm(obj, 'env_map', ''), rot, path: obj.path() };
    }
  }

  const g = base.done(), pos = g.pos;
  // shortcut: a scene without lights gets a soft sky and a key light so it isn't black, like the viewport headlight
  if (!lights.length && !env) {
    env = { color: [0.4, 0.42, 0.45], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] };
    lights.push({ type: 'distant', color: [1.5, 1.5, 1.5], pos: [0, 0, 0], dir: norm([-0.4, -0.8, -0.5]), u: [0, 0, 0], v: [0, 0, 0], cosOuter: 0, cosInner: 0, shadow: true });
  }

  // camera
  const camNode = o.camera ? scene.node(o.camera) : null;
  let width = o.resx ?? 640, height = o.resy ?? 360, camera: RCamera;
  const basis = (e: number[] | Float32Array | Matrix4['elements'], tanX: number, tanY: number): RCamera => ({
    pos: [e[12], e[13], e[14]], x: norm([e[0], e[1], e[2]]), y: norm([e[4], e[5], e[6]]), z: norm([e[8], e[9], e[10]]), tanX, tanY,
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
    // default camera looking at the scene bounds (triangles, points and instance origins)
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    const grow = (x: number, a: number) => { lo[a] = Math.min(lo[a], x); hi[a] = Math.max(hi[a], x); };
    for (let i = 0; i < pos.length; i++) grow(pos[i], i % 3);
    g.spheres?.p.forEach((x, i) => i % 4 < 3 && grow(x, i % 4));
    inst.xf.forEach((x, i) => i % 4 === 3 && grow(x, (i >> 2) % 3));
    const any = lo[0] <= hi[0];
    const c = any ? lo.map((x, a) => (x + hi[a]) / 2) : [0, 0, 0];
    const r = any ? Math.max(0.5, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2) : 5;
    const z = norm([0.6, 0.45, 1]), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    const tanY = Math.tan((45 * Math.PI) / 360);
    camera = { pos: c.map((ci, a) => ci + z[a] * r * 2.8), x, y, z, tanX: (tanY * width) / height, tanY };
  }
  const ll = scene.extras.lightlink;
  const moving = !!g.vel || protos.some((p) => p.vel) || inst.xf1.some((x, i) => x !== inst.xf[i]);
  return {
    ...g, width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)),
    materials, lights, env: env ?? { color: [0, 0, 0], map: '', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, camera, volumes, objects,
    ...(inst.proto.length ? {
      protos, instances: {
        proto: Int32Array.from(inst.proto), xf: Float32Array.from(inst.xf), obj: Int32Array.from(inst.obj), mat: Int32Array.from(inst.mat), cd: Float32Array.from(inst.cd),
        ...(moving ? { xf1: Float32Array.from(inst.xf1) } : {}),
      },
    } : {}),
    ...(ll && typeof ll === 'object' ? { lightlink: ll as Record<string, string[]> } : {}),
    ...(moving ? { motion: true } : {}),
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
