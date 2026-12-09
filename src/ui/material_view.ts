// Scene View materials: previews MAT materials as MeshPhysicalMaterial. Also remembers the viewport
// camera so the Render View can render "Current viewport persp".
import * as THREE from 'three';
import { resolveMaterial, type MaterialDesc } from '../nodes/mat.ts';
import { viewportHooks } from './viewport_hooks.ts';

const cache = new WeakMap<MaterialDesc, THREE.MeshPhysicalMaterial>();

// Shared sky-gradient reflection map: without an environment, metals preview as black.
const sky = (() => {
  const w = 32, h = 16, d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1), v = t > 0.5 ? 150 + 100 * (t - 0.5) * 2 : 40 + 110 * t * 2;
    for (let x = 0; x < w; x++) d.set([v, v, v * 1.05, 255], (y * w + x) * 4);
  }
  const tex = new THREE.DataTexture(d, w, h);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
})();

function build(d: MaterialDesc): THREE.MeshPhysicalMaterial {
  const e = Math.max(...d.emit);
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(d.basecolor[0], d.basecolor[1], d.basecolor[2]),
    roughness: d.rough, metalness: d.metallic, ior: d.ior, specularIntensity: d.reflect,
    transmission: d.transmission, thickness: d.transmission ? 0.5 : 0,
    emissive: e > 0 ? new THREE.Color(d.emit[0] / e, d.emit[1] / e, d.emit[2] / e) : new THREE.Color(0), emissiveIntensity: e,
    opacity: d.opac, transparent: d.opac < 1, side: THREE.DoubleSide, envMap: sky, envMapIntensity: 0.6,
  });
}

// shortcut: one material per object (first assigned prim) and no textures (the viewport mesh has no uvs)
viewportHooks.material.push((obj, geo, ctx) => {
  const sa = geo.primAttribs.shop_materialpath;
  const path = (sa?.type === 'string' && (sa.data.find(Boolean) as string)) || (obj.parmDef('shop_materialpath') ? ctx.scene.parm(obj, 'shop_materialpath', ctx.frame) : '');
  const d = path ? resolveMaterial(ctx.scene, path, obj, ctx.frame) : null;
  if (!d) return null;
  let base = cache.get(d); // cooked descriptions are cached by the scene, so identity = node + parm values
  if (!base) cache.set(d, (base = build(d)));
  const m = base.clone(); // the viewport disposes (and may ghost) the material on every rebuild
  m.vertexColors = d.usePointColor && !!(geo.points.Cd || geo.primAttribs.Cd);
  return m;
});

export type ViewCamera = { matrix: number[]; fovY: number; aspect: number };
/** Perspective camera of the Scene View (null when no Scene View is open). */
export const viewCamera = (): ViewCamera | null => {
  const c = viewportHooks.camera;
  if (!c) return null;
  c.updateMatrixWorld();
  return { matrix: c.matrixWorld.toArray(), fovY: c.fov, aspect: c.aspect };
};
