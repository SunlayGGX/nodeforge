// Scene View materials: previews MAT materials as MeshPhysicalMaterial (textures, clear coat, sheen), with
// MaterialX-style graphs compiled to GLSL from the same expressions and noise as the renderers, so the viewport
// matches the render. Also remembers the viewport camera so the Render View can render "Current viewport persp".
import * as THREE from 'three';
import { resolveMaterial, type MaterialDesc } from '../nodes/mat.ts';
import { MX_GLSL, mxFiles, mxGlsl } from '../render/mx.ts';
import { viewportHooks } from './viewport_hooks.ts';

const cache = new WeakMap<MaterialDesc, THREE.MeshPhysicalMaterial>();
const textures = new Map<string, THREE.Texture>();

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

/** A file parm's image, loaded once; raw = no color decoding (graphs decode ^2.2 themselves, like the renderers). */
function tex(url: string, raw: boolean): THREE.Texture {
  const key = (raw ? 'raw:' : 'srgb:') + url;
  let t = textures.get(key);
  if (!t) {
    t = new THREE.TextureLoader().load(url, () => viewportHooks.app?.emit('selection')); // redraw once it arrives
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = raw ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    textures.set(key, t);
  }
  return t;
}

// shortcut: the preview evaluates base color, roughness, metalness, normal and emission graphs; other graph inputs
// (coat, sheen, subsurface, opacity, displacement) preview with their constants
const TARGETS: Record<string, (e: string) => string> = {
  base_color: (e) => `diffuseColor.rgb = ${e};`,
  roughness: (e) => `roughnessFactor = clamp((${e}).x, 0.04, 1.0);`,
  metalness: (e) => `metalnessFactor = clamp((${e}).x, 0.0, 1.0);`,
  normal: (e) => `normal = normalize((viewMatrix * vec4(${e}, 0.0)).xyz);`,
};

/** Injects the material's graph into three's physical shader: world position, normal, uv and uv tangents per fragment. */
function applyGraph(m: THREE.MeshPhysicalMaterial, d: MaterialDesc): void {
  const g = d.graph ?? {}, files = [...new Set(Object.entries(g).filter(([k]) => TARGETS[k] || k === 'emission_color').flatMap(([, e]) => mxFiles(e)))];
  const img = (f: string, uv: string) => { const i = files.indexOf(f); return i < 0 ? 'vec3(0.0)' : `pow(max(texture(nfTex${i}, ${uv}).rgb, vec3(0.0)), vec3(2.2))`; };
  const main = Object.entries(TARGETS).filter(([k]) => g[k]).map(([k, f]) => f(mxGlsl(g[k], img))).join('\n  ');
  const emit = g.emission_color ? `totalEmissiveRadiance = ${mxGlsl(g.emission_color, img)};` : '';
  if (!main && !emit) return;
  const uniforms = Object.fromEntries(files.map((f, i) => [`nfTex${i}`, { value: tex(f, true) }]));
  const decl = 'varying vec3 vNfP, vNfN;\nvarying vec2 vNfUv;\n', key = main + emit;
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, uniforms);
    s.vertexShader = decl + s.vertexShader.replace('#include <fog_vertex>', `#include <fog_vertex>
  vec4 nfW = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    nfW = instanceMatrix * nfW;
  #endif
  vNfP = (modelMatrix * nfW).xyz;
  vNfN = inverseTransformDirection(transformedNormal, viewMatrix);
  vNfUv = uv;`);
    s.fragmentShader = decl + files.map((_, i) => `uniform sampler2D nfTex${i};\n`).join('') + MX_GLSL + s.fragmentShader
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  vec3 sP = vNfP, sN = normalize(vNfN) * (gl_FrontFacing ? 1.0 : -1.0);
  #if defined(USE_COLOR) || defined(USE_COLOR_ALPHA)
    vec3 sCd = vColor.rgb;
  #else
    vec3 sCd = vec3(1.0);
  #endif
  vec2 sUV = vNfUv;
  vec3 nfP1 = dFdx(vNfP), nfP2 = dFdy(vNfP);
  vec2 nfU1 = dFdx(vNfUv), nfU2 = dFdy(vNfUv);
  float nfDet = nfU1.x * nfU2.y - nfU1.y * nfU2.x;
  vec3 sT = nfDet != 0.0 ? nfP1 * nfU2.y - nfP2 * nfU1.y : vec3(0.0), sB = nfDet != 0.0 ? nfP2 * nfU1.x - nfP1 * nfU2.x : vec3(0.0);
  sT = dot(sT, sT) > 0.0 ? normalize(sT * sign(nfDet)) : sT;
  sB = dot(sB, sB) > 0.0 ? normalize(sB * sign(nfDet)) : sB;
  ${main}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n  ${emit}`);
  };
  m.customProgramCacheKey = () => key;
}

function build(d: MaterialDesc): THREE.MeshPhysicalMaterial {
  const e = Math.max(...d.emit);
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(d.basecolor[0], d.basecolor[1], d.basecolor[2]),
    roughness: d.rough, metalness: d.metallic, ior: d.ior, specularIntensity: d.reflect,
    transmission: d.transmission, thickness: d.transmission ? 0.5 : 0,
    emissive: e > 0 ? new THREE.Color(d.emit[0] / e, d.emit[1] / e, d.emit[2] / e) : new THREE.Color(0), emissiveIntensity: e,
    opacity: d.opac, transparent: d.opac < 1, side: THREE.DoubleSide, envMap: sky, envMapIntensity: 0.6,
    clearcoat: d.coat ?? 0, clearcoatRoughness: d.coatRough ?? 0.1, sheen: d.sheen ?? 0, sheenRoughness: 0.5,
    sheenColor: new THREE.Color(...((d.sheenColor ?? [1, 1, 1]).slice(0, 3) as [number, number, number])),
  });
  if (d.texture) m.map = tex(d.texture, false);
  if (d.roughTexture) m.roughnessMap = tex(d.roughTexture, true);
  if (d.graph) applyGraph(m, d);
  return m;
}

// shortcut: one material per object (first assigned prim)
viewportHooks.material.push((obj, geo, ctx) => {
  const sa = geo.primAttribs.shop_materialpath;
  const path = (sa?.type === 'string' && (sa.data.find(Boolean) as string)) || (obj.parmDef('shop_materialpath') ? ctx.scene.parm(obj, 'shop_materialpath', ctx.frame) : '');
  const d = path ? resolveMaterial(ctx.scene, path, obj, ctx.frame) : null;
  if (!d) return null;
  let base = cache.get(d); // cooked descriptions are cached by the scene, so identity = node + parm values
  if (!base) cache.set(d, (base = build(d)));
  const m = base.clone(); // the viewport disposes (and may ghost) the material on every rebuild
  m.onBeforeCompile = base.onBeforeCompile; // clone() doesn't copy the shader hooks
  m.customProgramCacheKey = base.customProgramCacheKey;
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
