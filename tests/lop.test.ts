import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../src/core/scene.ts';
import '../src/nodes/index.ts';
import { examples } from '../src/core/examples.ts';
import { attrAt, compose, matchPrims, Stage, worldMatrix } from '../src/lop/stage.ts';
import { collect, stageToRenderScene } from '../src/lop/convert.ts';
import { parseUSDA, toUSDA } from '../src/lop/usda.ts';

const cookStage = (scene: Scene, path: string): Stage => {
  const n = scene.node(path)!;
  const s = scene.cook(n);
  assert.ok(s instanceof Stage, `${path} did not cook to a stage: ${n.error}`);
  return s;
};

const STRONG = `#usda 1.0
(
    defaultPrim = "geo"
)

over "geo"
{
    over "a"
    {
        color3f[] primvars:displayColor = [(1, 0, 0)]
    }
}
`;
const WEAK = `#usda 1.0
def Xform "geo" (
    kind = "component"
)
{
    def Mesh "a"
    {
        color3f[] primvars:displayColor = [(0, 0, 1)]
        float size = 2
    }
    def Mesh "b"
    {
    }
}
`;

test('layers compose in strength order (strongest first)', () => {
  const s = compose([parseUSDA(STRONG), parseUSDA(WEAK)]);
  const a = s.get('/geo/a')!;
  assert.deepEqual(a.attrs['primvars:displayColor'].value, [1, 0, 0], 'stronger opinion wins');
  assert.equal(a.attrs.size.value, 2, 'weaker-only attributes survive');
  assert.equal(a.spec, 'def');
  assert.equal(a.type, 'Mesh', 'over takes the type from the def underneath');
  assert.ok(s.get('/geo/b'));
  assert.equal(s.get('/geo')!.meta.kind, 'component');
  // reversed order flips the winner
  assert.deepEqual(compose([parseUSDA(WEAK), parseUSDA(STRONG)]).get('/geo/a')!.attrs['primvars:displayColor'].value, [0, 0, 1]);

  // the Sublayer LOP: File 1 is stronger than File 2
  const scene = new Scene();
  scene.mgr('stage').add('sublayer', { name: 'sub', parms: { filepath1: STRONG, filepath2: WEAK } });
  assert.deepEqual(cookStage(scene, '/stage/sub').get('/geo/a')!.attrs['primvars:displayColor'].value, [1, 0, 0]);
});

test('sopimport splits by the name attribute, else one mesh', () => {
  const scene = new Scene();
  const geo = scene.obj.add('geo', { name: 'props', parms: { t: [0, 1, 0] } });
  const net = geo.net!;
  const box = net.add('box'), na = net.add('name', { parms: { name1: 'crate' } });
  const sph = net.add('sphere', { parms: { rows: 6, cols: 8 } }), nb = net.add('name', { parms: { name1: 'ball' } });
  const m = net.add('merge');
  net.connect(box, na, 0), net.connect(sph, nb, 0), net.connect(na, m, 0), net.connect(nb, m, 1);
  net.setDisplay(m);
  const lop = scene.mgr('stage').add('sopimport', { name: 'imp', parms: { soppath: '/obj/props' } });
  const s = cookStage(scene, lop.path());
  const meshes = [...s.prims].filter(([, p]) => p.type === 'Mesh').map(([k]) => k);
  assert.deepEqual(meshes, ['/imp/crate', '/imp/ball']);
  const crate = s.get('/imp/crate')!;
  assert.equal(crate.attrs.points.value.length, 8 * 3, 'box keeps only its own 8 points');
  assert.equal(crate.attrs.faceVertexCounts.value.length, 6);
  assert.equal(worldMatrix(s, '/imp/crate', 1).elements[13], 1, 'object transform lands on the prefix prim');
  assert.equal(scene.cook(lop), s, 'unchanged SOPs return the cached stage');

  // without a name/path attribute: a single mesh_0
  net.setDisplay(box);
  scene.setParm(lop, 'pathprefix', '/single');
  const s2 = cookStage(scene, lop.path());
  assert.deepEqual([...s2.prims.keys()], ['/single', '/single/mesh_0']);
});

test('prim patterns and the Transform LOP (copy-on-write)', () => {
  const scene = new Scene(), st = scene.mgr('stage');
  const sub = st.add('sublayer', { parms: { filepath1: WEAK } });
  const coll = st.add('collection', { name: 'hero', parms: { includepattern: '/geo/b' } });
  st.connect(sub, coll, 0);
  const s = cookStage(scene, coll.path());
  assert.deepEqual(matchPrims(s, '/geo/*'), ['/geo/a', '/geo/b']);
  assert.deepEqual(matchPrims(s, '/**'), ['/geo', '/geo/a', '/geo/b', '/collections']);
  assert.deepEqual(matchPrims(s, '/geo/* ^/geo/b'), ['/geo/a']);
  assert.deepEqual(matchPrims(s, '%type:Mesh'), ['/geo/a', '/geo/b']);
  assert.deepEqual(matchPrims(s, '%kind:component'), ['/geo']);
  assert.deepEqual(matchPrims(s, '/collections.collection:hero'), ['/geo/b']);

  const xf = st.add('xform', { parms: { primpattern: '/geo/a', t: [3, 0, 0] } });
  st.connect(coll, xf, 0);
  const moved = cookStage(scene, xf.path());
  assert.equal(worldMatrix(moved, '/geo/a', 1).elements[12], 3);
  assert.equal(worldMatrix(moved, '/geo/b', 1).elements[12], 0);
  assert.equal(s.get('/geo/a')!.attrs.xformOpOrder, undefined, 'the input stage is not mutated');
  assert.equal(moved.get('/geo/b'), s.get('/geo/b'), 'untouched prims are shared, not copied');
});

