// MAT context: Principled Shader (cooks to a plain material description) and the Material SOP that assigns it.
import { defineNode, defineSop, P, type Node, type ParmDef, type Scene } from '../core/scene.ts';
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

registerIcon('matsop', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><circle cx="12" cy="12" r="3.5" fill="#ff8fd0"/>', '#ff8fd0');
