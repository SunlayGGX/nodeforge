// LOP context (/stage): nodes that build and edit a USD-style Stage (src/lop). Each cook returns a new Stage
// (copy-on-write; inputs are never mutated), so caching works like SOPs.
import type { Matrix4 } from 'three';
import { composeSRT, defineNode, P, uidOf, type CookContext, type Node, type ParmDef, type Scene } from '../core/scene.ts';
import { Geometry } from '../core/geometry.ts';
import { buildObject, examples } from '../core/examples.ts';
import { addTransform, cleanPath, compose, defaultPrim, graft, ident, matchPrims, parentOf, setTRS, Stage } from '../lop/stage.ts';
import { importGeometry, materialPrims, renderSettings, stageToRenderScene } from '../lop/convert.ts';
import { parseUSDA, toUSDA } from '../lop/usda.ts';
import type { RenderScene } from '../render/scene_export.ts';
import { ropHooks } from './rop.ts';
import type { MaterialDesc } from './mat.ts';

/** Browser-side hook for "Render to MPlay" (set by src/ui/ext/lop.ts). */
export const lopHooks: { renderView?: (rs: RenderScene, spp: number, maxDepth: number) => void } = {};

const PATTERN_HELP = 'Prim pattern: /geo/*, /geo/** (any depth), %type:Mesh, %kind:component, /collections.collection:name; ^ excludes';
const pattern = (def = '/*', name = 'primpattern', label = 'Primitives') => P.string(name, label, def, { help: PATTERN_HELP });
const primpath = (def: string) => P.string('primpath', 'Primitive Path', def);
const xformParms = (): ParmDef[] => [P.vec3('t', 'Translate', [0, 0, 0]), P.vec3('r', 'Rotate', [0, 0, 0])];

const editable = (s: Stage | null) => (s ? s.clone() : new Stage());
/** Matches `pat` on the stage; warns when nothing matches. */
function matches(s: Stage, pat: string, ctx: CookContext): string[] {
  const hits = matchPrims(s, pat);
  if (!hits.length && pat.trim()) ctx.warn(`No primitives match "${pat}"`);
  return hits;
}
/** Returns the cached stage while `key` is unchanged: for nodes that must recook (child networks, external SOPs). */
function memo(ctx: CookContext, key: string, build: () => Stage): Stage {
  if (ctx.node.state?.key === key) return ctx.node.state.stage;
  const stage = build();
  ctx.node.state = { key, stage };
  return stage;
}
const objectOf = (n: Node | null) => {
  while (n && n.context !== 'obj') n = n.parent?.owner ?? null;
  return n;
};
/** Geometry of a SOP node or a geometry object, plus the object's world transform. */
function fetchSop(ctx: CookContext, path: string): { geo: Geometry; xf: Matrix4 | null } {
  const n = ctx.scene.node(path, ctx.node);
  if (!n) throw new Error(path ? `No node at "${path}"` : 'Set the SOP Path to a geometry object or SOP node');
  const geo = n.context === 'obj' ? ctx.scene.objectGeometry(n, ctx.frame) : ctx.scene.cook(n, ctx.frame);
  if (!(geo instanceof Geometry)) throw new Error(`${n.path()} has no geometry`);
  const obj = objectOf(n);
  return { geo, xf: obj ? ctx.scene.worldTransform(obj, ctx.frame) : null };
}

// ===================================================================================== import

const importParms = [P.string('pathprefix', 'Import Path Prefix', '/$OS'), P.string('pathattr', 'Path Attributes', 'path name', { help: 'String prim attributes that split the geometry into prims (first one found wins)' })];
const importHelp = 'Pieces are split by the first string primitive attribute listed in Path Attributes (absolute values like /geo/a are prim paths, others go under the prefix); without one, everything becomes <prefix>/mesh_0. Closed polygons become Mesh prims with displayColor, st and normals primvars, open polylines BasisCurves, and point clouds Points.';