test('material library + assign material bind materials (inherited by children)', () => {
  const scene = new Scene(), st = scene.mgr('stage');
  scene.mgr('mat').add('principledshader', { name: 'gold', parms: { basecolor: [1, 0.8, 0.3], metallic: 1 } });
  const sub = st.add('sublayer', { parms: { filepath1: WEAK } });
  const lib = st.add('materiallibrary', { parms: { matnet: '/mat' } });
  const asg = st.add('assignmaterial', { parms: { primpattern1: '/geo', matspecpath1: '/materials/gold' } });
  st.connect(sub, lib, 0), st.connect(lib, asg, 0);
  const s = cookStage(scene, asg.path());
  assert.equal(s.get('/materials/gold')!.type, 'Material');
  assert.equal(s.get('/materials/gold/surface')!.attrs['info:id'].value, 'UsdPreviewSurface');
  assert.deepEqual(s.get('/geo')!.rels['material:binding'], ['/materials/gold']);
  const { draws } = collect(s, 1);
  assert.equal(draws.length, 2);
  for (const d of draws) {
    assert.deepEqual(d.mat?.basecolor, [1, 0.8, 0.3]);
    assert.equal(d.mat?.metallic, 1);
  }
  // the child MAT network is used when no Material Network is set
  const own = st.add('materiallibrary');
  assert.ok(cookStage(scene, own.path()).get('/materials/principledshader1'));
});

test('usda round trip', () => {
  const s = new Stage();
  s.meta = { defaultPrim: 'geo', upAxis: 'Y', doc: 'say "hi"' };
  s.define('/geo', 'Xform').meta.kind = 'component';
  s.set('/geo', 'xformOp:transform', 'matrix4d', [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 3.5, -4, 1]);
  s.set('/geo', 'xformOp:translate', 'double3', [0, 0, 0], { samples: [[1, [0, 0, 0]], [24, [0, 1.25, 0]]] });
  s.set('/geo', 'xformOpOrder', 'token[]', ['xformOp:transform', 'xformOp:translate'], { uniform: true });
  const m = s.define('/geo/mesh', 'Mesh');
  m.meta.active = false;
  m.meta.apiSchemas = ['MaterialBindingAPI'];
  s.set('/geo/mesh', 'points', 'point3f[]', [0, 0, 0, 1, 0, 0, 0, 1e-7, 1]);
  s.set('/geo/mesh', 'faceVertexCounts', 'int[]', [3]);
  s.set('/geo/mesh', 'primvars:displayColor', 'color3f[]', [1, 0.5, 0], { meta: { interpolation: 'constant' } });
  s.set('/geo/mesh', 'doubleSided', 'bool', true, { uniform: true });
  s.set('/geo/mesh', 'name', 'string', 'a "quoted"\nname', { custom: true });
  s.set('/geo/mesh', 'tex', 'asset', 'data:image/png;base64,AAA=');
  s.rel('/geo/mesh', 'material:binding', ['/mat/red']);
  s.set('/mat/red', 'outputs:surface', 'token', undefined, { connect: ['/mat/red/surface.outputs:surface'] });
  s.edit('/geo').vsets = { shade: { sel: 'blue', opts: { red: { '/': { spec: 'over', type: '', attrs: { c: { type: 'float', value: 1 } }, rels: {}, meta: {} } }, blue: { '/kid': { spec: 'def', type: 'Mesh', attrs: {}, rels: {}, meta: {} } } } } };

  const text = toUSDA(s);
  const back = parseUSDA(text);
  assert.equal(toUSDA(back), text, 'write → parse → write is stable');
  assert.deepEqual([...back.prims.keys()], [...s.prims.keys()]);
  const g = back.get('/geo')!, bm = back.get('/geo/mesh')!;
  assert.deepEqual(g.attrs['xformOp:transform'].value, s.get('/geo')!.attrs['xformOp:transform'].value);
  assert.equal(attrAt(g.attrs['xformOp:translate'], 12.5)[1], 0.625, 'time samples interpolate');
  assert.deepEqual(bm.attrs.points.value, [0, 0, 0, 1, 0, 0, 0, 1e-7, 1]);
  assert.equal(bm.attrs.doubleSided.value, true);
  assert.equal(bm.attrs.name.value, 'a "quoted"\nname');
  assert.equal(bm.attrs.tex.value, 'data:image/png;base64,AAA=');
  assert.equal(bm.meta.active, false);
  assert.deepEqual(bm.rels['material:binding'], ['/mat/red']);
  assert.deepEqual(back.get('/mat/red')!.attrs['outputs:surface'].connect, ['/mat/red/surface.outputs:surface']);
  assert.equal(back.meta.doc, 'say "hi"');
  assert.equal(g.vsets!.shade.sel, 'blue');
  assert.equal(back.flat().get('/geo/kid')?.type, 'Mesh', 'selected variant applies');
  assert.equal(back.flat().get('/geo')!.attrs.c, undefined, 'unselected variant does not');

  // hand-written subset: comments, single quotes, list-ops, references kept as metadata
  const hand = parseUSDA(`#usda 1.0
# a comment
def Xform "w" (
    prepend references = @./chair.usda@</chair>
)
{
    custom float x = -1.5e1   # trailing comment
    token t = 'single'
    int[] empty = []
}`);
  assert.equal(hand.get('/w')!.attrs.x.value, -15);
  assert.equal(hand.get('/w')!.attrs.t.value, 'single');
  assert.deepEqual(hand.get('/w')!.attrs.empty.value, []);
  assert.deepEqual(hand.get('/w')!.meta.references, { raw: '@./chair.usda@</chair>' });
  assert.match(toUSDA(hand), /prepend references = @\.\/chair\.usda@<\/chair>/);
  assert.throws(() => parseUSDA('#usda 1.0\ndef "x" {\n  float = \n}'), /line 3/);
  assert.throws(() => parseUSDA('not usd'), /Not a USDA/);
});

