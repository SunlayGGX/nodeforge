// MAT context: Principled Shader (cooks to a plain material description), the Material Builder (a VOP network folded
// into the same description) and the Material SOP that assigns it.
import { defineNode, defineSop, P, type Node, type ParmDef, type Scene } from '../core/scene.ts';
import { noise3 } from '../core/expr.ts';
import { groupMask } from '../core/groups.ts';
import { registerIcon } from '../ui/icons.ts';

/** What a MAT node cooks to; the viewport and the renderer both read this. */
export type MaterialDesc = {
  basecolor: number[]; usePointColor: boolean; rough: number; metallic: number; reflect: number; ior: number;
  transmission: number; emit: number[]; opac: number; texture: string; roughTexture: string;
};

export const DEFAULT_MATERIAL: MaterialDesc = {
  basecolor: [0.8, 0.8, 0.8], usePointColor: true, rough: 0.5, metallic: 0, reflect: 1, ior: 1.5,
  transmission: 0, emit: [0, 0, 0], opac: 1, texture: '', roughTexture: '',
};

const unit = { min: 0, max: 1 };
const shaderParms: ParmDef[] = [
  P.color('basecolor', 'Base Color', [0.8, 0.8, 0.8], { folder: 'Surface' }),
  P.toggle('basecolor_usePointColor', 'Use Point Color', true, { folder: 'Surface', help: 'Multiply the base color by the Cd attribute' }),
  P.float('albedomult', 'Albedo', 1, { folder: 'Surface', ...unit }),
  P.float('rough', 'Roughness', 0.3, { folder: 'Surface', ...unit }),
  P.float('metallic', 'Metallic', 0, { folder: 'Surface', ...unit }),
  P.float('reflect', 'Reflectivity', 1, { folder: 'Surface', ...unit, help: 'Scales the dielectric specular reflection given by the IOR' }),
  P.float('ior', 'IOR', 1.5, { folder: 'Surface', min: 1, max: 3 }),
  P.float('transmission', 'Transmission', 0, { folder: 'Transparency', ...unit, help: 'Glass: refracts light through the surface' }),
  P.float('opac', 'Opacity', 1, { folder: 'Transparency', ...unit }),
  P.color('emitcolor', 'Emission Color', [1, 1, 1], { folder: 'Emission' }),
  P.float('emitint', 'Emission Intensity', 0, { folder: 'Emission', min: 0, max: 10 }),
  P.file('basecolor_texture', 'Base Color Texture', '', { folder: 'Textures', help: 'PNG/JPEG, sampled with the uv point attribute' }),
  P.file('rough_texture', 'Roughness Texture', '', { folder: 'Textures' }),
];

const cookShader = (_: unknown[], p: Record<string, any>): MaterialDesc => ({
  basecolor: p.basecolor.map((c: number) => c * p.albedomult), usePointColor: p.basecolor_usePointColor,
  rough: p.rough, metallic: p.metallic, reflect: p.reflect, ior: Math.max(1, p.ior), transmission: p.transmission,
  emit: p.emitcolor.map((c: number) => c * p.emitint), opac: p.opac, texture: p.basecolor_texture, roughTexture: p.rough_texture,
});

defineNode({
  context: 'mat', type: 'principledshader', label: 'Principled Shader', category: 'Shaders', icon: 'mat', inputs: 0,
  parms: shaderParms, cook: cookShader,
  help: 'A physically based surface material: base color (optionally times the Cd attribute and a texture), roughness, metallic, specular reflectivity and IOR, glass transmission, opacity and emission. Assign it with the Material SOP or the Material parameter of a Geometry object; the Scene View previews it and the Karma renderer renders it.',
});

defineNode({
  context: 'mat', type: 'karmamaterial', label: 'Karma Material Builder', category: 'Shaders', icon: 'mat', inputs: 0,
  parms: shaderParms, cook: cookShader,
  help: 'Simplified Karma material: the same physically based parameters as the Principled Shader, without a node network inside.',
});

/** Cooks the MAT node at `path` (absolute, or relative to `from`); null when it isn't a material. */
export function resolveMaterial(scene: Scene, path: string, from: Node | undefined, frame: number): MaterialDesc | null {
  const n = path ? scene.node(path, from) : null;
  if (!n || n.context !== 'mat') return null;
  const m = scene.cook(n, frame);
  return m && typeof m === 'object' && Array.isArray(m.basecolor) ? m : null;
}