defineNode({
  context: 'lop', type: 'sopimport', label: 'SOP Import', category: 'Import', icon: 'objmerge', inputs: 1, inputLabels: ['Stage'],
  parms: [P.path('soppath', 'SOP Path', ''), ...importParms], noCache: true,
  help: 'Imports the geometry of a geometry object (its display SOP, with the object transform) or a SOP node into the stage. ' + importHelp,
  cook([inp], p, ctx) {
    const { geo, xf } = fetchSop(ctx, p.soppath);
    return memo(ctx, `${JSON.stringify(p)}|${uidOf(inp)}|${geo.uid}|${xf?.toArray()}`, () => {
      const s = editable(inp);
      importGeometry(s, geo, p.pathprefix, p.pathattr, xf);
      return s;
    });
  },
});

defineNode({
  context: 'lop', type: 'sopcreate', label: 'SOP Create', category: 'Import', icon: 'subnet', inputs: 1, inputLabels: ['Stage'],
  parms: importParms, childContext: 'sop',
  help: 'Contains a SOP network: dive in to build geometry; its display (or Output) node is imported into the stage. ' + importHelp,
  cook([inp], p, ctx) {
    const geo = ctx.child(0) as Geometry;
    return memo(ctx, `${JSON.stringify(p)}|${uidOf(inp)}|${geo.uid}`, () => {
      const s = editable(inp);
      importGeometry(s, geo, p.pathprefix, p.pathattr);
      return s;
    });
  },
});

defineNode({
  context: 'lop', type: 'sublayer', label: 'Sublayer', category: 'Import', icon: 'file', inputs: 1, inputLabels: ['Stage'],
  parms: [
    P.multi('num_files', 'Number of Files', [P.file('filepath#', 'File #', '', { help: '.usda text, loaded with the Load button. File 1 is stronger than File 2.' })], { default: 1 }),
    P.menu('position', 'Sublayer Position', ['strongest', 'weakest'], { menuLabels: ['Strongest (over the input)', 'Weakest (under the input)'] }),
  ],
  help: 'Composes .usda files with the input stage as layers. Stronger layers win per attribute, relationship and metadata; prims from every layer are kept.',
  cook([inp], p) {
    const files = p.num_files.map((f: { filepath: string }) => f.filepath).filter(Boolean).map((t: string) => parseUSDA(t));
    if (!inp) return compose(files);
    return compose(p.position === 'strongest' ? [...files, inp] : [inp, ...files]);
  },
});

defineNode({
  context: 'lop', type: 'reference', label: 'Reference', category: 'Import', icon: 'file', inputs: 2, inputLabels: ['Stage', 'Reference source (optional)'],
  parms: [primpath('/$OS'), P.file('filepath', 'Reference File', '', { help: '.usda text, loaded with the Load button' }), P.string('refprimpath', 'Reference Primitive', '', { help: 'Prim in the file; empty = its defaultPrim (else the first root prim)' })],
  help: 'References a prim of a .usda file (or of the second input\'s stage) onto Primitive Path. The referenced opinions are weaker than what the input already says about that prim.',
  cook([inp, src], p) {
    // shortcut: the reference is flattened into the stage (no references metadata is authored), upgrade with a layer stack
    const from: Stage | null = src ?? (p.filepath ? parseUSDA(p.filepath) : null);
    if (!from) throw new Error('Load a .usda file or connect the second input');
    const root = defaultPrim(from, p.refprimpath);
    if (!from.get(root)) throw new Error(`No prim ${root} to reference`);
    const s = editable(inp);
    graft(s, from, root, cleanPath(p.primpath), true);
    return s;
  },
});

// ===================================================================================== combine

defineNode({
  context: 'lop', type: 'merge', label: 'Merge', category: 'Utility', icon: 'merge', inputs: Infinity, parms: [],
  help: 'Composes all inputs. Inputs further right are stronger when they disagree.',
  cook: (inputs: Stage[]) => compose([...inputs].reverse()),
});

defineNode({
  context: 'lop', type: 'graftstages', label: 'Graft Stages', category: 'Utility', icon: 'merge', inputs: Infinity, minInputs: 1, inputLabels: ['Stage', 'Graft'],
  parms: [P.string('destpath', 'Destination Path', '/', { help: 'Root prims of the other inputs go under this prim' })],
  help: 'Copies the root prims of inputs 2+ under Destination Path in the first input (as stronger opinions).',
  cook([base, ...rest]: Stage[], p) {
    const s = editable(base);
    for (const r of rest) graft(s, r, '/', cleanPath(p.destpath), false);
    return s;
  },
});

