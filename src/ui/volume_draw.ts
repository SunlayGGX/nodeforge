// Scene View drawing for geo.volumes (raymarched smoke/fire and iso surfaces), plus the Volume and Pyro FX shelves.
import * as THREE from 'three';
import type { App } from '../app.ts';
import type { Geometry, Volume } from '../core/geometry.ts';
import { isSdf, sameGrid } from '../vol/grid.ts';
import { SparseVolume } from '../vol/sparse.ts';
import { hfLayers } from '../hf/hf.ts';
import { viewportHooks, type DrawContext } from './viewport_hooks.ts';
import { appendToObject, createSop, currentObject, registerShelfTool } from './shelf_registry.ts';
import { registerIcon } from './icons.ts';

const VERT = /* glsl */ `
varying vec3 vPos;
varying vec3 vCam;
varying vec3 vFwd;
varying vec3 vLight;
void main() {
  mat4 inv = inverse(modelMatrix);
  vPos = position;
  vCam = (inv * vec4(cameraPosition, 1.0)).xyz;
  vFwd = (inv * vec4(-viewMatrix[0][2], -viewMatrix[1][2], -viewMatrix[2][2], 0.0)).xyz;
  vLight = normalize((inv * vec4(0.45, 1.0, 0.35, 0.0)).xyz);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
precision highp sampler3D;
uniform sampler3D uTex;
uniform vec3 uHalf, uScale, uColor;
uniform float uDensity, uEmit, uIso, uOpacity, uHasT, uHasF;
uniform int uMode, uSteps;
uniform bool uSdf;
varying vec3 vPos;
varying vec3 vCam;
varying vec3 vFwd;
varying vec3 vLight;

vec4 tap(vec3 p) { return texture(uTex, p / (2.0 * uHalf) + 0.5); }
// blackbody-ish ramp: dark red -> orange -> yellow -> white
vec3 fire(float t) {
  t = clamp(t, 0.0, 1.5);
  return vec3(1.0, 0.35, 0.08) * smoothstep(0.0, 0.35, t) + vec3(0.0, 0.45, 0.22) * smoothstep(0.3, 0.9, t) + vec3(0.0, 0.2, 0.6) * smoothstep(0.9, 1.5, t);
}
// negative inside
float field(vec3 p) { float r = tap(p).r; return uSdf ? (r * 2.0 - 1.0) * uScale.x - uIso : uIso - r * uScale.x; }

void main() {
  vec3 rd = isOrthographic ? normalize(vFwd) : normalize(vPos - vCam);
  vec3 ro = isOrthographic ? vPos - rd * length(uHalf) * 4.0 : vCam;
  vec3 inv = 1.0 / rd, a = (-uHalf - ro) * inv, b = (uHalf - ro) * inv, lo = min(a, b), hi = max(a, b);
  float t0 = max(max(max(lo.x, lo.y), lo.z), 0.0), t1 = min(min(hi.x, hi.y), hi.z);
  if (t1 <= t0) discard;
  float dt = length(uHalf) * 2.0 / float(uSteps);
  float jit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  if (uMode == 2) {
    float tp = t0, fp = field(ro + rd * t0);
    for (int s = 1; s < 1024; s++) {
      if (s > uSteps) break;
      float t = min(t0 + float(s) * dt, t1), f = field(ro + rd * t);
      if (f < 0.0 && fp >= 0.0) {
        vec3 p = ro + rd * (tp + (t - tp) * fp / (fp - f)), e = uHalf / vec3(textureSize(uTex, 0));
        vec3 n = normalize(vec3(field(p + vec3(e.x, 0, 0)) - field(p - vec3(e.x, 0, 0)), field(p + vec3(0, e.y, 0)) - field(p - vec3(0, e.y, 0)), field(p + vec3(0, 0, e.z)) - field(p - vec3(0, 0, e.z))) + 1e-6);
        float l = 0.25 + 0.6 * max(dot(n, vLight), 0.0) + 0.25 * max(dot(n, -rd), 0.0);
        gl_FragColor = vec4(uColor * l, 1.0) * uOpacity;
        return;
      }
      if (t >= t1) break;
      tp = t, fp = f;
    }
    discard;
  }
  vec3 col = vec3(0.0);
  float Tr = 1.0, sdt = length(uHalf) / 12.0;
  for (int s = 0; s < 1024; s++) {
    float t = t0 + (float(s) + jit) * dt;
    if (s >= uSteps || t > t1 || Tr < 0.01) break;
    vec3 p = ro + rd * t;
    vec4 v = tap(p);
    float d = v.r * uScale.x, T = v.g * uScale.y * uHasT, F = v.b * uScale.z * uHasF;
    float al = 1.0 - exp(-d * uDensity * dt);
    if (al > 0.002) {
      float sh = 0.0;
      for (int k = 1; k <= 6; k++) {
        vec3 q = p + vLight * sdt * float(k);
        if (any(greaterThan(abs(q), uHalf))) break;
        sh += tap(q).r;
      }
      vec3 c = uColor * (0.15 + 0.85 * exp(-sh * uScale.x * uDensity * sdt));
      if (uMode == 1) c *= mix(vec3(1.0), 2.5 * fire(T), clamp(T, 0.0, 1.0));
      col += Tr * al * c;
    }
    float em = uMode == 1 ? T * 0.3 : F;
    col += Tr * fire(em) * em * uEmit * dt * 3.0;
    Tr *= 1.0 - al;
  }
  gl_FragColor = vec4(col, 1.0 - Tr) * uOpacity;
}`;