test('variants: add variant, then switch with set variant', () => {
  const scene = new Scene(), st = scene.mgr('stage');
  const red = st.add('sublayer', { name: 'red', parms: { filepath1: STRONG } });
  const blue = st.add('sublayer', { name: 'blue', parms: { filepath1: WEAK } });
  const add = st.add('addvariant', { parms: { primpath: '/geo', variantset: 'look' } });
  st.connect(blue, add, 0), st.connect(red, add, 1), st.connect(blue, add, 2);
  const set = st.add('setvariant', { parms: { primpattern: '/geo', variantset: 'look', variantname: 'blue' } });
  st.connect(add, set, 0);
  const col = (s: Stage) => s.flat().get('/geo/a')!.attrs['primvars:displayColor'].value;
  const a = cookStage(scene, add.path());
  assert.deepEqual(Object.keys(a.get('/geo')!.vsets!.look.opts), ['red', 'blue']);
  assert.deepEqual(col(a), [0, 0, 1], 'local opinions are stronger than the variant');
  assert.equal(cookStage(scene, set.path()).get('/geo')!.vsets!.look.sel, 'blue');
});

test('render scene conversion of the Solaris example', () => {
  const scene = new Scene();
  examples['Solaris stage'](scene);
  const st = scene.mgr('stage'), out = st.displayNode()!;
  assert.equal(out.name, 'rendersettings1');
  const s = cookStage(scene, out.path());
  for (const n of st.list()) assert.equal(n.error, undefined, `${n.path()}: ${n.error}`);
  const rs = stageToRenderScene(s, scene.frame, { camera: '/cameras/camera1', resx: 96, resy: 54 });
  // box 6 quads + uv sphere + torus quads + ground 1 quad, fan triangulated
  const g = scene.objectGeometry(scene.node('/obj/props')!)!;
  const tris = g.prims.reduce((n, p) => n + Math.max(0, p.pts.length - 2), 0);
  assert.equal(rs.mat.length, tris);
  assert.equal(rs.pos.length, tris * 9);
  assert.equal(rs.materials.length, 4, 'default + wood, gold, floor');
  assert.equal(rs.lights.length, 0);
  assert.ok(Math.abs(rs.env.color[0] - 0.85 * 0.8) < 1e-6, 'dome light becomes the environment');
  assert.deepEqual(rs.camera.pos.map((v) => +v.toFixed(4)), [0, 2.2, 6.5]);
  assert.equal(rs.width, 96);
  // the USDA output of the whole stage parses back to the same prims
  assert.deepEqual([...parseUSDA(toUSDA(s)).prims.keys()], [...s.prims.keys()]);

  // a PointInstancer renders one copy of the prototype per point
  const pts = scene.obj.add('geo', { name: 'pts' });
  pts.net!.add('grid', { parms: { rows: 2, cols: 3 } });
  const inst = st.add('instancer', { parms: { soppath: '/obj/pts', protopattern: '/props/crate' } });
  st.connect(out, inst, 0);
  const si = cookStage(scene, inst.path());
  const ri = stageToRenderScene(si, scene.frame, { resx: 8, resy: 8 });
  assert.equal(ri.mat.length, tris + 6 * 12, '6 grid points × 12 box triangles');
  assert.equal(si.get('/instancer1')!.type, 'PointInstancer');
});
