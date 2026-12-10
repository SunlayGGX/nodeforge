import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../src/app.ts';
import type { Geometry } from '../src/core/geometry.ts';
import '../src/nodes/index.ts';
import type { WorkItem } from '../src/nodes/top.ts';
import { loadPython, pythonShell, runScript, usePythonApp } from '../src/python/runtime.ts';

const app = new App();
usePythonApp(app);
const sc = app.scene;
const geoNet = (name: string) => sc.obj.add('geo', { name }).net!;
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

test('a Python SOP passes its input through while Python loads, then recooks', async () => {
  const net = geoNet('wait');
  const grid = net.add('grid');
  const py = net.add('python', { parms: { python: 'geo = hou.pwd().geometry()\nfor p in geo.points():\n    p.setPosition(p.position() + hou.Vector3(0, 1, 0))\n' } });
  net.connect(grid, py, 0);
  const src = sc.cook(grid) as Geometry;
  assert.equal(sc.cook(py), src, 'input unchanged while loading');
  assert.equal(py.warning, 'Loading Python…');
  await loadPython(); // first load: a few seconds
  assert.equal(py.sig, undefined, 'its cache was dropped so it recooks');
  const out = sc.cook(py) as Geometry;
  assert.equal(py.error, undefined);
  assert.equal(py.warning, undefined);
  assert.equal(out.P[1], src.P[1] + 1);
  assert.equal(src.P[1], 0, 'the input is not modified');
});

test('hou from Python builds a network, sets parms and cooks, as one undo step', async () => {
  const r = await loadPython();
  app.commit(); // the state to undo back to (the app records one when a scene loads)
  runScript(r, app, String.raw`
geo = hou.node('/obj').createNode('geo', 'pygeo')
box = geo.createNode('box')
xf = geo.createNode('xform')
xf.setInput(0, box)
xf.setDisplayFlag(True)
xf.parm('ty').set(2)
xf.parmTuple('s').set(hou.Vector3(1, 3, 1))
assert xf.evalParm('ty') == 2.0 and isinstance(xf.evalParm('ty'), float)
assert isinstance(xf, hou.SopNode) and xf.type().name() == 'xform' and xf.parent() == geo
assert [c.name() for c in geo.children()] == ['box1', 'xform1']
assert xf.inputs()[0] == box and box.outputs() == (xf,)
xf.cook()
g = xf.geometry()
assert len(g.points()) == 8 and len(g.prims()) == 6
bb = g.boundingBox()
assert bb.center().isAlmostEqual((0, 2, 0)) and bb.sizevec().isAlmostEqual((1, 3, 1)), bb
try:
    g.points()[0].setPosition((0, 0, 0))
    raise AssertionError('geometry outside a Python SOP must be read-only')
except hou.GeometryPermissionError:
    pass
m = hou.hmath.buildRotate(0, 0, 90) * hou.hmath.buildTranslate(1, 0, 0)
assert (hou.Vector3(1, 0, 0) * m).isAlmostEqual((1, 1, 0))
assert hou.Vector3(1, 0, 0).cross((0, 1, 0)) == hou.Vector3(0, 0, 1)
assert (m * m.inverted()).isAlmostEqual(hou.hmath.identityTransform())
`);
  assert.deepEqual(sc.parm(sc.node('/obj/pygeo/xform1')!, 't'), [0, 2, 0]);
  await null; // the script's undo step is recorded in a microtask
  app.undo();
  assert.equal(sc.node('/obj/pygeo'), null, 'the whole script is one undo step');
});

test('a Python SOP moves points and adds points, polygons and attributes', async () => {
  await loadPython();
  const net = geoNet('sop');
  const grid = net.add('grid', { parms: { rows: 3, cols: 3 } });
  const py = net.add('python', { parms: { python: String.raw`
node = hou.pwd()
geo = node.geometry()
mass = geo.addAttrib(hou.attribType.Point, 'mass', 1.0)
for pt in geo.points():
    pt.setPosition(pt.position() + hou.Vector3(0, 1, 0))
    pt.setAttribValue(mass, pt.number() * 0.5)
P = list(geo.pointFloatAttribValues('P'))
P[0] = 10.0
geo.setPointFloatAttribValues('P', P)
geo.addAttrib(hou.attribType.Prim, 'name', '')
geo.prims()[0].setAttribValue('name', 'first')
pt = geo.createPoint()
pt.setPosition((0, 5, 0))
poly = geo.createPolygon()
for p in (pt, geo.point(0), geo.point(1)):
    poly.addVertex(p)
geo.addAttrib(hou.attribType.Global, 'count', len(geo.points()))
` } });
  net.connect(grid, py, 0);
  const src = sc.cook(grid) as Geometry, out = sc.cook(py) as Geometry;
  assert.equal(py.error, undefined);
  assert.equal(out.numPoints, src.numPoints + 1);
  assert.equal(out.P[0], 10);
  assert.equal(out.P[4], src.P[4] + 1);
  assert.deepEqual(out.points.mass.data.slice(0, 3), [0, 0.5, 1]);
  assert.equal(out.primAttribs.name.data[0], 'first');
  assert.deepEqual(out.prims.at(-1)!.pts, [src.numPoints, 0, 1]);
  assert.equal(out.detail.count, src.numPoints + 1);
  assert.equal(src.points.mass, undefined, 'the input is not modified');
});