defineSop({
  type: 'material', label: 'Material', category: 'Render', icon: 'matsop', inputs: 1, minInputs: 1, inputLabels: ['Geometry'],
  parms: [P.group(), P.path('shop_materialpath', 'Material', '/mat/principledshader1')],
  help: 'Assigns a material to primitives by setting the shop_materialpath primitive string attribute to a MAT node path (for example /mat/principledshader1). Use the Group field to assign different materials to different parts; unassigned primitives fall back to the object-level Material parameter.',
  cook([src], p, ctx) {
    const g = src.clone();
    const mask = groupMask(g, 'prim', p.group, ctx.frame, ctx.time);
    const a = g.addStringAttrib('prim', 'shop_materialpath');
    mask.forEach((m, i) => { if (m) a.data[i] = p.shop_materialpath; });
    if (p.shop_materialpath && !resolveMaterial(ctx.scene, p.shop_materialpath, ctx.node, ctx.frame)) ctx.warn(`No material at ${p.shop_materialpath}`);
    return g;
  },
});

// ================================================================================ Material Builder

/** A folded VOP value over the surface uv: constant unless `varying`; `tex` = an image file passed through (times `at`). */
type MVal = { at: (u: number, v: number) => number[]; varying: boolean; tex?: string };
const K = (c: number[]): MVal => ({ at: () => c, varying: false });
const comp = (c: number[], k: number) => c[c.length === 1 ? 0 : k] ?? 0;
const BAKE = 128;

/** Linear RGB over uv baked into an uncompressed 24-bit BMP data URL (sRGB encoded; the renderers decode it back). */
export function bakeTexture(f: (u: number, v: number) => number[], n = BAKE): string {
  const head = new DataView(new ArrayBuffer(54)), px = n * n * 3;
  [[0, 0x4d42, 2], [2, 54 + px, 4], [10, 54, 4], [14, 40, 4], [18, n, 4], [22, n, 4], [26, 1, 2], [28, 24, 2], [34, px, 4]].forEach(([o, v, b]) => (b === 2 ? head.setUint16(o, v, true) : head.setUint32(o, v, true)));
  let str = '';
  for (let i = 0; i < 54; i++) str += String.fromCharCode(head.getUint8(i));
  for (let y = 0; y < n; y++) // BMP rows go bottom up, like v
    for (let x = 0; x < n; x++) {
      const c = f((x + 0.5) / n, (y + 0.5) / n);
      for (const k of [2, 1, 0]) str += String.fromCharCode(Math.round(255 * Math.min(1, Math.max(0, comp(c, k))) ** (1 / 2.2)));
    }
  return 'data:image/bmp;base64,' + btoa(str);
}

const SURFACE_IN = ['base_color', 'roughness', 'metallic', 'specular', 'specular_IOR', 'transmission', 'opacity', 'emission', 'emission_color'];
defineNode({
  context: 'vop', type: 'standardsurface', label: 'Standard Surface', category: 'Shaders', icon: 'mat', inputs: SURFACE_IN.length, inputLabels: SURFACE_IN, outputs: 1, outputLabels: ['surface'],
  parms: [
    P.color('base_color', 'Base Color', [0.8, 0.8, 0.8]), P.float('roughness', 'Roughness', 0.3, unit), P.float('metallic', 'Metalness', 0, unit),
    P.float('specular', 'Specular', 1, unit), P.float('specular_IOR', 'Specular IOR', 1.5, { min: 1, max: 3 }), P.float('transmission', 'Transmission', 0, unit),
    P.float('opacity', 'Opacity', 1, unit), P.float('emission', 'Emission', 0, { min: 0, max: 10 }), P.color('emission_color', 'Emission Color', [1, 1, 1]),
  ],
  help: 'Physically based surface inside a Material Builder. Unconnected inputs use the parameter of the same name. Base color and roughness may vary over uv (noise, mixes, textures); the other inputs use their value at the uv center.',
  cook: () => null,
});
defineNode({
  context: 'vop', type: 'texture', label: 'Texture', category: 'Shaders', icon: 'mat', inputs: 0, outputs: 1, outputLabels: ['clr'],
  parms: [P.file('map', 'Texture Map', ''), P.color('tint', 'Tint', [1, 1, 1])],
  help: 'An image file (PNG/JPEG) sampled with the uv attribute, times the tint. Connect it straight to the base color or roughness of a Standard Surface.',
  cook: () => null,
});
defineNode({
  context: 'vop', type: 'materialoutput', label: 'Material Output', category: 'Shaders', icon: 'mat', inputs: 1, inputLabels: ['surface'], outputs: 0,
  parms: [], help: 'The surface the Material Builder renders.', cook: () => null,
});