// ===================================================================================== edit

const xformDef = (type: string, label: string, help: string) =>
  defineNode({
    context: 'lop', type, label, category: 'Edit', icon: 'xform', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
    parms: [pattern(), ...xformParms(), P.vec3('s', 'Scale', [1, 1, 1]), P.float('scale', 'Uniform Scale', 1), P.vec3('p', 'Pivot', [0, 0, 0])],
    help,
    cook([inp]: Stage[], p, ctx) {
      const s = inp.clone(), m = composeSRT(p.t, p.r, p.s.map((v: number) => v * p.scale), p.p);
      for (const path of matches(s, p.primpattern, ctx)) addTransform(s, path, ident(ctx.node.name), m);
      return s;
    },
  });
xformDef('xform', 'Transform', 'Transforms the matched prims in their parent space by adding an xformOp:transform:<node name> op to each.');
xformDef('edit', 'Edit', 'Moves, rotates and scales the matched prims (same as Transform: an xformOp:transform:<node name> op in parent space).');

const NOCHANGE = 'nochange';
const choice = (name: string, label: string, values: string[]) => P.menu(name, label, [NOCHANGE, ...values], { menuLabels: ["Don't Change", ...values] });

defineNode({
  context: 'lop', type: 'configureprimitive', label: 'Configure Primitive', category: 'Edit', icon: 'attrib', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [
    pattern(), choice('kind', 'Kind', ['component', 'subcomponent', 'group', 'assembly']), choice('purpose', 'Purpose', ['default', 'render', 'proxy', 'guide']),
    choice('visibility', 'Visibility', ['inherited', 'invisible']), choice('active', 'Active', ['true', 'false']), choice('instanceable', 'Instanceable', ['true', 'false']),
  ],
  help: 'Sets kind, purpose, visibility, active and instanceable on the matched prims. Invisible and inactive prims (and their children) are not drawn or rendered.',
  cook([inp]: Stage[], p, ctx) {
    const s = inp.clone();
    for (const path of matches(s, p.primpattern, ctx)) {
      const e = s.edit(path);
      if (p.kind !== NOCHANGE) e.meta.kind = p.kind;
      if (p.active !== NOCHANGE) e.meta.active = p.active === 'true';
      if (p.instanceable !== NOCHANGE) e.meta.instanceable = p.instanceable === 'true';
      if (p.purpose !== NOCHANGE) e.attrs.purpose = { type: 'token', value: p.purpose, uniform: true };
      if (p.visibility !== NOCHANGE) e.attrs.visibility = { type: 'token', value: p.visibility };
    }
    return s;
  },
});

defineNode({
  context: 'lop', type: 'prune', label: 'Prune', category: 'Edit', icon: 'delete', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [pattern(''), P.menu('method', 'Method', ['deactivate', 'visibility', 'remove'], { menuLabels: ['Deactivate', 'Make Invisible', 'Remove'] })],
  help: 'Hides the matched prims: deactivates them (the USD way: they stay in the file but are skipped), makes them invisible, or removes them with their children.',
  cook([inp]: Stage[], p, ctx) {
    const s = inp.clone();
    for (const path of matches(s, p.primpattern, ctx)) {
      if (p.method === 'remove') s.remove(path);
      else if (p.method === 'visibility') s.set(path, 'visibility', 'token', 'invisible');
      else s.edit(path).meta.active = false;
    }
    return s;
  },
});

// ===================================================================================== shading

defineNode({
  context: 'lop', type: 'materiallibrary', label: 'Material Library', category: 'Shading', icon: 'mat', inputs: 1, inputLabels: ['Stage'],
  parms: [
    P.path('matnet', 'Material Network', '', { help: 'Empty = the MAT network inside this node; e.g. /mat for the scene materials' }),
    P.string('matpathprefix', 'Material Path Prefix', '/materials/'),
  ],
  childContext: 'mat',
  initChildren: (n) => void n.net!.add('principledshader'),
  help: 'Creates a Material prim (with a UsdPreviewSurface shader) for every material node in its MAT network, or in the network given by Material Network. Bind them with Assign Material.',
  cook([inp], p, ctx) {
    const net = p.matnet ? ctx.scene.node(p.matnet, ctx.node)?.net : ctx.node.net;
    if (!net || net.context !== 'mat') throw new Error(`"${p.matnet}" is not a material network`);
    const mats = net.list().map((n) => [n.name, ctx.scene.cook(n, ctx.frame)] as [string, MaterialDesc]).filter(([, d]) => Array.isArray(d?.basecolor));
    if (!mats.length) ctx.warn('No materials in the material network');
    return memo(ctx, JSON.stringify([p, mats, uidOf(inp)]), () => {
      const s = editable(inp);
      for (const [name, d] of mats) materialPrims(s, cleanPath(p.matpathprefix + '/' + name), d);
      return s;
    });
  },
});

