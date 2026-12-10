// MAT context: Principled Shader (cooks to a plain material description), the Material Builder (a VOP network compiled
// into the same description: constants fold, inputs that vary over the surface become MaterialX-style expression
// graphs run by the renderers and the Scene View), MaterialX-style VOPs, .mtlx export/import, and the Material SOP.
import { defineNode, defineSop, P, type Node, type ParmDef, type Scene } from '../core/scene.ts';
import { noise3 } from '../core/expr.ts';
import { groupMask } from '../core/groups.ts';
import { registerIcon } from '../ui/icons.ts';
import { mxCompile, type Mx } from '../render/mx.ts';

/** What a MAT node cooks to; the viewport and the renderer both read this. */
export type MaterialDesc = {
  basecolor: number[]; usePointColor: boolean; rough: number; metallic: number; reflect: number; ior: number;
  transmission: number; emit: number[]; opac: number; texture: string; roughTexture: string;
  // optional, so producers that predate them (the LOP stage) stay valid
  /** clear coat: weight and roughness of an IOR 1.5 GGX layer over the base */ coat?: number; coatRough?: number;
  /** sheen: weight and tint of a grazing-angle lobe (Disney style) */ sheen?: number; sheenColor?: number[];
  /** subsurface: weight, multi-scatter albedo and mean free path (world units) of a random walk */ sss?: number; sssColor?: number[]; sssRadius?: number;
  /** render-time displacement: subdivision levels; graph.displacement is the distance; dispAttrib = attribute it reads */ dispLevel?: number; dispAttrib?: string;
  /** per-point inputs (keys of MX_TARGETS in render/mx.ts, plus displacement); they override the constants */ graph?: Record<string, Mx>;
};

export const DEFAULT_MATERIAL: MaterialDesc = {
  basecolor: [0.8, 0.8, 0.8], usePointColor: true, rough: 0.5, metallic: 0, reflect: 1, ior: 1.5,
  transmission: 0, emit: [0, 0, 0], opac: 1, texture: '', roughTexture: '',
};

/** Browser-side hooks (set by src/render/client.ts; node packs stay DOM-free). */
export const matHooks: { download?: (name: string, data: string | Blob) => void } = {};

const unit = { min: 0, max: 1 };
const c = (v: number | number[]): Mx => ({ op: 'c', v: Array.isArray(v) ? v.slice(0, 3) : [v] });
const op = (o: string, ins: Mx[] = [], v?: number[], f?: string[]): Mx => ({ op: o, in: ins, ...(v ? { v } : {}), ...(f ? { f } : {}) });
const dispOff = (p: Record<string, any>) => p.disp_mode === 'off';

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
  P.float('coat', 'Coat', 0, { folder: 'Coat', ...unit, help: 'Clear coat: a glossy IOR 1.5 layer over the base (car paint, varnish)' }),
  P.float('coat_rough', 'Coat Roughness', 0.1, { folder: 'Coat', ...unit }),
  P.float('sheen', 'Sheen', 0, { folder: 'Sheen', ...unit, help: 'Soft grazing-angle highlight of cloth and velvet' }),
  P.color('sheen_color', 'Sheen Color', [1, 1, 1], { folder: 'Sheen' }),
  P.float('sss', 'Subsurface', 0, { folder: 'Subsurface', ...unit, help: 'Light scattering inside the object (skin, wax, marble): a random walk in closed meshes' }),
  P.color('sss_color', 'Subsurface Color', [0.9, 0.6, 0.5], { folder: 'Subsurface' }),
  P.float('sss_radius', 'Subsurface Distance', 0.1, { folder: 'Subsurface', min: 0.001, max: 1, help: 'Mean free path in scene units' }),
  P.menu('disp_mode', 'Displacement', ['off', 'noise', 'texture', 'attribute'], { folder: 'Displacement', menuLabels: ['Off', 'Noise', 'Texture', 'Attribute'], help: 'Render-time displacement: the surface is subdivided and moved along its normals' }),
  P.float('disp_amount', 'Displacement Amount', 0.05, { folder: 'Displacement', hideWhen: dispOff }),
  P.float('disp_freq', 'Noise Frequency', 4, { folder: 'Displacement', hideWhen: (p) => p.disp_mode !== 'noise' }),
  P.file('disp_texture', 'Displacement Texture', '', { folder: 'Displacement', hideWhen: (p) => p.disp_mode !== 'texture', help: 'Luminance × amount' }),
  P.string('disp_attrib', 'Displacement Attribute', 'disp', { folder: 'Displacement', hideWhen: (p) => p.disp_mode !== 'attribute', help: 'Float point or vertex attribute × amount' }),
  P.int('disp_level', 'Subdivision Levels', 2, { folder: 'Displacement', min: 0, max: 5, hideWhen: dispOff }),
];