test('Python parameter expressions: hou.frame(), ch(), function bodies, strings', async () => {
  await loadPython();
  const xf = geoNet('expr').add('xform');
  xf.exprLang = 'python';
  sc.setParm(xf, 'scale', 'hou.frame() * 2');
  assert.equal(sc.parm(xf, 'scale', 5), 10);
  sc.setParm(xf, 't', ['ch("scale") + 1', '0', 'x = frame()\nreturn x * x']);
  assert.deepEqual(sc.parm(xf, 't', 3), [7, 0, 9]);
  sc.setParm(xf, 'group', '`pwd().name()`');
  assert.equal(sc.parm(xf, 'group'), 'xform1');
  sc.setParm(xf, 'scale', 'nope + 1');
  assert.throws(() => sc.parm(xf, 'scale'), /NameError: name 'nope' is not defined/);
});

test('a Python error shows its traceback as the node error', async () => {
  await loadPython();
  const py = geoNet('err').add('python', { parms: { python: 'geo = hou.pwd().geometry()\npt = geo.createPoint()\npt.setAttribValue("nope", 1)\n' } });
  sc.cook(py);
  assert.match(py.error!, /^Traceback[\s\S]*line 3, in <module>\n {4}pt\.setAttribValue\("nope", 1\)[\s\S]*hou\.OperationFailed: No point attribute "nope"$/);
  assert.doesNotMatch(py.error!, /hou\.py/, 'frames inside hou are hidden');
  sc.setParm(py, 'python', 'x = = 1');
  sc.cook(py);
  assert.match(py.error!, /SyntaxError/);
});

test('the Python Script TOP sets work item attributes and fails items that raise', async () => {
  await loadPython();
  const tasks = sc.mgr('tasks');
  const wedge = tasks.add('wedge', { parms: { attrib: 'w', count: 3, start: 0, end: 2 } });
  const ps = tasks.add('pythonscript', { parms: { script: "work_item.setFloatAttrib('double', work_item.attribValue('w') * 2)\nif work_item.index == 2:\n    raise ValueError('bad item')\n" } });
  tasks.connect(wedge, ps, 0);
  const items = sc.cook(ps) as WorkItem[];
  assert.deepEqual(items.map((w) => w.attribs.double), [0, 2, 4]);
  assert.deepEqual(items.map((w) => w.state), ['cooked', 'cooked', 'failed']);
  assert.equal(items[2].attribs.error, 'ValueError: bad item');
  assert.match(ps.warning!, /1 of 3 work items failed/);
});

test('the Python shell runs blocks, completes names and reports errors', async () => {
  const r = await loadPython();
  let out = '', err = '';
  const sh = pythonShell(r, (s) => void (out += s), (s) => void (err += s));
  assert.equal(sh.run('def f(x):'), 'incomplete');
  assert.equal(sh.run('    return x * 2'), 'incomplete');
  assert.equal(sh.run(''), 'complete');
  assert.equal(sh.run('f(21)'), 'complete');
  assert.equal(sh.run('print(hou.node("/obj").path())'), 'complete');
  assert.equal(sh.run('x = = 1'), 'syntax-error');
  assert.equal(sh.run('1/0'), 'complete');
  await until(() => err.includes('ZeroDivisionError'));
  assert.match(out, /^42\n\/obj\n$/);
  assert.match(err, /SyntaxError[\s\S]*ZeroDivisionError/);
  const [start, ...words] = sh.complete('x = hou.selec');
  assert.equal(start, 4);
  assert.deepEqual(words, ['hou.selectedNodes()']);
  sh.destroy();
});