defineNode({
  context: 'lop', type: 'assignmaterial', label: 'Assign Material', category: 'Shading', icon: 'matsop', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [P.multi('nummaterials', 'Number of Materials', [pattern('', 'primpattern#', 'Primitives #'), P.string('matspecpath#', 'Material Path #', '')], {
    default: 1, instanceDefaults: [{ primpattern: '/*', matspecpath: '/materials/principledshader1' }],
  })],
  help: 'Binds materials to prims (material:binding). Bindings are inherited by children; the nearest binding wins. Later rows win over earlier ones.',
  cook([inp]: Stage[], p, ctx) {
    const s = inp.clone();
    for (const { primpattern: pat, matspecpath: mat } of p.nummaterials as { primpattern: string; matspecpath: string }[]) {
      if (!pat.trim() || !mat.trim()) continue;
      const mp = cleanPath(mat);
      if (s.flat().get(mp)?.type !== 'Material') ctx.warn(`No Material prim at ${mp}`);
      for (const path of matches(s, pat, ctx)) {
        const e = s.edit(path);
        e.rels['material:binding'] = [mp];
        e.meta.apiSchemas = [...new Set([...(e.meta.apiSchemas ?? []), 'MaterialBindingAPI'])];
      }
    }
    return s;
  },
});

// ===================================================================================== lights and cameras

defineNode({
  context: 'lop', type: 'camera', label: 'Camera', category: 'Lights and Cameras', icon: 'cam', inputs: 1, inputLabels: ['Stage'],
  parms: [
    primpath('/cameras/$OS'), ...xformParms(), P.float('focalLength', 'Focal Length', 50), P.float('horizontalAperture', 'Horizontal Aperture', 41.4214),
    P.float('verticalAperture', 'Vertical Aperture', 23.2995), P.vec2('clippingRange', 'Clipping Range', [0.01, 10000]),
  ],
  help: 'Defines a Camera prim (looking down -Z). The field of view comes from focal length and horizontal aperture (both in mm); the render resolution comes from Render Settings.',
  cook([inp], p) {
    const s = editable(inp), path = cleanPath(p.primpath);
    s.define(path, 'Camera');
    setTRS(s, path, p.t, p.r);
    s.set(path, 'projection', 'token', 'perspective');
    for (const k of ['focalLength', 'horizontalAperture', 'verticalAperture']) s.set(path, k, 'float', p[k]);
    s.set(path, 'clippingRange', 'float2', [...p.clippingRange]);
    return s;
  },
});

const LIGHTS: Record<string, string> = { point: 'SphereLight', sphere: 'SphereLight', distant: 'DistantLight', rect: 'RectLight', disk: 'DiskLight' };
const lightCommon = (): ParmDef[] => [P.color('color', 'Color', [1, 1, 1]), P.float('intensity', 'Intensity', 1), P.float('exposure', 'Exposure', 0)];
const setLightCommon = (s: Stage, path: string, p: Record<string, any>) => {
  s.set(path, 'inputs:color', 'color3f', [...p.color]);
  s.set(path, 'inputs:intensity', 'float', p.intensity);
  s.set(path, 'inputs:exposure', 'float', p.exposure);
};