/** Folds the network under `owner` into a MaterialDesc. */
function buildMaterial(scene: Scene, owner: Node, frame: number): MaterialDesc {
  const kids = owner.net!.list(), memo = new Map<string, MVal>();
  const out = kids.find((n) => n.def.type === 'materialoutput')?.inputConn(0)?.node ?? kids.find((n) => n.def.type === 'standardsurface');
  if (out?.def.type !== 'standardsurface') throw new Error('Connect a Standard Surface to the Material Output');
  const val = (n: Node, depth = 0): MVal => {
    const key = n.path();
    let r = memo.get(key);
    if (r) return r;
    if (depth > 64) throw new Error(`VOP network has a cycle through ${n.name}`);
    const p = scene.evalParms(n, frame);
    // inputs: the connected node, else the parm of the same name, else 0
    const ins = (n.def.inputLabels ?? []).map((L, i) => {
      const c = n.inputConn(i);
      return c ? val(c.node, depth + 1) : typeof p[L] === 'number' ? K([p[L]]) : Array.isArray(p[L]) ? K(p[L]) : K([0]);
    });
    const t = n.def.type, plain = (v: MVal) => { if (v.tex) throw new Error(`${n.name}: connect a Texture straight to a Standard Surface`); return v; };
    if (t === 'constant') r = K(p.consttype === 'vector' || p.consttype === 'color' ? p.vectordef : [p.floatdef]);
    else if (t === 'texture') r = { ...K(p.tint), tex: p.map };
    else if (t === 'mix') {
      const [a, b, w] = ins.map(plain);
      r = { varying: a.varying || b.varying || w.varying, at: (u, v) => { const x = a.at(u, v), y = b.at(u, v), k = w.at(u, v)[0]; return (x.length > 1 || y.length > 1 ? [0, 1, 2] : [0]).map((i) => comp(x, i) + (comp(y, i) - comp(x, i)) * k); } };
    } else if (t === 'turbnoise' || t === 'aanoise') {
      // shortcut: noise runs over uv (pos input ignored), float signature only; enough for procedural texture maps
      const fbm = (u: number, v: number) => {
        let s = 0, a = 1, f = 1;
        for (let o = 0; o < Math.min(16, p.turb); o++, a *= p.rough, f *= 2) s += a * noise3((u * p.freq[0] - p.offset[0]) * f, (v * p.freq[1] - p.offset[1]) * f, -p.offset[2] * f);
        return [p.amp * s];
      };
      r = { varying: true, at: fbm };
    } else if (t === 'standardsurface') r = K([0]);
    else throw new Error(`${n.def.label} (${n.name}) can't be used in a Material Builder`);
    memo.set(key, r);
    return r;
  };
  const p = scene.evalParms(out, frame);
  const inp = (name: string): MVal => { const c = out.inputConn(SURFACE_IN.indexOf(name)); return c ? val(c.node) : K(Array.isArray(p[name]) ? p[name] : [p[name]]); };
  const mid = (name: string) => inp(name).at(0.5, 0.5);
  const base = inp('base_color'), rough = inp('roughness'), bc = base.tex || !base.varying ? base.at(0, 0) : [1, 1, 1];
  return {
    basecolor: [0, 1, 2].map((k) => comp(bc, k)), usePointColor: false, rough: rough.tex || !rough.varying ? comp(rough.at(0, 0), 0) : 1,
    metallic: comp(mid('metallic'), 0), reflect: comp(mid('specular'), 0), ior: Math.max(1, comp(mid('specular_IOR'), 0)),
    transmission: comp(mid('transmission'), 0), opac: comp(mid('opacity'), 0),
    emit: [0, 1, 2].map((k) => comp(mid('emission_color'), k) * comp(mid('emission'), 0)),
    texture: base.tex ?? (base.varying ? bakeTexture(base.at) : ''), roughTexture: rough.tex ?? (rough.varying ? bakeTexture(rough.at) : ''),
  };
}

defineNode({
  context: 'mat', type: 'materialbuilder', label: 'Material Builder', category: 'Shaders', icon: 'mat', inputs: 0, parms: [],
  childContext: 'vop',
  initChildren(node) {
    const net = node.net!;
    const surf = net.add('standardsurface', { name: 'standardsurface1', x: 0, y: 0 });
    net.connect(surf, net.add('materialoutput', { name: 'materialoutput1', x: 300, y: 0 }), 0);
  },
  help: 'A material made from a VOP network: Standard Surface into Material Output, fed by Constant, Mix, Turbulent/Anti-Aliased Noise (evaluated over uv) and Texture VOPs. The network folds into the same description the Principled Shader produces; inputs that vary over uv are baked into a 128×128 texture.',
  cook(_, _p, ctx) {
    const st = ctx.node.state as { key?: string; mat?: MaterialDesc } | undefined;
    const kids = ctx.node.net!.list(), key = JSON.stringify(kids.map((n) => [n.id, n.type, n.inputs, ctx.scene.evalParms(n, ctx.frame)]));
    if (st?.key === key) return st.mat;
    const mat = buildMaterial(ctx.scene, ctx.node, ctx.frame);
    ctx.node.state = { key, mat };
    return mat;
  },
});

registerIcon('matsop', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><circle cx="12" cy="12" r="3.5" fill="#ff8fd0"/>', '#ff8fd0');