/** RGBA8 3D texture: channels hold the given volumes resampled onto `ref`, each normalized by its max |value|. */
function pack(ref: Volume, chans: (Volume | null)[], signed: boolean): { tex: THREE.Data3DTexture; scale: THREE.Vector3 } {
  const [nx, ny, nz] = ref.res, n = nx * ny * nz, buf = new Uint8Array(n * 4).fill(signed ? 128 : 0), scale = [1, 1, 1];
  chans.forEach((v, c) => {
    if (!v) return;
    let d = v.data;
    if (!sameGrid(v, ref)) {
      d = new Float32Array(n);
      for (let k = 0, id = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, id++) d[id] = v.sample(...ref.pos(i, j, k));
    }
    let m = 0;
    for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(d[i]));
    scale[c] = m || 1;
    const s = 1 / scale[c];
    for (let i = 0; i < n; i++) buf[i * 4 + c] = Math.round((signed ? d[i] * s * 0.5 + 0.5 : Math.max(0, d[i] * s)) * 255);
  });
  for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
  const tex = new THREE.Data3DTexture(buf, nx, ny, nz);
  tex.format = THREE.RGBAFormat;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return { tex, scale: new THREE.Vector3(...scale) };
}

type Look = { mode: number; color: number[]; density: number; emit: number; iso: number };

function volumeBox(ref: Volume, chans: (Volume | null)[], look: Look, sdf: boolean, ghost: boolean): THREE.Object3D[] {
  const { tex, scale } = pack(ref, chans, sdf);
  const size = new THREE.Vector3(...ref.max).sub(new THREE.Vector3(...ref.min));
  const mat = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG, side: THREE.BackSide, transparent: true, depthWrite: false, premultipliedAlpha: true,
    uniforms: {
      uTex: { value: tex }, uHalf: { value: size.clone().multiplyScalar(0.5) }, uScale: { value: scale }, uColor: { value: new THREE.Color(...look.color) },
      uDensity: { value: look.density * 6 }, uEmit: { value: look.emit }, uIso: { value: look.iso }, uOpacity: { value: ghost ? 0.3 : 1 },
      uHasT: { value: chans[1] ? 1 : 0 }, uHasF: { value: chans[2] ? 1 : 0 }, uMode: { value: look.mode }, uSdf: { value: sdf },
      uSteps: { value: Math.min(400, Math.max(48, Math.round(Math.max(...ref.res) * 1.7))) },
    },
  });
  mat.addEventListener('dispose', () => tex.dispose());
  const box = new THREE.BoxGeometry(size.x, size.y, size.z);
  const mesh = new THREE.Mesh(box, mat);
  mesh.position.set(...(new THREE.Vector3(...ref.min).add(new THREE.Vector3(...ref.max)).multiplyScalar(0.5).toArray() as [number, number, number]));
  mesh.renderOrder = 10;
  if (ghost) return [mesh];
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: 0x9a8cc8, transparent: true, opacity: 0.35 }));
  edges.position.copy(mesh.position);
  return [mesh, edges];
}

/** Voxels of the dense preview of a sparse grid (about 160³). */
const PREVIEW_CAP = 1 << 22;
const previews = new WeakMap<Volume, Volume>();
// shortcut: sparse grids draw through a capped, point-sampled dense copy of their active box (raymarched like dense
// ones); draw surface nets over the leaves instead if large SDFs look too coarse
function preview(v: Volume): Volume {
  if (!(v instanceof SparseVolume)) return v;
  let d = previews.get(v);
  if (!d) previews.set(v, (d = v.toDense(PREVIEW_CAP)));
  return d;
}