defineNode({
  context: 'lop', type: 'light', label: 'Light', category: 'Lights and Cameras', icon: 'light', inputs: 1, inputLabels: ['Stage'],
  parms: [
    primpath('/lights/$OS'), P.menu('lighttype', 'Light Type', Object.keys(LIGHTS), { menuLabels: ['Point', 'Sphere', 'Distant', 'Rectangle', 'Disk'] }),
    ...xformParms(), ...lightCommon(),
    P.float('width', 'Width', 1, { hideWhen: (p) => p.lighttype !== 'rect' }), P.float('height', 'Height', 1, { hideWhen: (p) => p.lighttype !== 'rect' }),
    P.float('radius', 'Radius', 0.5, { hideWhen: (p) => p.lighttype !== 'sphere' && p.lighttype !== 'disk' }),
    P.float('angle', 'Angle', 0.53, { hideWhen: (p) => p.lighttype !== 'distant' }), P.toggle('shadow', 'Shadows', true),
  ],
  help: 'Defines a UsdLux light prim: point (SphereLight treated as a point), sphere, distant, rectangle or disk. Lights shine down their -Z axis; brightness = color × intensity × 2^exposure.',
  cook([inp], p) {
    const s = editable(inp), path = cleanPath(p.primpath), t = p.lighttype;
    s.define(path, LIGHTS[t]);
    setTRS(s, path, p.t, p.r);
    setLightCommon(s, path, p);
    s.set(path, 'inputs:shadow:enable', 'bool', p.shadow);
    if (t === 'rect') s.set(path, 'inputs:width', 'float', p.width), s.set(path, 'inputs:height', 'float', p.height);
    if (t === 'sphere' || t === 'disk') s.set(path, 'inputs:radius', 'float', p.radius);
    if (t === 'point') s.set(path, 'inputs:radius', 'float', 0), s.set(path, 'treatAsPoint', 'bool', true);
    if (t === 'distant') s.set(path, 'inputs:angle', 'float', p.angle);
    return s;
  },
});

defineNode({
  context: 'lop', type: 'domelight', label: 'Dome Light', category: 'Lights and Cameras', icon: 'envlight', inputs: 1, inputLabels: ['Stage'],
  parms: [primpath('/lights/$OS'), P.vec3('r', 'Rotate', [0, 0, 0]), ...lightCommon(), P.file('texture', 'Texture', '', { help: 'Equirectangular image (PNG/JPEG), loaded with the Load button' })],
  help: 'Environment light surrounding the scene: a uniform color, or an equirectangular texture.',
  cook([inp], p) {
    const s = editable(inp), path = cleanPath(p.primpath);
    s.define(path, 'DomeLight');
    setTRS(s, path, [0, 0, 0], p.r);
    setLightCommon(s, path, p);
    if (p.texture) s.set(path, 'inputs:texture:file', 'asset', p.texture);
    return s;
  },
});

// ===================================================================================== instancing, variants, collections

defineNode({
  context: 'lop', type: 'instancer', label: 'Instancer', category: 'Instancing', icon: 'copy', inputs: 2, minInputs: 1, inputLabels: ['Stage', 'Prototypes (optional)'],
  parms: [
    primpath('/$OS'), P.path('soppath', 'Point SOP Path', '', { help: 'Points to instance onto (P, orient, pscale, scale, protoindex)' }),
    pattern('/*', 'protopattern', 'Prototype Primitives'),
  ],
  noCache: true,
  help: 'Creates a PointInstancer: one instance per point of a SOP, using prototype protoindex (else point number modulo the prototype count). Prototypes matching the pattern are copied from the second input (else the first, where the originals stay visible) under <path>/Prototypes.',
  cook([inp, protoSrc]: Stage[], p, ctx) {
    const { geo, xf } = fetchSop(ctx, p.soppath);
    return memo(ctx, `${JSON.stringify(p)}|${uidOf(inp)}|${uidOf(protoSrc)}|${geo.uid}|${xf?.toArray()}`, () => {
      const s = inp.clone(), src = (protoSrc ?? inp).flat(), path = cleanPath(p.primpath);
      const hits = matchPrims(src, p.protopattern);
      const roots = hits.filter((h) => !hits.some((o) => o !== h && h.startsWith(o + '/')));
      if (!roots.length) throw new Error(`No prototype prims match "${p.protopattern}"`);
      const protos = roots.map((r) => {
        const dst = `${path}/Prototypes/${r.slice(r.lastIndexOf('/') + 1)}`;
        graft(s, src, r, dst, false);
        return dst;
      });
      s.define(path, 'PointInstancer');
      s.ensure(path + '/Prototypes', 'Scope');
      if (xf) addTransform(s, path, '', xf);
      s.rel(path, 'prototypes', protos);
      const n = geo.numPoints, pi = geo.points.protoindex, o = geo.points.orient, ps = geo.points.pscale, sc = geo.points.scale;
      s.set(path, 'protoIndices', 'int[]', Array.from({ length: n }, (_, i) => Math.abs(Math.round(pi ? pi.data[i] : i)) % protos.length));
      s.set(path, 'positions', 'point3f[]', geo.P.slice());
      // Houdini orient is (x,y,z,w); USD quaternions are (real, i, j, k)
      if (o?.size === 4) s.set(path, 'orientations', 'quath[]', Array.from({ length: n }, (_, i) => [o.data[i * 4 + 3], o.data[i * 4], o.data[i * 4 + 1], o.data[i * 4 + 2]]).flat());
      if (ps || sc?.size === 3) s.set(path, 'scales', 'float3[]', Array.from({ length: n * 3 }, (_, k) => (ps ? ps.data[(k / 3) | 0] : 1) * (sc?.size === 3 ? sc.data[k] : 1)));
      return s;
    });
  },
});

