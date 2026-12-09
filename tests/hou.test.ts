import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../src/app.ts';
import '../src/nodes/index.ts';
import { makeHou } from '../src/ui/hou.ts';

function setup() {
  const app = new App();
  const hou = makeHou(app);
  const geo = hou.node('/obj')!.createNode('geo', 'geo1');
  const box = geo.createNode('box');
  const xf = geo.createNode('xform');
  xf.setInput(0, box);
  xf.setDisplayFlag(true);
  return { app, hou, geo, box, xf };
}

test('hou builds a network, sets parms and reads geometry', () => {
  const { hou, geo, box, xf } = setup();
  assert.equal(box.path(), '/obj/geo1/box1');
  assert.equal(hou.node('/obj/geo1/xform1')?.type().name(), 'xform');
  assert.equal(xf.inputs()[0]?.path(), box.path());
  assert.deepEqual(box.outputs().map((o) => o.name()), ['xform1']);
  assert.deepEqual(geo.children().map((c) => c.name()), ['box1', 'xform1']);

  xf.setParms({ t: [0, 2, 0], scale: 2 });
  assert.equal(xf.parm('ty')!.eval(), 2);
  assert.equal(xf.parm('t'), null, 'vector parms are tuples');
  assert.deepEqual(xf.parmTuple('t')!.eval(), [0, 2, 0]);

  const g = xf.geometry()!;
  assert.equal(g.points().length, 8);
  assert.equal(g.prims().length, 6);
  assert.ok(g.pointAttribs().includes('P'));
  const bb = g.boundingBox();
  assert.deepEqual(bb.center().map((v) => Math.round(v * 1e6) / 1e6), [0, 2, 0]);
  assert.deepEqual(bb.sizevec(), [2, 2, 2]);
  assert.equal(geo.geometry()!.points().length, 8, 'object geometry is the display SOP');
  assert.deepEqual(g.points()[0].position(), g.points()[0].attribValue('P'));
});

test('hou keyframes, expressions and undo', () => {
  const { app, hou, xf } = setup();
  const tx = xf.parm('tx')!;
  tx.setKeyframe(1, 0).setKeyframe(11, 10);
  assert.equal(tx.evalAtFrame(1), 0);
  assert.equal(tx.evalAtFrame(11), 10);
  hou.setFrame(6);
  assert.equal(tx.eval(), 5, 'bezier with flat end slopes is symmetric');
  assert.equal(tx.keyframes().length, 2);
  tx.set(4); // animated parm: keys at the current frame
  assert.equal(tx.keyframes().length, 3);
  assert.equal(tx.evalAtFrame(6), 4);

  const ry = xf.parm('ry')!;
  ry.setExpression('$F * 2');
  assert.equal(ry.expression(), '$F * 2');
  assert.equal(ry.evalAtFrame(6), 12);
  assert.throws(() => xf.parm('rx')!.expression());

  app.undo();
  assert.equal(xf.parm('ry')!.evalAtFrame(6), 0, 'setExpression is one undo step');
});

test('hou destroy, bypass and layout', () => {
  const { app, geo, box, xf } = setup();
  xf.setBypassFlag(true);
  assert.equal(xf.isBypassed(), true);
  box.destroy();
  assert.equal(xf.inputs().length, 0);
  assert.equal(geo.children().length, 1);
  assert.ok(xf.geometry()!.points().length === 0);
  const a = geo.createNode('box', 'a'), b = geo.createNode('xform', 'b');
  b.setInput(0, a);
  geo.layoutChildren();
  assert.ok(b.n.y > a.n.y, 'downstream nodes go below');
  assert.equal(app.scene.node('/obj/geo1/a')?.name, 'a');
});