viewportHooks.geometry.push((geo: Geometry, ctx: DrawContext) => {
  // heightfields draw as terrain (ui/ext/heightfield.ts)
  const hf = new Set(hfLayers(geo)), vols = geo.volumes.filter((v) => !hf.has(v)).map(preview);
  if (!vols.length) return [];
  const det = geo.detail as Record<string, any>, vmode = String(det.vis_mode ?? 'smoke');
  if (vmode === 'off') return [];
  const find = (name: string) => vols.find((v) => v.name === name) ?? null;
  const look: Look = {
    mode: vmode === 'heat' ? 1 : vmode === 'iso' ? 2 : 0, color: Array.isArray(det.vis_color) ? det.vis_color : [0.85, 0.85, 0.85],
    density: +(det.vis_density_scale ?? 1), emit: +(det.vis_emission_scale ?? 1), iso: +(det.vis_iso ?? 0.5),
  };
  const dens = find(String(det.vis_density_field ?? 'density')), T = find('temperature'), F = find('flame');
  const out: THREE.Object3D[] = [];
  const main = dens && !isSdf(dens) ? dens : null;
  if (main || T || F) out.push(...volumeBox(main ?? T ?? F!, [main ?? T ?? F, T, F], look, false, ctx.ghost));
  for (const v of vols) {
    if (v === main || v === T || v === F || /\.[xyz]$/.test(v.name)) continue;
    // distance volumes always draw as their zero iso surface; other fog volumes use the shared look
    if (isSdf(v)) out.push(...volumeBox(v, [v, null, null], { ...look, mode: 2, iso: 0, color: [0.7, 0.78, 0.95] }, true, ctx.ghost));
    else out.push(...volumeBox(v, [v, null, null], look, false, ctx.ghost));
  }
  return out;
});

// ------------------------------------------------------------------------------------ shelves and icons

const VOL = '#c7a6ff';
const icon = (name: string, body: string) => registerIcon(name, body, VOL);
icon('vdbfrompolygons', '<path d="M6 17l6-11 6 11z"/><path d="M3 21h18M3 3v18" stroke-dasharray="2 2"/>');
icon('convertvdb', '<circle cx="7" cy="12" r="4" stroke-dasharray="2 1.5"/><path d="M12 12h3M13.5 10.5l1.5 1.5-1.5 1.5"/><path d="M17 9h4v6h-4z"/>');
icon('metaball', '<circle cx="9" cy="13" r="5"/><circle cx="16" cy="9" r="4"/>');
icon('volumeblur', '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="6" stroke-dasharray="2 2"/><circle cx="12" cy="12" r="9" stroke-dasharray="1 3"/>');
icon('volumewrangle', '<path d="M8 6l-4 6 4 6M16 6l4 6-4 6"/><path d="M10 9h4v6h-4z" stroke-dasharray="1.5 1.5"/>');
icon('volumemix', '<circle cx="9" cy="12" r="5" stroke-dasharray="2 1.5"/><circle cx="15" cy="12" r="5"/>');
icon('pointsfromvolume', '<path d="M4 4h16v16H4z" stroke-dasharray="2 2"/><circle cx="9" cy="9" r="1"/><circle cx="15" cy="10" r="1"/><circle cx="10" cy="15" r="1"/><circle cx="15" cy="15" r="1"/>');
icon('volumevis', '<path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3" stroke-dasharray="1.5 1"/>');
icon('rasterize', '<circle cx="5" cy="6" r="1.5"/><circle cx="9" cy="9" r="1.5"/><path d="M12 12h8v8h-8zM16 12v8M12 16h8"/>');

/** Pyro presets append a solver to the selected object, or to a new sphere source. */
const pyro = (label: string, parms: Record<string, any>) =>
  registerShelfTool({
    shelf: 'Pyro FX', label, icon: 'pyro', requires: 'sop/pyrosolver',
    run: (app: App) => {
      if (!currentObject(app)) createSop(app, 'sphere', { type: 'polygon', freq: 3, rad: [0.5, 0.5, 0.5] });
      appendToObject(app, 'pyrosolver', parms);
    },
  });
pyro('Billowy Smoke', { voxelsize: 0.08, srcdensity: 1, srctemp: 1, buoyancy: 2.5, vort: 2, turb: 1.5, turbsize: 0.6, dissipation: 0.02, cooling: 0.4 });
pyro('Fire', { voxelsize: 0.08, srcdensity: 0, srctemp: 1, srcflame: 1, buoyancy: 4, vort: 2, turb: 3, turbsize: 0.3, burnrate: 2, heat: 1, soot: 0.25, cooling: 2, dissipation: 0.6 });
pyro('Explosion', { voxelsize: 0.15, srcdensity: 0.3, srctemp: 2, srcflame: 1.5, expansion: 8, emitframes: 4, buoyancy: 3, vort: 2.5, turb: 2, turbsize: 0.6, burnrate: 2, heat: 1.5, soot: 0.3, cooling: 1, dissipation: 0.1, padneg: [3, 0.5, 3], padpos: [3, 6, 3] });

const vtool = (label: string, type: string, append: boolean) =>
  registerShelfTool({ shelf: 'Volume', label, icon: type, requires: 'sop/' + type, run: (app: App) => void (append ? appendToObject(app, type) : createSop(app, type)) });
vtool('VDB from Polygons', 'vdbfrompolygons', true);
vtool('Convert VDB', 'convertvdb', true);
vtool('Metaball', 'metaball', false);