defineNode({
  context: 'lop', type: 'addvariant', label: 'Add Variant', category: 'Variants', icon: 'split', inputs: Infinity, minInputs: 2, inputLabels: ['Stage', 'Variant'],
  parms: [primpath('/$OS'), P.string('variantset', 'Variant Set', 'model'), P.string('srcpath', 'Source Primitive', '', { help: 'Prim of each variant input to use; empty = Primitive Path if it exists there, else the first root prim' })],
  help: 'Adds a variant set to the prim at Primitive Path: every input after the first becomes one variant, named after its node. The first variant is selected unless a selection exists; use Set Variant to switch.',
  cook(_i, p, ctx) {
    const node = ctx.node, s = editable(ctx.input(0)), dst = cleanPath(p.primpath);
    const spec = s.ensure(dst, 'Xform'), set = ident(p.variantset), old = spec.vsets?.[set];
    const vs = { sel: old?.sel ?? '', opts: { ...old?.opts } };
    for (let i = 1; i < node.inputs.length; i++) {
      const c = node.inputConn(i), src = ctx.input(i) as Stage | null;
      if (!c || !src) continue;
      const root = p.srcpath ? cleanPath(p.srcpath) : src.get(dst) ? dst : defaultPrim(src);
      const v = ident(c.node.name);
      vs.opts[v] = Object.fromEntries([...src.prims].filter(([k]) => k === root || k.startsWith(root + '/')).map(([k, sp]) => [k === root ? '/' : k.slice(root.length), sp]));
      vs.sel ||= v;
    }
    spec.vsets = { ...spec.vsets, [set]: vs };
    return s;
  },
});

defineNode({
  context: 'lop', type: 'setvariant', label: 'Set Variant', category: 'Variants', icon: 'switch', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [pattern(''), P.string('variantset', 'Variant Set', 'model'), P.string('variantname', 'Variant Name', '')],
  help: 'Selects a variant of a variant set on the matched prims.',
  cook([inp]: Stage[], p, ctx) {
    const s = inp.clone(), set = ident(p.variantset);
    for (const path of matches(s, p.primpattern, ctx)) {
      const e = s.edit(path), vs = e.vsets?.[set] ?? { sel: '', opts: {} };
      if (Object.keys(vs.opts).length && !vs.opts[p.variantname]) ctx.warn(`${path}: no variant "${p.variantname}" in set "${set}"`);
      e.vsets = { ...e.vsets, [set]: { ...vs, sel: p.variantname } };
    }
    return s;
  },
});