const cookShader = (_: unknown[], p: Record<string, any>): MaterialDesc => {
  const d: MaterialDesc = {
    basecolor: p.basecolor.map((x: number) => x * p.albedomult), usePointColor: p.basecolor_usePointColor,
    rough: p.rough, metallic: p.metallic, reflect: p.reflect, ior: Math.max(1, p.ior), transmission: p.transmission,
    emit: p.emitcolor.map((x: number) => x * p.emitint), opac: p.opac, texture: p.basecolor_texture, roughTexture: p.rough_texture,
    coat: p.coat, coatRough: p.coat_rough, sheen: p.sheen, sheenColor: p.sheen_color, sss: p.sss, sssColor: p.sss_color, sssRadius: Math.max(1e-4, p.sss_radius),
  };
  const amt = c(p.disp_amount);
  const disp = p.disp_mode === 'noise' ? op('mul', [amt, op('noise3d', [c(1), c(0), op('mul', [op('P'), c(p.disp_freq)])])])
    : p.disp_mode === 'texture' && p.disp_texture ? op('mul', [amt, op('lum', [op('img', [op('uv')], undefined, [p.disp_texture])])])
      : p.disp_mode === 'attribute' ? op('mul', [amt, op('dattr')]) : null;
  if (disp && p.disp_amount) Object.assign(d, { graph: { displacement: disp }, dispLevel: p.disp_level, ...(p.disp_mode === 'attribute' ? { dispAttrib: p.disp_attrib } : {}) });
  return d;
};