defineNode({
  context: 'lop', type: 'collection', label: 'Collection', category: 'Collections', icon: 'group', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [primpath('/collections'), P.string('collectionname', 'Collection Name', '$OS'), pattern('/*', 'includepattern', 'Include'), pattern('', 'excludepattern', 'Exclude')],
  help: 'Authors a USD collection (collection:<name>:includes) on Primitive Path. Use it in prim patterns as /collections.collection:<name>.',
  cook([inp]: Stage[], p, ctx) {
    const s = inp.clone(), path = cleanPath(p.primpath), name = ident(p.collectionname);
    const ex = new Set(matchPrims(s, p.excludepattern)), members = matches(s, p.includepattern, ctx).filter((m) => !ex.has(m));
    const e = s.ensure(path, '');
    e.rels[`collection:${name}:includes`] = members;
    e.attrs[`collection:${name}:expansionRule`] = { type: 'token', value: 'explicitOnly', uniform: true };
    e.meta.apiSchemas = [...new Set([...(e.meta.apiSchemas ?? []), `CollectionAPI:${name}`])];
    return s;
  },
});

// ===================================================================================== render and output

defineNode({
  context: 'lop', type: 'rendersettings', label: 'Render Settings', category: 'Render', icon: 'rop', inputs: 1, inputLabels: ['Stage'],
  parms: [primpath('/Render/rendersettings'), P.string('camera', 'Camera', '/cameras/camera1'), P.vec2('resolution', 'Resolution', [1280, 720]), P.int('samples', 'Pixel Samples', 64, { min: 1, max: 4096 }), P.int('maxdepth', 'Max Ray Depth', 6, { min: 1, max: 32 })],
  help: 'Defines a RenderSettings prim: camera, resolution and path tracer quality. The USD Render ROP reads it.',
  cook([inp], p) {
    const s = editable(inp), path = cleanPath(p.primpath);
    s.define(path, 'RenderSettings');
    s.rel(path, 'camera', p.camera ? [cleanPath(p.camera)] : []);
    s.set(path, 'resolution', 'int2', p.resolution.map((v: number) => Math.max(1, Math.round(v))), { uniform: true });
    s.set(path, 'nodeforge:samples', 'int', Math.max(1, p.samples), { custom: true });
    s.set(path, 'nodeforge:maxDepth', 'int', Math.max(1, p.maxdepth), { custom: true });
    return s;
  },
});

const need = <T>(f: T | undefined): T => {
  if (!f) throw new Error('This needs the browser UI');
  return f;
};
const fileName = (s: string, def: string) => s.split(/[\\/]/).pop() || def;
const stageOf = (scene: Scene, node: Node): Stage => {
  const s = scene.cook(node);
  if (!(s instanceof Stage)) throw new Error(node.error ?? 'No stage to write');
  return s;
};

/** USDA text of a stage with layer metadata (defaultPrim, time range) filled in. */
export function stageFile(scene: Scene, s: Stage): string {
  const out = s.clone();
  out.meta = { defaultPrim: [...s.prims.keys()].find((k) => parentOf(k) === '/')?.slice(1), upAxis: 'Y', metersPerUnit: 1, startTimeCode: scene.range[0], endTimeCode: scene.range[1], timeCodesPerSecond: scene.fps, ...s.meta };
  return toUSDA(out);
}

defineNode({
  context: 'lop', type: 'usd_rop', label: 'USD ROP', category: 'Output', icon: 'ropgeo', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [P.button('execute', 'Save to Disk'), P.string('lopoutput', 'Output File', '$OS.usda')],
  buttons: {
    execute(node, scene) {
      // shortcut: the current frame only (animated parms don't become time samples), upgrade by cooking a frame range into samples
      need(ropHooks.download)(fileName(scene.parm(node, 'lopoutput'), 'stage.usda'), stageFile(scene, stageOf(scene, node)));
    },
  },
  help: 'Writes the input stage to a .usda file (the browser downloads it). Variant sets are kept; time samples read from files are written back.',
  cook: ([inp]) => inp,
});

defineNode({
  context: 'lop', type: 'usdrender_rop', label: 'USD Render ROP', category: 'Output', icon: 'karma', inputs: 1, minInputs: 1, inputLabels: ['Stage'],
  parms: [
    P.button('execute', 'Render to Disk'), P.button('renderview', 'Render to MPlay'),
    P.string('rendersettings', 'Render Settings', '/Render/rendersettings'), P.string('camera', 'Camera Override', '', { help: 'Camera prim path; empty = the render settings camera' }),
    P.string('picture', 'Output Picture', '$OS.$F4.png'),
  ],
  buttons: {
    async execute(node, scene) {
      const { rs, spp, maxDepth } = renderJob(scene, node);
      need(ropHooks.download)(fileName(scene.parm(node, 'picture'), 'render.png'), await need(ropHooks.render)(rs, { camera: '', spp, maxDepth }));
    },
    renderview(node, scene) {
      const { rs, spp, maxDepth } = renderJob(scene, node);
      need(lopHooks.renderView)(rs, spp, maxDepth);
    },
  },
  help: 'Renders the input stage with the built-in path tracer, using the RenderSettings prim (camera, resolution, samples). Render to Disk downloads a PNG; Render to MPlay shows the image in a window.',
  cook: ([inp]) => inp,
});

function renderJob(scene: Scene, node: Node) {
  const s = stageOf(scene, node), rs = renderSettings(s, cleanPath(scene.parm(node, 'rendersettings')), scene.frame);
  const camera = scene.parm(node, 'camera') || rs.camera;
  return { rs: stageToRenderScene(s, scene.frame, { camera, resx: rs.resx, resy: rs.resy }), spp: rs.spp, maxDepth: rs.maxDepth };
}

// ===================================================================================== example

examples['Solaris stage'] = (scene) => {
  const named = (type: string, x: number, parms: Record<string, any>, name: string) => ({
    [name + '_geo']: { type, x, y: 0, parms }, [name]: { type: 'name', x, y: 70, parms: { name1: name }, inputs: [name + '_geo'] },
  });
  buildObject(scene, 'props', {
    ...named('box', 0, { size: [1, 1, 1], t: [-1.4, 0.5, 0] }, 'crate'),
    ...named('sphere', 180, { rad: [0.6, 0.6, 0.6], t: [0, 0.6, 0.5], rows: 16, cols: 32 }, 'ball'),
    ...named('torus', 360, { rad: [0.55, 0.18], t: [1.5, 0.18, -0.2] }, 'ring'),
    ...named('grid', 540, { size: [8, 8], rows: 2, cols: 2 }, 'ground'),
    merge1: { type: 'merge', x: 270, y: 150, inputs: ['crate', 'ball', 'ring', 'ground'] },
  });
  const mat = scene.mgr('mat');
  mat.add('principledshader', { name: 'wood', x: 0, y: 0, parms: { basecolor: [0.55, 0.33, 0.16], rough: 0.6 } });
  mat.add('principledshader', { name: 'gold', x: 0, y: 70, parms: { basecolor: [1, 0.78, 0.34], metallic: 1, rough: 0.25 } });
  mat.add('principledshader', { name: 'floor', x: 0, y: 140, parms: { basecolor: [0.45, 0.45, 0.47], rough: 0.8 } });
  const st = scene.mgr('stage');
  const chain = [
    st.add('sopimport', { name: 'sopimport1', x: 0, y: 0, parms: { soppath: '/obj/props', pathprefix: '/props' } }),
    st.add('materiallibrary', { name: 'materiallibrary1', x: 0, y: 70, parms: { matnet: '/mat' } }),
    st.add('assignmaterial', {
      name: 'assignmaterial1', x: 0, y: 140,
      parms: { primpattern1: '/props/crate', matspecpath1: '/materials/wood', primpattern2: '/props/ball /props/ring', matspecpath2: '/materials/gold', primpattern3: '/props/ground', matspecpath3: '/materials/floor' },
    }),
    st.add('domelight', { name: 'domelight1', x: 0, y: 210, parms: { intensity: 0.8, color: [0.85, 0.9, 1] } }),
    st.add('camera', { name: 'camera1', x: 0, y: 280, parms: { t: [0, 2.2, 6.5], r: [-14, 0, 0] } }),
    st.add('rendersettings', { name: 'rendersettings1', x: 0, y: 350, parms: { resolution: [960, 540], samples: 32 } }),
  ];
  chain.forEach((n, i) => i && st.connect(chain[i - 1], n, 0));
  const last = chain.at(-1)!;
  st.connect(last, st.add('usdrender_rop', { name: 'usdrender_rop1', x: -120, y: 430 }), 0);
  st.connect(last, st.add('usd_rop', { name: 'usd_rop1', x: 120, y: 430 }), 0);
  st.setDisplay(last);
};