defineNode({
  context: 'mat', type: 'principledshader', label: 'Principled Shader', category: 'Shaders', icon: 'mat', inputs: 0,
  parms: shaderParms, cook: cookShader,
  help: 'A physically based surface material: base color (optionally times the Cd attribute and a texture), roughness, metallic, specular reflectivity and IOR, glass transmission, opacity, emission, clear coat, sheen, subsurface scattering (random walk) and render-time displacement (noise, texture or attribute). Assign it with the Material SOP or the Material parameter of a Geometry object; the Scene View previews it and the Karma renderer renders it.',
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

// ================================================================================ Material Builder VOPs

/** A folded legacy VOP value over the surface uv: constant unless `varying`; `tex` = an image file passed through (times `at`). */
type MVal = { at: (u: number, v: number) => number[]; varying: boolean; tex?: string };
const K = (v: number[]): MVal => ({ at: () => v, varying: false });
const comp = (v: number[], k: number) => v[v.length === 1 ? 0 : k] ?? 0;
const BAKE = 128;

/** Linear RGB over uv baked into an uncompressed 24-bit BMP data URL (sRGB encoded; the renderers decode it back). */
export function bakeTexture(f: (u: number, v: number) => number[], n = BAKE): string {
  const head = new DataView(new ArrayBuffer(54)), px = n * n * 3;
  [[0, 0x4d42, 2], [2, 54 + px, 4], [10, 54, 4], [14, 40, 4], [18, n, 4], [22, n, 4], [26, 1, 2], [28, 24, 2], [34, px, 4]].forEach(([o, v, b]) => (b === 2 ? head.setUint16(o, v, true) : head.setUint32(o, v, true)));
  let str = '';
  for (let i = 0; i < 54; i++) str += String.fromCharCode(head.getUint8(i));
  for (let y = 0; y < n; y++) // BMP rows go bottom up, like v
    for (let x = 0; x < n; x++) {
      const v = f((x + 0.5) / n, (y + 0.5) / n);
      for (const k of [2, 1, 0]) str += String.fromCharCode(Math.round(255 * Math.min(1, Math.max(0, comp(v, k))) ** (1 / 2.2)));
    }
  return 'data:image/bmp;base64,' + btoa(str);
}

/** Standard Surface inputs (Nodeforge names; SS_MX maps the two that differ from MaterialX's standard_surface). */
const SURFACE_IN = ['base_color', 'roughness', 'metallic', 'specular', 'specular_IOR', 'transmission', 'opacity', 'emission', 'emission_color',
  'coat', 'coat_roughness', 'sheen', 'sheen_color', 'subsurface', 'subsurface_color', 'subsurface_radius', 'normal'];
const SS_MX: Record<string, string> = { roughness: 'specular_roughness', metallic: 'metalness' };
const surfaceDef = (type: string, label: string) => defineNode({
  context: 'vop', type, label, category: 'Shaders', icon: 'mat', inputs: SURFACE_IN.length, inputLabels: SURFACE_IN, outputs: 1, outputLabels: ['surface'],
  parms: [
    P.color('base_color', 'Base Color', [0.8, 0.8, 0.8]), P.float('roughness', 'Roughness', 0.3, unit), P.float('metallic', 'Metalness', 0, unit),
    P.float('specular', 'Specular', 1, unit), P.float('specular_IOR', 'Specular IOR', 1.5, { min: 1, max: 3 }), P.float('transmission', 'Transmission', 0, unit),
    P.float('opacity', 'Opacity', 1, unit), P.float('emission', 'Emission', 0, { min: 0, max: 10 }), P.color('emission_color', 'Emission Color', [1, 1, 1]),
    P.float('coat', 'Coat', 0, unit), P.float('coat_roughness', 'Coat Roughness', 0.1, unit), P.float('sheen', 'Sheen', 0, unit), P.color('sheen_color', 'Sheen Color', [1, 1, 1]),
    P.float('subsurface', 'Subsurface', 0, unit), P.color('subsurface_color', 'Subsurface Color', [0.9, 0.6, 0.5]), P.float('subsurface_radius', 'Subsurface Distance', 0.1, { min: 0.001, max: 1 }),
  ],
  help: 'Physically based surface inside a Material Builder (MaterialX standard_surface). Unconnected inputs use the parameter of the same name. Any input may vary over the surface (MaterialX noise, images, ramps, mixes); normal takes a Normal Map. Varying inputs run per shading point in both render engines and in the Scene View.',
  cook: () => null,
});
surfaceDef('standardsurface', 'Standard Surface');
surfaceDef('mtlxstandard_surface', 'MtlX Standard Surface');
defineNode({
  context: 'vop', type: 'texture', label: 'Texture', category: 'Shaders', icon: 'mat', inputs: 0, outputs: 1, outputLabels: ['clr'],
  parms: [P.file('map', 'Texture Map', ''), P.color('tint', 'Tint', [1, 1, 1])],
  help: 'An image file (PNG/JPEG) sampled with the uv attribute, times the tint. Connect it straight to the base color or roughness of a Standard Surface.',
  cook: () => null,
});
defineNode({
  context: 'vop', type: 'materialoutput', label: 'Material Output', category: 'Shaders', icon: 'mat', inputs: 2, inputLabels: ['surface', 'displacement'], outputs: 0,
  parms: [P.int('disp_level', 'Displacement Subdivision', 2, { min: 0, max: 5 })],
  help: 'The surface the Material Builder renders. A float connected to displacement moves the surface along its normals by that distance at render time (after the given number of subdivisions).',
  cook: () => null,
});

/** MaterialX-style VOPs: element name, inputs (connectable, defaulting to the parm of the same name or the geometry), parms. */
type MtlxDef = { mx: string; label: string; ins: string[]; parms: ParmDef[]; help: string };
const amp = P.float('amplitude', 'Amplitude', 1), pivot = P.float('pivot', 'Pivot', 0);
const MTLX: Record<string, MtlxDef> = {
  mtlximage: { mx: 'image', label: 'MtlX Image', ins: ['texcoord'], parms: [P.file('file', 'File', '')], help: 'An image file (PNG/JPEG/BMP) looked up at texcoord (the uv attribute by default), as linear color.' },
  mtlxtiledimage: { mx: 'tiledimage', label: 'MtlX Tiled Image', ins: ['texcoord'], parms: [P.file('file', 'File', ''), P.vec2('uvtiling', 'UV Tiling', [1, 1]), P.vec2('uvoffset', 'UV Offset', [0, 0])], help: 'An image repeated uvtiling times over the uv range and shifted by uvoffset.' },
  mtlxnoise2d: { mx: 'noise2d', label: 'MtlX Noise 2D', ins: ['amplitude', 'pivot', 'texcoord'], parms: [amp, pivot], help: 'Gradient noise over texcoord (uv): amplitude × noise (about -1..1) + pivot.' },
  mtlxnoise3d: { mx: 'noise3d', label: 'MtlX Noise 3D', ins: ['amplitude', 'pivot', 'position'], parms: [amp, pivot], help: 'Gradient noise over position (world P by default): amplitude × noise (about -1..1) + pivot.' },
  mtlxfractal3d: { mx: 'fractal3d', label: 'MtlX Fractal 3D', ins: ['amplitude', 'position'], parms: [amp, P.int('octaves', 'Octaves', 3, { min: 1, max: 16 }), P.float('lacunarity', 'Lacunarity', 2), P.float('diminish', 'Diminish', 0.5, unit)], help: 'Fractal sum of noise octaves over position: each octave is lacunarity times finer and diminish times weaker.' },
  mtlxcellnoise3d: { mx: 'cellnoise3d', label: 'MtlX Cell Noise 3D', ins: ['position'], parms: [], help: 'A random value (0..1) per unit cell of position.' },
  mtlxramplr: { mx: 'ramplr', label: 'MtlX Ramp LR', ins: ['valuel', 'valuer', 'texcoord'], parms: [P.color('valuel', 'Value Left', [0, 0, 0]), P.color('valuer', 'Value Right', [1, 1, 1])], help: 'Linear ramp from valuel (u = 0) to valuer (u = 1).' },
  mtlxramptb: { mx: 'ramptb', label: 'MtlX Ramp TB', ins: ['valuet', 'valueb', 'texcoord'], parms: [P.color('valuet', 'Value Top', [0, 0, 0]), P.color('valueb', 'Value Bottom', [1, 1, 1])], help: 'Linear ramp from valuet (v = 0) to valueb (v = 1), as in the MaterialX reference implementation.' },
  mtlxmix: { mx: 'mix', label: 'MtlX Mix', ins: ['fg', 'bg', 'mix'], parms: [P.color('fg', 'Foreground', [1, 1, 1]), P.color('bg', 'Background', [0, 0, 0]), P.float('mix', 'Mix', 0.5, unit)], help: 'mix × fg + (1 − mix) × bg.' },
  mtlxmultiply: { mx: 'multiply', label: 'MtlX Multiply', ins: ['in1', 'in2'], parms: [P.float('in1', 'Input 1', 1), P.float('in2', 'Input 2', 1)], help: 'in1 × in2 (floats broadcast to colors).' },
  mtlxadd: { mx: 'add', label: 'MtlX Add', ins: ['in1', 'in2'], parms: [P.float('in1', 'Input 1', 0), P.float('in2', 'Input 2', 0)], help: 'in1 + in2 (floats broadcast to colors).' },
  mtlxnormalmap: { mx: 'normalmap', label: 'MtlX Normal Map', ins: ['in', 'scale'], parms: [P.color('in', 'Normal', [0.5, 0.5, 1]), P.float('scale', 'Scale', 1)], help: 'Tangent-space normal map color (connect an image) to a shading normal for the Standard Surface normal input; tangents follow the uvs.' },
  mtlxposition: { mx: 'position', label: 'MtlX Position', ins: [], parms: [], help: 'The shading point position (world space).' },
  mtlxtexcoord: { mx: 'texcoord', label: 'MtlX Texture Coordinate', ins: [], parms: [], help: 'The uv attribute at the shading point.' },
  mtlxtriplanarprojection: { mx: 'triplanarprojection', label: 'MtlX Triplanar Projection', ins: ['position', 'normal'], parms: [P.file('filex', 'File X', ''), P.file('filey', 'File Y', ''), P.file('filez', 'File Z', ''), P.float('blend', 'Blend', 1, { min: 1, max: 16 })], help: 'Three images projected along X, Y and Z, blended by the normal (sharper with a higher blend). Needs no uvs.' },
};
for (const [type, d] of Object.entries(MTLX))
  defineNode({ context: 'vop', type, label: d.label, category: 'MaterialX', icon: 'mat', inputs: d.ins.length, inputLabels: d.ins, outputs: 1, outputLabels: ['out'], parms: d.parms, help: d.help + ' Runs per shading point in the renderers and the Scene View.', cook: () => null });

// ================================================================================ Material Builder compile

const LEGACY = new Set(['constant', 'texture', 'mix', 'turbnoise', 'aanoise']);
const isSurface = (n?: Node | null) => n?.def.type === 'standardsurface' || n?.def.type === 'mtlxstandard_surface';
const PURE = new Set(['uv', 'P', 'N', 'Cd', 'dattr', 'img', 'tri']);
const isConst = (e: Mx): boolean => !PURE.has(e.op) && (e.in ?? []).every(isConst);
const ZERO = [0, 0, 0];
const constOf = (e: Mx) => mxCompile(e)({ P: ZERO, N: ZERO, uv: ZERO, Cd: ZERO, T: ZERO, B: ZERO, dattr: 0, img: () => ZERO });

/** Folds the network under `owner` into a MaterialDesc. */
function buildMaterial(scene: Scene, owner: Node, frame: number): MaterialDesc {
  const kids = owner.net!.list(), outNode = kids.find((n) => n.def.type === 'materialoutput');
  const surf = outNode?.inputConn(0)?.node ?? kids.find(isSurface);
  if (!isSurface(surf)) throw new Error('Connect a Standard Surface to the Material Output');
  const memo = new Map<string, MVal>(), mxMemo = new Map<string, Mx>();
  // legacy VOPs (Constant, Texture, Mix, noises) fold over uv; varying results bake into textures
  const val = (n: Node, depth = 0): MVal => {
    const key = n.path();
    let r = memo.get(key);
    if (r) return r;
    if (depth > 64) throw new Error(`VOP network has a cycle through ${n.name}`);
    const p = scene.evalParms(n, frame);
    const ins = (n.def.inputLabels ?? []).map((L, i) => {
      const cn = n.inputConn(i);
      return cn ? val(cn.node, depth + 1) : typeof p[L] === 'number' ? K([p[L]]) : Array.isArray(p[L]) ? K(p[L]) : K([0]);
    });
    const t = n.def.type, plain = (v: MVal) => { if (v.tex) throw new Error(`${n.name}: connect a Texture straight to a Standard Surface`); return v; };
    if (t === 'constant') r = K(p.consttype === 'vector' || p.consttype === 'color' ? p.vectordef : [p.floatdef]);
    else if (t === 'texture') r = { ...K(p.tint), tex: p.map };
    else if (t === 'mix') {
      const [a, b, w] = ins.map(plain);
      r = { varying: a.varying || b.varying || w.varying, at: (u, v) => { const x = a.at(u, v), y = b.at(u, v), k = w.at(u, v)[0]; return (x.length > 1 || y.length > 1 ? [0, 1, 2] : [0]).map((i) => comp(x, i) + (comp(y, i) - comp(x, i)) * k); } };
    } else if (t === 'turbnoise' || t === 'aanoise') {
      // shortcut: legacy noise runs over uv (pos input ignored), float signature only; use MtlX Noise 3D for position noise
      const fbm = (u: number, v: number) => {
        let s = 0, a = 1, f = 1;
        for (let o = 0; o < Math.min(16, p.turb); o++, a *= p.rough, f *= 2) s += a * noise3((u * p.freq[0] - p.offset[0]) * f, (v * p.freq[1] - p.offset[1]) * f, -p.offset[2] * f);
        return [p.amp * s];
      };
      r = { varying: true, at: fbm };
    } else throw new Error(`${n.def.label} (${n.name}) can't be used in a Material Builder`);
    memo.set(key, r);
    return r;
  };
  const legacyTree = (n: Node, depth = 0): boolean => depth < 64 && LEGACY.has(n.def.type) && (n.def.inputLabels ?? []).every((_, i) => { const cn = n.inputConn(i); return !cn || legacyTree(cn.node, depth + 1); });
  // everything else compiles to expression graphs
  const toMx = (n: Node, depth = 0): Mx => {
    const key = n.path();
    let r = mxMemo.get(key);
    if (r) return r;
    if (depth > 64) throw new Error(`VOP network has a cycle through ${n.name}`);
    const p = scene.evalParms(n, frame), t = n.def.type, labels = n.def.inputLabels ?? [];
    const inp = (i: number): Mx => {
      const cn = n.inputConn(i), L = labels[i];
      if (cn) return toMx(cn.node, depth + 1);
      return L === 'texcoord' ? op('uv') : L === 'position' ? op('P') : L === 'normal' ? op('N') : c(Array.isArray(p[L]) || typeof p[L] === 'number' ? p[L] : 0);
    };
    const d = MTLX[t];
    if (d) {
      const m = d.mx, ins = d.ins.map((_, i) => inp(i));
      r = m === 'image' ? op('img', ins, undefined, [p.file]) : m === 'tiledimage' ? op('img', ins, [...p.uvtiling, ...p.uvoffset], [p.file])
        : m === 'fractal3d' ? op('fractal3d', ins, [p.octaves, p.lacunarity, p.diminish]) : m === 'cellnoise3d' ? op('cell3d', ins)
          : m === 'multiply' ? op('mul', ins) : m === 'normalmap' ? op('nmap', ins) : m === 'position' ? op('P') : m === 'texcoord' ? op('uv')
            : m === 'triplanarprojection' ? op('tri', ins, [p.blend], [p.filex, p.filey, p.filez]) : op(m, ins);
    } else if (t === 'constant') r = c(p.consttype === 'vector' || p.consttype === 'color' ? p.vectordef : p.floatdef);
    else if (t === 'texture') r = op('mul', [op('img', [op('uv')], undefined, [p.map]), c(p.tint)]);
    else if (t === 'mix') r = op('mix', [inp(1), inp(0), inp(2)]); // VOP mix: input1 at bias 0, input2 at bias 1
    else if (t === 'add' || t === 'multiply') {
      const vs = labels.map((_, i) => n.inputConn(i)).filter((x) => !!x).map((cn) => toMx(cn!.node, depth + 1));
      r = vs.length ? vs.slice(1).reduce((a, b) => op(t === 'add' ? 'add' : 'mul', [a, b]), vs[0]) : c(t === 'add' ? 0 : 1);
    } else if (t === 'turbnoise' || t === 'aanoise') r = op('img', [op('uv')], undefined, [bakeTexture(val(n).at)]);
    else throw new Error(`${n.def.label} (${n.name}) can't be used in a Material Builder`);
    mxMemo.set(key, r);
    return r;
  };

  const sp = scene.evalParms(surf!, frame), graph: Record<string, Mx> = {};
  let texture = '', roughTexture = '';
  /** Constant value of an input (its parm, a folded legacy value, or a constant graph); varying ones go to `graph`. */
  const inp = (name: string, gkey?: string): number[] => {
    const cn = surf!.inputConn(SURFACE_IN.indexOf(name)), parm = Array.isArray(sp[name]) ? sp[name] : [sp[name] ?? 0];
    if (!cn) return parm;
    if (legacyTree(cn.node)) {
      const v = val(cn.node);
      if (name === 'base_color' && (v.tex || v.varying)) texture = v.tex ?? bakeTexture(v.at);
      if (name === 'roughness' && (v.tex || v.varying)) roughTexture = v.tex ?? bakeTexture(v.at);
      return (name === 'base_color' || name === 'roughness') && v.varying && !v.tex ? [1, 1, 1] : v.at(0.5, 0.5);
    }
    const e = toMx(cn.node);
    if (isConst(e)) return constOf(e);
    if (gkey) graph[gkey] = e;
    return parm;
  };
  const rgb = (v: number[]) => [0, 1, 2].map((k) => comp(v, k)), x = (v: number[]) => comp(v, 0);
  const bc = rgb(inp('base_color', 'base_color')), rough = x(inp('roughness', 'roughness'));
  // emission: color × weight, either of which may vary
  const eW = inp('emission', 'emission'), eC = inp('emission_color', 'emission_color');
  if (graph.emission || graph.emission_color) graph.emission_color = op('mul', [graph.emission_color ?? c(eC), graph.emission ?? c(eW)]), delete graph.emission;
  inp('normal', 'normal');
  const d: MaterialDesc = {
    basecolor: bc, usePointColor: false, rough, metallic: x(inp('metallic', 'metalness')), reflect: x(inp('specular', 'specular')),
    ior: Math.max(1, x(inp('specular_IOR'))), transmission: x(inp('transmission', 'transmission')), opac: x(inp('opacity', 'opacity')),
    emit: rgb(eC).map((v) => v * x(eW)), texture, roughTexture,
    coat: x(inp('coat', 'coat')), coatRough: x(inp('coat_roughness', 'coat_roughness')), sheen: x(inp('sheen', 'sheen')), sheenColor: rgb(inp('sheen_color', 'sheen_color')),
    sss: x(inp('subsurface', 'subsurface')), sssColor: rgb(inp('subsurface_color', 'subsurface_color')), sssRadius: Math.max(1e-4, x(inp('subsurface_radius'))),
  };
  if (graph.emission_color) d.emit = [1, 1, 1];
  const dcn = outNode?.inputConn(1);
  if (dcn) {
    graph.displacement = toMx(dcn.node);
    d.dispLevel = scene.evalParms(outNode!, frame).disp_level;
  }
  if (Object.keys(graph).length) d.graph = graph;
  return d;
}

defineNode({
  context: 'mat', type: 'materialbuilder', label: 'Material Builder', category: 'Shaders', icon: 'mat', childContext: 'vop', inputs: 0,
  parms: [
    P.button('export_mtlx', 'Export MaterialX…', { help: 'Downloads the network as a .mtlx document' }),
    P.file('mtlx_file', 'MaterialX File', '', { help: 'A .mtlx document to import with Import MaterialX' }),
    P.button('import_mtlx', 'Import MaterialX', { help: 'Replaces the network with the nodes of the MaterialX File' }),
  ],
  buttons: {
    export_mtlx(node, scene) {
      if (!matHooks.download) throw new Error('Exporting needs the browser UI');
      matHooks.download(`${node.name}.mtlx`, exportMtlx(scene, node));
    },
    import_mtlx(node, scene) {
      const f = String(scene.parm(node, 'mtlx_file'));
      if (!f) throw new Error('Pick a MaterialX File first');
      importMtlx(scene, node, f.startsWith('data:') ? new TextDecoder().decode(Uint8Array.from(atob(f.slice(f.indexOf(',') + 1)), (ch) => ch.charCodeAt(0))) : f);
    },
  },
  initChildren(node) {
    const net = node.net!;
    const surf = net.add('standardsurface', { name: 'standardsurface1', x: 0, y: 0 });
    net.connect(surf, net.add('materialoutput', { name: 'materialoutput1', x: 300, y: 0 }), 0);
  },
  help: 'A material made from a VOP network: a Standard Surface into the Material Output, fed by MaterialX-style VOPs (images, tiled images, triplanar projection, 2D/3D/fractal/cell noise, ramps, mix, multiply, add, normal map) and the older Constant, Mix, Noise and Texture VOPs. Constants fold into the material; inputs that vary run per shading point in the GPU and CPU renderers and in the Scene View preview, so the viewport matches the render. A float on the Material Output displacement input displaces the surface at render time. Export MaterialX writes a .mtlx document; Import MaterialX reads one back.',
  cook(_, _p, ctx) {
    const st = ctx.node.state as { key?: string; mat?: MaterialDesc } | undefined;
    const kids = ctx.node.net!.list(), key = JSON.stringify(kids.map((n) => [n.id, n.type, n.inputs, ctx.scene.evalParms(n, ctx.frame)]));
    if (st?.key === key) return st.mat;
    const mat = buildMaterial(ctx.scene, ctx.node, ctx.frame);
    ctx.node.state = { key, mat };
    return mat;
  },
});

// ================================================================================ MaterialX documents

type El = { tag: string; at: Record<string, string>; kids: El[] };
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Minimal XML element tree (no text content, enough for MaterialX). */
function parseXml(s: string): El {
  const root: El = { tag: '#doc', at: {}, kids: [] }, stack = [root];
  for (const m of s.matchAll(/<!--[\s\S]*?-->|<[?!][\s\S]*?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
    if (!m[2]) continue;
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const el: El = { tag: m[2], at: {}, kids: [] };
    for (const a of m[3].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.at[a[1]] = unesc(a[2] ?? a[3]);
    stack[stack.length - 1].kids.push(el);
    if (!m[4]) stack.push(el);
  }
  return root;
}

const MX_TYPE: Record<string, string> = { float: 'float', int: 'integer', vec2: 'vector2', vec3: 'vector3', color: 'color3', file: 'filename', string: 'string', toggle: 'boolean' };
const fmt = (v: unknown) => (Array.isArray(v) ? v.join(', ') : String(v));
/** MaterialX element of a VOP: category, output type and the name map of its inputs/parms. */
function mxElement(n: Node): { cat: string; type: string; rename: Record<string, string> } | null {
  const t = n.def.type;
  if (isSurface(n)) return { cat: 'standard_surface', type: 'surfaceshader', rename: SS_MX };
  if (MTLX[t]) return { cat: MTLX[t].mx, type: t === 'mtlxnormalmap' || t === 'mtlxposition' ? 'vector3' : t === 'mtlxtexcoord' ? 'vector2' : 'color3', rename: {} };
  if (t === 'constant') return { cat: 'constant', type: n.scene.parm(n, 'consttype') === 'float' || n.scene.parm(n, 'consttype') === 'int' ? 'float' : 'color3', rename: {} };
  return null;
}

/** The Material Builder network as a MaterialX 1.38 document (nodes without a MaterialX equivalent become comments). */
export function exportMtlx(scene: Scene, owner: Node, frame = scene.frame): string {
  const L = ['<?xml version="1.0"?>', '<materialx version="1.38">'], kids = owner.net!.list();
  for (const n of kids) {
    if (n.def.type === 'materialoutput') continue;
    const e = mxElement(n);
    if (!e) { L.push(`  <!-- ${esc(n.name)} (${esc(n.def.type)}) has no MaterialX equivalent -->`); continue; }
    const p = scene.evalParms(n, frame), defs = n.def.parms ?? [], labels = n.def.inputLabels ?? [];
    L.push(`  <${e.cat} name="${esc(n.name)}" type="${e.type}">`);
    const done = new Set<string>();
    labels.forEach((lab, i) => {
      const cn = n.inputConn(i), pd = defs.find((d) => d.name === lab), name = e.rename[lab] ?? lab;
      done.add(lab);
      if (cn) L.push(`    <input name="${name}" type="${MX_TYPE[pd?.type ?? ''] ?? 'color3'}" nodename="${esc(cn.node.name)}" />`);
      else if (pd) L.push(`    <input name="${name}" type="${MX_TYPE[pd.type] ?? 'float'}" value="${esc(fmt(p[lab]))}" />`);
    });
    if (n.def.type === 'constant') L.push(`    <input name="value" type="${e.type}" value="${esc(fmt(e.type === 'float' ? p.floatdef : p.vectordef))}" />`);
    else for (const d of defs) if (!done.has(d.name) && MX_TYPE[d.type]) L.push(`    <input name="${d.name}" type="${MX_TYPE[d.type]}" value="${esc(fmt(p[d.name]))}" />`);
    L.push(`  </${e.cat}>`);
  }
  const out = kids.find((n) => n.def.type === 'materialoutput'), surf = out?.inputConn(0)?.node, disp = out?.inputConn(1)?.node;
  if (disp) L.push(`  <displacement name="${esc(owner.name)}_displacement" type="displacementshader">`, `    <input name="displacement" type="float" nodename="${esc(disp.name)}" />`, '  </displacement>');
  L.push(`  <surfacematerial name="${esc(owner.name)}" type="material">`);
  if (surf) L.push(`    <input name="surfaceshader" type="surfaceshader" nodename="${esc(surf.name)}" />`);
  if (disp) L.push(`    <input name="displacementshader" type="displacementshader" nodename="${esc(owner.name)}_displacement" />`);
  L.push('  </surfacematerial>', '</materialx>', '');
  return L.join('\n');
}

/** Replaces the Material Builder's network with the nodes of a MaterialX document (first surfacematerial). */
export function importMtlx(scene: Scene, owner: Node, xml: string): void {
  const doc = parseXml(xml).kids.find((e) => e.tag === 'materialx');
  if (!doc) throw new Error('Not a MaterialX document');
  const els = doc.kids.flatMap((e) => (e.tag === 'nodegraph' ? e.kids : [e])).filter((e) => e.at.name && e.tag !== 'output');
  const byCat = new Map(Object.entries(MTLX).map(([t, d]) => [d.mx, t]));
  byCat.set('standard_surface', 'standardsurface').set('constant', 'constant');
  const net = owner.net!;
  for (const n of [...net.list()]) net.remove(n);
  const made = new Map<string, Node>(), dispSrc = new Map<string, string>();
  let col = 0;
  for (const e of els) {
    if (e.tag === 'displacement') { const s = e.kids.find((i) => i.at.name === 'displacement')?.at.nodename; if (s) dispSrc.set(e.at.name, s); continue; }
    const type = e.tag === 'surfacematerial' ? 'materialoutput' : byCat.get(e.tag);
    if (!type) continue; // shortcut: unknown MaterialX nodes are skipped (and their links dropped)
    const out = type === 'materialoutput';
    const n = net.add(type, { name: out ? 'materialoutput1' : e.at.name, x: col++ * 200, y: out ? 120 : 0 }); // the material's name is the builder's
    made.set(e.at.name, n);
    const back = isSurface(n) ? Object.fromEntries(Object.entries(SS_MX).map(([a, b]) => [b, a])) : {};
    for (const i of e.kids) {
      const v = i.at.value;
      if (i.tag !== 'input' || v === undefined) continue;
      if (type === 'constant') {
        const vec = i.at.type !== 'float';
        scene.setParm(n, 'consttype', vec ? 'color' : 'float');
        scene.setParm(n, vec ? 'vectordef' : 'floatdef', vec ? v.split(',').map(Number) : +v);
        continue;
      }
      const name = back[i.at.name] ?? i.at.name, pd = n.def.parms?.find((d) => d.name === name);
      if (pd) scene.setParm(n, name, pd.type === 'file' || pd.type === 'string' ? v : pd.type === 'toggle' ? v === 'true' : /,/.test(v) || Array.isArray(pd.default) ? v.split(',').map(Number) : +v);
    }
  }
  for (const e of els) {
    const n = made.get(e.at.name);
    if (!n) continue;
    const back = isSurface(n) ? Object.fromEntries(Object.entries(SS_MX).map(([a, b]) => [b, a])) : {};
    for (const i of e.kids) {
      const src = i.at.nodename;
      if (i.tag !== 'input' || !src) continue;
      if (n.def.type === 'materialoutput') {
        const from = made.get(i.at.name === 'displacementshader' ? dispSrc.get(src) ?? '' : src);
        if (from) net.connect(from, n, i.at.name === 'displacementshader' ? 1 : 0);
        continue;
      }
      const idx = (n.def.inputLabels ?? []).indexOf(back[i.at.name] ?? i.at.name), from = made.get(src);
      if (from && idx >= 0) net.connect(from, n, idx);
    }
  }
  if (![...made.values()].some((n) => n.def.type === 'materialoutput')) {
    const surf = [...made.values()].find(isSurface);
    const out = net.add('materialoutput', { name: 'materialoutput1', x: col * 200, y: 120 });
    if (surf) net.connect(surf, out, 0);
  }
}

registerIcon('matsop', '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><circle cx="12" cy="12" r="3.5" fill="#ff8fd0"/>', '#ff8fd0');
